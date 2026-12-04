import { MAX_OUTPUT_TOKENS, redactError } from "./lib.mjs";

export const GROQ_MAX_COMPLETION_TOKENS = 512;
export const GROQ_REASONING_EFFORT = "low";

export function createGroqRequest({ config, schema, systemPrompt, candidate, apiKey, maxOutputTokens = GROQ_MAX_COMPLETION_TOKENS }) {
  return {
    url: config.endpoint,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: config.modelId,
        temperature: 0,
        max_completion_tokens: maxOutputTokens,
        reasoning_effort: GROQ_REASONING_EFFORT,
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: JSON.stringify(candidate) }],
        response_format: { type: "json_schema", json_schema: { name: "homepage_quality_review", strict: true, schema } }
      })
    }
  };
}

export function parseGroqResponse(payload, configuredModel) {
  const outputTokens=payload.usage?.completion_tokens || 0;
  const reasoning=payload.usage?.completion_tokens_details?.reasoning_tokens;
  return {
    rawContent: payload.choices?.[0]?.message?.content || "",
    actualModelId: payload.model || configuredModel,
    usage: { inputTokens: payload.usage?.prompt_tokens || 0, outputTokens,
      ...(Number.isInteger(reasoning)?{thinkingTokens:reasoning,visibleOutputTokens:Math.max(0,outputTokens-reasoning)}:{}) },
    finishReason: payload.choices?.[0]?.finish_reason || null
  };
}

export function createGeminiRequest({ config, schema, systemPrompt, candidate, apiKey, maxOutputTokens = MAX_OUTPUT_TOKENS }) {
  const url = config.endpointTemplate.replace("{model}", encodeURIComponent(config.modelId));
  return {
    url,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(candidate) }] }],
        generationConfig: { temperature: 0, maxOutputTokens, responseMimeType: "application/json",
          ...(schema?{responseJsonSchema:schema}:{}) }
      })
    }
  };
}

export function parseGeminiResponse(payload, configuredModel) {
  const visibleOutputTokens=payload.usageMetadata?.candidatesTokenCount || 0;
  const thinkingTokens=payload.usageMetadata?.thoughtsTokenCount || 0;
  return {
    rawContent: payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "",
    actualModelId: payload.modelVersion || configuredModel,
    usage: { inputTokens: payload.usageMetadata?.promptTokenCount || 0, outputTokens:visibleOutputTokens+thinkingTokens,
      ...(payload.usageMetadata?{visibleOutputTokens,thinkingTokens}:{}) },
    finishReason: payload.candidates?.[0]?.finishReason || null
  };
}

export const adapters = {
  groq: { createRequest: createGroqRequest, parseResponse: parseGroqResponse, minimumIntervalMs: 2100 },
  gemini: { createRequest: createGeminiRequest, parseResponse: parseGeminiResponse, minimumIntervalMs: 6100 }
};

function limitDetails(provider,headers,payload) {
  const hint = headers?.get?.("retry-after");
  let retryAfterMs = hint && /^\d+(?:\.\d+)?$/.test(hint) ? Number(hint)*1000
    : hint ? Math.max(0,Date.parse(hint)-Date.now()) : null;
  const details = Array.isArray(payload.error?.details) ? payload.error.details : [];
  if (!Number.isFinite(retryAfterMs)) {
    const delay = details.find(item=>item["@type"]?.endsWith("RetryInfo"))?.retryDelay;
    if (typeof delay==="string" && /^\d+(?:\.\d+)?s$/.test(delay)) retryAfterMs=Number(delay.slice(0,-1))*1000;
  }
  const quotaNames = details.flatMap(item=>Array.isArray(item.violations) ? item.violations : [])
    .map(item=>[item.quotaId,item.quotaMetric].join(" "));
  const daily = quotaNames.some(name=>/per[_ -]?day|daily/iu.test(name))
    || /(?:per day|daily (?:request|token|limit)|\b[RT]PD\b)/iu.test(payload.error?.message || "")
    || (provider==="groq" && headers?.get?.("x-ratelimit-remaining-requests")==="0");
  const reset = provider==="groq" && daily && headers?.get?.("x-ratelimit-remaining-requests")==="0"
    ? headers.get("x-ratelimit-reset-requests") : "";
  const units={h:3600000,m:60000,s:1000,ms:1};
  const dailyResetMs=/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/u.test(reset || "")
    ? [...reset.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gu)].reduce((sum,[,n,unit])=>sum+Number(n)*units[unit],0)
    : null;
  return {kind:daily?"daily_or_account":"temporary",retryAfterMs:Number.isFinite(retryAfterMs)?retryAfterMs:null,
    ...(dailyResetMs?{dailyResetMs}:{})};
}

function invalidRequestReason(payload) {
  const message=payload.error?.message || '';
  const details=Array.isArray(payload.error?.details)?payload.error.details:[];
  const fields=details.flatMap(d=>Array.isArray(d.fieldViolations)?d.fieldViolations.map(v=>String(v.field || '')):[]);
  if (/response[_ ]?(?:json[_ ]?)?schema|json schema|too many states|schema.{0,70}(?:nested|complex|constraint)/iu.test([message,...fields].join(' '))) return 'response_schema_rejected';
  if (/max[_ ]?(?:completion[_ ]?|output[_ ]?)?tokens|output token limit/iu.test([message,...fields].join(' '))) return 'output_limit_rejected';
  if (/context.{0,40}(?:limit|length)|input.{0,40}token.{0,25}(?:limit|exceed)/iu.test(message)) return 'input_size_rejected';
  return 'invalid_request';
}

export async function requestProvider({ provider, providerConfig, schema, systemPrompt, candidate, apiKey, fetchImpl, timeoutMs, maxRetries, maxOutputTokens, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const adapter = adapters[provider];
  let retryWaitMs = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      const request = adapter.createRequest({ config: providerConfig, schema, systemPrompt, candidate, apiKey, maxOutputTokens });
      const response = await fetchImpl(request.url, { ...request.init, signal: controller.signal });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${redactError(payload.error?.message || response.statusText)}`);
        error.status = response.status;
        if (response.status === 400) error.requestIssue=invalidRequestReason(payload);
        if (response.status === 429) error.rateLimit = limitDetails(provider,response.headers,payload);
        if (response.status === 503) error.retryAfterMs = limitDetails(provider,response.headers,payload).retryAfterMs;
        error.failedGeneration = payload.error?.failed_generation ? redactError(payload.error.failed_generation) : null;
        if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
          const waitMs = Math.min(30_000, Number(response.headers?.get?.("retry-after")) * 1000 || 1000 * (attempt + 1));
          retryWaitMs += waitMs;
          await sleepImpl(waitMs);
          continue;
        }
        throw error;
      }
      return { ...adapter.parseResponse(payload, providerConfig.modelId), requestLatencyMs: Date.now() - startedAt, retryCount: attempt, retryWaitMs };
    } catch (error) {
      if (error.name === "AbortError") return { error: { type: "timeout", message: "request timed out" }, requestLatencyMs: Date.now() - startedAt, retryCount: attempt, retryWaitMs };
      if (attempt >= maxRetries || ![429, 500, 502, 503, 504].includes(error.status)) return { error: { type: "http", status: error.status || null, message: redactError(error.message), failedGeneration: error.failedGeneration || null, rateLimit:error.rateLimit,requestIssue:error.requestIssue,retryAfterMs:error.retryAfterMs }, requestLatencyMs: Date.now() - startedAt, retryCount: attempt, retryWaitMs };
    } finally {
      clearTimeout(timeout);
    }
  }
}
