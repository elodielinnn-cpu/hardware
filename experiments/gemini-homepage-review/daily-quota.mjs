import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const minute = 60000;
const day = 24*60*minute;
const pacific = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',dateStyle:'short'});
const pacificDay = time=>pacific.format(time);
export const quotaPath = 'outputs/gemini-homepage-review/provider-quota.json';

export function openReviewQuota(path = quotaPath, now = Date.now) {
  const state = JSON.parse(readFileSync(path,'utf8'));
  if (state.version!==1 || !Array.isArray(state.calls) || !Array.isArray(state.blocks)) {
    throw new Error('Invalid provider quota ledger');
  }
  state.calls=state.calls.filter(call=>now()-call.at<2*day);
  state.blocks=state.blocks.filter(block=>block.until>now());
  const save = ()=>{
    const temporary = path+'.pending';
    writeFileSync(temporary,JSON.stringify(state)+'\n');
    renameSync(temporary,path);
  };
  const recent = (provider,time)=>state.calls.filter(call=>call.provider===provider.name
    && (provider.name==='gemini'?pacificDay(call.at)===pacificDay(time):time-call.at<day));
  const quotaUsed = (provider,time)=>recent(provider,time).reduce((total,call)=>({
    calls:total.calls+1,inputTokens:total.inputTokens+call.input,outputTokens:total.outputTokens+call.output
  }),{calls:0,inputTokens:0,outputTokens:0});
  return {
    inspect(provider,estimate,cap) {
      const time=now();
      const used=quotaUsed(provider,time);
      const limits=provider.daily;
      const block=state.blocks.find(entry=>entry.provider===provider.name && entry.until>time);
      if (block) return {reason:'provider_daily_cooldown'};
      if (used.calls>=limits.calls) return {reason:'daily_request_budget'};
      const available=limits.tokens-used.inputTokens-used.outputTokens;
      const maxOutput=Math.min(cap,available-estimate);
      if (maxOutput<provider.minCompletion) return {reason:'daily_token_budget',articleSpecific:available>=provider.minCompletion};
      let waitMs=0;
      const entries=state.calls.filter(call=>call.provider===provider.name && time-call.at<minute);
      const toTokens = call=>call.input+(provider.name==='groq'?call.output:0);
      const estimateInWindow=estimate+(provider.name==='groq'?maxOutput:0);
      const tokenLimit=provider.tokensPerMinute || Infinity;
      if (estimateInWindow>tokenLimit) return {reason:'input_exceeds_free_token_rate',articleSpecific:true};
      let calls=entries.length;
      let tokens=entries.reduce((sum,entry)=>sum+toTokens(entry),0);
      for (const entry of entries) {
        if (calls<provider.requestsPerMinute && tokens+estimateInWindow<=tokenLimit) break;
        calls--;
        tokens-=toTokens(entry);
        waitMs=Math.max(waitMs,entry.at+minute-time+100);
      }
      return {maxOutput,waitMs};
    },
    reserve(provider,input,output) {
      const call={provider:provider.name,at:now(),input,output};
      state.calls.push(call);
      save();
      return call;
    },
    settle(call,response) {
      if (Number.isInteger(response.usage?.inputTokens) && response.usage.inputTokens>0) {
        call.input=response.usage.inputTokens;
        call.output=response.usage.outputTokens || 0;
      } else if (response.error?.status===429) {
        call.input=0;
        call.output=0;
      }
      if (response.error?.rateLimit?.kind==='daily_or_account') {
        const providerReset=response.error.rateLimit.dailyResetMs;
        let reset=day;
        if (call.provider==='gemini') {
          reset=minute;
          while (pacificDay(call.at+reset)===pacificDay(call.at)) reset+=minute;
        }
        state.blocks.push({provider:call.provider,until:call.at+(providerReset || reset)});
      }
      save();
    },
    usage(provider) { return quotaUsed(provider,now()); }
  };
}

export function reviewTimeBudget(env) {
  const minutes=Number(env.NEWS_REVIEW_MINUTES || 30);
  if (!Number.isSafeInteger(minutes) || minutes<1 || minutes>35) throw new Error('NEWS_REVIEW_MINUTES must be between 1 and 35');
  return minutes*minute;
}
