import assert from 'node:assert/strict';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { createGroqRequest, requestProvider } from '../cloud-homepage-review-ab/providers.mjs';
import { compactPacket, compactReviewSchema, hydrateReview } from './compact-review.mjs';
import { runFullReview } from './full-run.mjs';
import { createReviewRelay, reviewProviders } from './review-relay.mjs';

const profile=await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url));
const now=new Date('2026-12-01T08:00:00Z');
const fresh=Array.from({length:12},(_,i)=>({id:`case-${String(i+1).padStart(2,'0')}`,title:`Acme cooling briefing ${i+1}`,
  sourceId:'fixture',sourceUrl:`https://publisher.invalid/briefing-${i+1}`,publishedAt:'2026-12-01',showByDefault:false}));
const body=['Acme announced that its coolant distribution unit would be presented in a previously scheduled annual seminar.'];
const bodies=Object.fromEntries(fresh.map(a=>[a.id,body]));
const queue={items:fresh.map(a=>({candidateId:a.id,articleSnapshot:{...a,bodyEvidence:body}}))};
const profileArgs={now,fresh,bodies,queue,profile,relatedSources:new Set(['fixture']),store:{},previous:[],allowSupplements:false,limit:12};
const config={gemini:{modelId:'gemini-fake'},groqRelay:{modelId:'openai/gpt-oss-120b',endpoint:'https://api.groq.com/openai/v1/chat/completions'}};
const env={GEMINI_API_KEY:'test-gemini',GROQ_API_KEY:'test-groq',GEMINI_FREE_PLAN_CONFIRMED:'true',
  GEMINI_FREE_RPD:'100',GEMINI_FREE_RPM:'30',GEMINI_FREE_INPUT_TPM:'100000',GROQ_FREE_PLAN_CONFIRMED:'true'};
assert.deepEqual(reviewProviders(env,config).map(p=>p.name),['gemini']);
assert.deepEqual(reviewProviders({...env,GROQ_API_KEY:'',NEWS_GROQ_FAILOVER:'true'},config).map(p=>p.name),['gemini']);
const both=reviewProviders({...env,NEWS_GROQ_FAILOVER:'true'},config).map(p=>({...p,minimumIntervalMs:0}));
const archive = {rawContent:'{"recommendation":"archive","facts":[]}',finishReason:'STOP',
  usage:{inputTokens:100,outputTokens:20},requestLatencyMs:14};
const daily = {error:{type:'http',status:429,rateLimit:{kind:'daily_or_account',retryAfterMs:1000}}};

function controlled(geminiSuccesses,groqSuccesses,providers=both) {
  const calls=[];
  const relay=createReviewRelay({providers,prompt:'fixture',invoke:async({provider,candidate})=>{
    const count=calls.filter(c=>c.provider===provider).length;
    calls.push({provider,id:candidate.candidateId});
    return count>=(provider==='gemini'?geminiSuccesses:groqSuccesses)?daily:archive;
  }});
  return {relay,calls};
}
const first=controlled(7,12);
const completed=await runFullReview({...profileArgs,relay:first.relay});
assert.deepEqual(completed.results.map(r=>[r.candidateId,r.provider]),fresh.map((a,i)=>[a.id,i<7?'gemini':'groq']));
assert.equal(new Set(completed.results.map(r=>r.candidateId)).size,12);
assert.deepEqual(first.calls.filter(c=>c.provider==='groq').map(c=>c.id),fresh.slice(7).map(a=>a.id));
assert.equal(completed.relay.providers.gemini.calls,8);
assert.equal(completed.relay.providers.groq.calls,5);
assert.equal(completed.relay.providers.gemini.inputTokens,700);
assert.equal(completed.relay.providers.groq.outputTokens,100);
assert.equal(completed.summary.completed,12);
assert.equal(completed.summary.approved,0);
assert.ok(fresh.every(a=>completed.store.fullIntake[a.id].state==='archive'));

const capped=controlled(12,12,both.map(p=>p.name==='gemini'?{...p,maxCalls:7}:p));
const byBudget=await runFullReview({...profileArgs,relay:capped.relay});
assert.equal(byBudget.relay.providers.gemini.stopReason,'provider_budget');
assert.equal(byBudget.relay.providers.groq.completed,5);

const partial=controlled(7,2);
const checkpoint=await runFullReview({...profileArgs,relay:partial.relay});
assert.equal(checkpoint.summary.completed,9);
assert.equal(checkpoint.summary.deferred,3);
const resumed=controlled(12,12);
const continuation=await runFullReview({...profileArgs,fresh:[],bodies:{},store:checkpoint.store,relay:resumed.relay});
assert.deepEqual(resumed.calls.map(c=>c.id),fresh.slice(9).map(a=>a.id));
assert.equal(continuation.summary.completed,3);

const waits=[];
let time=0,round=0;
const retry=createReviewRelay({providers:both,prompt:'fixture',now:()=>time,
  sleepImpl:async ms=>{waits.push(ms); time+=ms;},
  invoke:async()=>round++===0?{error:{status:429,rateLimit:{kind:'temporary',retryAfterMs:1200}}}:archive});
const packet={candidateId:'rate-fixture',paragraphs:[{paragraph_id:'p1',text:body[0]}]};
const attempts=[];
const compact = createReviewRelay({providers:both.map(p=>p.name==='gemini'?{...p,maxCompleted:7}:p),prompt:'fixture',
  invoke:async call=>{
    attempts.push(call);
    return attempts.length===1?{finishReason:'MAX_TOKENS',usage:{inputTokens:100,outputTokens:450}}:archive;
  }});
const handoff = await runFullReview({...profileArgs,relay:compact});
assert.equal(handoff.relay.providers.gemini.calls,8);
assert.equal(handoff.relay.providers.gemini.completed,7);
assert.equal(handoff.relay.providers.groq.completed,5);
assert.equal(new Set(handoff.results.map(r=>r.candidateId)).size,12);
assert.deepEqual(attempts[0].candidate,attempts[1].candidate);
assert.match(attempts[1].systemPrompt,/single strongest fact/);
assert.equal(handoff.relay.attempts[1].kind,'truncation_retry');
const twoTruncations = createReviewRelay({providers:both,prompt:'fixture',invoke:async()=>({finishReason:'length'})});
assert.equal((await twoTruncations.request(packet)).error.type,'output_truncated_after_retry');
assert.equal(twoTruncations.snapshot().providers.groq.calls,0);
const oneCall = createReviewRelay({providers:[{...both[0],maxCalls:1}],prompt:'fixture',invoke:async()=>({finishReason:'length'})});
assert.equal((await oneCall.request(packet)).error.type,'output_truncated_retry_budget');
assert.equal((await retry.request(packet)).provider,'gemini');
assert.deepEqual(waits,[1200]);
assert.equal(retry.snapshot().providers.groq.calls,0);
const longWait=createReviewRelay({providers:both,prompt:'fixture',sleepImpl:()=>assert.fail('Unexpected wait'),
  invoke:async({provider})=>provider==='gemini'?{error:{status:429,rateLimit:{kind:'temporary',retryAfterMs:45000}}}:archive});
assert.equal((await longWait.request(packet)).provider,'groq');
assert.equal(longWait.snapshot().providers.gemini.stopReason,'rate_limit_wait_exceeded');

const req=createGroqRequest({config:config.groqRelay,schema:compactReviewSchema,systemPrompt:'fixture',candidate:compactPacket(packet),
  apiKey:'test-groq',maxOutputTokens:380});
const sent=JSON.parse(req.init.body);
assert.equal(sent.model,'openai/gpt-oss-120b');
assert.equal(sent.max_completion_tokens,380);
assert.equal(sent.response_format.json_schema.schema.additionalProperties,false);
const received=await requestProvider({provider:'gemini',providerConfig:{modelId:'fixture',endpointTemplate:'https://example.invalid/{model}'},
  schema:compactReviewSchema,systemPrompt:'fixture',candidate:packet,apiKey:'test-gemini',
  fetchImpl:async()=>new Response(JSON.stringify({error:{details:[
    {'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}]},
    {'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'5s'}
  ]}}),{status:429}),timeoutMs:1000,maxRetries:0});
assert.deepEqual(received.error.rateLimit,{kind:'daily_or_account',retryAfterMs:5000});

const sampleFact={kind:'product_change',subject:'Acme',object:'coolant distribution unit',object_type:'coolant distribution unit',
  change:'Introduced a product.',business_id:'coolant_distribution_unit',status:'announced',event_date:'',
  citations:[{paragraph_id:'p1',role:'action',sentence:1}]};
const hydrated=hydrateReview({recommendation:'focus',facts:[sampleFact]},compactPacket(packet));
assert.equal(hydrated.facts[0].citations[0].quote,body[0]);
assert.deepEqual(hydrateReview({recommendation:'focus',facts:[{...sampleFact,citations:[{paragraph_id:'p1',role:'action',sentence:7}]}]},
  compactPacket(packet)).facts[0].citations,[]);
console.log('Relay passed: Gemini 7 + Groq 5, daily and local quotas, temporary retry, persisted 9 + 3 resume, and shared sentence schema.');
