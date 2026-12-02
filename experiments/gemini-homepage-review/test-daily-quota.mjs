import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { openReviewQuota, reviewTimeBudget } from './daily-quota.mjs';
import { createReviewRelay, reviewProviders } from './review-relay.mjs';
import { runFullReview } from './full-run.mjs';

const tmp=mkdtempSync(join(tmpdir(),'news-quota-'));
try {
  const file=join(tmp,'quota.json');
  const reset=()=>writeFileSync(file,'{"version":1,"calls":[],"blocks":[]}');
  reset();
  const configs=JSON.parse(readFileSync(new URL('../cloud-homepage-review-ab/providers.json',import.meta.url)));
  const env={GEMINI_API_KEY:'gemini-fixture',GROQ_API_KEY:'groq-fixture',GEMINI_FREE_PLAN_CONFIRMED:'true',
    GEMINI_FREE_RPD:'13',GEMINI_FREE_RPM:'60',GEMINI_FREE_INPUT_TPM:'100000',GROQ_FREE_PLAN_CONFIRMED:'true',GROQ_FREE_RPD:'4'};
  const both=reviewProviders(env,configs,{shadow:true}).map(p=>({...p,minimumIntervalMs:0}));
  const [gemini,groq]=both;
  assert.equal(reviewProviders({},configs)[0].unavailableReason,'free_plan_unconfirmed');
  assert.equal(reviewProviders({...env,GEMINI_FREE_RPD:''},configs)[0].unavailableReason,'free_quota_unconfigured');
  assert.equal(reviewTimeBudget({}),1800000);
  const archive={rawContent:'{"recommendation":"archive","facts":[]}',finishReason:'STOP',usage:{inputTokens:600,outputTokens:300}};
  let clock=Date.parse('2026-12-02T15:30:00Z');
  const now=()=>clock;
  const sleepImpl=async ms=>{clock+=ms;};
  const profile=await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url));
  const fresh=Array.from({length:23},(_,i)=>({id:`daily-${String(i).padStart(2,'0')}`,title:`Acme cooling update ${i}`,
    sourceId:'fixture',sourceUrl:`https://publisher.invalid/daily-${i}`,publishedAt:'2026-12-02',showByDefault:false}));
  const body=['Acme announced that its coolant distribution unit would be presented at its annual seminar.'];
  const bodies=Object.fromEntries(fresh.map(a=>[a.id,body]));
  const queue={items:fresh.map(a=>({candidateId:a.id,articleSnapshot:{...a,bodyEvidence:body}}))};
  const args={now:new Date(clock),fresh,bodies,queue,profile,relatedSources:new Set(['fixture']),store:{},previous:[],allowSupplements:false};
  const calls=[];
  const makeRelay=(invoke=async({provider,candidate})=>{
    calls.push([provider,candidate.candidateId]);
    return archive;
  },timeBudgetMs)=>createReviewRelay({providers:both,prompt:'fixture',now,sleepImpl,quota:openReviewQuota(file,now),invoke,timeBudgetMs});
  const first=await runFullReview({...args,relay:makeRelay()});
  assert.equal(first.summary.completed,17); // The 13th candidate is reviewed normally.
  assert.equal(first.summary.deferred,6);
  assert.equal(first.relay.providers.gemini.calls,13);
  assert.equal(first.relay.providers.gemini.outputTokens,3900); // The old 3,000-token limit no longer stops the run.
  assert.equal(first.relay.providers.groq.calls,4);
  assert.equal(first.relay.providers.groq.stopReason,'daily_request_budget');
  assert.equal(new Set(calls.map(([,id])=>id)).size,17);
  const later=await runFullReview({...args,fresh:[],store:first.store,relay:makeRelay()});
  assert.equal(later.summary.completed,0);
  assert.equal(later.summary.deferred,6);
  assert.equal(calls.length,17);
  clock=Date.parse('2026-12-03T08:05:00Z');
  const continued=await runFullReview({...args,now:new Date(clock),fresh:[],store:later.store,relay:makeRelay()});
  assert.equal(continued.summary.completed,6);
  assert.equal(new Set(calls.map(([,id])=>id)).size,23);
  assert.equal(openReviewQuota(file,now).usage(groq).calls,4); // Rolling 24-hour Groq budget.

  reset();
  const quota=openReviewQuota(file,now);
  const limited={...groq,daily:{calls:100,tokens:1000}};
  const reserved=quota.reserve(limited,300,400);
  assert.equal(openReviewQuota(file,now).inspect(limited,300,680).reason,'daily_token_budget');
  quota.settle(reserved,{usage:{inputTokens:200,outputTokens:30}});
  assert.equal(openReviewQuota(file,now).inspect(limited,300,680).maxOutput,470);

  reset();
  let attempts=0;
  const retry=makeRelay(async()=>++attempts===1?{error:{status:429,rateLimit:{kind:'temporary',retryAfterMs:1000}}}:archive);
  const packet={candidateId:'retry',paragraphs:[{paragraph_id:'p1',text:body[0]}]};
  assert.equal((await retry.request(packet)).provider,'gemini');
  assert.equal(openReviewQuota(file,now).usage(gemini).calls,2);
  const exhausted=makeRelay(async({provider})=>provider==='gemini'?{error:{status:429,rateLimit:{kind:'daily_or_account'}}}:archive);
  assert.equal((await exhausted.request(packet)).provider,'groq');
  const resumed=makeRelay();
  assert.equal((await resumed.request(packet)).provider,'groq');
  assert.equal(resumed.snapshot().providers.gemini.stopReason,'provider_daily_cooldown');
  const deadline=makeRelay(undefined,900);
  assert.equal((await deadline.request(packet)).reason,'run_time_budget');
  assert.equal(deadline.snapshot().attempts.length,0);
  console.log('Adaptive quota checks passed: 17 reviewed in one round, persistent handoff, day reset, retries and deadline.');
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
