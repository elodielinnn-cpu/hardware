import { adapters, requestProvider } from '../cloud-homepage-review-ab/providers.mjs';
import { compactPacket, compactReviewSchema, hydrateReview } from './compact-review.mjs';

const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const tokenEstimate = value=>{
  const han = value.match(/\p{Script=Han}/gu)?.length || 0;
  return Math.ceil((value.length-han)/3+han*1.25);
};
const stopStatuses = new Set([400,401,403,404,429]);
const transientStatuses = new Set([408,500,502,503,504]);

export function createReviewRelay({providers,prompt,fetchImpl=fetch,sleepImpl=sleep,now=Date.now,
  timeBudgetMs=600000,rateWaitMs=30000,timeoutMs=45000,invoke=requestProvider}) {
  const start = now();
  const elapsed = ()=>now()-start;
  let rateWaitLeft = rateWaitMs;
  const stats = Object.fromEntries(providers.map(e=>[e.name,{modelId:e.config.modelId,budget:{calls:e.maxCalls,inputTokens:e.inputBudget,outputTokens:e.outputBudget},calls:0,
    inputTokens:0,outputTokens:0,completed:0,rateLimits:0,latencyMs:0,waitMs:0,lastStarted:null,stopReason:''}]));
  const events=[];
  const attempts=[];
  const tokenWindows=new Map();
  let activeProvider=0;
  const budgetFits = (e,s,estimate)=>s.calls<e.maxCalls && s.inputTokens+estimate<=e.inputBudget
    && e.outputBudget-s.outputTokens>=e.minCompletion;
  const hasCapacity = (e,s)=>s.calls<e.maxCalls && s.inputTokens<e.inputBudget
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
  const tokenSpacing = (e,estimatedUse)=>{
    if (!e.tokensPerMinute) return 0;
    const time=now();
    const entries=(tokenWindows.get(e.name) || []).filter(entry=>time-entry.at<60000);
    tokenWindows.set(e.name,entries);
    let used=entries.reduce((sum,entry)=>sum+entry.tokens,0);
    for (const entry of entries) {
      if (used+estimatedUse<=e.tokensPerMinute) break;
      used-=entry.tokens;
      if (used+estimatedUse<=e.tokensPerMinute) return Math.max(0,entry.at+60000-time+100);
    }
    return 0;
  };
  const snapshot = ()=>({elapsedMs:elapsed(),providers:Object.fromEntries(Object.entries(stats).map(([name,{lastStarted,...s}])=>[name,s])),events:[...events],attempts:[...attempts]});

  async function request(packet,_maxOutput,_attempt,supplement) {
    const input = compactPacket(packet,supplement);
    const estimate = tokenEstimate(JSON.stringify(input)+prompt+JSON.stringify(compactReviewSchema));
    const choices = supplement?.provider ? providers.filter(e=>e.name===supplement.provider) : providers.slice(activeProvider);
    let failure;
    for (const e of choices) {
      const s=stats[e.name];
      if (s.stopReason) continue;
      if (!e.apiKey) { exhaust(e,s,'missing_api_key',packet.candidateId); continue; }
      if (!hasCapacity(e,s) || !budgetFits(e,s,estimate)) {
        if (!hasCapacity(e,s) || s.calls>0) exhaust(e,s,'provider_budget',packet.candidateId);
        else failure={type:'input_exceeds_provider_budget'};
        continue;
      }
      const estimatedUse=estimate+Math.min(e.completionCap,e.outputBudget-s.outputTokens);
      if (e.tokensPerMinute && estimatedUse>e.tokensPerMinute) {
        failure={type:'input_exceeds_free_token_rate'};
        continue;
      }
      for (;;) {
        const cadence = s.lastStarted===null ? 0 : Math.max(0,(e.minimumIntervalMs ?? adapters[e.name].minimumIntervalMs)-(now()-s.lastStarted));
        const spacing = Math.max(cadence,tokenSpacing(e,estimatedUse));
        if (elapsed()+spacing+1000>=timeBudgetMs) return {deferred:true,reason:'run_time_budget'};
        if (!budgetFits(e,s,estimate)) { exhaust(e,s,'provider_budget',packet.candidateId); break; }
        await wait(s,spacing);
        s.lastStarted=now();
        s.calls++;
        const response=await invoke({provider:e.name,providerConfig:e.config,schema:compactReviewSchema,systemPrompt:prompt,
          candidate:input,apiKey:e.apiKey,fetchImpl,timeoutMs:Math.min(timeoutMs,timeBudgetMs-elapsed()),maxRetries:0,
          maxOutputTokens:Math.min(e.completionCap,e.outputBudget-s.outputTokens)});
        s.inputTokens+=response.usage?.inputTokens || 0;
        s.outputTokens+=response.usage?.outputTokens || 0;
        s.latencyMs+=response.requestLatencyMs || 0;
        if (e.tokensPerMinute && (response.usage?.inputTokens || response.usage?.outputTokens)) {
          const entries=tokenWindows.get(e.name) || [];
          entries.push({at:s.lastStarted,tokens:(response.usage?.inputTokens || 0)+(response.usage?.outputTokens || 0)});
          tokenWindows.set(e.name,entries);
        }
        const error=response.error;
        attempts.push({provider:e.name,candidateId:packet.candidateId,kind:supplement?'supplement':'initial',
          httpStatus:error?.status || null,finishReason:response.finishReason || null,
          inputTokens:response.usage?.inputTokens || 0,outputTokens:response.usage?.outputTokens || 0,
          latencyMs:response.requestLatencyMs || 0});
        if (error?.status===429) {
          s.rateLimits++;
          const time=error.rateLimit?.retryAfterMs ?? 0;
          if (error.rateLimit?.kind!=='daily_or_account' && time>0 && time<=rateWaitLeft
            && elapsed()+time+1000<timeBudgetMs && s.calls<e.maxCalls) {
            rateWaitLeft-=time;
            await wait(s,time);
            continue;
          }
          exhaust(e,s,error.rateLimit?.kind==='daily_or_account'?'daily_or_account_quota':'rate_limit_wait_exceeded',packet.candidateId);
          break;
        }
        if (error) {
          failure={type:error.type || 'provider_error',status:error.status || null};
          if (stopStatuses.has(error.status)) exhaust(e,s,error.type==='missing_api_key'?'missing_api_key':'provider_configuration',packet.candidateId);
          if (!supplement && choices.length===1 && !s.stopReason && !transientStatuses.has(error.status) && error.type!=='timeout') {
            return {error:failure,provider:e.name};
          }
          break;
        }
        let parsed;
        if (response.finishReason?.toUpperCase()==='STOP') {
          try { parsed=JSON.parse(response.rawContent); } catch { /* Preserve invalid response diagnostics. */ }
        }
        const modelOutput=hydrateReview(parsed,input);
        if (!modelOutput) {
          failure={type:response.finishReason?.toUpperCase()==='STOP'?'invalid_structured_output':response.finishReason || 'empty_response'};
          break;
        }
        s.completed++;
        if (!supplement) activeProvider=providers.indexOf(e);
        return {...response,provider:e.name,modelOutput,compactOutput:parsed};
      }
      if (!supplement && s.stopReason && providers[activeProvider]===e) activeProvider++;
    }
    if (supplement) return {deferred:true,reason:'supplement_unavailable'};
    if (failure) return {error:failure};
    return {deferred:true,reason:choices.some(e=>stats[e.name].stopReason==='provider_configuration')?'provider_configuration':'providers_exhausted'};
  }
  return {request,snapshot};
}

export function reviewProviders(env,configs,{shadow=false}={}) {
  const positive = (name,fallback)=>{
    const value=env[name]===undefined?fallback:Number(env[name]);
    if (!Number.isSafeInteger(value) || value<0) throw new Error(`Invalid review budget ${name}`);
    return value;
  };
  const gemini={name:'gemini',config:configs.gemini,apiKey:env.GEMINI_API_KEY,maxCalls:positive('GEMINI_RUN_MAX_CALLS',14),
    inputBudget:positive('GEMINI_RUN_INPUT_TOKEN_BUDGET',50000),outputBudget:positive('GEMINI_RUN_OUTPUT_TOKEN_BUDGET',3000),
    completionCap:480,minCompletion:180};
  const groq={name:'groq',config:configs.groqRelay,apiKey:env.GROQ_API_KEY,maxCalls:positive('GROQ_RUN_MAX_CALLS',14),
    inputBudget:positive('GROQ_RUN_INPUT_TOKEN_BUDGET',50000),outputBudget:positive('GROQ_RUN_OUTPUT_TOKEN_BUDGET',6000),
    completionCap:680,minCompletion:300,tokensPerMinute:configs.groqRelay.freeTier?.limits?.tokensPerMinute};
  return shadow || (env.NEWS_GROQ_FAILOVER==='true' && groq.apiKey) ? [gemini,groq] : [gemini];
}
