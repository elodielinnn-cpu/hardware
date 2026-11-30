import { GEMINI_REVIEW_RULE_VERSION } from './cache.mjs';
import { FULL_REVIEW_VERSION, candidateIdentity, articleInWindow, hardExcluded, makeFullPacket,
  validateFullDecision, approveArticle, validFullApproval, compareNewAdmission } from './full-review.mjs';
import { canonicalUrl } from '../news-event-shadow/replay.mjs';

const pending = new Set(['pending','needs_evidence','retry','budget']);
const slug = article => canonicalUrl(article.sourceUrl) || candidateIdentity(article);

export async function runFullReview({fresh, previous, store, queue, bodies = {}, profile, relatedSources,
  request, now, limit = 12, inputBudget = 50000, outputBudget = 3000}) {
  const ledger = new Map(Object.entries(store?.fullIntake || {}));
  const byUrl = new Map([...ledger.values()].map(entry=>[entry.url,entry]));
  const output = new Map(fresh.map(a=>[candidateIdentity(a),{...a,showByDefault:false}]));
  const pinned = new Map();
  const previousFinal = new Set((store?.reviews || []).filter(record=>record.status==='completed'
    && ['SHOW','HIDE'].includes(record.reviewVerdict)).map(record=>record.candidateId));
  function pin(article) {
    const id = candidateIdentity(article);
    for (const [otherId,other] of output) {
      if (otherId!==id && slug(other)===slug(article)) output.delete(otherId);
    }
    pinned.set(id,article);
    output.set(id,article);
  }
  for (const article of previous) {
    const id = candidateIdentity(article);
    if (!id || !articleInWindow(article,now)) continue;
    if (article.showByDefault && article.homepageQualityReview?.version===FULL_REVIEW_VERSION && !validFullApproval(article)) {
      throw new Error('Published full-text approval did not match its snapshot');
    }
    if (article.showByDefault && (validFullApproval(article) || (article.homepageQualityReview?.verdict==='SHOW'
      && article.homepageQualityReview.ruleVersion===GEMINI_REVIEW_RULE_VERSION))) pin(article);
    if (!store?.fullIntake) {
      const waiting = !previousFinal.has(id) && !article.homepageQualityReview?.verdict
        && (article.defaultFeedAudit?.defaultHideReason==='cloud_review_pending'
          || article.v3Audit?.decisionGate==='input_evidence');
      const state = pinned.has(id) ? 'approved' : waiting ? 'pending' : 'archive';
      const entry = {state,url:slug(article),publishedAt:article.publishedAt,
        firstSeen:store?.updatedAt || now.toISOString(), ...(waiting ? {article} : {})};
      ledger.set(id,entry);
      byUrl.set(entry.url,entry);
    }
  }
  // The existing optional historical recovery path is already validated against its stored approval.
  for (const article of fresh) {
    if (article.showByDefault && article.v3Audit?.retainedReviewedSnapshot && articleInWindow(article,now)
      && !pinned.has(candidateIdentity(article)) && ![...pinned.values()].some(old=>slug(old)===slug(article))) pin(article);
  }
  const queueIndex = new Map(queue.items.map(q=>[q.candidateId,q]));
  const comparisonQueue = new Map(queueIndex);
  const batch = new Map(fresh.map(a=>[candidateIdentity(a),a]));
  for (const [id,state] of ledger) {
    if (pending.has(state.state) && state.article && !batch.has(id)) batch.set(id,state.article);
  }
  const ready = [];
  const diagnostics = [];
  const update = (id,entry,state,reason,extra={}) => {
    const {article,...meta} = entry;
    const saved = {...meta,state,reason,...extra,...(pending.has(state) && article ? {article} : {})};
    ledger.set(id,saved);
    byUrl.set(entry.url,saved);
    const visible = output.get(id);
    if (visible && !pinned.has(id) && state!=='approved') {
      output.set(id,{...visible,defaultFeedAudit:{...visible.defaultFeedAudit,defaultHideReason:reason}});
    }
    diagnostics.push({candidateId:id,state,reason,previousProgramGate:article?.v3Audit?.decisionGate,...extra});
  };
  for (const [id,article] of batch) {
    if (!id || !articleInWindow(article,now) || pinned.has(id)) continue;
    const previousEntry = ledger.get(id) || byUrl.get(slug(article));
    const q = queueIndex.get(id);
    const entry = {url:slug(article),publishedAt:article.publishedAt,
      firstSeen:previousEntry?.firstSeen || q?.firstDeferredAt || now.toISOString(),article};
    const publishedUrl = [...pinned.values()].find(old=>slug(old)===entry.url);
    if (publishedUrl && !ledger.has(id)) {
      update(id,entry,'duplicate','matched_published_url',{duplicateOf:publishedUrl.sourceUrl});
      continue;
    }
    if ((previousEntry && !pending.has(previousEntry.state)) || (!store?.fullIntake && previousFinal.has(id))) continue;
    if (hardExcluded(article)) { update(id,entry,'archive','excluded_content'); continue; }
    const snapshot = q?.articleSnapshot;
    const cachedBody = snapshot?.id===article.id && slug(snapshot)===slug(article) ? snapshot.bodyEvidence : null;
    const body = bodies[id] || cachedBody || [];
    if (!body.length) {
      update(id,entry,'needs_evidence','body_unavailable');
      continue;
    }
    const prepared = makeFullPacket(article,body,profile,relatedSources);
    if (prepared.reason) {
      update(id,entry,prepared.reason==='body_insufficient'?'needs_evidence':'archive',prepared.reason);
      continue;
    }
    if (bodies[id]) comparisonQueue.set(id,{candidateId:id,articleSnapshot:{...article,bodyEvidence:body}});
    ready.push({id,article,entry,prepared});
  }
  ready.sort((a,b)=>a.entry.firstSeen.localeCompare(b.entry.firstSeen) || a.id.localeCompare(b.id));

  const results = [];
  const selected = [];
  let requests=0,inputTokens=0,outputTokens=0,completed=0,providerStopped=false;
  for (const c of ready) {
    const decided = byUrl.get(c.entry.url);
    if (decided && !pending.has(decided.state)) continue;
    const estimated = JSON.stringify(c.prepared.packet).length + 2400;
    if (providerStopped || requests>=limit || inputTokens+estimated>inputBudget || outputBudget-outputTokens<220) {
      update(c.id,c.entry,'budget',providerStopped ? 'provider_stopped' : 'run_budget');
      continue;
    }
    requests++;
    selected.push({candidateId:c.id,title:c.article.title,url:c.article.sourceUrl,firstSeen:c.entry.firstSeen,
      bodyHash:c.prepared.hash,paragraphs:c.prepared.packet.paragraphs.length,range:c.prepared.range});
    const response = await request(c.prepared.packet,Math.min(700,outputBudget-outputTokens),requests);
    inputTokens += response.usage?.inputTokens || 0;
    outputTokens += response.usage?.outputTokens || 0;
    let modelOutput;
    if (!response.error && response.finishReason==='STOP') {
      try { modelOutput=JSON.parse(response.rawContent); } catch {}
    }
    if (!modelOutput) {
      const reason = response.error?.type || (response.finishReason==='STOP' ? 'invalid_json' : response.finishReason) || 'empty_response';
      update(c.id,c.entry,'retry',reason);
      results.push({candidateId:c.id,status:'failed',reason,httpStatus:response.error?.status || null});
      if ([400,401,403,404,429].includes(response.error?.status)) providerStopped=true;
      continue;
    }
    const decision = validateFullDecision(c.article,c.prepared,modelOutput,profile);
    if (decision.state==='invalid_response') {
      update(c.id,c.entry,'retry',decision.reason);
      results.push({candidateId:c.id,status:'failed',reason:decision.reason});
      continue;
    }
    completed++;
    const result = {candidateId:c.id,status:'completed',modelOutput,decision:decision.reason || decision.state};
    results.push(result);
    if (decision.state!=='eligible') { update(c.id,c.entry,decision.state,decision.reason); continue; }
    const approved = approveArticle(c.article,decision,now);
    if (!approved) { update(c.id,c.entry,'needs_evidence','no_publishable_summary'); continue; }
    const deduped = compareNewAdmission(approved,[...pinned.values()],{items:[...comparisonQueue.values()]});
    if (deduped.state!=='approved') {
      update(c.id,c.entry,deduped.state,'matched_existing_event',{duplicateOf:deduped.duplicateOf});
      const original = output.get(c.id);
      if (original) output.set(c.id,{...original,v3Audit:{...original.v3Audit,homepageDuplicateOf:deduped.duplicateOf}});
      continue;
    }
    if (decision.proof.tier==='observation' && [...pinned.values()].filter(a=>a.homepageQualityReview?.tier==='observation').length>=3) {
      update(c.id,c.entry,'archive','observation_limit'); continue;
    }
    update(c.id,c.entry,'approved',decision.proof.tier,{eventKey:decision.proof.key});
    pin(approved);
  }
  const fullIntake = Object.fromEntries([...ledger].filter(([,entry])=>articleInWindow(entry,now)));
  return {articles:[...output.values()],store:{...store,updatedAt:now.toISOString(),fullReviewVersion:FULL_REVIEW_VERSION,fullIntake},
    selected,results,diagnostics,
    summary:{selected:requests,completed,failed:requests-completed,deferred:diagnostics.filter(x=>x.state==='budget').length,
      showRecommendations:results.filter(x=>['focus','observation'].includes(x.modelOutput?.recommendation)).length,
      hideRecommendations:results.filter(x=>x.modelOutput?.recommendation==='archive').length,
      providerStopped,approved:diagnostics.filter(x=>x.state==='approved').length,
      pinned:pinned.size-diagnostics.filter(x=>x.state==='approved').length},
    usage:{requests,inputTokens,outputTokens}};
}
