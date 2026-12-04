import { adapters, requestProvider } from '../cloud-homepage-review-ab/providers.mjs';
import { compactPacket, compactReviewSchema, hydrateReview,
  compactBatch, batchReviewSchema, parseBatchReview, maxBatchArticles } from './compact-review.mjs';

const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const tokenEstimate = value=>{
  const han = value.match(/\p{Script=Han}/gu)?.length || 0;
  return Math.ceil((value.length-han)/3+han*1.25);
};
const stopStatuses = new Set([400,401,403,404,429]);
const transientStatuses = new Set([408,500,502,503,504]);
const truncated = new Set(['MAX_TOKENS','LENGTH']);
const shortReply = '\nPrevious output was truncated. Return only the single strongest fact, with a short change (at most 100 characters) and at most three citations. Keep every field of the schema.';
const repairBatchReply = '\nThe previous reply missed or invalidated some results. Return exactly one result for each article_id in this request and use only the supplied paragraph IDs.';
const batchInstructions = '\nReview each article independently. Return one result per supplied article_id. Use only that article’s sentences, scoped paragraph_id values, actors, numbers and allowed product_ids. The shared products list defines those IDs. Never borrow claims or evidence from another article.';

export function createReviewRelay({providers,prompt,quota,batching=false,batchSize=maxBatchArticles,batchJsonOnly=false,knownBusinessIds,fetchImpl=fetch,sleepImpl=sleep,now=Date.now,
  timeBudgetMs=1800000,rateWaitMs=30000,timeoutMs=45000,invoke=requestProvider}) {
  if (!Number.isInteger(batchSize) || batchSize<1 || batchSize>maxBatchArticles) throw new Error('Invalid review batch size');
  const start = now();
  const elapsed = ()=>now()-start;
  let rateWaitLeft = rateWaitMs;
  const stats = Object.fromEntries(providers.map(e=>[e.name,{modelId:e.config.modelId,budget:{calls:e.maxCalls,inputTokens:e.inputBudget,outputTokens:e.outputBudget},calls:0,
    inputTokens:0,outputTokens:0,visibleOutputTokens:0,thinkingTokens:0,usageBreakdownCalls:0,
    completed:0,rateLimits:0,latencyMs:0,waitMs:0,lastStarted:null,stopReason:''}]));
  const events=[];
  const attempts=[];
  const jsonOnlyProviders=new Set();
  let activeProvider=0;
  const budgetFits = (e,s,estimate)=>s.calls<e.maxCalls && s.inputTokens+estimate<=e.inputBudget
    && e.outputBudget-s.outputTokens>=e.minCompletion;
  const hasCapacity = (e,s)=>s.calls<e.maxCalls && (e.maxCompleted===undefined || s.completed<e.maxCompleted) && s.inputTokens<e.inputBudget
    && e.outputBudget-s.outputTokens>=e.minCompletion;
  const exhaust = (e,s,reason,candidateId)=>{
    s.stopReason=reason;
    events.push({provider:e.name,reason,candidateId});
  };
  const wait = async (s,ms)=>{
    if (!ms) return;
    await sleepImpl(ms);
    s.waitMs+=ms;
  };
  const snapshot = ()=>({elapsedMs:elapsed(),timeBudgetMs,providers:Object.fromEntries(providers.map(provider=>{
    const {lastStarted,...s}=stats[provider.name];
    return [provider.name,{...s,configuredInputTokensPerMinute:provider.tokensPerMinute ?? null,
      ...(quota?{dailyLimits:provider.daily,dailyUsage:quota.usage(provider)}:{})}];
  })),events:[...events],attempts:[...attempts]});

  async function exchange(packets,{supplement,batch=false,repair=false}={}) {
    const packet=packets[0];
    const schema=batch?batchReviewSchema:compactReviewSchema;
    const basePrompt=prompt+(batch?batchInstructions:'');
    const choices = supplement?.provider ? providers.filter(e=>e.name===supplement.provider) : providers.slice(activeProvider);
    let failure;
    let failedGroup;
    let deferredReason;
    for (const e of choices) {
      const s=stats[e.name];
      if (s.stopReason) continue;
      if (e.unavailableReason || !e.apiKey) { exhaust(e,s,e.unavailableReason || 'missing_api_key',packet.candidateId); continue; }
      if (!hasCapacity(e,s)) {
        exhaust(e,s,'provider_budget',packet.candidateId);
        continue;
      }
      let compactRetry = false;
      let serviceRetry = null;
      for (;;) {
        const cadence = s.lastStarted===null ? 0 : Math.max(0,(e.minimumIntervalMs ?? adapters[e.name].minimumIntervalMs)-(now()-s.lastStarted));
        const jsonOnly=batch && e.name==='gemini' && (batchJsonOnly || jsonOnlyProviders.has(e.name));
        const systemPrompt=basePrompt+(compactRetry || repair==='truncated'?shortReply:repair?repairBatchReply:'')
          +(jsonOnly?`\nReturn only JSON matching this contract: ${JSON.stringify(schema)}`:'');
        let plan;
        const availableArticles=serviceRetry?.size ?? (batch?Math.min(packets.length,batchSize,(e.maxCompleted ?? Infinity)-s.completed):1);
        for (let size=availableArticles;size>=(serviceRetry?.size ?? 1);size--) {
          const group=packets.slice(0,size);
          const input=batch?compactBatch(group):compactPacket(packet,supplement);
          const estimate=tokenEstimate(JSON.stringify(input)+systemPrompt+(jsonOnly?'':JSON.stringify(schema)));
          if (size===1) s.smallestEstimatedRequestTokens=Math.min(s.smallestEstimatedRequestTokens ?? Infinity,estimate);
          // The previous per-article cap is a reservation including thinking, plus room for the batch envelope.
          const desired=e.completionCap*size+(batch?32*size+16:0);
          const cap=Math.min(desired,e.outputBudget-s.outputTokens);
          if (!budgetFits(e,s,estimate) || (batch && size>1 && cap<desired)) {
            deferredReason='provider_budget';
            continue;
          }
          const daily=quota?.inspect(e,estimate,cap);
          if (daily?.reason) {
            deferredReason=daily.reason;
            if (!daily.articleSpecific) { exhaust(e,s,daily.reason,packet.candidateId); break; }
            continue;
          }
          const maxOutput=daily?.maxOutput ?? cap;
          if (batch && size>1 && maxOutput<desired) { deferredReason='daily_token_budget'; continue; }
          const spacing=Math.max(cadence,daily?.waitMs || 0,(serviceRetry?.notBefore ?? 0)-now());
          const projectedMs=batch?Math.max(1000,Math.ceil((s.latencyMs/Math.max(1,s.completed) || 1000)*size)):1000;
          if (elapsed()+spacing+projectedMs>=timeBudgetMs) { deferredReason='run_time_budget'; continue; }
          plan={group,input,estimate,maxOutput,spacing};
          break;
        }
        if (!plan) {
          if (compactRetry) failure={type:'output_truncated_retry_budget'};
          break;
        }
        const {group,input,estimate,maxOutput,spacing}=plan;
        await wait(s,spacing);
        s.lastStarted=now();
        s.calls++;
        const reservation=quota?.reserve(e,estimate,maxOutput);
        const response=await invoke({provider:e.name,providerConfig:e.config,schema:jsonOnly?null:schema,systemPrompt,
          candidate:input,apiKey:e.apiKey,fetchImpl,timeoutMs:Math.min(timeoutMs*(batch?Math.min(group.length,3):1),timeBudgetMs-elapsed()),maxRetries:0,
          maxOutputTokens:maxOutput});
        if (reservation) quota.settle(reservation,response);
        s.inputTokens+=response.usage?.inputTokens || 0;
        s.outputTokens+=response.usage?.outputTokens || 0;
        if (Number.isInteger(response.usage?.thinkingTokens)) {
          s.thinkingTokens+=response.usage.thinkingTokens;
          s.visibleOutputTokens+=response.usage.visibleOutputTokens || 0;
          s.usageBreakdownCalls++;
        }
        s.latencyMs+=response.requestLatencyMs || 0;
        const error=response.error;
        const attempt={provider:e.name,candidateId:packet.candidateId,candidateIds:group.map(p=>p.candidateId),
          kind:serviceRetry?'service_retry':compactRetry?'truncation_retry':repair?'batch_repair':supplement?'supplement':'initial',
          httpStatus:error?.status || null,requestIssue:error?.requestIssue || null,
          transport:jsonOnly?'json_with_local_validation':'provider_schema',estimatedInputTokens:estimate,finishReason:response.finishReason || null,
          inputTokens:response.usage?.inputTokens || 0,outputTokens:response.usage?.outputTokens || 0,
          visibleOutputTokens:response.usage?.visibleOutputTokens ?? null,thinkingTokens:response.usage?.thinkingTokens ?? null,
          maxOutputTokens:maxOutput,latencyMs:response.requestLatencyMs || 0};
        attempts.push(attempt);
        if (error?.status===429) {
          s.rateLimits++;
          const time=error.rateLimit?.retryAfterMs ?? 0;
          const alternative=choices.slice(choices.indexOf(e)+1).some(p=>p.apiKey && !p.unavailableReason && !stats[p.name].stopReason);
          if (!compactRetry && error.rateLimit?.kind!=='daily_or_account' && time>0 && (time<=rateWaitLeft || !alternative)
            && elapsed()+time+1000<timeBudgetMs && s.calls<e.maxCalls) {
            rateWaitLeft=Math.max(0,rateWaitLeft-time);
            await wait(s,time);
            continue;
          }
          exhaust(e,s,error.rateLimit?.kind==='daily_or_account'?'daily_or_account_quota':'rate_limit_wait_exceeded',packet.candidateId);
          if (compactRetry) failure={type:'output_truncated_retry_budget'};
          break;
        }
        if (error) {
          if (batch && e.name==='gemini' && error.status===400 && error.requestIssue==='response_schema_rejected' && !jsonOnly) {
            jsonOnlyProviders.add(e.name);
            events.push({provider:e.name,reason:'batch_schema_fallback',candidateId:packet.candidateId});
            continue;
          }
          failure={type:error.requestIssue || error.type || 'provider_error',status:error.status || null};
          failedGroup=group;
          if (error.status===503 && !serviceRetry && !compactRetry && hasCapacity(e,s)) {
            serviceRetry={size:group.length,notBefore:now()+Math.max(1000,error.retryAfterMs ?? 0)};
            continue;
          }
          if (stopStatuses.has(error.status)) exhaust(e,s,error.requestIssue ||
            (error.type==='missing_api_key'?'missing_api_key':'provider_configuration'),packet.candidateId);
          if (compactRetry) return {error:failure,provider:e.name};
          if (!supplement && choices.length===1 && !s.stopReason && !transientStatuses.has(error.status) && error.type!=='timeout') {
            return {error:failure,provider:e.name,group};
          }
          break;
        }
        let parsed;
        const wasTruncated=truncated.has(response.finishReason?.toUpperCase());
        if (batch && (wasTruncated || response.finishReason?.toUpperCase()==='STOP')) {
          const hydrated=parseBatchReview(response.rawContent,input,knownBusinessIds);
          attempt.requestFormat={mode:attempt.transport,envelope:'results',schemaAttached:!jsonOnly};
          attempt.replyShape=hydrated.shape;
          attempt.completedIds=[...hydrated.valid.keys()];
          attempt.missingIds=group.map(p=>p.candidateId).filter(id=>!hydrated.valid.has(id) && !hydrated.invalid.has(id));
          attempt.invalidIds=Object.fromEntries(hydrated.invalid);
          attempt.unknownIds=hydrated.unknown;
          attempt.replyIssue=hydrated.replyIssue;
          s.completed+=hydrated.valid.size;
          activeProvider=providers.indexOf(e);
          return {group,provider:e.name,modelId:response.actualModelId,hydrated,truncated:wasTruncated && hydrated.replyIssue==='invalid_json'};
        }
        if (wasTruncated) {
          if (compactRetry) return {error:{type:'output_truncated_after_retry'},provider:e.name};
          compactRetry=true;
          continue;
        }
        if (response.finishReason?.toUpperCase()==='STOP') {
          try { parsed=JSON.parse(response.rawContent); } catch { /* Preserve invalid response diagnostics. */ }
        }
        const modelOutput=hydrateReview(parsed,input);
        if (!modelOutput) {
          failure={type:response.finishReason?.toUpperCase()==='STOP'?'invalid_structured_output':response.finishReason || 'empty_response'};
          break;
        }
        s.completed++;
        attempt.completed=true;
        attempt.completedIds=[packet.candidateId];
        if (!supplement) activeProvider=providers.indexOf(e);
        return {...response,provider:e.name,modelOutput,compactOutput:parsed};
      }
      if (!supplement && s.stopReason && providers[activeProvider]===e) activeProvider++;
    }
    if (supplement) return {deferred:true,reason:'supplement_unavailable'};
    if (failure) return {error:failure,group:failedGroup};
    const stop=choices.map(e=>stats[e.name].stopReason).find(Boolean);
    return {deferred:true,reason:deferredReason || stop || 'providers_exhausted'};
  }
  const request=(packet,_maxOutput,_attempt,supplement)=>exchange([packet],{supplement});
  async function requestBatch(packets) {
    const results=new Map();
    async function review(queue,repair=false) {
      for (let offset=0;offset<queue.length;) {
        const response=await exchange(queue.slice(offset,offset+batchSize),{batch:true,repair});
        const group=response.group || [queue[offset]];
        offset+=group.length;
        const missing=[];
        for (const packet of group) {
          const id=packet.candidateId;
          const recovered=response.hydrated?.valid.get(id);
          if (recovered) results.set(id,{provider:response.provider,actualModelId:response.modelId,
            modelOutput:recovered.output,compactOutput:recovered.compactOutput});
          else if (!response.hydrated) results.set(id,response);
          else if (repair) results.set(id,{provider:response.provider,error:{
            type:response.hydrated.invalid.get(id) ||
              (response.truncated?'batch_output_truncated':response.hydrated.replyIssue || 'batch_result_missing')
          }});
          else missing.push(packet);
        }
        if (missing.length) {
          const size=response.hydrated.valid.size===0?Math.max(1,Math.floor(group.length/2)):missing.length;
          for (let i=0;i<missing.length;i+=size) await review(missing.slice(i,i+size),response.truncated?'truncated':'invalid_results');
        }
      }
    }
    await review(packets);
    return results;
  }
  return {request,snapshot,...(batching?{requestBatch,maxBatchArticles:batchSize}:{})};
}

export function reviewProviders(env,configs,{shadow=false}={}) {
  const positive = (name,fallback)=>{
    if (!env[name]) return fallback;
    const value=Number(env[name]);
    if (!Number.isSafeInteger(value) || value<1) throw new Error(`Invalid review quota ${name}`);
    return value;
  };
  const dailyGemini=positive('GEMINI_FREE_RPD',0);
  const geminiRpm=positive('GEMINI_FREE_RPM',0);
  const geminiTpm=positive('GEMINI_FREE_INPUT_TPM',0);
  const groqLimits=configs.groqRelay.freeTier?.limits || {};
  const base={maxCalls:Infinity,inputBudget:Infinity,outputBudget:Infinity};
  const gemini={...base,name:'gemini',config:configs.gemini,apiKey:env.GEMINI_API_KEY,
    unavailableReason:env.GEMINI_FREE_PLAN_CONFIRMED!=='true'?'free_plan_unconfirmed':
      (!dailyGemini || !geminiRpm || !geminiTpm)?'free_quota_unconfigured':'',
    daily:{calls:dailyGemini,tokens:Infinity},requestsPerMinute:geminiRpm,tokensPerMinute:geminiTpm,
    completionCap:480,minCompletion:180};
  const groq={...base,name:'groq',config:configs.groqRelay,apiKey:env.GROQ_API_KEY,
    unavailableReason:env.GROQ_FREE_PLAN_CONFIRMED!=='true'?'free_plan_unconfirmed':'',
    daily:{calls:Math.min(positive('GROQ_FREE_RPD',Infinity),groqLimits.requestsPerDay || 0),
      tokens:Math.min(positive('GROQ_FREE_TPD',Infinity),groqLimits.tokensPerDay || 0)},
    requestsPerMinute:Math.min(positive('GROQ_FREE_RPM',Infinity),groqLimits.requestsPerMinute || 0),
    tokensPerMinute:Math.min(positive('GROQ_FREE_TPM',Infinity),groqLimits.tokensPerMinute || 0),
    completionCap:680,minCompletion:300};
  return shadow || (env.NEWS_GROQ_FAILOVER==='true' && groq.apiKey) ? [gemini,groq] : [gemini];
}
