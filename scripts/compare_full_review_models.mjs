import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBusinessProfile } from '../experiments/news-filter-v3/business-profile.mjs';
import { candidateIdentity, articleInWindow, hardExcluded, makeFullPacket } from '../experiments/gemini-homepage-review/full-review.mjs';
import { createReviewRelay, reviewProviders } from '../experiments/gemini-homepage-review/review-relay.mjs';
import { openReviewQuota, reviewTimeBudget } from '../experiments/gemini-homepage-review/daily-quota.mjs';
import { runFullReview } from '../experiments/gemini-homepage-review/full-run.mjs';
import { canonicalUrl } from '../experiments/news-event-shadow/replay.mjs';

const [inputDir,outputDir,mode,auditPath] = process.argv.slice(2);
if (!inputDir || !outputDir) throw new Error('Expected input and output directories');
const adaptive = mode==='relay' || mode==='--prepare-relay';
const preview = mode==='prepare_batch' || mode==='--prepare-batch';
const batchComparison = mode==='batch_compare' || preview;
const comparisonSize = 13;
const read = file=>fs.readFile(file,'utf8');
const json = file=>read(file).then(JSON.parse);
const optionalJson = file=>json(file).catch(error=>{
  if (error.code==='ENOENT') return null;
  throw error;
});
const input = file=>path.join(inputDir,file);
const articles = source=>JSON.parse(source.split('const radarGeneratedArticles = ')[1].trim().replace(/;\s*$/u,''));
const [report,queue,ledger,published,previous,profile,configs,prompt] = await Promise.all([
  json(input('gemini-homepage-review/run-result.json')),json(input('news-filter-v3/deferred-queue.json')),
  json(input('ledger.json')),read(input('published.js')).then(articles),read(input('previous.js')).then(articles),
  loadBusinessProfile(new URL('../config/luxshare-business-profile.json',import.meta.url)),
  json(new URL('../experiments/cloud-homepage-review-ab/providers.json',import.meta.url)),
  read(new URL('../experiments/gemini-homepage-review/compact-review-prompt.txt',import.meta.url))
]);
const capture = new Date(report.sourceGeneration.generatedAt);
if (Number.isNaN(capture.getTime())) throw new Error('Missing valid source capture time');
const publishedText = await read(input('published.js'));
const metadata = JSON.parse(publishedText.split('const radarGenerationMetadata = ')[1]
  .split(';\nconst radarGeneratedArticles = ')[0]);
const checkpoint=report.manifestStatus==='checkpoint';
if (checkpoint ? ledger.updatedAt!==report.reviewedAt || publishedText!==await read(input('previous.js'))
  : metadata.generatedAt!==report.sourceGeneration.generatedAt || metadata.homepageReviewedAt!==report.reviewedAt) {
  throw new Error('Publication SHA does not match the supplied Actions artifact');
}
const ids = new Map(queue.items.map(q=>[q.candidateId,q]));
const oldIds = new Set(previous.map(candidateIdentity));
const [priorSample,priorComparison]=await Promise.all([
  optionalJson(input('previous-shadow/sample.json')),optionalJson(input('previous-shadow/batch-comparison.json'))
]);
if (process.env.NEWS_SHADOW_EXCLUDE_RUN && !priorSample?.articles?.length) {
  await fs.mkdir(outputDir,{recursive:true});
  await fs.writeFile(path.join(outputDir,'selection-status.json'),'{"status":"previous_sample_missing"}\n');
  throw new Error('Requested exclusion artifact does not contain an article sample');
}
const previouslyTested=[...(priorSample?.articles || []),...[priorComparison?.thirteenth?.article].filter(Boolean)];
if (batchComparison) {
  const history=await fs.readdir(input('shadow-history')).catch(error=>{
    if (error.code==='ENOENT') return [];
    throw error;
  });
  for (const run of history) {
    const file=name=>input(path.join('shadow-history',run,name));
    const [manifest,comparison]=await Promise.all([optionalJson(file('sample.json')),optionalJson(file('batch-comparison.json'))]);
    if (!manifest?.articles || await optionalJson(file('configuration.json'))) continue;
    const files=await fs.readdir(path.dirname(file('sample.json')));
    // Preview-only manifests may be used again for the scored run.
    if (files.includes('sample-review.md') && !comparison && !files.includes('model-run-started.json')) continue;
    previouslyTested.push(...manifest.articles);
    if (comparison?.thirteenth?.article) previouslyTested.push(comparison.thirteenth.article);
  }
}
const excludedIds=new Set(previouslyTested.map(a=>a.id));
const excludedUrls=new Set(previouslyTested.map(a=>canonicalUrl(a.url)).filter(Boolean));
const capturedArticles=checkpoint?Object.values(ledger.fullIntake).map(entry=>entry.article).filter(Boolean):published;
const eligible = capturedArticles.flatMap(article=>{
  const id=candidateIdentity(article), item=ids.get(id), state=ledger.fullIntake?.[id];
  const snapshot=item?.articleSnapshot;
  if (oldIds.has(id) || excludedIds.has(id) || excludedUrls.has(canonicalUrl(article.sourceUrl))
    || !articleInWindow(article,capture) || hardExcluded(article)
    || state?.firstDiscoveredAt!==capture.toISOString() || !snapshot?.bodyEvidence?.length
    || snapshot.sourceUrl!==article.sourceUrl) return [];
  const evidenceSource=snapshot.reviewEvidenceSource;
  const packet=makeFullPacket(article,snapshot.bodyEvidence,profile,new Set([article.sourceId]),evidenceSource);
  return packet.packet?[{id,article,body:{paragraphs:snapshot.bodyEvidence,evidenceSource},hash:packet.hash,prepared:packet}]:[];
}).sort((a,b)=>b.article.publishedAt.localeCompare(a.article.publishedAt) || a.id.localeCompare(b.id));
const sample=[];
function rotate(rows,until) {
  const perSource=new Map();
  for (const row of rows) {
    const key=row.article.sourceId;
    const group=perSource.get(key) || [];
    group.push(row);
    perSource.set(key,group);
  }
  while (sample.length<until && [...perSource.values()].some(group=>group.length)) {
    for (const group of perSource.values()) if (group.length && sample.length<until) sample.push(group.shift());
  }
}
const scoped = eligible.filter(r=>ledger.fullIntake[r.id].reason!=='outside_business_scope');
const rank = row=>({accepted:0,management_priority:1,business_relevance:2,event_extraction:3,industry:4})[row.article.v3Audit?.decisionGate] ?? 5;
scoped.sort((a,b)=>rank(a)-rank(b));
const inputSize=row=>row.prepared.packet.paragraphs.reduce((size,p)=>size+p.text.length,0);
const language=row=>row.article.originalLanguage || (/\p{Script=Han}/u.test(row.article.title)?'zh':'en');
const numeric=row=>row.prepared.packet.paragraphs.some(p=>/\d[\d,.]*(?:\s*(?:%|％|亿元|億|万|萬|million\b|billion\b|yuan\b|dollars?\b))/iu.test(p.text));
if (batchComparison) {
  const add = row=>{ if (row && !sample.includes(row)) sample.push(row); };
  const bySize=[...scoped].sort((a,b)=>inputSize(a)-inputSize(b));
  for (const lang of ['zh','en']) {
    const rows=bySize.filter(a=>language(a)===lang);
    add(rows[0]);
    add(rows.at(-1));
  }
  // Include candidates the program considered most relevant so a human can check potential misses.
  rotate(scoped.filter(r=>rank(r)<=1 && !sample.includes(r)),Math.min(sample.length+3,7));
  const withNumbers=scoped.filter(numeric);
  const first=withNumbers.find(a=>withNumbers.some(b=>a!==b && a.article.sourceId!==b.article.sourceId
    && a.prepared.packet.products.some(p=>b.prepared.packet.products.some(q=>q.id===p.id))));
  add(first);
  if (first) add(withNumbers.find(b=>first!==b && first.article.sourceId!==b.article.sourceId
    && first.prepared.packet.products.some(p=>b.prepared.packet.products.some(q=>q.id===p.id))));
  rotate(withNumbers.filter(r=>!sample.includes(r)),8);
  rotate(scoped.filter(r=>!sample.includes(r)),comparisonSize);
} else if (adaptive) sample.push(...scoped);
else {
  rotate(scoped,9);
  rotate(eligible.filter(r=>ledger.fullIntake[r.id].reason==='outside_business_scope'),12);
  rotate(eligible.filter(r=>!sample.includes(r)),12);
}
await fs.mkdir(outputDir,{recursive:true});
const save=(file,data)=>fs.writeFile(path.join(outputDir,file),JSON.stringify(data,null,2)+'\n');
const required=adaptive?1:batchComparison?comparisonSize:12;
if (sample.length<required) {
  await save('selection-status.json',{status:'insufficient_sample',eligible:eligible.length,
    eligibleInScope:scoped.length,selected:sample.length,required,excludedPreviousArticles:excludedIds.size});
  throw new Error(`Insufficient first-discovered articles with original text: ${sample.length}`);
}
const describe = row=>({id:row.id,sourceId:row.article.sourceId,title:row.article.title,url:row.article.sourceUrl,
  publishedAt:row.article.publishedAt,bodyHash:row.hash,language:language(row),bodyChars:inputSize(row),containsQuantity:numeric(row),
  programGate:row.article.v3Audit?.decisionGate || ''});
const manifest=sample.map(describe);
await save('sample.json',{capture:capture.toISOString(),excludedPreviousArticles:excludedIds.size,selection:batchComparison?`${comparisonSize} varied first-discovered articles with original text`:
  adaptive?'All first-discovered articles with full text in review scope':
  '12 first-discovered articles with full text, stratified by existing program scope and source',articles:manifest});
await save('manual-reference.json',Object.fromEntries(manifest.map(a=>[a.id,null])));
if (batchComparison) {
  const rows=manifest.map(a=>`| ${a.id} | [${a.title.replaceAll('|','\\|')}](${a.url}) | ${a.programGate || '—'} |`);
  await fs.writeFile(path.join(outputDir,'sample-review.md'),[
    '# Review sample before calling models','',
    'Mark each article focus, observation, archive, or needs_evidence using the current homepage rules. The program gate is a sampling aid.',
    '','','| Article ID | Source article | Program gate |','|---|---|---|',...rows,''
  ].join('\n'));
}
if (mode==='--prepare-only' || mode==='--prepare-relay' || preview) {
  console.log(`Frozen ${sample.length} real articles; no model calls requested.`);
  process.exit(0);
}
const human=auditPath?await json(auditPath):{};
for (const [id,tier] of Object.entries(human)) {
  if (!sample.some(a=>a.id===id) || ![null,'focus','observation','archive','needs_evidence'].includes(tier)) throw new Error('Invalid manual reference');
}
if (batchComparison) {
  const tiers=Object.values(human);
  if (!tiers.some(tier=>['focus','observation'].includes(tier)) || !tiers.includes('archive')
    || !(tiers.includes('needs_evidence') || (tiers.includes('focus') && tiers.includes('observation')))) {
    await save('reference-status.json',{status:'need_positive_negative_and_boundary_reference'});
    throw new Error('Before calling models, enter reference judgments for a homepage article, an archive article and a boundary article.');
  }
}
const configured=reviewProviders(process.env,configs,{shadow:true});
const both=batchComparison?configured.filter(p=>p.name===(process.env.NEWS_SHADOW_BATCH_PROVIDER || 'gemini')):configured;
if (!both.length) throw new Error('Unknown batch comparison provider');
const unavailable=both.filter(p=>!p.apiKey || p.unavailableReason);
if (unavailable.length) {
  await save('configuration.json',{status:'providers_unconfigured',providers:unavailable.map(p=>({
    provider:p.name,reason:p.unavailableReason || 'missing_api_key'
  }))});
  throw new Error('Both shadow providers need confirmed Free plans, quota settings and API secrets.');
}
const quota=openReviewQuota();
const timeBudgetMs=reviewTimeBudget(process.env);
const frozen = Object.fromEntries(sample.map(a=>[a.id,a.body]));
const relatedSources=new Set(sample.map(a=>a.article.sourceId));
const run = relay=>runFullReview({fresh:sample.map(a=>a.article),previous,store:{fullIntake:{}},queue,
  bodies:frozen,discovery:sample.map(a=>({candidateId:a.id,sourceId:a.article.sourceId,url:a.article.sourceUrl,publishedAt:a.article.publishedAt})),
  profile,relatedSources,now:capture,limit:adaptive?Infinity:required,relay,allowSupplements:adaptive,
  ...(batchComparison?{reviewOrder:sample.map(a=>a.id)}:{})});
const verifyFrozen = outcome=>{
  for (const request of outcome.selected) {
    if (sample.find(a=>a.id===request.candidateId)?.hash!==request.bodyHash) throw new Error('Provider input changed after freezing');
  }
};
const cell = value=>String(value ?? '').replaceAll('|','\\|').replace(/[\r\n]+/gu,' ');
const quality = (row,reference)=>{
  if (!reference || row.result?.status!=='completed') return null;
  const actual=row.decision?.state==='approved'?row.decision.reason:'not_published';
  const expected=['focus','observation'].includes(reference)?reference:'not_published';
  return actual===expected?'correct':expected==='not_published'?'false_positive':actual==='not_published'?'false_negative':'wrong_tier';
};
const state = row=>`${row.result?.modelOutput?.recommendation || 'unavailable'} / ${row.decision?.reason || '—'}`;
const reviewRows = outcome=>{
  const resultMap = new Map(outcome.results.map(entry=>[entry.candidateId,entry]));
  const decisions = new Map(outcome.diagnostics.map(entry=>[entry.candidateId,entry]));
  return manifest.map(({id})=>({id,result:resultMap.get(id) || null,decision:decisions.get(id) || null}));
};
if (batchComparison) {
  const [provider]=both;
  const settings={providers:[provider],prompt,quota,timeBudgetMs,batching:true,batchJsonOnly:true,knownBusinessIds:profile.productsById};
  const caps={single:1,batch:2};
  await save('model-run-started.json',{mode,articles:sample.length,provider:provider.name});
  const single=await run(createReviewRelay({...settings,batchSize:caps.single}));
  const relay=createReviewRelay({...settings,batchSize:caps.batch});
  const batch=await run(relay);
  for (const outcome of [single,batch]) verifyFrozen(outcome);
  const transport=provider.name==='gemini'?'json_with_local_validation':'provider_schema';
  if ([...single.relay.attempts,...batch.relay.attempts].some(a=>a.transport!==transport)) {
    throw new Error('Controlled comparison used more than one transport');
  }
  const diagnostics=row=>{
    const output=row.result?.modelOutput;
    if (!output) return null;
    const facts=output.facts;
    return {factCount:facts.length,
      recommendedWithoutFacts:['focus','observation'].includes(output.recommendation) && !facts.length,
      businessIdsInObject:facts.flatMap(({object},index)=>{
        const id=object.normalize('NFKC').trim().toLowerCase();
        return profile.productsById.has(id)?[{index,id}]:[];
      })};
  };
  const grouped=reviewRows(batch);
  const paired=reviewRows(single).map((row,index)=>{
    const original=manifest[index];
    const byBatch=grouped[index];
    const comparable=row.result?.status==='completed' && byBatch.result?.status==='completed';
    return {...original,single:{...row,checks:diagnostics(row),quality:quality(row,human[row.id])},
      batch:{...byBatch,checks:diagnostics(byBatch),quality:quality(byBatch,human[row.id])},
      reference:human[row.id] || null,comparable,
      dispositionDiffers:comparable?(row.decision?.state!==byBatch.decision?.state ||
        (row.decision?.state==='approved' && row.decision.reason!==byBatch.decision?.reason)):null};
  });
  const pairedCompleted=paired.filter(a=>a.comparable).length;
  const needsAudit=paired.filter(a=>a.dispositionDiffers);
  const objectIdIssues=outcome=>new Set(outcome.relay.attempts.flatMap(a=>Object.entries(a.invalidIds || {})
    .filter(([,reason])=>reason==='business_id_in_object').map(([id])=>id)));
  const [singleObjectIssues,batchObjectIssues]=[objectIdIssues(single),objectIdIssues(batch)];
  const flagged=paired.filter(a=>singleObjectIssues.has(a.id) || batchObjectIssues.has(a.id)
    || [a.single,a.batch].some(r=>r.checks?.recommendedWithoutFacts));
  const agreements=paired.filter(a=>a.comparable && !a.dispositionDiffers && !flagged.includes(a));
  const audit=[...new Set([...needsAudit,...flagged,...agreements.slice(0,1),...agreements.slice(-2)])].map(a=>({
    ...a,originalInput:sample.find(row=>row.id===a.id).prepared.packet.paragraphs,
    manual:{expectedTier:a.reference,singleFactErrors:null,batchFactErrors:null,notes:''}
  }));
  const capacityCheck=paired[12];
  const thirteenth={article:manifest[12],status:capacityCheck.batch.result?.status || 'deferred',
    singleStatus:capacityCheck.single.result?.status || 'deferred',decision:capacityCheck.batch.decision};
  const stats=(outcome,arm)=>{
    const usage=outcome.relay.providers[provider.name];
    const checks=paired.filter(a=>a.comparable).map(a=>a[arm].checks);
    const firstCompletions=new Set(outcome.relay.attempts.filter(a=>a.kind==='initial').flatMap(a=>a.completedIds || []));
    const completedOnRetry=new Set(outcome.relay.attempts.filter(a=>a.kind!=='initial')
      .flatMap(a=>a.completedIds || []).filter(id=>!firstCompletions.has(id)));
    return {calls:usage.calls,completed:outcome.summary.completed,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,
      firstCompletions:firstCompletions.size,completedOnRetry:completedOnRetry.size,
      maxArticlesPerRequest:caps[arm],requestSizes:outcome.relay.attempts.map(a=>a.candidateIds.length),
      pairedFacts:checks.reduce((n,c)=>n+c.factCount,0),
      pairedRecommendedWithoutFacts:checks.filter(c=>c.recommendedWithoutFacts).length,
      articlesWithBusinessIdsInObject:[...(arm==='single'?singleObjectIssues:batchObjectIssues)],
      replyIssues:outcome.relay.attempts.flatMap(a=>a.replyIssue?[{
        kind:a.kind,reason:a.replyIssue,articles:a.candidateIds.length,unknownIds:a.unknownIds,shape:a.replyShape
      }]:[]),
      crossArticleCitations:outcome.relay.attempts.flatMap(a=>Object.entries(a.invalidIds || {})
        .filter(([,reason])=>reason==='cross_article_citation').map(([id])=>id)),
      humanScores:Object.fromEntries(['correct','false_positive','false_negative','wrong_tier'].map(label=>[
        label,paired.filter(a=>a[arm].quality===label).length
      ])),
      visibleOutputTokens:usage.usageBreakdownCalls===usage.calls && usage.calls?usage.visibleOutputTokens:null,
      thinkingTokens:usage.usageBreakdownCalls===usage.calls && usage.calls?usage.thinkingTokens:null,
      elapsedMs:outcome.relay.elapsedMs,stopReason:usage.stopReason || null,attempts:outcome.relay.attempts,
      configuredTpm:usage.configuredInputTokensPerMinute,smallestEstimatedRequestTokens:usage.smallestEstimatedRequestTokens ?? null,
      requestIssues:outcome.relay.attempts.filter(a=>a.requestIssue).map(a=>({
        status:a.httpStatus,reason:a.requestIssue,articles:a.candidateIds.length,
        estimatedInputTokens:a.estimatedInputTokens,maxOutputTokens:a.maxOutputTokens
      })),
      repairedRequests:outcome.relay.attempts.filter(a=>['batch_repair','truncation_retry','service_retry'].includes(a.kind)).length,
      serviceRetries:outcome.relay.attempts.filter(a=>a.kind==='service_retry').length,
      initialMissingResults:outcome.relay.attempts.filter(a=>a.kind==='initial').reduce((n,a)=>n+(a.missingIds?.length || 0),0),
      initialInvalidResults:outcome.relay.attempts.filter(a=>a.kind==='initial').reduce((n,a)=>n+Object.keys(a.invalidIds || {}).length,0),
      incomplete:outcome.results.filter(r=>r.status==='failed').map(r=>({id:r.candidateId,reason:r.reason})),
      deferred:outcome.diagnostics.filter(r=>r.state==='budget').map(r=>({id:r.candidateId,reason:r.reason}))};
  };
  const [singleStats,batchStats]=[stats(single,'single'),stats(batch,'batch')];
  const humanLabels={reviewed:paired.filter(a=>a.reference).length,
    expectedHomepage:paired.filter(a=>['focus','observation'].includes(a.reference)).length};
  const sharedErrors=paired.filter(a=>a.single.quality && a.single.quality===a.batch.quality && a.batch.quality!=='correct')
    .map(a=>({id:a.id,type:a.batch.quality,title:a.title}));
  const batchOnlyErrors=paired.filter(a=>a.single.quality==='correct' && a.batch.quality && a.batch.quality!=='correct')
    .map(a=>({id:a.id,type:a.batch.quality,title:a.title}));
  const deltas=Object.fromEntries(['calls','inputTokens','outputTokens','visibleOutputTokens','thinkingTokens','elapsedMs']
    .map(key=>[key,Number.isFinite(batchStats[key]) && Number.isFinite(singleStats[key])?batchStats[key]-singleStats[key]:null]));
  const status=pairedCompleted===sample.length?'complete':pairedCompleted?'partial':
    !singleStats.calls && !batchStats.calls?'blocked_before_request':'no_paired_results';
  await save('batch-comparison.json',{status,pairedCompleted,model:provider.config.modelId,transport,humanLabels,
    single:singleStats,batch:batchStats,thirteenth,deltas,sharedErrors,batchOnlyErrors,paired});
  await save('batch-manual-review.json',audit);
  const metrics=[['1 per request',singleStats],['Up to 2 per request',batchStats]].map(([name,s])=>{
    return `| ${name} | ${s.calls} | ${s.completed}/${sample.length} | ${s.inputTokens} | ${s.visibleOutputTokens ?? '—'} | ${s.thinkingTokens ?? '—'} | ${s.outputTokens} | ${(s.elapsedMs/1000).toFixed(1)} s | ${s.incomplete.length+s.deferred.length} |`;
  });
  await fs.writeFile(path.join(outputDir,'batch-comparison.md'),[
    '# Single vs batched news review','',
    `Status: ${status}. Paired completions: ${pairedCompleted}/${sample.length}.`,
    `Model: ${provider.config.modelId}. JSON transport: ${transport}. Both modes used identical frozen articles, prompts and validation.`,'',
    '| Mode | Requests | Complete | Input tokens | Visible output | Thinking | Total output | Elapsed | Incomplete |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',...metrics,'',
    '| Machine checks | 1 per request | Up to 2 per request |','|---|---:|---:|',
    `| Extracted facts | ${singleStats.pairedFacts} | ${batchStats.pairedFacts} |`,
    `| Recommendations with no facts | ${singleStats.pairedRecommendedWithoutFacts} | ${batchStats.pairedRecommendedWithoutFacts} |`,
    `| Articles rejected for a business ID in the object field (including repaired attempts) | ${singleStats.articlesWithBusinessIdsInObject.length} | ${batchStats.articlesWithBusinessIdsInObject.length} |`,'',
    `Actual articles per request: 1-arm [${singleStats.requestSizes.join(', ')}], 2-arm [${batchStats.requestSizes.join(', ')}].`,
    `Human reference: ${humanLabels.reviewed}/${sample.length} reviewed, ${humanLabels.expectedHomepage} expected on the homepage.`,
    ...[singleStats,batchStats].flatMap((s,i)=>s.replyIssues.map(issue=>`${i?'Batch':'Single'} ${issue.kind}: ${issue.reason} (${issue.articles} requested, ${issue.unknownIds} unmatched results).`)),
    `Batch: ${batchStats.firstCompletions} completed on first reply, ${batchStats.completedOnRetry} completed on repair, ${batchStats.repairedRequests} repair requests.`,
    `Temporary service retries: ${singleStats.serviceRetries} single, ${batchStats.serviceRetries} batch.`,
    `Human-scored batch-only errors: ${batchOnlyErrors.length}; shared errors: ${sharedErrors.length}. Cross-article citations blocked in batch: ${batchStats.crossArticleCitations.length}.`,
    ...[singleStats,batchStats].flatMap((s,i)=>{
      const mode=i?'Batch':'Single';
      return [`${mode} configured TPM: ${s.configuredTpm ?? '—'}. Smallest estimated request seen: ${s.smallestEstimatedRequestTokens ?? '—'}.`,
        ...s.requestIssues.map(issue=>`${mode} HTTP ${issue.status}: ${issue.reason} (${issue.articles} articles, ${issue.estimatedInputTokens} estimated input, ${issue.maxOutputTokens} output cap).`)];
    }),
    `13th article capacity check: ${thirteenth.status}. Disposition differences: ${needsAudit.length}. Fact correctness requires manual review.`,'',
    '| Article | Single decision | Batch decision | Manual review |','|---|---|---|---|',
    ...paired.map(a=>`| ${cell(a.title)} | ${state(a.single)} | ${state(a.batch)} | ${audit.some(r=>r.id===a.id)?'yes':'—'} |`),''
  ].join('\n'));
  process.exit(pairedCompleted?0:1);
}
if (adaptive) {
  const relay=createReviewRelay({providers:both,prompt,quota,timeBudgetMs,batching:true,knownBusinessIds:profile.productsById});
  const outcome=await run(relay);
  verifyFrozen(outcome);
  const decisions=new Map(outcome.diagnostics.map(row=>[row.candidateId,row]));
  const results=new Map(outcome.results.map(row=>[row.candidateId,row]));
  const articles=manifest.map(a=>{
    const result=results.get(a.id) || null;
    const decision=decisions.get(a.id) || null;
    const attempts=outcome.relay.attempts.filter(row=>row.candidateIds.includes(a.id));
    const reference=human[a.id] || null;
    return {...a,result,decision,attempts,reference,quality:quality({result,decision},reference)};
  });
  const handoff=articles.filter(a=>a.attempts.some(x=>x.provider==='groq'));
  const processedByBoth=articles.filter(a=>new Set(a.attempts.filter(x=>x.completedIds?.includes(a.id)).map(x=>x.provider)).size>1).map(a=>a.id);
  const completedBy = provider=>articles.filter(a=>a.result?.provider===provider && a.result.status==='completed').length;
  const [geminiCompleted,groqCompleted]=['gemini','groq'].map(completedBy);
  const audit=handoff.map(a=>{
    const prepared=sample.find(s=>s.id===a.id).prepared;
    return {...a,originalInput:prepared.packet.paragraphs,inputRange:prepared.range,manual:{expectedTier:a.reference,keyFactsCorrect:null,notes:''}};
  });
  const finalPending=articles.filter(a=>a.result?.status!=='completed').map(a=>a.id);
  const stopReasons=[...new Set([...outcome.relay.events.map(event=>event.reason),
    ...articles.filter(a=>a.decision?.state==='budget' || a.decision?.state==='retry').map(a=>a.decision.reason)])];
  const status=finalPending.length?'partial':'complete';
  await save('relay.json',{status,eligible:sample.length,geminiCompleted,groqCompleted,processedByBoth,finalPending,stopReasons,
    telemetry:outcome.relay,articles});
  await save('groq-manual-review.json',audit);
  await save('manual-reference.json',Object.fromEntries(handoff.map(a=>[a.id,a.reference])));
  await fs.writeFile(path.join(outputDir,'relay.md'),[
    '# Gemini → Groq shadow handoff','',
    `Result: ${status}. Eligible: ${sample.length}. Gemini completed ${geminiCompleted}, Groq completed ${groqCompleted}. Homepage data was not written.`,
    `Elapsed: ${(outcome.relay.elapsedMs/1000).toFixed(1)} s. Stop reasons: ${stopReasons.join(', ') || 'queue_drained'}.`,
    ...Object.entries(outcome.relay.providers).map(([name,u])=>`- ${name}: ${u.calls} calls, ${u.inputTokens}/${u.outputTokens} input/output tokens.`),
    `Articles receiving successful responses from both providers: ${processedByBoth.length}. Incomplete articles: ${finalPending.length}.`,
    '','| Groq article | Model recommendation | Program result | Evidence / manual check |','|---|---|---|---|',
    ...audit.map(a=>`| [${cell(a.title)}](${a.url}) | ${a.result?.modelOutput?.recommendation || '—'} | ${a.decision?.reason || '—'} | ${cell(a.result?.modelOutput?.facts.flatMap(f=>f.citations.map(c=>`${c.paragraph_id} ${c.quote}`)).join(' / ') || 'Review the frozen input in groq-manual-review.json')} |`),
    '','Manual review fields are blank until independently checked. Review all Groq articles, including rejected ones.',''
  ].join('\n'));
  console.log(`Shadow relay ${status}: Gemini ${geminiCompleted}, Groq ${groqCompleted}, eligible ${sample.length}`);
  process.exit(0);
}
const reviews = [];
for (const provider of both) {
  const relay=createReviewRelay({providers:[provider],prompt,quota,timeBudgetMs});
  const outcome=await run(relay);
  verifyFrozen(outcome);
  const resultMap = new Map(outcome.results.map(entry=>[entry.candidateId,entry]));
  const decisions = new Map(outcome.diagnostics.map(entry=>[entry.candidateId,entry]));
  reviews.push({name:provider.name,telemetry:outcome.relay,rows:manifest.map(({id})=>({
    id,result:resultMap.get(id) || null,decision:decisions.get(id) || null
  }))});
}
const differences=manifest.map((a,i)=>{
  const [gemini,groq]=reviews.map(p=>p.rows[i]);
  const reference=human[a.id] || null;
  const key=row=>[row.result?.modelOutput?.recommendation,row.result?.verified?.kind,row.result?.verified?.object,
    row.result?.verified?.phase,row.result?.verified?.businessId,row.decision?.state,row.decision?.reason];
  return {...a,reference,difference:JSON.stringify(key(gemini))!==JSON.stringify(key(groq)),
    gemini:{...gemini,quality:quality(gemini,reference)},groq:{...groq,quality:quality(groq,reference)}};
});
const qualityCounts=Object.fromEntries(both.map(({name})=>[name,Object.fromEntries(
  ['correct','false_positive','false_negative','wrong_tier'].map(label=>[label,differences.filter(a=>a[name].quality===label).length])
)]));
const compared=differences.filter(a=>a.gemini.result?.status==='completed' && a.groq.result?.status==='completed').length;
await save('comparison.json',{status:compared===12?'complete':'partial',compared,
  differences:differences.filter(a=>a.difference).length,adjudicated:differences.filter(a=>a.reference).length,
  providers:reviews.map(p=>({name:p.name,...p.telemetry})),qualityCounts,articles:differences});
const rows=differences.map(a=>`| ${a.title.replaceAll('|','\\|').replaceAll('\n',' ')} | ${state(a.gemini)} | ${state(a.groq)} | ${a.reference || '—'} | ${a.difference ? 'yes' : '—'} |`);
await fs.writeFile(path.join(outputDir,'comparison.md'),[
  '# Homepage review shadow comparison','','The same 12 source bodies and admission rules were used. Production data was not written.',
  `Paired completions: ${compared}/12. Blank manual references leave false positives and false negatives unadjudicated.`,'',
  ...reviews.map(p=>{const u=p.telemetry.providers[p.name];return `- ${p.name} · ${u.completed}/12 complete · ${u.calls} calls · ${u.inputTokens}/${u.outputTokens} tokens · ${(p.telemetry.elapsedMs/1000).toFixed(1)} s · ${u.stopReason || 'budget available'}`;}),
  '','| Article | Gemini | Groq | Manual reference | Difference |','|---|---|---|---|---|',...rows,''
].join('\n'));
