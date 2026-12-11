import { GEMINI_REVIEW_RULE_VERSION } from './cache.mjs';
import { FULL_REVIEW_VERSION, MODEL_FINAL_REVIEW_VERSION, editorialFields, isFullApprovalVersion, candidateIdentity, articleInWindow, hardExcluded, makeFullPacket,
  validateFullDecision, approveArticle, validFullApproval, compareNewAdmission } from './full-review.mjs';
import { checkJudgment } from '../news-event-shadow/model-final.mjs';
import { addAlternative, matchingAlternative, matchingFilingRelease, matchingOfficialDisclosure, publicSummary as cleanPublicSummary } from './evidence-input.mjs';
import { evidenceEvent, hasRecoveryScope, locateEventEvidence, restrictEventEvidence, sameEventAlternative } from './event-evidence.mjs';
import { clean } from '../news-screening/extract.mjs';
import { activeProducts } from '../news-screening/scope.mjs';
import { canonicalUrl } from '../news-event-shadow/replay.mjs';

const pending = new Set(['pending','needs_evidence','retry','budget']);
const retryCooling = (entry,now) => entry?.nextAttemptAt>now.toISOString();
const slug = article => canonicalUrl(article.sourceUrl) || candidateIdentity(article);
const detailFailure = item => item?.evidenceFailure || (item?.lastError ? 'request_failed' : '');
export function observationDisplayLimit(tier,articles) {
  const limit=3;
  const occupied=articles.filter(a=>a.homepageQualityReview?.tier==='observation').length;
  return tier==='observation' && occupied>=limit ? {tier,limit,occupied} : null;
}

const reviewGap=reason=>({state:'needs_evidence',reason,record:{evidenceIssue:reason,nextStep:'targeted_extraction'}});
function validateModelFact(article,prepared,fact,tier,originalCitations,profile,now,editorial) {
  if (editorial && Object.entries(editorialFields).some(([key,schema])=>typeof fact?.[key]!=='string'
    || (schema.enum && !schema.enum.includes(fact[key])))) return reviewGap('missing_editorial_fields');
  if (['unconfirmed','conflicting'].includes(fact?.claim_status)) return reviewGap('claim_requires_verification');
  if (fact?.claim_status==='attributed_forecast' && fact.amount_kind==='committed_order') return reviewGap('conflicting_amount_status');
  if (fact?.claim_status==='promotional') return {state:'archive',reason:'model_promotional'};
  if (fact?.relevance==='unrelated') return {state:'archive',reason:'model_unrelated'};
  if (fact?.relevance==='low' && tier==='focus') tier='observation';
  if (['focus','observation'].includes(tier) && editorial && (!fact.relationship.trim() || !fact.affected_business.trim() || !fact.headline.trim())) {
    return reviewGap('missing_business_relationship');
  }
  const event=originalCitations && originalCitations.length!==fact?.citations?.length
    ? {...fact,citations:[]} : fact;
  const judgment={tier,event,reason:tier==='archive'?'model_archive':'model_requested_evidence'};
  let checked=checkJudgment({article,prepared,judgment,now});
  if (checked.reason==='invalid_event_date') {
    checked=checkJudgment({article,prepared,judgment:{...judgment,event:{...event,event_date:''}},now});
  }
  if (checked.state==='invalid_judgment') return {state:'invalid_response',reason:checked.reason || 'invalid_fields'};
  if (checked.state!=='ready_for_dedupe') return {...checked,
    ...(checked.reason==='citation_unlocatable'?{record:{evidenceIssue:checked.reason,nextStep:'targeted_extraction'}}:{})};
  const {homepageQualityReview:mechanics,unifiedTagging}=checked.candidate;
  const businessId=typeof fact.business_id==='string'?fact.business_id:'';
  const domain=businessId && activeProducts(profile,['datacom','automotive']).find(p=>p.productId===businessId)?.domain;
  const mainEvent={...unifiedTagging.mainEvent,id:'full-text',
    domains:domain?[domain]:article.unifiedTagging?.mainEvent?.domains || []};
  const proof={...mechanics,version:MODEL_FINAL_REVIEW_VERSION,businessId,change:fact.change,citations:fact.citations};
  if (editorial) Object.assign(proof,{relevance:fact.relevance,relationship:fact.relationship,
    affectedBusiness:fact.affected_business,claimStatus:fact.claim_status,amountKind:fact.amount_kind,
    headline:fact.headline,sourceTitle:article.title});
  const verified={subject:fact.subject,object:fact.object,kind:fact.kind,phase:proof.phase,businessId};
  const record={inputHash:prepared.hash,source:proof.evidenceSource,admission:'eligible',nextStep:'display_checks',
    tier,eventKey:proof.key,change:fact.change,citations:fact.citations,verified,relevance:proof.relevance,
    relationship:proof.relationship,affectedBusiness:proof.affectedBusiness,amountKind:proof.amountKind,claimStatus:proof.claimStatus};
  return {state:'eligible',event:mainEvent,proof,verified,record};
}

function validateModelFinalDecision(article,prepared,output,compactOutput,profile,now,editorial) {
  if (!Array.isArray(output?.facts)) return {state:'invalid_response',reason:'invalid_fields'};
  const checked=output.facts.map((fact,i)=>validateModelFact(article,prepared,fact,
    editorial?fact.placement:output.recommendation,compactOutput?.facts?.[i]?.citations,profile,now,editorial));
  const selected=checked.find(d=>d.proof?.tier==='focus') || checked.find(d=>d.state==='eligible')
    || checked.find(d=>d.state==='needs_evidence') || checked[0];
  if (!selected) return ['focus','observation'].includes(output.recommendation)?reviewGap('no_supported_fact')
    : {state:output.recommendation,reason:output.recommendation==='archive'?'model_archive':'model_requested_evidence'};
  return {...selected,factChecks:checked.map(({state,reason,verified,record})=>({state,reason,verified,tier:record?.tier,record}))};
}

export async function runFullReview({fresh, previous, store, queue, bodies = {}, alternatives = [], discovery = [], collectionAt, resolveFiling, profile, relatedSources,
  searchEvidence, request, relay, allowSupplements = true, prepareOnly = false, modelFinal = false, editorial = false, roundId, now, limit = relay ? Infinity : 12, inputBudget = 50000, outputBudget = 3000, reviewOrder}) {
  const ledger = new Map(Object.entries(store?.fullIntake || {}));
  const byUrl = new Map([...ledger.values()].map(entry=>[entry.url,entry]));
  const capturedAt = new Date(collectionAt || now).toISOString();
  const roundKey=editorial ? String(roundId || capturedAt) : null;
  const rounds=new Map(Object.entries(store?.homepageRounds || {}).filter(([,round])=>
    Date.parse(round.completedAt)>=now.getTime()-30*86400000));
  const savedRound=rounds.get(roundKey);
  const knownOld = new Set([...previous.map(slug),...byUrl.keys()]);
  const firstDiscovery = new Map(Object.entries(store?.firstDiscovery || {}));
  const discoveryRows = discovery.length ? discovery : fresh.map(a=>({...a,url:a.sourceUrl,candidateId:candidateIdentity(a)}));
  const queueIndex = new Map(queue.items.map(q=>[q.candidateId,q]));
  const newlyObserved = new Set();
  for (const row of discoveryRows) {
    const url = canonicalUrl(row.url) || row.candidateId;
    if (!url || firstDiscovery.has(url)) continue;
    const queuedAt = queueIndex.get(row.candidateId)?.firstDeferredAt;
    const firstDiscoveredAt = knownOld.has(url) ? null : queuedAt && queuedAt<capturedAt ? null : capturedAt;
    firstDiscovery.set(url,{firstDiscoveredAt,lastSeenAt:capturedAt});
    if (firstDiscoveredAt) newlyObserved.add(url);
  }
  for (const row of discoveryRows) {
    const saved = firstDiscovery.get(canonicalUrl(row.url) || row.candidateId);
    if (saved) saved.lastSeenAt=capturedAt;
  }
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
    if (article.showByDefault && isFullApprovalVersion(article.homepageQualityReview?.version) && !validFullApproval(article)) {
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
  const comparisonQueue = new Map(queueIndex);
  const batch = new Map(fresh.map(a=>[candidateIdentity(a),a]));
  for (const [id,state] of ledger) {
    if (pending.has(state.state) && state.article && !batch.has(id)) batch.set(id,state.article);
  }
  const intakeUrls = new Set([...batch.values()].map(slug));
  for (const item of queue.items) {
    const url = canonicalUrl(item.url);
    if (!url || !item.title || !item.candidateId || !item.sourceId || !articleInWindow(item,now)
      || !detailFailure(item) || intakeUrls.has(url) || batch.has(item.candidateId)) continue;
    intakeUrls.add(url);
    const originalLanguage=/\p{Script=Han}/u.test(item.title)?'zh':'en';
    batch.set(item.candidateId,{id:item.id || item.candidateId,title:item.title,sourceId:item.sourceId,
      sourceUrl:item.url,publishedAt:item.publishedAt,originalLanguage,summary:clean(item.summary),
      titleZh:originalLanguage==='zh'?item.title:'',titleEn:originalLanguage==='en'?item.title:'',
      v3Audit:{candidateId:item.candidateId,profileVersion:profile.profile.profileVersion,profileHash:profile.profileHash,
        evidenceSufficiency:'insufficient',eventStagesDetected:['unknown'],reasonCodes:['deferred_detail_evidence'],
        articleSubjects:[],relatedLuxshareProducts:[]}});
  }
  const aliases = new Map();
  for (const article of alternatives) addAlternative(aliases,article);
  const evidenceSearchHistory=new Map(Object.entries(store?.evidenceSearchHistory || {}).filter(([,entry])=>
    Date.parse(entry.attemptedAt)>now.getTime()-3*86400000));
  const evidenceRecoveries=[];
  let filingRequests=0;
  const sourceStats = {};
  const providedEvidence = new Set();
  const counter = id => sourceStats[id] ||= {candidates:0,fullBody:0,sufficientSummary:0,summaryAvailable:0,alternateSource:0,
    sent:0,newApproved:0,filingIndexesSeen:0,index_only:0,filingDeferred:0,request_failed:0,extraction_failed:0,
    evidence_insufficient:0,reviewDeferred:0,supplementRequests:0,firstDiscovered:0,newWithEvidence:0,newSent:0,
    newAdmitted:0,newHistoricalDuplicates:0,firstDiscoveredApproved:0,newInWindow:0,newEvidenceMissing:0,
    newReviewDeferred:0,providedEventEvidence:0,admitted:0,duplicateHistorical:0,duplicateSameRun:0,duplicatePending:0,qualifiedNotShown:0};
  const discoverySources = new Map(discoveryRows.map(row=>[canonicalUrl(row.url) || row.candidateId,row.sourceId]));
  const discoveryByUrl = new Map(discoveryRows.map(row=>[canonicalUrl(row.url) || row.candidateId,row]));
  for (const url of newlyObserved) {
    const stats = counter(discoverySources.get(url));
    stats.firstDiscovered++;
    if (articleInWindow(discoveryByUrl.get(url),now)) stats.newInWindow++;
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
    const {qualifiedCard,...details}=extra;
    diagnostics.push({candidateId:id,sourceId:article?.sourceId,state,reason,previousProgramGate:article?.v3Audit?.decisionGate,...details});
  };
  const prioritizedBatch = savedRound?[]:[...batch]
    .sort(([,a],[,b])=>Number(newlyObserved.has(slug(b)))-Number(newlyObserved.has(slug(a))));
  for (const [id,article] of prioritizedBatch) {
    if (!id || !articleInWindow(article,now) || pinned.has(id)) continue;
    const previousEntry = ledger.get(id) || byUrl.get(slug(article));
    const q = queueIndex.get(id);
    const isNew = newlyObserved.has(slug(article));
    const stats = counter(article.sourceId);
    const entry = {url:slug(article),publishedAt:article.publishedAt,
      firstSeen:previousEntry?.firstSeen || q?.firstDeferredAt || capturedAt,
      firstDiscoveredAt:firstDiscovery.get(slug(article))?.firstDiscoveredAt ?? null,isNew,article};
    const publishedUrl = [...pinned.values()].find(old=>slug(old)===entry.url);
    if (publishedUrl && !ledger.has(id)) {
      stats.duplicateHistorical++;
      if (isNew) stats.newHistoricalDuplicates++;
      update(id,entry,'duplicate','matched_published_url',{duplicateOf:publishedUrl.sourceUrl});
      continue;
    }
    if ((previousEntry && !pending.has(previousEntry.state)) || (!store?.fullIntake && previousFinal.has(id))) continue;
    if (hardExcluded(article,editorial)) { update(id,entry,'archive','excluded_content'); continue; }
    stats.candidates++;
    const snapshot = q?.articleSnapshot;
    const cached = snapshot?.id===article.id && slug(snapshot)===slug(article) ? snapshot : null;
    const supplied = Array.isArray(bodies[id]) ? {paragraphs:bodies[id]} : bodies[id] || {};
    let body = supplied.paragraphs?.length ? supplied.paragraphs : cached?.bodyEvidence || [];
    const original = supplied.originalDisclosureUrl || cached?._reviewOriginalUrls;
    let input = supplied.evidenceSource || (!supplied.paragraphs?.length && cached?.reviewEvidenceSource) ||
      {kind:'body',url:article.sourceUrl,...(original?{originalDisclosureUrl:original}:{})};
    let usedFallback = false;
    if (input.kind==='body' && article.sourceCategory!=='official'
      && /\b(?:compliance|export controls?|customer (?:policy|requirements?|conditions?))\b|合规|合規|出口管制|客户条件|客戶條件/iu.test(article.title)) {
      const official=matchingOfficialDisclosure({...article,originalDisclosureUrl:original},aliases);
      if (official?.bodyEvidence?.length) {
        body=official.bodyEvidence;
        input={kind:'official_disclosure',url:official.sourceUrl,sourceId:official.sourceId,
          publishedAt:official.publishedAt,originalDisclosureUrl:official.sourceUrl};
        usedFallback=true;
      }
    }
    const collectionFailure = detailFailure(q);
    const publicSummary = supplied.summary || cached?._reviewSourceSummary || cleanPublicSummary(article.title,q?.summary);
    let reason = body.length ? '' : supplied.reason || collectionFailure || (cached?'extraction_failed':'evidence_insufficient');
    let nextAttemptAt = previousEntry?.nextAttemptAt;
    let httpStatus = previousEntry?.httpStatus;
    if (!body.length && !collectionFailure && retryCooling(previousEntry,now)) reason = previousEntry.reason;
    if (!body.length && article.sourceId==='sec_edgar') {
      stats.filingIndexesSeen++;
      reason = 'index_only';
      if (nextAttemptAt>now.toISOString()) reason = previousEntry.reason;
      else if (resolveFiling && filingRequests<4) {
        filingRequests++;
        const document = await resolveFiling(article);
        body = document.paragraphs || [];
        if (body.length) input = {kind:document.kind,url:document.url};
        reason = document.reason;
        nextAttemptAt = document.nextAttemptAt;
        httpStatus = document.httpStatus;
      }
      if (!body.length) {
        const official = matchingFilingRelease(article,supplied.filing || previousEntry?.filing,aliases);
        if (official) {
          body = official.bodyEvidence;
          input = {kind:'filing_ir',url:official.sourceUrl,sourceId:official.sourceId,publishedAt:official.publishedAt};
          usedFallback = true;
        } else if (reason==='index_only') { stats.filingDeferred++; }
      }
    }
    let recoveryReason;
    const recoveryEvent = !body.length && (['request_failed','extraction_failed'].includes(reason) || editorial && reason==='evidence_insufficient')
      && article.sourceId!=='sec_edgar'
      ? evidenceEvent(article,publicSummary,profile) : null;
    const scoped=hasRecoveryScope(article.title,publicSummary,profile);
    const summaryAlreadyInsufficient=editorial && previousEntry?.inputKind==='summary' && previousEntry.reason==='model_requested_evidence';
    if (!body.length && summaryAlreadyInsufficient && !collectionFailure) reason='evidence_insufficient';
    const adequateSummary = !summaryAlreadyInsufficient && ((!editorial && !collectionFailure) || article.sourceId==='sec_edgar' ||
      Boolean(publicSummary && recoveryEvent && locateEventEvidence(recoveryEvent,[publicSummary],profile)));
    if (!body.length && !adequateSummary && !scoped && !(editorial && relatedSources.has(article.sourceId))) {
      update(id,entry,'needs_evidence','evidence_recovery_outside_scope',{evidenceFailure:reason});
      continue;
    }
    if (!body.length && ['request_failed','extraction_failed','evidence_insufficient'].includes(reason)
      && (!collectionFailure || !adequateSummary)) {
      const alternate = matchingAlternative({...article,originalDisclosureUrl:original},aliases);
      const event=recoveryEvent;
      if (alternate && !event && (!collectionFailure || original)) {
        body = alternate.bodyEvidence;
        input = {kind:'alternate',url:alternate.sourceUrl,sourceId:alternate.sourceId,publishedAt:alternate.publishedAt,
          ...(alternate.originalDisclosureUrl?{originalDisclosureUrl:alternate.originalDisclosureUrl}:{})};
        usedFallback = true;
      } else if (event) {
        const exact=alternate && locateEventEvidence(event,alternate.bodyEvidence,profile);
        const local=exact ? {other:alternate,match:exact} : sameEventAlternative(article,event,alternatives,profile);
        const remembered=evidenceSearchHistory.get(event.key);
        const found=local || remembered || (searchEvidence && await searchEvidence(article,event,profile));
        if (!local && !remembered && found?.attempted) {
          evidenceSearchHistory.set(event.key,{...found,attemptedAt:now.toISOString()});
        }
        if (found?.other && found.match) {
          ({body,input}=restrictEventEvidence(article,event,found.other,found.match,local?'collected':'search'));
          usedFallback=true;
        }
        recoveryReason = input.eventEvidence ? undefined : found?.state || 'not_found_in_collection';
        evidenceRecoveries.push({candidateId:id,sourceId:article.sourceId,discoveredUrl:article.sourceUrl,
          trigger:reason,eventKey:event.key,result:input.eventEvidence?'matched':found?.state || 'not_found_in_collection',
          method:input.eventEvidence?.method,alternateUrl:input.eventEvidence && input.url,
          sourceParagraph:input.eventEvidence?.sourceParagraph,paragraphId:input.eventEvidence?.paragraphId,
          linkAttempts:local || remembered ? 0 : found?.checked || 0,httpStatus:found?.httpStatus});
      }
      if (!body.length && !event && collectionFailure) recoveryReason='event_identity_insufficient';
      if (!body.length && reason==='request_failed' && !(nextAttemptAt>now.toISOString())) {
        const denied = /^(?:401|403)\b/u.test(q?.lastError || '');
        nextAttemptAt = new Date(now.getTime()+(denied?24:6)*3600000).toISOString();
      }
    }
    if (!body.length && article.sourceId==='sec_edgar' && reason==='extraction_failed' && !nextAttemptAt) {
      nextAttemptAt = new Date(now.getTime()+24*3600000).toISOString();
    }
    if (reason && reason!=='index_only' && ['request_failed','extraction_failed'].includes(reason)) stats[reason]++;
    if (!body.length && publicSummary) stats.summaryAvailable++;
    const reviewableSummary=editorial && !summaryAlreadyInsufficient && publicSummary
      && publicSummary.length >= (/[\p{Script=Han}]/u.test(publicSummary)?32:75);
    if (!body.length && publicSummary && (adequateSummary || reviewableSummary)) {
      body = [publicSummary];
      input = {kind:'summary',url:article.sourceUrl};
    }
    if (!body.length) {
      if (['evidence_insufficient','index_only'].includes(reason)) stats[reason]++;
      if (isNew) stats.newEvidenceMissing++;
      update(id,entry,'needs_evidence',reason || 'evidence_insufficient',{nextAttemptAt,httpStatus,lastError:q?.lastError,
        ...(recoveryReason?{evidenceRecoveryReason:recoveryReason}:{}),
        ...(article.sourceId==='sec_edgar' && (supplied.filing || previousEntry?.filing)?{filing:supplied.filing || previousEntry.filing}:{})});
      continue;
    }
    if (input.kind!=='summary') {
      stats.fullBody++;
      if (isNew) stats.newWithEvidence++;
      if (usedFallback) stats.alternateSource++;
    }
    const inScope=editorial && (scoped || article.sourceCategory==='official' || hasRecoveryScope(article.title,body.join(' '),profile));
    const prepared = makeFullPacket(article,body,profile,inScope?new Set([article.sourceId]):relatedSources,input);
    if (prepared.reason) {
      if (prepared.reason==='evidence_insufficient') {
        stats.evidence_insufficient++;
        if (isNew) stats.newEvidenceMissing++;
      }
      update(id,entry,prepared.reason==='evidence_insufficient'?'needs_evidence':'archive',prepared.reason);
      continue;
    }
    if (relay && previousEntry?.state==='needs_evidence' && previousEntry.reviewedInputHash===prepared.hash) continue;
    if (input.kind!=='summary') {
      comparisonQueue.set(id,{candidateId:id,articleSnapshot:{...article,bodyEvidence:body,reviewEvidenceSource:input}});
    }
    ready.push({id,article,entry,prepared,stats,input,isNew});
  }
  const order = new Map(reviewOrder?.map((id,i)=>[id,i]));
  ready.sort((a,b)=>(order.get(a.id) ?? Infinity)-(order.get(b.id) ?? Infinity)
    || Number(b.isNew)-Number(a.isNew) || a.entry.firstSeen.localeCompare(b.entry.firstSeen) || a.id.localeCompare(b.id));
  if (prepareOnly) {
    return {packets:ready.map(({id,prepared})=>({candidateId:id,...prepared})),diagnostics,evidenceRecoveries};
  }

  const results = [];
  const acceptedThisRound=[];
  function admitCard(card,entry,record,provider,isNew) {
    const id=candidateIdentity(card);
    update(id,entry,'approved',record.tier,{eventKey:record.eventKey,provider,eventEvidence:record,
      ...(roundKey?{homepageAdmissionRound:roundKey}:{})});
    counter(card.sourceId).newApproved++;
    if (isNew) counter(card.sourceId).firstDiscoveredApproved++;
    acceptedThisRound.push(id);
    pin(card);
  }
  const selected = [];
  let requests=0,inputTokens=0,outputTokens=0,providerStopped=false;
  const supplementQueue = [];
  const historicalUrls = new Set([...pinned.values()].map(article=>article.sourceUrl));
  let supplements=0,initialRequests=0;
  const wave = [];
  const takeReady = ordinal=>{
    const backlogIndex = ordinal%4===3 ? ready.findIndex(candidate=>!candidate.isNew) : -1;
    return backlogIndex>0 ? ready.splice(backlogIndex,1)[0] : ready.shift();
  };
  while (ready.length || wave.length || supplementQueue.length) {
    const sendSupplement = !wave.length && supplementQueue.length && (relay ? !ready.length || initialRequests>=limit
      : requests>=Math.max(0,limit-2) || !ready[0]?.isNew);
    if (relay?.requestBatch && !sendSupplement && !wave.length && initialRequests<limit) {
      const urls=new Set();
      while (ready.length && wave.length<Math.min(relay.maxBatchArticles,limit-initialRequests)) {
        const candidate=takeReady(initialRequests+wave.length);
        if (urls.has(candidate.entry.url)) { ready.unshift(candidate); break; }
        if (!pending.has(byUrl.get(candidate.entry.url)?.state || 'pending')) continue;
        urls.add(candidate.entry.url);
        wave.push(candidate);
      }
      if (!wave.length) continue;
      const received=await relay.requestBatch(wave.map(c=>c.prepared.packet));
      for (const candidate of wave) candidate.batchResponse=received.get(candidate.id);
    }
    const c = sendSupplement ? supplementQueue.shift() : wave.shift() || takeReady(initialRequests);
    const decided = byUrl.get(c.entry.url);
    if (decided && !pending.has(decided.state)) continue;
    const defer = reason=>{
      if (c.supplement) return;
      c.stats.reviewDeferred++;
      if (c.isNew) c.stats.newReviewDeferred++;
      update(c.id,c.entry,'budget',reason);
    };
    const estimated = JSON.stringify(c.prepared.packet).length + JSON.stringify(c.supplement || "").length + 2400;
    if ((!c.supplement && initialRequests>=limit) || (!relay && (providerStopped || requests>=limit
      || inputTokens+estimated>inputBudget || outputBudget-outputTokens<320))) {
      defer(providerStopped?'provider_stopped':'run_budget');
      continue;
    }
    const response = c.batchResponse || await (relay?.request || request)(c.prepared.packet,Math.min(1100,outputBudget-outputTokens),requests+1,c.supplement);
    if (response.deferred) { defer(response.reason); continue; }
    requests++;
    if (c.supplement) { supplements++; c.stats.supplementRequests++; }
    else { initialRequests++; c.stats.sent++; if (c.isNew) c.stats.newSent++; }
    selected.push({candidateId:c.id,title:c.article.title,url:c.article.sourceUrl,firstSeen:c.entry.firstSeen,
      firstDiscoveredAt:c.entry.firstDiscoveredAt,isNew:c.isNew,attemptKind:c.supplement?'supplement':'initial',
      provider:response.provider,bodyHash:c.prepared.hash,evidenceSource:c.input,paragraphs:c.prepared.packet.paragraphs.length,range:c.prepared.range});
    inputTokens += response.usage?.inputTokens || 0;
    outputTokens += response.usage?.outputTokens || 0;
    let modelOutput = response.modelOutput;
    if (!modelOutput && !response.error && response.finishReason==='STOP') {
      try { modelOutput=JSON.parse(response.rawContent); } catch {}
    }
    if (!modelOutput) {
      const reason = response.error?.type || (response.finishReason==='STOP' ? 'invalid_json' : response.finishReason) || 'empty_response';
      if (!c.supplement) update(c.id,c.entry,'retry',reason);
      results.push({candidateId:c.id,status:'failed',attemptKind:c.supplement?'supplement':'initial',provider:response.provider,
        reason,httpStatus:response.error?.status || null});
      if (!relay && [400,401,403,404,429].includes(response.error?.status)) providerStopped=true;
      continue;
    }
    const decision = modelFinal ? validateModelFinalDecision(c.article,c.prepared,modelOutput,response.compactOutput,profile,now,editorial)
      : validateFullDecision(c.article,c.prepared,modelOutput,profile);
    if (decision.state==='invalid_response') {
      if (!c.supplement) update(c.id,c.entry,'retry',decision.reason);
      results.push({candidateId:c.id,status:'failed',reason:decision.reason});
      continue;
    }
    const result = {candidateId:c.id,status:'completed',attemptKind:c.supplement?'supplement':'initial',provider:response.provider,modelId:response.actualModelId,modelOutput,decision:decision.reason || decision.state,verified:decision.verified,factChecks:decision.factChecks};
    const recordDisposition=(state,reason,details={})=>{
      result.disposition={state,reason,...details};
      update(c.id,c.entry,state,reason,{...details,...(decision.record?.admission==='eligible'?{eventEvidence:decision.record}:{})});
    };
    if (!relay || !c.supplement || decision.state==='eligible') results.push(result);
    if (decision.state!=='eligible') {
      if (allowSupplements && !c.supplement && (c.isNew || editorial) && supplements+supplementQueue.length<2
        && (editorial || ['focus','observation'].includes(modelOutput.recommendation)) && modelOutput.facts?.length
        && decision.record?.nextStep==='targeted_extraction') {
        const disputed=decision.factChecks?.findIndex(f=>f.reason===decision.reason);
        const compactOutput=editorial && disputed>=0 && response.compactOutput?.facts?.[disputed]
          ? {...response.compactOutput,facts:[response.compactOutput.facts[disputed]]} : response.compactOutput;
        supplementQueue.push({...c,supplement:{reason:decision.reason,output:modelOutput,compactOutput,provider:response.provider}});
      }
      if (c.supplement) continue; // Keep the first verified outcome if a supplement cannot repair it.
      if (decision.state==='needs_evidence') c.stats.evidence_insufficient++;
      recordDisposition(decision.state,decision.reason,{inputKind:c.input.kind,reviewedInputHash:c.prepared.hash,provider:response.provider,
        ...(decision.record?.evidenceIssue?{evidenceIssue:decision.record.evidenceIssue}:{})});
      continue;
    }
    if (c.supplement) c.stats.evidence_insufficient--;
    if (c.input.kind==='summary') { c.stats.sufficientSummary++; if (c.isNew) c.stats.newWithEvidence++; }
    c.stats.admitted++;
    if (c.isNew) c.stats.newAdmitted++;
    if (c.input.sourceId && c.input.sourceId!==c.article.sourceId) {
      const evidenceKey = JSON.stringify([c.input.sourceId,c.input.url,decision.proof.key]);
      if (!providedEvidence.has(evidenceKey)) {
        providedEvidence.add(evidenceKey);
        counter(c.input.sourceId).providedEventEvidence++;
      }
    }
    const publishable = c.input.eventEvidence ? {...c.article,summary:'',summaryZh:'',summaryEn:''} : c.article;
    const approved = approveArticle(publishable,decision,now);
    if (!approved) { recordDisposition('needs_evidence','no_publishable_summary'); continue; }
    if (editorial && approved.relevance==='低') {
      recordDisposition('qualified','awaiting_homepage_slot',{qualifiedCard:approved,provider:response.provider});
      output.set(c.id,{...approved,showByDefault:false});
      continue;
    }
    const deduped = compareNewAdmission(approved,[...pinned.values()],{items:[...comparisonQueue.values()]});
    if (deduped.state!=='approved') {
      const historical = historicalUrls.has(deduped.duplicateOf);
      if (deduped.state==='duplicate') {
        if (historical) { c.stats.duplicateHistorical++; if (c.isNew) c.stats.newHistoricalDuplicates++; }
        else c.stats.duplicateSameRun++;
      } else c.stats.duplicatePending++;
      recordDisposition(deduped.state,'matched_existing_event',{duplicateOf:deduped.duplicateOf});
      const original = output.get(c.id);
      if (original) output.set(c.id,{...original,v3Audit:{...original.v3Audit,homepageDuplicateOf:deduped.duplicateOf}});
      continue;
    }
    const displayLimit=!editorial && observationDisplayLimit(decision.record.tier,[...pinned.values()]);
    if (displayLimit) {
      c.stats.qualifiedNotShown++;
      recordDisposition('qualified_not_shown','observation_limit',{displayLimit});
      continue;
    }
    result.disposition={state:'approved',reason:decision.record.tier,eventKey:decision.record.eventKey,
      ...(roundKey?{homepageAdmissionRound:roundKey}:{})};
    admitCard(approved,c.entry,decision.record,response.provider,c.isNew);
  }
  const relayReport = relay?.snapshot();
  const actualUsage = relayReport ? Object.values(relayReport.providers).reduce((totals,p)=>({
    requests:totals.requests+p.calls,inputTokens:totals.inputTokens+p.inputTokens,outputTokens:totals.outputTokens+p.outputTokens
  }),{requests:0,inputTokens:0,outputTokens:0}) : {requests,inputTokens,outputTokens};
  const finalResults = relay ? [...new Map(results.filter(r=>r.attemptKind!=='supplement' || r.status==='completed')
    .map(r=>[r.candidateId,r])).values()] : results;
  const incompleteRound=!finalResults.some(r=>r.status==='completed')
    && diagnostics.some(d=>['budget','retry'].includes(d.state));
  const rank=label=>({高:3,中:2,低:1}[label] || 0);
  const lowPool=editorial?[...ledger].filter(([,entry])=>entry.state==='qualified' &&
    validFullApproval(entry.qualifiedCard || {}) && articleInWindow(entry,now))
    .sort(([,a],[,b])=>rank(b.qualifiedCard.importance)-rank(a.qualifiedCard.importance)
      || b.publishedAt.localeCompare(a.publishedAt) || a.qualifiedCard.id.localeCompare(b.qualifiedCard.id)):[];
  const highMedium=acceptedThisRound.length;
  let remaining=savedRound || incompleteRound?0:Math.max(0,3-highMedium);
  let overflow=0;
  const waitingCards=[];
  for (const [id,entry] of lowPool) {
    const {qualifiedCard:card,eventEvidence:record,...fields}=entry;
    const intake={...fields,article:card};
    const duplicate=compareNewAdmission(card,[...pinned.values(),...waitingCards],{items:[...comparisonQueue.values()]});
    const result=finalResults.find(row=>row.candidateId===id);
    if (duplicate.state!=='approved') {
      if (!savedRound && !incompleteRound) {
        update(id,intake,duplicate.state,'matched_existing_event',{duplicateOf:duplicate.duplicateOf});
        if (result) result.disposition={state:duplicate.state,reason:'matched_existing_event',duplicateOf:duplicate.duplicateOf};
      }
    } else if (remaining>0) {
      remaining--;
      admitCard(card,intake,record,entry.provider,entry.firstDiscoveredAt===capturedAt);
      if (result) result.disposition={state:'approved',reason:'observation',homepageAdmissionRound:roundKey};
    } else {
      overflow++;
      waitingCards.push(card);
      counter(card.sourceId).qualifiedNotShown++;
      output.set(id,{...card,showByDefault:false});
      if (result) result.displayReason='observation_round_limit';
    }
  }
  if (editorial && !savedRound && !incompleteRound) {
    rounds.set(roundKey,{completedAt:now.toISOString(),highMedium,admittedIds:acceptedThisRound});
  }
  const admitted=finalResults.filter(r=>r.decision==='eligible');
  const accepted=diagnostics.filter(d=>d.state==='approved');
  const totals=(rows,classify)=>({focus:rows.filter(r=>classify(r).tier==='focus').length,
    observation:rows.filter(r=>classify(r).tier==='observation').length,
    lowObservation:rows.filter(r=>classify(r).tier==='observation' && classify(r).relevance==='low').length});
  const fullIntake = Object.fromEntries([...ledger].filter(([,entry])=>articleInWindow(entry,now)));
  return {articles:[...output.values()],store:{...store,updatedAt:now.toISOString(),
      fullReviewVersion:modelFinal?MODEL_FINAL_REVIEW_VERSION:FULL_REVIEW_VERSION,fullIntake,
      ...(editorial?{homepageRounds:Object.fromEntries(rounds)}:{}),
      evidenceSearchHistory:Object.fromEntries(evidenceSearchHistory),
      firstDiscovery:Object.fromEntries([...firstDiscovery].filter(([,entry])=>Date.parse(entry.lastSeenAt)>=now.getTime()-60*86400000))},
    selected,results:finalResults,diagnostics,sourceStats,evidenceRecoveries,relay:relayReport,
    summary:{selected:selected.filter(x=>x.attemptKind==='initial').length,completed:finalResults.filter(x=>x.status==='completed').length,
      failed:finalResults.filter(x=>x.status==='failed').length,supplements,deferred:diagnostics.filter(x=>x.state==='budget').length,
      showRecommendations:results.filter(x=>['focus','observation'].includes(x.modelOutput?.recommendation)).length,
      hideRecommendations:results.filter(x=>x.modelOutput?.recommendation==='archive').length,
      providerStopped,approved:diagnostics.filter(x=>x.state==='approved').length,
      qualifiedNotShown:editorial?overflow:diagnostics.filter(x=>x.state==='qualified_not_shown').length,
      ...(editorial?{contentAdmission:totals(admitted,r=>r.factChecks.find(f=>f.state==='eligible' && f.tier===r.disposition?.reason)?.record
        || r.factChecks.find(f=>f.state==='eligible' && f.tier==='focus')?.record || r.factChecks.find(f=>f.state==='eligible')?.record || {}),
        newDisplay:totals(accepted,r=>r.eventEvidence || {}),observationOverflow:overflow,
        homepageRound:{id:roundKey,reused:Boolean(savedRound),...(rounds.get(roundKey) || {})}}:{}),
      pinned:pinned.size-diagnostics.filter(x=>x.state==='approved').length},
    usage:actualUsage};
}
