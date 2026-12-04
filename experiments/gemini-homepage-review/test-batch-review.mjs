import assert from 'node:assert/strict';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { createReviewRelay } from './review-relay.mjs';
import { runFullReview } from './full-run.mjs';

const provider=(name,settings={})=>({name,config:{modelId:name+'-fixture'},apiKey:'fixture',maxCalls:Infinity,
  inputBudget:Infinity,outputBudget:Infinity,completionCap:480,minCompletion:180,minimumIntervalMs:0,...settings});
const packets=Array.from({length:13},(_,i)=>({candidateId:`item-${i}`,title:`Source ${i}`,products:[{id:'cooling',name:'CDU',relation:'direct'}],
  paragraphs:[{paragraph_id:'p1',text:`Acme ${i} announced a coolant distribution unit priced at ${i+100} million yuan.`}]}));
const archive=article=>({article_id:article.article_id,recommendation:'archive',facts:[]});
const fact=(article,paragraph)=>({article_id:article.article_id,recommendation:'focus',facts:[{
  subject:'Acme',object:'CDU',object_type:'coolant distribution unit',change:'announced a new CDU',
  business_id:'cooling',status:'announced',event_date:'',kind:'product_change',
  citations:[{paragraph_id:paragraph,role:'action',sentence:1}]
}]});
const reply=results=>({finishReason:'STOP',rawContent:JSON.stringify({results}),
  usage:{inputTokens:800,outputTokens:90,visibleOutputTokens:50,thinkingTokens:40}});
const calls=[];
const partial=createReviewRelay({providers:[provider('gemini')],prompt:'shared business rules',batching:true,
  invoke:async({candidate,systemPrompt,maxOutputTokens})=>{
    calls.push(candidate.articles.map(a=>a.article_id));
    assert.equal(candidate.products.length,1);
    assert.equal(systemPrompt.match(/shared business rules/gu).length,1);
    const [a,b,c,d,e]=candidate.articles;
    if (calls.length===1) {
      assert.ok(maxOutputTokens>=480*candidate.articles.length);
      return reply([archive(a),archive(a),archive(b),fact(c,b.paragraphs[0].paragraph_id),archive({article_id:'other'}),archive(e)]);
    }
    return reply(candidate.articles.map(article=>fact(article,article.paragraphs[0].paragraph_id)));
  }});
const recovered=await partial.requestBatch(packets.slice(0,5));
assert.deepEqual(calls,[['item-0','item-1','item-2','item-3','item-4'],['item-0','item-2','item-3']]);
assert.equal(recovered.size,5);
assert.equal(recovered.get('item-2').modelOutput.facts[0].citations[0].quote,packets[2].paragraphs[0].text);
assert.equal(recovered.get('item-2').modelOutput.facts[0].citations[0].paragraph_id,'p1');
const partialUsage=partial.snapshot();
assert.equal(partialUsage.providers.gemini.completed,5);
assert.equal(partialUsage.providers.gemini.thinkingTokens,80);
assert.deepEqual(partialUsage.attempts[0].invalidIds,{'item-0':'duplicate_article_id','item-2':'cross_article_citation'});
assert.deepEqual(partialUsage.attempts[0].missingIds,['item-3']);
assert.equal(partialUsage.attempts[0].unknownIds,1);

const recoverySizes=[];
const alternateEnvelope=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,batchSize:2,batchJsonOnly:true,
  invoke:async({candidate,schema})=>{
    assert.equal(schema,null);
    recoverySizes.push(candidate.articles.map(a=>a.article_id));
    const rows=candidate.articles.map(archive);
    return {finishReason:'STOP',rawContent:JSON.stringify(recoverySizes.length===1?{articles:rows.slice(0,1)}:rows)};
  }});
assert.equal((await alternateEnvelope.requestBatch(packets.slice(0,2))).size,2);
assert.deepEqual(recoverySizes,[['item-0','item-1'],['item-1']]);
const [firstAttempt,repairAttempt]=alternateEnvelope.snapshot().attempts;
assert.equal(firstAttempt.replyShape.recovered,'articles');
assert.equal(firstAttempt.replyShape.resultsType,'undefined');
assert.equal(firstAttempt.requestFormat.schemaAttached,false);
assert.deepEqual(firstAttempt.completedIds,['item-0']);
assert.equal(repairAttempt.replyShape.recovered,'top_level_array');
assert.equal(repairAttempt.kind,'batch_repair');
assert.deepEqual(repairAttempt.completedIds,['item-1']);

for (const [failures,deadline,expectedCalls,expectedCompletion] of [[1,10000,2,2],[2,10000,2,0],[1,3000,1,0]]) {
  let clock=0;
  const sent=[], quotaCalls=[];
  const relay=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,batchSize:2,
    timeBudgetMs:deadline,now:()=>clock,sleepImpl:async ms=>{clock+=ms;},
    quota:{inspect:()=>({}),reserve:()=>({}),settle:(_,response)=>quotaCalls.push(response),usage:()=>({})},
    invoke:async({candidate})=>{
      sent.push(candidate.articles.map(a=>a.article_id));
      return sent.length<=failures?{error:{type:'http',status:503,retryAfterMs:2500}}:reply(candidate.articles.map(archive));
    }});
  const results=await relay.requestBatch(packets.slice(0,2));
  assert.equal([...results.values()].filter(r=>r.modelOutput).length,expectedCompletion);
  assert.equal(sent.length,expectedCalls);
  assert.equal(quotaCalls.length,expectedCalls);
  assert.ok(sent.every(ids=>ids.join()===sent[0].join()));
  assert.equal(relay.snapshot().attempts.filter(a=>a.kind==='service_retry').length,expectedCalls-1);
  assert.equal(clock,expectedCalls===2?2500:0);
}

const sizes=[];
const truncated=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,
  invoke:async({candidate})=>{
    sizes.push(candidate.articles.length);
    return sizes.length===1?{finishReason:'MAX_TOKENS',rawContent:'{"results":['}:reply(candidate.articles.map(archive));
  }});
assert.equal((await truncated.requestBatch(packets.slice(0,5))).size,5);
assert.deepEqual(sizes,[5,2,2,1]);
const failed=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,
  invoke:async()=>({finishReason:'length',rawContent:''})});
assert.equal((await failed.requestBatch(packets.slice(0,2))).get('item-0').error.type,'batch_output_truncated');
assert.equal(failed.snapshot().providers.gemini.calls,3);

for (const [raw,reason] of [
  ['I reviewed the articles.','invalid_json'],
  ['{"articles":[]}','missing_results_array'],
  ['{"results":[]}','empty_results'],
  ['{"results":[{"article_id":"unrelated"}]}','unmatched_article_ids']
]) {
  const requests=[];
  const mismatched=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,
    invoke:async({candidate})=>{
      requests.push(candidate.articles.length);
      return requests.length===1?{finishReason:'STOP',rawContent:raw}:reply(candidate.articles.map(archive));
    }});
  assert.equal((await mismatched.requestBatch(packets.slice(0,4))).size,4);
  assert.deepEqual(requests,[4,2,2]);
  assert.equal(mismatched.snapshot().attempts[0].replyIssue,reason);
}
let idCalls=0;
const wrongObject=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,knownBusinessIds:new Set(['cooling']),
  invoke:async({candidate})=>{
    idCalls++;
    const [article]=candidate.articles;
    const wrong=fact(article,article.paragraphs[0].paragraph_id);
    wrong.facts[0].object='Cooling';
    return reply([wrong,...candidate.articles.slice(1).map(archive)]);
  }});
assert.equal((await wrongObject.requestBatch(packets.slice(0,2))).get('item-0').error.type,'business_id_in_object');
assert.equal(idCalls,2);
assert.deepEqual(wrongObject.snapshot().attempts[0].invalidIds,{'item-0':'business_id_in_object'});

const profile=await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url));
const fresh=packets.map(({candidateId:id,title})=>({id,title,sourceId:'fixture',publishedAt:'2026-12-03',
  sourceUrl:`https://publisher.invalid/${id}`,showByDefault:false}));
const bodies=Object.fromEntries(packets.map(p=>[p.candidateId,p.paragraphs.map(p=>p.text)]));
const batchSizes=[];
const relay=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,
  invoke:async({candidate})=>{batchSizes.push(candidate.articles.length);return reply(candidate.articles.map(archive));}});
const outcome=await runFullReview({fresh,previous:[],store:{},queue:{items:[]},bodies,profile,relatedSources:new Set(['fixture']),
  now:new Date('2026-12-03T03:00:00Z'),relay});
assert.deepEqual(batchSizes,[10,3]);
assert.equal(outcome.summary.completed,13);
assert.equal(outcome.usage.requests,2);
assert.equal(outcome.store.fullIntake['item-12'].state,'archive');

const sizesAfterSwitch=[];
const stopped=createReviewRelay({providers:[provider('gemini'),provider('groq')],prompt:'fixture',batching:true,
  quota:{inspect:(p,_estimate,cap)=>p.name==='groq' && cap>1100?{reason:'input_exceeds_free_token_rate',articleSpecific:true}:{maxOutput:cap},
    reserve:()=>null,usage:()=>({})},
  invoke:async({provider,candidate})=>{
    sizesAfterSwitch.push([provider,candidate.articles.length]);
    return provider==='gemini'?{error:{status:429,rateLimit:{kind:'daily_or_account'}}}:reply(candidate.articles.map(archive));
  }});
assert.equal((await stopped.requestBatch(packets.slice(0,5))).size,5);
assert.deepEqual(sizesAfterSwitch,[['gemini',5],['groq',2],['groq',2],['groq',1]]);

const requests=[];
const schemaFallback=createReviewRelay({providers:[provider('gemini',{config:{
  modelId:'gemini-fixture',endpointTemplate:'https://api.example.invalid/{model}'
}})],prompt:'fixture',batching:true,fetchImpl:async(_url,opts)=>{
  const req=JSON.parse(opts.body);
  requests.push(req);
  if (requests.length===1) return new Response(JSON.stringify({error:{
    message:'The response JSON schema has too many states.',status:'INVALID_ARGUMENT'
  }}),{status:400});
  const input=JSON.parse(req.contents[0].parts[0].text);
  const payload=reply(input.articles.map(archive)).rawContent;
  return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:payload}]}}]}));
}});
assert.equal((await schemaFallback.requestBatch(packets.slice(0,3))).get('item-1').modelOutput.recommendation,'archive');
assert.ok(requests[0].generationConfig.responseJsonSchema);
assert.equal(requests[1].generationConfig.responseMimeType,'application/json');
assert.equal(requests[1].generationConfig.responseJsonSchema,undefined);
assert.match(requests[1].systemInstruction.parts[0].text,/Return only JSON matching this contract/);
assert.equal(schemaFallback.snapshot().attempts[0].requestIssue,'response_schema_rejected');
assert.equal(schemaFallback.snapshot().attempts[1].transport,'json_with_local_validation');
let genericCalls=0;
const generic400=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,
  invoke:async()=>{ genericCalls++; return {error:{type:'http',status:400,requestIssue:'invalid_request'}}; }});
const held=await generic400.requestBatch(packets.slice(0,3));
assert.equal(genericCalls,1);
assert.equal(held.get('item-2').error.type,'invalid_request');

const controlledRequests=[];
for (const batchSize of [1,2]) {
  const controlled=createReviewRelay({providers:[provider('gemini')],prompt:'fixture',batching:true,batchSize,
    batchJsonOnly:true,invoke:async({candidate,schema,systemPrompt})=>{
      assert.equal(schema,null);
      controlledRequests.push({articles:candidate.articles,systemPrompt});
      return reply(candidate.articles.map(archive));
    }});
  assert.equal((await controlled.requestBatch(packets)).size,13);
  assert.ok(controlled.snapshot().attempts.every(a=>a.transport==='json_with_local_validation'));
}
assert.deepEqual(controlledRequests.map(r=>r.articles.length),[...Array(13).fill(1),2,2,2,2,2,2,1]);
assert.deepEqual(controlledRequests.slice(0,13).flatMap(r=>r.articles),controlledRequests.slice(13).flatMap(r=>r.articles));
assert.equal(new Set(controlledRequests.map(r=>r.systemPrompt)).size,1);
console.log('Batch checks passed: scoped evidence, missing and duplicate IDs, bounded split retry, re-planning and article 13.');
