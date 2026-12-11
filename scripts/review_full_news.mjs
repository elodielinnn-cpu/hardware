import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBusinessProfile } from '../experiments/news-filter-v3/business-profile.mjs';
import { createReviewRelay, reviewProviders } from '../experiments/gemini-homepage-review/review-relay.mjs';
import { openReviewQuota, reviewTimeBudget } from '../experiments/gemini-homepage-review/daily-quota.mjs';
import { MODEL_FINAL_REVIEW_VERSION } from '../experiments/gemini-homepage-review/full-review.mjs';
import { fetchFilingEvidence } from '../experiments/gemini-homepage-review/evidence-input.mjs';
import { createEvidenceSearch } from '../experiments/gemini-homepage-review/event-evidence.mjs';
import { runFullReview } from '../experiments/gemini-homepage-review/full-run.mjs';

const read = f=>fs.readFile(f,'utf8');
const readJson = f=>read(f).then(JSON.parse);
const outputDir = process.env.GEMINI_REVIEW_OUTPUT_DIR || 'outputs/gemini-homepage-review';
const storePath = process.env.GEMINI_REVIEW_STORE_PATH || path.join(outputDir,'latest.json');
const funnelPath = process.env.NEWS_FUNNEL_OUTPUT_PATH || 'outputs/news-source-funnel/latest.json';
const [previousPath,bodyPath] = process.argv.slice(2);
if (!previousPath || !bodyPath) throw new Error('Expected previous published snapshot and collected body bundle');
function snapshot(source) {
  const metadata = JSON.parse(source.match(/const radarGenerationMetadata = ([\s\S]+?);\nconst radarGeneratedArticles/)?.[1] || 'null');
  const articles = JSON.parse(source.match(/const radarGeneratedArticles = ([\s\S]+?);\s*$/)?.[1] || 'null');
  if (metadata?.filterMode!=='v3' || !Array.isArray(articles) || metadata.articleCount!==articles.length) {
    throw new Error('Invalid V3 snapshot');
  }
  return {metadata,articles};
}
const [fresh,previous,bodies,queue,store,profile,providers,prompt,funnel] = await Promise.all([
  read('real-data.js').then(snapshot),read(previousPath).then(snapshot),readJson(bodyPath),
  readJson(process.env.NEWS_V3_QUEUE_PATH || 'outputs/news-filter-v3/deferred-queue.json'),readJson(storePath),
  loadBusinessProfile(new URL('../config/luxshare-business-profile.json',import.meta.url)),
  readJson(new URL('../experiments/cloud-homepage-review-ab/providers.json',import.meta.url)),
  read(new URL('../experiments/gemini-homepage-review/compact-review-prompt.txt',import.meta.url)),readJson(funnelPath)
]);
if (previous.metadata.homepageReviewMode!=='required' || bodies.generatedAt!==fresh.metadata.generatedAt
  || !Array.isArray(queue.items)) throw new Error('Review inputs do not match the collection run');

const now = new Date();
const allowedHosts = [...new Set([
  ...funnel.sourceMetrics.flatMap(m=>m.feedUrls || []),
  'https://www.businesswire.com','https://www.prnewswire.com','https://www.globenewswire.com'
].flatMap(value=>{ try { return [new URL(value).hostname]; } catch { return []; } }).concat(
  (process.env.NEWS_EVIDENCE_SEARCH_HOSTS || '').split(',').map(value=>value.trim()).filter(value=>/^[a-z0-9.-]+\.[a-z]{2,}$/iu.test(value))
))];
const searchEvidence=createEvidenceSearch({apiKey:process.env.BRAVE_SEARCH_API_KEY,
  limit:Number(process.env.NEWS_EVIDENCE_SEARCH_LIMIT || 0),allowedHosts});
const outcome = await runFullReview({fresh:fresh.articles,previous:previous.articles,store,queue,modelFinal:true,editorial:true,
  roundId:process.env.GITHUB_RUN_ID,
  bodies:bodies.articles,alternatives:bodies.alternatives,discovery:bodies.discovery,collectionAt:bodies.generatedAt,resolveFiling:article=>fetchFilingEvidence(article,fetch,now),profile, relatedSources:new Set(bodies.relatedSources),now,searchEvidence,
  relay:createReviewRelay({providers:reviewProviders(process.env,providers),prompt,quota:openReviewQuota(),
    batching:process.env.NEWS_BATCH_REVIEW==='true',editorial:true,knownBusinessIds:profile.productsById,
    timeBudgetMs:reviewTimeBudget(process.env),
    timeoutMs:Number(process.env.GEMINI_ARTICLE_TIMEOUT_MS || 45000)})
});
await fs.mkdir(outputDir,{recursive:true});
const save = (file,value)=>fs.writeFile(file,JSON.stringify(value,null,2)+'\n');
const sourceReview = Object.fromEntries(funnel.sourceMetrics.map(m=>[m.sourceId,{
  discovered:m.rawParsed ?? 0,fullBody:0,sufficientSummary:0,sent:0,newApproved:0,
  firstDiscovered:0,newWithEvidence:0,newSent:0,newAdmitted:0,newHistoricalDuplicates:0,firstDiscoveredApproved:0,
  filingDeferred:0,reviewDeferred:0,supplementRequests:0,newInWindow:0,newEvidenceMissing:0,newReviewDeferred:0,
  providedEventEvidence:0,admitted:0,duplicateHistorical:0,duplicateSameRun:0,duplicatePending:0,qualifiedNotShown:0,
  index_only:0,request_failed:0,extraction_failed:0,evidence_insufficient:0,...outcome.sourceStats[m.sourceId]
}]));
const sourceReviewNotes = {
  firstDiscovered:'Newly recorded URL irrespective of the original publication date.',
  newInWindow:'First-discovered records whose original publication date is in the current 30-day window.',
  newWithEvidence:'First-discovered candidates with article/filing text or a summary that passed evidence validation.',
  newEvidenceMissing:'First-discovered review candidates without a usable input; scope exclusions and budget deferrals are separate.',
  newSent:'First-discovered candidates sent to the model, counted once irrespective of supplements.',
  newAdmitted:'First-discovered candidates that passed evidence and admission rules, before publication deduplication.',
  newHistoricalDuplicates:'First-discovered candidates matched to cards already published before this run.',
  firstDiscoveredApproved:'First-discovered candidates added to the homepage after deduplication.',
  qualifiedNotShown:'Low-relevance observations eligible for a future homepage round.',
  providedEventEvidence:'Events admitted using evidence from this source in place of a different, unavailable source; counted before deduplication.',
  newReviewDeferred:'First-discovered candidates ready for model review but deferred by execution limits.'
};
const checkpointOnly = !outcome.summary.completed && (outcome.summary.deferred || outcome.summary.failed);
const report = {version:MODEL_FINAL_REVIEW_VERSION,reviewProtocol:'compact-sentence-model-final-v2',
  manifestStatus:checkpointOnly?'checkpoint':'ready',sourceGeneration:fresh.metadata,
  reviewedAt:now.toISOString(),summary:outcome.summary,usage:outcome.usage,providers:outcome.relay,results:outcome.results,
  decisions:outcome.diagnostics,evidenceRecoveries:outcome.evidenceRecoveries,sourceReview,sourceReviewNotes};
await save(path.join(outputDir,'candidates.json'),{sourceGeneration:fresh.metadata,selected:outcome.selected});
await save(path.join(outputDir,'run-result.json'),report);
await save(storePath,outcome.store);
if (report.manifestStatus==='checkpoint') {
  console.log('Review unavailable; saved queue checkpoint. Published homepage remains unchanged.');
  process.exit(0);
}
const metadata = {...fresh.metadata,articleCount:outcome.articles.length,homepageReviewMode:'required',
  homepageReviewedAt:report.reviewedAt,homepageReviewedCount:outcome.articles.filter(a=>a.showByDefault).length};
const source = `// Generated by scripts/review_full_news.mjs\nconst radarGenerationMetadata = ${JSON.stringify(metadata,null,2)};\nconst radarGeneratedArticles = ${JSON.stringify(outcome.articles,null,2)};\n`;
await fs.writeFile('real-data.js',source);
await fs.writeFile('site/real-data.js',source);
if (funnel.generatedAt===metadata.generatedAt) {
  for (const m of funnel.sourceMetrics) {
    m.reviewCoverage = sourceReview[m.sourceId];
    m.homepageExamples = outcome.articles.filter(a=>a.sourceId===m.sourceId && a.showByDefault)
      .map(a=>({title:a.title,url:a.sourceUrl,publishedAt:a.publishedAt}));
    m.reviewedHomepage = m.status==='configured_not_executed' ? null : m.homepageExamples.length;
  }
  funnel.reviewedAt=report.reviewedAt;
  funnel.fullReview=outcome.summary;
  await save(funnelPath,funnel);
}
console.log(JSON.stringify(outcome.summary));
