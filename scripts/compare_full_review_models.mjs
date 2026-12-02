import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBusinessProfile } from '../experiments/news-filter-v3/business-profile.mjs';
import { candidateIdentity, articleInWindow, hardExcluded, makeFullPacket } from '../experiments/gemini-homepage-review/full-review.mjs';
import { createReviewRelay, reviewProviders } from '../experiments/gemini-homepage-review/review-relay.mjs';
import { openReviewQuota, reviewTimeBudget } from '../experiments/gemini-homepage-review/daily-quota.mjs';
import { runFullReview } from '../experiments/gemini-homepage-review/full-run.mjs';

const [inputDir,outputDir,mode,auditPath] = process.argv.slice(2);
if (!inputDir || !outputDir) throw new Error('Expected input and output directories');
const adaptive = mode==='relay' || mode==='--prepare-relay';
const read = file=>fs.readFile(file,'utf8');
const json = file=>read(file).then(JSON.parse);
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
if (metadata.generatedAt!==report.sourceGeneration.generatedAt || metadata.homepageReviewedAt!==report.reviewedAt) {
  throw new Error('Publication SHA does not match the supplied Actions artifact');
}
const ids = new Map(queue.items.map(q=>[q.candidateId,q]));
const oldIds = new Set(previous.map(candidateIdentity));
const eligible = published.flatMap(article=>{
  const id=candidateIdentity(article), item=ids.get(id), state=ledger.fullIntake?.[id];
  const snapshot=item?.articleSnapshot;
  if (oldIds.has(id) || !articleInWindow(article,capture) || hardExcluded(article)
    || state?.firstDiscoveredAt!==capture.toISOString() || !snapshot?.bodyEvidence?.length
    || snapshot.sourceUrl!==article.sourceUrl) return [];
  const packet=makeFullPacket(article,snapshot.bodyEvidence,profile,new Set([article.sourceId]));
  return packet.packet?[{id,article,body:snapshot.bodyEvidence,hash:packet.hash,prepared:packet}]:[];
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
if (adaptive) sample.push(...scoped);
else {
  rotate(scoped,9);
  rotate(eligible.filter(r=>ledger.fullIntake[r.id].reason==='outside_business_scope'),12);
  rotate(eligible.filter(r=>!sample.includes(r)),12);
}
if (!sample.length || (!adaptive && sample.length!==12)) throw new Error(`Insufficient first-discovered articles with original text: ${sample.length}`);
await fs.mkdir(outputDir,{recursive:true});
const save=(file,data)=>fs.writeFile(path.join(outputDir,file),JSON.stringify(data,null,2)+'\n');
const manifest=sample.map(({id,article,hash})=>({id,sourceId:article.sourceId,title:article.title,url:article.sourceUrl,
  publishedAt:article.publishedAt,bodyHash:hash}));
await save('sample.json',{capture:capture.toISOString(),selection:adaptive?'All first-discovered articles with full text in review scope':
  '12 first-discovered articles with full text, stratified by existing program scope and source',articles:manifest});
await save('manual-reference.json',Object.fromEntries(manifest.map(a=>[a.id,null])));
if (mode==='--prepare-only' || mode==='--prepare-relay') {
  console.log(`Frozen ${sample.length} real articles; no model calls requested.`);
  process.exit(0);
}
const both=reviewProviders(process.env,configs,{shadow:true});
const unavailable=both.filter(p=>!p.apiKey || p.unavailableReason);
if (unavailable.length) {
  await save('configuration.json',{status:'providers_unconfigured',providers:unavailable.map(p=>({
    provider:p.name,reason:p.unavailableReason || 'missing_api_key'
  }))});
  throw new Error('Both shadow providers need confirmed Free plans, quota settings and API secrets.');
}
const quota=openReviewQuota();
const timeBudgetMs=reviewTimeBudget(process.env);
const human=auditPath?await json(auditPath):{};
for (const [id,tier] of Object.entries(human)) {
  if (!sample.some(a=>a.id===id) || ![null,'focus','observation','archive','needs_evidence'].includes(tier)) throw new Error('Invalid manual reference');
}
const frozen = Object.fromEntries(sample.map(a=>[a.id,a.body]));
const relatedSources=new Set(sample.map(a=>a.article.sourceId));
const run = relay=>runFullReview({fresh:sample.map(a=>a.article),previous,store:{fullIntake:{}},queue,
  bodies:frozen,discovery:sample.map(a=>({candidateId:a.id,sourceId:a.article.sourceId,url:a.article.sourceUrl,publishedAt:a.article.publishedAt})),
  profile,relatedSources,now:capture,limit:adaptive?Infinity:12,relay,allowSupplements:adaptive});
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
if (adaptive) {
  const relay=createReviewRelay({providers:both,prompt,quota,timeBudgetMs});
  const outcome=await run(relay);
  verifyFrozen(outcome);
  const decisions=new Map(outcome.diagnostics.map(row=>[row.candidateId,row]));
  const results=new Map(outcome.results.map(row=>[row.candidateId,row]));
  const articles=manifest.map(a=>{
    const result=results.get(a.id) || null;
    const decision=decisions.get(a.id) || null;
    const attempts=outcome.relay.attempts.filter(row=>row.candidateId===a.id);
    const reference=human[a.id] || null;
    return {...a,result,decision,attempts,reference,quality:quality({result,decision},reference)};
  });
  const handoff=articles.filter(a=>a.attempts.some(x=>x.provider==='groq'));
  const processedByBoth=articles.filter(a=>new Set(a.attempts.filter(x=>x.completed).map(x=>x.provider)).size>1).map(a=>a.id);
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
const state = row=>`${row.result?.modelOutput?.recommendation || 'unavailable'} / ${row.decision?.reason || '—'}`;
const rows=differences.map(a=>`| ${a.title.replaceAll('|','\\|').replaceAll('\n',' ')} | ${state(a.gemini)} | ${state(a.groq)} | ${a.reference || '—'} | ${a.difference ? 'yes' : '—'} |`);
await fs.writeFile(path.join(outputDir,'comparison.md'),[
  '# Homepage review shadow comparison','','The same 12 source bodies and admission rules were used. Production data was not written.',
  `Paired completions: ${compared}/12. Blank manual references leave false positives and false negatives unadjudicated.`,'',
  ...reviews.map(p=>{const u=p.telemetry.providers[p.name];return `- ${p.name} · ${u.completed}/12 complete · ${u.calls} calls · ${u.inputTokens}/${u.outputTokens} tokens · ${(p.telemetry.elapsedMs/1000).toFixed(1)} s · ${u.stopReason || 'budget available'}`;}),
  '','| Article | Gemini | Groq | Manual reference | Difference |','|---|---|---|---|---|',...rows,''
].join('\n'));
