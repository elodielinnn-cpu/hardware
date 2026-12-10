import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBusinessProfile } from '../experiments/news-filter-v3/business-profile.mjs';
import { publicSummary } from '../experiments/gemini-homepage-review/evidence-input.mjs';
import { articleInWindow,candidateIdentity,makeFullPacket } from '../experiments/gemini-homepage-review/full-review.mjs';
import { runFullReview } from '../experiments/gemini-homepage-review/full-run.mjs';
import { createReviewRelay,reviewProviders } from '../experiments/gemini-homepage-review/review-relay.mjs';
import { openReviewQuota,reviewTimeBudget } from '../experiments/gemini-homepage-review/daily-quota.mjs';

const [input,output,mode]=process.argv.slice(2);
if (!input || !output) throw new Error('Expected artifact directory and output directory');
const read=file=>fs.readFile(file,'utf8');
const json=async file=>JSON.parse(await read(file));
const local=file=>path.join(input,file);
const articles=source=>JSON.parse(source.split('const radarGeneratedArticles = ')[1].trim().replace(/;$/u,''));
await fs.mkdir(output,{recursive:true});
const save=(file,value)=>fs.writeFile(path.join(output,file),JSON.stringify(value,null,2)+'\n');
const [report,manifest,queue,ledger,previous,published,profile,configs,prompt]=await Promise.all([
  json(local('gemini-homepage-review/run-result.json')),json(local('gemini-homepage-review/candidates.json')),
  json(local('news-filter-v3/deferred-queue.json')),json(local('ledger.json')),
  read(local('previous.js')).then(articles),read(local('published.js')).then(articles),
  loadBusinessProfile(new URL('../config/luxshare-business-profile.json',import.meta.url)),
  json(new URL('../experiments/cloud-homepage-review-ab/providers.json',import.meta.url)),
  read(new URL('../experiments/gemini-homepage-review/compact-review-prompt.txt',import.meta.url))
]);
const now=new Date(report.reviewedAt);
if (report.manifestStatus!=='ready' || ledger.updatedAt!==report.reviewedAt
  || manifest.sourceGeneration.generatedAt!==report.sourceGeneration.generatedAt || !Number.isFinite(now.getTime())) {
  throw new Error('Historical artifact and publication do not match');
}
const index=values=>new Map(values.map(a=>[candidateIdentity(a),a]));
const byId=index(published), priorById=index(previous);
const byUrl=new Map([...previous,...published].map(a=>[a.sourceUrl,a]));
const before=new Map([...priorById].filter(([,a])=>a.showByDefault && articleInWindow(a,now)));
const after=new Map([...byId].filter(([,a])=>a.showByDefault && articleInWindow(a,now)));
const savedQueue=new Map(queue.items.map(q=>[q.candidateId,q]));
const original=new Map(report.results.map(r=>[r.candidateId,r]));
const oldDecisions=new Map(report.decisions.map(r=>[r.candidateId,r]));
const attempts=Object.groupBy(manifest.selected,r=>r.candidateId);
const ordered=manifest.selected.filter(r=>r.attemptKind==='initial');
if (new Set(ordered.map(r=>r.candidateId)).size!==ordered.length || ordered.length!==report.summary.selected) {
  throw new Error('Historical candidate list is incomplete or duplicated');
}
const rows=ordered.map(({candidateId:id,title,url})=>{
  const result=original.get(id);
  const selected=attempts[id].findLast(r=>r.attemptKind===result?.attemptKind) || attempts[id][0];
  const q=savedQueue.get(id), snapshot=q?.articleSnapshot;
  const article=byId.get(id) || byUrl.get(url) || ledger.fullIntake?.[id]?.article || priorById.get(id) || snapshot;
  const variants=selected.evidenceSource.kind==='summary'
    ? [snapshot?._reviewSourceSummary,publicSummary(title,q?.summary),article?._reviewSourceSummary].filter(Boolean).map(text=>[text])
    : [snapshot?.bodyEvidence,article?.bodyEvidence].filter(body=>body?.length);
  const raw=article && variants.find(body=>makeFullPacket(article,body,profile,new Set([article.sourceId]),
    selected.evidenceSource).hash===selected.bodyHash);
  const oldPublished=!before.has(id) && after.has(id) ? after.get(id).homepageQualityReview?.tier || 'focus' : null;
  const admitted=result?.factChecks?.filter(f=>f.state==='eligible') || [];
  const oldAdmitted=result?.decision==='eligible'
    ? admitted.find(f=>f.tier==='focus')?.tier || admitted[0]?.tier || oldPublished || oldDecisions.get(id)?.reason || 'unknown' : null;
  return {id,title,url,article,raw,selected,old:{admitted:oldAdmitted,published:oldPublished,
    decision:oldDecisions.get(id)?.reason || result?.decision || 'old_result_unavailable'}};
});
const verified=rows.filter(r=>r.raw);
const count=(list,key)=>Object.fromEntries(['focus','observation','unknown'].map(t=>[t,list.filter(x=>x[key]===t).length]));
const tally=list=>({admitted:count(list,'admitted'),published:count(list,'published')});
const old=tally(rows.map(r=>r.old));
const base={historicalTime:now.toISOString(),historicalCards:before.size,total:rows.length,inputsRestored:verified.length,old};
const describe=({article,raw,selected,...r})=>({...r,bodyHash:selected.bodyHash,
  inputState:raw?'hash_verified':'original_input_not_restored'});
await save('historical-baseline.json',{...base,rows:rows.map(describe)});
if (mode==='--prepare-only') process.exit(0);
const providers=reviewProviders(process.env,configs);
if (!verified.length || !providers.some(p=>p.apiKey && !p.unavailableReason)) {
  await save('historical-comparison.json',{...base,status:'blocked',
    reason:verified.length?'official_provider_unavailable':'no_verified_original_inputs',new:null});
  process.exitCode=1;
} else {
  const options={fresh:verified.map(r=>r.article),previous,store:{fullIntake:{}},queue,profile,now,
    modelFinal:true,relatedSources:new Set(verified.map(r=>r.article.sourceId)),reviewOrder:verified.map(r=>r.id),
    bodies:Object.fromEntries(verified.map(r=>[r.id,{paragraphs:r.raw,evidenceSource:r.selected.evidenceSource}]))};
  const expected=new Map(verified.map(r=>[r.id,r.selected.bodyHash]));
  const frozen=await runFullReview({...options,prepareOnly:true});
  if (frozen.packets.some(p=>p.hash!==expected.get(p.candidateId))) throw new Error('Prepared replay input differs from the historical model request');
  const outcome=await runFullReview({...options,relay:createReviewRelay({providers,prompt,quota:openReviewQuota(),
    timeoutMs:45000,timeBudgetMs:reviewTimeBudget(process.env),knownBusinessIds:profile.productsById})});
  const newCards=index(outcome.articles.filter(a=>a.showByDefault));
  if ([...before].some(([id,a])=>JSON.stringify(newCards.get(id))!==JSON.stringify(a))) throw new Error('Historical card changed');
  const results=new Map(outcome.results.map(r=>[r.candidateId,r]));
  const dispositions=new Map(outcome.diagnostics.map(d=>[d.candidateId,d]));
  const compared=rows.map(row=>{
    const result=results.get(row.id);
    const disposition=dispositions.get(row.id);
    const completed=result?.status==='completed';
    const added=!before.has(row.id) && newCards.has(row.id);
    const newest={admitted:result?.decision==='eligible'?result.verified && result.factChecks?.find(f=>f.state==='eligible')?.tier || 'unknown':null,
      published:added?newCards.get(row.id).homepageQualityReview?.tier:null,
      decision:disposition?.reason || result?.reason || (row.raw?'not_sent':'original_input_not_restored'),
      completed,modelOutput:result?.modelOutput};
    return {...describe(row),new:newest};
  });
  const paired=compared.filter(r=>r.new.completed);
  const sum=obj=>Object.values(obj).reduce((a,b)=>a+b,0);
  const next=tally(compared.map(r=>r.new));
  const complete=paired.length===rows.length;
  const net=complete?sum(next.published)-sum(old.published):null;
  const firstLine=`同一批 ${rows.length} 篇，旧版通过准入 ${sum(old.admitted)} 篇，新版 ${complete?sum(next.admitted):'未完成'} 篇；经过日期、去重和栏目限制后，模拟最终进首页的独立事件从 ${sum(old.published)} 条变成 ${complete?sum(next.published):'未定'} 条，净增 ${net ?? '未定'} 条。`;
  await save('historical-comparison.json',{...base,status:complete?'complete':'partial',new:next,
    firstLine,net,
    paired:{total:paired.length,old:tally(paired.map(r=>r.old)),new:tally(paired.map(r=>r.new))},
    changed:paired.filter(r=>r.old.admitted!==r.new.admitted || r.old.published!==r.new.published),
    incomplete:compared.filter(r=>!r.new.completed),usage:outcome.usage});
}
