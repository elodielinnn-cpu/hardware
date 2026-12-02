import { adapters, requestProvider } from '../cloud-homepage-review-ab/providers.mjs';
import { compactPacket, compactReviewSchema, hydrateReview } from './compact-review.mjs';

const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const tokenEstimate = value=>{
  const han = value.match(/\p{Script=Han}/gu)?.length || 0;
  return Math.ceil((value.length-han)/3+han*1.25);
};
const stopStatuses = new Set([400,401,403,404,429]);
const transientStatuses = new Set([408,500,502,503,504]);
const truncated = new Set(['MAX_TOKENS','LENGTH']);
const shortReply = '\nPrevious output was truncated. Return only the single strongest fact, with a short change (at most 100 characters) and at most three citations. Keep every field of the schema.';

export function createReviewRelay({providers,prompt,quota,fetchImpl=fetch,sleepImpl=sleep,now=Date.now,
  timeBudgetMs=1800000,rateWaitMs=30000,timeoutMs=45000,invoke=requestProvider}) {
  const start = now();
  const elapsed = ()=>now()-start;
  let rateWaitLeft = rateWaitMs;
  const stats = Object.fromEntries(providers.map(e=>[e.name,{modelId:e.config.modelId,budget:{calls:e.maxCalls,inputTokens:e.inputBudget,outputTokens:e.outputBudget},calls:0,
    inputTokens:0,outputTokens:0,completed:0,rateLimits:0,latencyMs:0,waitMs:0,lastStarted:null,stopReason:''}]));
  const events=[];
  const attempts=[];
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
    return [provider.name,{...s,...(quota?{dailyLimits:provider.daily,dailyUsage:quota.usage(provider)}:{})}];
  })),events:[...events],attempts:[...attempts]});

  async function request(packet,_maxOutput,_attempt,supplement) {
    const input = compactPacket(packet,supplement);
    const estimate = tokenEstimate(JSON.stringify(input)+prompt+JSON.stringify(compactReviewSchema));
    const choices = supplement?.provider ? providers.filter(e=>e.name===supplement.provider) : providers.slice(activeProvider);
    let failure;
    let deferredReason;
    for (const e of choices) {
      const s=stats[e.name];
      if (s.stopReason) continue;
      if (e.unavailableReason || !e.apiKey) { exhaust(e,s,e.unavailableReason || 'missing_api_key',packet.candidateId); continue; }
      if (!hasCapacity(e,s) || !budgetFits(e,s,estimate)) {
        if (!hasCapacity(e,s) || s.calls>0) exhaust(e,s,'provider_budget',packet.candidateId);
        else failure={type:'input_exceeds_provider_budget'};
        continue;
      }
      let compactRetry = false;
      for (;;) {
        const promptEstimate = estimate+(compactRetry?tokenEstimate(shortReply):0);
        const cap=Math.min(e.completionCap,e.outputBudget-s.outputTokens);
        const daily=quota?.inspect(e,promptEstimate,cap);
        if (daily?.reason) {
          deferredReason=daily.reason;
          if (!daily.articleSpecific) exhaust(e,s,daily.reason,packet.candidateId);
          if (compactRetry) failure={type:'output_truncated_retry_budget'};
          break;
        }
        const maxOutput=daily?.maxOutput ?? cap;
        const cadence = s.lastStarted===null ? 0 : Math.max(0,(e.minimumIntervalMs ?? adapters[e.name].minimumIntervalMs)-(now()-s.lastStarted));
        const spacing = Math.max(cadence,daily?.waitMs || 0);
        if (elapsed()+spacing+1000>=timeBudgetMs) {
          return compactRetry ? {error:{type:'output_truncated_retry_budget'},provider:e.name} : {deferred:true,reason:'run_time_budget'};
        }
        if (!budgetFits(e,s,promptEstimate)) {
          exhaust(e,s,'provider_budget',packet.candidateId);
          if (compactRetry) return {error:{type:'output_truncated_retry_budget'},provider:e.name};
          break;
        }
        await wait(s,spacing);
        s.lastStarted=now();
        s.calls++;
        const reservation=quota?.reserve(e,promptEstimate,maxOutput);
        const response=await invoke({provider:e.name,providerConfig:e.config,schema:compactReviewSchema,systemPrompt:compactRetry?prompt+shortReply:prompt,
          candidate:input,apiKey:e.apiKey,fetchImpl,timeoutMs:Math.min(timeoutMs,timeBudgetMs-elapsed()),maxRetries:0,
          maxOutputTokens:maxOutput});
        if (reservation) quota.settle(reservation,response);
        s.inputTokens+=response.usage?.inputTokens || 0;
        s.outputTokens+=response.usage?.outputTokens || 0;
        s.latencyMs+=response.requestLatencyMs || 0;
        const error=response.error;
        attempts.push({provider:e.name,candidateId:packet.candidateId,kind:compactRetry?'truncation_retry':supplement?'supplement':'initial',
          httpStatus:error?.status || null,finishReason:response.finishReason || null,
          inputTokens:response.usage?.inputTokens || 0,outputTokens:response.usage?.outputTokens || 0,
          latencyMs:response.requestLatencyMs || 0});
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
          failure={type:error.type || 'provider_error',status:error.status || null};
          if (stopStatuses.has(error.status)) exhaust(e,s,error.type==='missing_api_key'?'missing_api_key':'provider_configuration',packet.candidateId);
          if (compactRetry) return {error:failure,provider:e.name};
          if (!supplement && choices.length===1 && !s.stopReason && !transientStatuses.has(error.status) && error.type!=='timeout') {
            return {error:failure,provider:e.name};
          }
          break;
        }
        let parsed;
        if (truncated.has(response.finishReason?.toUpperCase())) {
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
        attempts.at(-1).completed=true;
        if (!supplement) activeProvider=providers.indexOf(e);
        return {...response,provider:e.name,modelOutput,compactOutput:parsed};
      }
      if (!supplement && s.stopReason && providers[activeProvider]===e) activeProvider++;
    }
    if (supplement) return {deferred:true,reason:'supplement_unavailable'};
    if (failure) return {error:failure};
    const stop=choices.map(e=>stats[e.name].stopReason).find(Boolean);
    return {deferred:true,reason:deferredReason || stop || 'providers_exhausted'};
  }
  return {request,snapshot};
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
