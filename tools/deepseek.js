'use strict';
// Dual-provider LLM client (OpenRouter + DeepSeek API) with TLS keep-alive pooling,
// prompt caching (explicit cache_control + automatic prefix caching), reasoning safeguards,
// structured JSON helpers, and token/cache usage telemetry.
const https = require('https');
const crypto = require('crypto');
const { resolveModelSpec } = require('./models');

const keepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 20000,
  maxSockets: 48,
  maxFreeSockets: 20,
});

function createEmptyUsage() {
  return {
    calls: 0,
    errors: 0,
    cacheHits: 0,
    promptTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    estCostUsd: 0,
    byModel: {},
  };
}

let usageStats = createEmptyUsage();
let onUsageCallback = null;
let onTraceCallback = null;
// Runtime capability memory for custom/unlisted OpenRouter models that reject reasoning.enabled=false.
const mandatoryReasoningModels = new Set();

function setOnUsageCallback(fn) {
  onUsageCallback = typeof fn === 'function' ? fn : null;
}

function setOnTraceCallback(fn) {
  onTraceCallback = typeof fn === 'function' ? fn : null;
}

function hashPrompt(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function extractPromptParts(messages) {
  let systemPromptText = '';
  let stableBoardPrompt = '';
  let dynamicUserPrompt = '';
  for (const m of (messages || [])) {
    if (!m) continue;
    if (m.role === 'system') {
      systemPromptText = typeof m.content === 'string' ? m.content : '';
    } else if (m.role === 'user') {
      if (Array.isArray(m.parts)) {
        const cachedParts = m.parts.filter((p) => p && p.cacheable && p.text).map((p) => String(p.text));
        const dynParts = m.parts.filter((p) => p && !p.cacheable && p.text).map((p) => String(p.text));
        stableBoardPrompt = cachedParts.join('\n\n');
        dynamicUserPrompt = dynParts.join('\n\n');
      } else {
        dynamicUserPrompt = String(m.content || '');
      }
    }
  }
  return {
    systemPromptHash: systemPromptText ? hashPrompt(systemPromptText) : '',
    systemPromptText,
    stableBoardPrompt,
    dynamicUserPrompt,
  };
}

function recordUsage(spec, usage) {
  if (!usage || typeof usage !== 'object') return null;
  const prompt = Number(usage.prompt_tokens || usage.input_tokens || 0) || 0;
  const completion = Number(usage.completion_tokens || usage.output_tokens || 0) || 0;
  const reasoning = Number(
    (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) ??
    usage.reasoning_tokens ??
    0
  ) || 0;
  const cached = Number(
    (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) ??
    usage.prompt_cache_hit_tokens ??
    usage.cache_read_input_tokens ??
    0
  ) || 0;
  const cacheWrite = Number(
    (usage.prompt_tokens_details && usage.prompt_tokens_details.cache_write_tokens) ??
    usage.cache_creation_input_tokens ??
    0
  ) || 0;
  const nonCached = Math.max(0, prompt - cached);
  const cost = (typeof usage.cost === 'number' && Number.isFinite(usage.cost))
    ? usage.cost
    : ((nonCached * (spec.inPerM || 0) + cached * (spec.cacheReadPerM || spec.inPerM || 0) + completion * (spec.outPerM || 0)) / 1e6);

  const delta = {
    modelId: spec.id,
    modelName: spec.name,
    provider: spec.provider,
    calls: 1,
    cacheHits: cached > 0 ? 1 : 0,
    promptTokens: prompt,
    cachedTokens: cached,
    cacheWriteTokens: cacheWrite,
    completionTokens: completion,
    reasoningTokens: reasoning,
    estCostUsd: cost,
  };
  applyUsageDelta(usageStats, delta);
  if (onUsageCallback) {
    try { onUsageCallback(delta); } catch (_) {}
  }
  return delta;
}

function applyUsageDelta(target, delta) {
  if (!target || !delta) return;
  target.calls += Number(delta.calls || 0);
  target.errors += Number(delta.errors || 0);
  target.cacheHits += Number(delta.cacheHits || 0);
  target.promptTokens += Number(delta.promptTokens || 0);
  target.cachedTokens += Number(delta.cachedTokens || 0);
  target.cacheWriteTokens += Number(delta.cacheWriteTokens || 0);
  target.completionTokens += Number(delta.completionTokens || 0);
  target.reasoningTokens = (target.reasoningTokens || 0) + Number(delta.reasoningTokens || 0);
  target.estCostUsd += Number(delta.estCostUsd || 0);
  if (delta.modelId) {
    const m = target.byModel[delta.modelId] || (target.byModel[delta.modelId] = {
      name: delta.modelName || delta.modelId,
      provider: delta.provider || 'openrouter',
      calls: 0,
      cacheHits: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      estCostUsd: 0,
    });
    m.calls += Number(delta.calls || 0);
    m.cacheHits += Number(delta.cacheHits || 0);
    m.promptTokens += Number(delta.promptTokens || 0);
    m.cachedTokens += Number(delta.cachedTokens || 0);
    m.completionTokens += Number(delta.completionTokens || 0);
    m.reasoningTokens = (m.reasoningTokens || 0) + Number(delta.reasoningTokens || 0);
    m.estCostUsd += Number(delta.estCostUsd || 0);
  }
}

function getUsageStats() {
  return {
    ...usageStats,
    cacheHitRate: usageStats.promptTokens > 0
      ? Number(((usageStats.cachedTokens / usageStats.promptTokens) * 100).toFixed(1))
      : 0,
    estCostUsd: Number(usageStats.estCostUsd.toFixed(6)),
    byModel: JSON.parse(JSON.stringify(usageStats.byModel)),
  };
}

function resetUsageStats() {
  usageStats = createEmptyUsage();
}

function mergeUsageDelta(delta) {
  applyUsageDelta(usageStats, delta);
}


function providerKey(provider) {
  if (process.env.AI_OFFLINE === '1') return '';
  const key = provider === 'openrouter' ? process.env.OPENROUTER_API_KEY
    : provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : '';
  return (key || '').trim();
}

function providerAvailable(spec) {
  return Boolean(providerKey(typeof spec === 'string' ? spec : spec.provider));
}

function requireProvider(spec) {
  const key = providerKey(spec.provider);
  if (key) return key;
  const message = process.env.AI_OFFLINE === '1'
    ? 'Offline mode is enabled'
    : spec.provider.toUpperCase() + '_API_KEY is not set';
  throw Object.assign(new Error(message), { code: 'AI_UNAVAILABLE' });
}

function formatMessagesForProvider(messages, spec, useCache) {
  const explicitCache = Boolean(useCache && spec.provider === 'openrouter' && spec.cacheMode === 'explicit');
  return (messages || []).map((m) => {
    if (Array.isArray(m.parts)) {
      if (explicitCache) {
        return {
          role: m.role,
          content: m.parts.filter((p) => p && p.text).map((p) => {
            const blk = { type: 'text', text: String(p.text) };
            if (p.cacheable) blk.cache_control = { type: 'ephemeral' };
            return blk;
          }),
        };
      }
      return {
        role: m.role,
        content: m.parts.filter((p) => p && p.text).map((p) => String(p.text)).join('\n\n'),
      };
    }
    if (explicitCache && m.cacheable && typeof m.content === 'string' && m.content.length >= 200) {
      return {
        role: m.role,
        content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
      };
    }
    return { role: m.role, content: String(m.content || '') };
  });
}

function chatOnce(messages, {
  model,
  maxTokens = 140,
  temperature = 0.85,
  timeout = 22000,
  json = false,
  topP,
  presencePenalty,
  frequencyPenalty,
  effort,
  reasoning,
  cache = true,
  sessionId,
  _traceSink,
} = {}) {
  const spec = resolveModelSpec(model || process.env.DEFAULT_AI_MODEL || 'deepseek:deepseek-flash');
  const isOR = spec.provider === 'openrouter';
  const apiKey = requireProvider(spec);

  const useCache = Boolean(cache && process.env.PROMPT_CACHE !== '0');
  const formatted = formatMessagesForProvider(messages, spec, useCache);

  return new Promise((resolve, reject) => {
    const learnedMandatory = isOR && mandatoryReasoningModels.has(spec.id);
    const minTokFloor = Math.max(spec.minMaxTokens || 0, learnedMandatory ? 2048 : 0);
    const effectiveMaxTokens = minTokFloor ? Math.max(maxTokens, minTokFloor) : maxTokens;
    const minTimeFloor = Math.max(spec.minTimeoutMs || 0, learnedMandatory ? 35000 : 0);
    const effectiveTimeout = minTimeFloor ? Math.max(timeout, minTimeFloor) : timeout;
    const payload = {
      model: spec.apiModel,
      messages: formatted,
      max_tokens: effectiveMaxTokens,
      temperature,
      stream: false,
    };
    if (json) payload.response_format = { type: 'json_object' };
    if (typeof topP === 'number') payload.top_p = topP;

    const skipPenalties = isOR && /^(anthropic|google)\//i.test(spec.apiModel);
    if (!skipPenalties && typeof presencePenalty === 'number') payload.presence_penalty = presencePenalty;
    if (!skipPenalties && typeof frequencyPenalty === 'number') payload.frequency_penalty = frequencyPenalty;

    if (isOR) {
      if (reasoning !== undefined) {
        if (reasoning !== null) payload.reasoning = reasoning;
      } else if (effort) {
        payload.reasoning = { effort };
      } else if (spec.reasoningMode) {
        payload.reasoning = { effort: spec.reasoningMode };
      } else if (learnedMandatory) {
        payload.reasoning = { effort: 'low' };
      } else {
        // Keep non-mandatory models snappy and prevent reasoning tokens from eating small max_tokens caps.
        payload.reasoning = { enabled: false };
      }
      if (sessionId) payload.user = String(sessionId).slice(0, 64);
    } else {
      if (effort) {
        payload.reasoning_effort = effort;
      } else {
        // DeepSeek V4.1 Flash / V4 Pro default to thinking mode; disable thinking for fast structured JSON turns.
        payload.thinking = { type: 'disabled' };
      }
    }

    if (_traceSink) {
      _traceSink.httpAttempts = (_traceSink.httpAttempts || 0) + 1;
      _traceSink.requestParams = {
        temperature,
        maxTokens: effectiveMaxTokens,
        topP: typeof topP === 'number' ? topP : null,
        json: Boolean(json),
        reasoning: payload.reasoning || payload.thinking || null,
        cacheEnabled: useCache,
      };
    }

    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
      'Content-Length': Buffer.byteLength(body),
    };
    if (isOR) {
      headers['HTTP-Referer'] = 'http://127.0.0.1:8787';
      headers['X-Title'] = 'Mafia Server';
    }

    const req = https.request({
      hostname: isOR ? 'openrouter.ai' : 'api.deepseek.com',
      path: isOR ? '/api/v1/chat/completions' : '/chat/completions',
      method: 'POST',
      agent: keepAliveAgent,
      headers,
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j.error) {
            const err = new Error('api(' + spec.id + '): ' + JSON.stringify(j.error).slice(0, 260));
            err.statusCode = res.statusCode;
            err.rawError = j.error;
            return reject(err);
          }
          const delta = j.usage ? recordUsage(spec, j.usage) : null;
          const choice = j.choices && j.choices[0];
          const msg = choice && choice.message;
          const c = msg && msg.content;
          if (_traceSink) {
            if (delta) {
              const prev = _traceSink.usage || { promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, reasoningTokens: 0, estCostUsd: 0 };
              _traceSink.usage = {
                promptTokens: prev.promptTokens + delta.promptTokens,
                cachedTokens: prev.cachedTokens + delta.cachedTokens,
                cacheWriteTokens: prev.cacheWriteTokens + delta.cacheWriteTokens,
                completionTokens: prev.completionTokens + delta.completionTokens,
                reasoningTokens: prev.reasoningTokens + (delta.reasoningTokens || 0),
                estCostUsd: prev.estCostUsd + delta.estCostUsd,
              };
            }
            const rTxt = msg && (msg.reasoning || msg.reasoning_content);
            if (typeof rTxt === 'string' && rTxt.trim()) _traceSink.reasoningText = rTxt.trim().slice(0, 4000);
            _traceSink.lastFinishReason = (choice && choice.finish_reason) || null;
          }
          if (typeof c !== 'string' || !c.trim()) {
            const err = new Error('empty content(' + spec.id + ') finish=' + (choice && choice.finish_reason) + ' ' + d.slice(0, 220));
            err.emptyContent = true;
            err.finishReason = choice && choice.finish_reason;
            err.hadReasoning = Boolean(msg && (msg.reasoning || msg.reasoning_content) || (delta && delta.reasoningTokens > 0));
            return reject(err);
          }
          resolve(c.trim());
        } catch (e) {
          reject(new Error('parse(' + spec.id + ') ' + e.message + ' ' + d.slice(0, 220)));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(effectiveTimeout, () => { req.destroy(new Error('timeout(' + spec.id + ')')); });
    req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function emitTrace(messages, spec, opts, sink, { rawResponse = '', parsedJson = null, ok = true, error = null, attempts = 1, latencyMs = 0 }) {
  if (!onTraceCallback || opts.trace === false) return;
  try {
    const parts = extractPromptParts(messages);
    onTraceCallback({
      ts: new Date().toISOString(),
      meta: opts.meta || {},
      modelId: spec.id,
      apiModel: spec.apiModel,
      modelName: spec.name,
      provider: spec.provider,
      cacheMode: spec.cacheMode,
      requestParams: sink.requestParams || null,
      ...parts,
      rawResponse: String(rawResponse || ''),
      reasoningText: sink.reasoningText || '',
      parsedJson: parsedJson || null,
      parsedThought: parsedJson && parsedJson.thought ? String(parsedJson.thought) : '',
      latencyMs,
      attempts,
      ok,
      error: error ? String(error) : null,
      usage: sink.usage || null,
    });
  } catch (_) {}
}

async function chat(messages, opts = {}) {
  let maxAttempts = opts.retries !== undefined ? Number(opts.retries) + 1 : 2;
  const spec = resolveModelSpec(opts.model || process.env.DEFAULT_AI_MODEL || 'deepseek:deepseek-flash');
  requireProvider(spec);
  const sink = opts._traceSink || {};
  let curOpts = { ...opts, _traceSink: sink };
  const t0 = Date.now();
  let lastErr;
  let usedAttempts = 0;
  let learnedBonusGranted = false;
  for (let i = 0; i < maxAttempts; i++) {
    usedAttempts = i + 1;
    try {
      const out = await chatOnce(messages, curOpts);
      if (!opts._deferTrace) {
        emitTrace(messages, spec, opts, sink, { rawResponse: out, ok: true, attempts: sink.httpAttempts || usedAttempts, latencyMs: Date.now() - t0 });
      }
      return out;
    } catch (e) {
      lastErr = e;
      // Adaptive OpenRouter fallback: learn mandatory-reasoning models & expand max_tokens on length truncation
      if (spec.provider === 'openrouter') {
        const em = String(e.message || '');
        if (/reason|effort|thinking/i.test(em) && e.statusCode === 400) {
          mandatoryReasoningModels.add(spec.id);
          // Do not consume our real retry budget on one-time capability discovery
          if (!learnedBonusGranted) { learnedBonusGranted = true; maxAttempts++; }
          curOpts = {
            ...curOpts,
            reasoning: { effort: 'low' },
            maxTokens: Math.max(curOpts.maxTokens || 140, spec.minMaxTokens || 0, 2048),
            timeout: Math.max(curOpts.timeout || 22000, spec.minTimeoutMs || 0, 35000),
          };
        } else if (e.emptyContent && i + 1 < maxAttempts) {
          const curCap = Number(sink.requestParams?.maxTokens || curOpts.maxTokens || 140);
          curOpts = {
            ...curOpts,
            reasoning: { effort: spec.reasoningMode || 'low' },
            maxTokens: Math.min(4096, Math.max(curCap * 2, 2400)),
            timeout: Math.max(curOpts.timeout || 22000, 35000),
          };
        } else if (/cache_control/i.test(em) && e.statusCode === 400 && i + 1 < maxAttempts) {
          curOpts = { ...curOpts, cache: false };
        }
      }
      if (i + 1 < maxAttempts) await sleep(200 + i * 250);
    }
  }
  usageStats.errors++;
  if (!opts._deferTrace) {
    emitTrace(messages, spec, opts, sink, { ok: false, error: lastErr?.message || 'error', attempts: sink.httpAttempts || usedAttempts, latencyMs: Date.now() - t0 });
  }
  throw lastErr;
}

function extractJsonObject(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) {}
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const sub = s.slice(first, last + 1);
    try {
      const parsed = JSON.parse(sub);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {
      try {
        const repaired = sub.replace(/,\s*([}\]])/g, '$1');
        const parsed = JSON.parse(repaired);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (_2) {}
    }
  }
  return null;
}

async function chatJson(messages, opts = {}) {
  const spec = resolveModelSpec(opts.model || process.env.DEFAULT_AI_MODEL || 'deepseek:deepseek-flash');
  requireProvider(spec);
  const sink = {};
  const t0 = Date.now();
  let lastRaw = '';
  try {
    const raw = await chat(messages, { ...opts, json: true, _traceSink: sink, _deferTrace: true });
    lastRaw = raw;
    const parsed = extractJsonObject(raw);
    if (parsed) {
      emitTrace(messages, spec, opts, sink, { rawResponse: raw, parsedJson: parsed, ok: true, attempts: sink.httpAttempts || 1, latencyMs: Date.now() - t0 });
      return parsed;
    }
    // Output was non-empty but truncated mid-JSON (e.g. reasoning ate max_tokens): retry once with higher token cap
    if (sink.lastFinishReason === 'length' || (sink.usage && sink.usage.reasoningTokens > 0)) {
      const curCap = Number(sink.requestParams?.maxTokens || opts.maxTokens || 140);
      const retryRaw = await chat(messages, {
        ...opts,
        json: true,
        retries: 0,
        maxTokens: Math.min(4096, Math.max(curCap * 2, 2400)),
        timeout: Math.max(opts.timeout || 22000, 35000),
        _traceSink: sink,
        _deferTrace: true,
      });
      lastRaw = retryRaw;
      const parsed2 = extractJsonObject(retryRaw);
      if (parsed2) {
        emitTrace(messages, spec, opts, sink, { rawResponse: retryRaw, parsedJson: parsed2, ok: true, attempts: sink.httpAttempts || 2, latencyMs: Date.now() - t0 });
        return parsed2;
      }
    }
  } catch (e) {
    try {
      // Fallback without response_format in case endpoint rejects json_object; preserve raised token cap for reasoning models
      const curCap = Number(sink.requestParams?.maxTokens || opts.maxTokens || 140);
      const needHighCap = Boolean(spec.reasoningMode || mandatoryReasoningModels.has(spec.id) || e.emptyContent || e.hadReasoning);
      const fallbackMax = needHighCap ? Math.min(4096, Math.max(curCap * 2, 2400)) : Math.max(opts.maxTokens || 140, 260);
      const raw = await chat(messages, {
        ...opts,
        json: false,
        retries: 0,
        maxTokens: fallbackMax,
        timeout: needHighCap ? Math.max(opts.timeout || 22000, 35000) : opts.timeout,
        _traceSink: sink,
        _deferTrace: true,
      });
      lastRaw = raw;
      const parsed = extractJsonObject(raw);
      if (parsed) {
        emitTrace(messages, spec, opts, sink, { rawResponse: raw, parsedJson: parsed, ok: true, attempts: sink.httpAttempts || 2, latencyMs: Date.now() - t0 });
        return parsed;
      }
      emitTrace(messages, spec, opts, sink, { rawResponse: raw, ok: false, error: 'invalid json from LLM', attempts: sink.httpAttempts || 2, latencyMs: Date.now() - t0 });
    } catch (e2) {
      emitTrace(messages, spec, opts, sink, { rawResponse: lastRaw, ok: false, error: e2.message || e.message, attempts: sink.httpAttempts || 2, latencyMs: Date.now() - t0 });
      throw e2;
    }
    throw e;
  }
  emitTrace(messages, spec, opts, sink, { rawResponse: lastRaw, ok: false, error: 'invalid json from LLM', attempts: sink.httpAttempts || 1, latencyMs: Date.now() - t0 });
  if (process.env.AI_DEBUG) console.error('[chatJson] invalid JSON raw:', String(lastRaw).slice(0, 600));
  throw new Error('invalid json from LLM');
}

async function testProvider(provider = 'deepseek', modelId = '') {
  const targetModel = modelId || (provider === 'openrouter' ? 'meta/muse-glimmer-1.5' : 'deepseek:deepseek-flash');
  const spec = resolveModelSpec(targetModel);
  const t0 = Date.now();
  const ans = await chat([{ role: 'user', content: 'Reply with one word: OK' }], {
    model: spec.id,
    maxTokens: 24,
    temperature: 0,
    timeout: 15000,
    retries: 1,
    cache: false,
    trace: false,
  });
  return {
    ok: true,
    provider: spec.provider,
    model: spec.id,
    modelName: spec.name,
    ms: Date.now() - t0,
    reply: ans,
  };
}

module.exports = {
  providerAvailable,
  chat,
  chatJson,
  extractJsonObject,
  formatMessagesForProvider,
  testProvider,
  getUsageStats,
  resetUsageStats,
  mergeUsageDelta,
  setOnUsageCallback,
  setOnTraceCallback,
  resolveModelSpec,
};
