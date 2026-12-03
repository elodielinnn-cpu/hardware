import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const [inputDir,outputDir]=process.argv.slice(2);
if (!inputDir || !outputDir) throw new Error('Expected shadow input and output directories');

const status={stage:'prepare_input',status:'pending'};
const writeStatus=()=>fs.writeFile(path.join(outputDir,'input-status.json'),JSON.stringify(status,null,2)+'\n');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']});
const fail=reason=>{ status.reason=reason; throw new Error(reason); };
const metadata=text=>JSON.parse(text.match(/const radarGenerationMetadata = ([\s\S]+?);\nconst radarGeneratedArticles/u)?.[1] || 'null');

await fs.mkdir(outputDir,{recursive:true});
try {
  const supplied=String(process.env.PUBLICATION_SHA || '').trim().toLowerCase();
  if (supplied && !/^[0-9a-f]{40}$/u.test(supplied)) fail('publication_sha_invalid');
  if (supplied) status.requestedPublicationSha=supplied;
  let report;
  try {
    report=JSON.parse(await fs.readFile(path.join(inputDir,'gemini-homepage-review/run-result.json'),'utf8'));
  } catch {
    fail('source_review_report_missing_or_invalid');
  }
  const generatedAt=report.sourceGeneration?.generatedAt;
  const reviewedAt=report.reviewedAt;
  if (!Number.isFinite(Date.parse(generatedAt)) || !Number.isFinite(Date.parse(reviewedAt))) fail('source_review_timestamps_invalid');
  const checkpoint=report.manifestStatus==='checkpoint';
  if (!checkpoint && report.manifestStatus!=='ready') fail('source_run_has_no_review_snapshot');
  status.generatedAt=generatedAt;
  status.reviewedAt=reviewedAt;
  const ledgerPath='outputs/gemini-homepage-review/latest.json';
  const candidates=supplied?[supplied]:git('log','--format=%H','-S',JSON.stringify(reviewedAt),'HEAD','--',
    checkpoint?ledgerPath:'real-data.js').trim().split(/\s+/u).filter(Boolean);
  let resolved;
  for (const sha of candidates) {
    let published,previous,ledger;
    try {
      published=git('show',`${sha}:real-data.js`);
      const info=metadata(published);
      previous=git('show',`${sha}^:real-data.js`);
      ledger=git('show',`${sha}:${ledgerPath}`);
      if (checkpoint) {
        if (JSON.parse(ledger).updatedAt!==reviewedAt || published!==previous || !info) continue;
      } else if (info?.generatedAt!==generatedAt || info.homepageReviewedAt!==reviewedAt
        || metadata(previous)?.homepageReviewedAt===reviewedAt) continue;
    } catch {
      continue;
    }
    resolved={sha,published,previous,ledger};
    break;
  }
  if (!resolved) fail(supplied?'publication_sha_does_not_match_source_run':'published_snapshot_not_found_for_source_run');
  await Promise.all(Object.entries({'published.js':resolved.published,'previous.js':resolved.previous,'ledger.json':resolved.ledger})
    .map(([file,value])=>fs.writeFile(path.join(inputDir,file),value)));
  status.status='ready';
  status.sourceKind=checkpoint?'queue_checkpoint':'published_snapshot';
  status.publicationSha=resolved.sha;
  await writeStatus();
  console.log(`Matched source capture to publication ${resolved.sha}.`);
} catch {
  status.status='failed';
  status.reason ||= 'snapshot_preparation_failed';
  await writeStatus();
  console.error(`Shadow input preparation failed: ${status.reason}`);
  process.exitCode=1;
}
