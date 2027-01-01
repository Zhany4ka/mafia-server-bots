'use strict';
// Bot lineup and provider routing.
const BOT_NAMES = [
  'Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet',
  'Kilo', 'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo', 'Sierra', 'Tango',
];

// Core 10-model arena roster (+ DeepSeek V4 Pro as an optional DeepSeek API choice).
const MODEL_CATALOG = [
  {
    id: 'openai/gpt-6.2-sol',
    apiModel: 'openai/gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    shortName: 'GPT-6.2 Sol',
    vendor: 'OpenAI',
    provider: 'openrouter',
    inPerM: 2.0,
    outPerM: 10.0,
    cacheReadPerM: 0.10,
    cacheMode: 'auto',
    reasoningMode: 'low',
    minMaxTokens: 1600,
  },
  {
    id: 'anthropic/claude-opus-5.6',
    apiModel: 'anthropic/claude-opus-5.6',
    name: 'Claude Opus 5.6',
    shortName: 'Opus 5.6',
    vendor: 'Anthropic',
    provider: 'openrouter',
    inPerM: 4.0,
    outPerM: 20.0,
    cacheReadPerM: 0.20,
    cacheMode: 'explicit',
    reasoningMode: 'low',
    minMaxTokens: 1600,
  },
  {
    id: 'google/gemini-4-carbon',
    apiModel: 'google/gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    shortName: 'Gemini 4 Carbon',
    vendor: 'Google',
    provider: 'openrouter',
    inPerM: 4.0,
    outPerM: 20.0,
    cacheReadPerM: 0.20,
    cacheMode: 'explicit',
    reasoningMode: 'low',
    minMaxTokens: 2048,
    minTimeoutMs: 35000,
  },
  {
    id: 'deepseek:deepseek-flash',
    apiModel: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    shortName: 'DeepSeek V4.1 Flash',
    vendor: 'DeepSeek',
    provider: 'deepseek',
    inPerM: 0.15,
    outPerM: 0.60,
    cacheReadPerM: 0.003,
    cacheMode: 'auto',
  },
  {
    id: 'z-ai/glm-5.4',
    apiModel: 'z-ai/glm-5.4',
    name: 'GLM 5.4',
    shortName: 'GLM 5.4',
    vendor: 'Z.ai',
    provider: 'openrouter',
    inPerM: 1.4,
    outPerM: 4.4,
    cacheReadPerM: 0.26,
    cacheMode: 'auto',
    reasoningMode: 'low',
    minMaxTokens: 1600,
  },
  {
    id: 'moonshotai/kimi-k3.1-pro',
    apiModel: 'moonshotai/kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    shortName: 'Kimi K3.1 Pro',
    vendor: 'Moonshot AI',
    provider: 'openrouter',
    inPerM: 0.30,
    outPerM: 8.0,
    cacheReadPerM: 0.15,
    cacheMode: 'auto',
  },
  {
    id: 'meta/muse-glimmer-1.5',
    apiModel: 'meta/muse-glimmer-1.5',
    name: 'Muse Glimmer 1.5',
    shortName: 'Muse 1.5',
    vendor: 'Meta',
    provider: 'openrouter',
    inPerM: 0.30,
    outPerM: 1.2,
    cacheReadPerM: 0.04,
    cacheMode: 'auto',
    reasoningMode: 'low',
    minMaxTokens: 1600,
  },
  {
    id: 'qwen/qwen4-max',
    apiModel: 'qwen/qwen4-max',
    name: 'Qwen 4 Max',
    shortName: 'Qwen 4 Max',
    vendor: 'Alibaba',
    provider: 'openrouter',
    inPerM: 1.425,
    outPerM: 4.275,
    cacheReadPerM: 0.07125,
    cacheMode: 'explicit',
  },
  {
    id: 'minimax/minimax-m4',
    apiModel: 'minimax/minimax-m4',
    name: 'MiniMax M4',
    shortName: 'MiniMax M4',
    vendor: 'MiniMax',
    provider: 'openrouter',
    inPerM: 0.80,
    outPerM: 3.10,
    cacheReadPerM: 0.05,
    cacheMode: 'auto',
    reasoningMode: 'low',
    minMaxTokens: 1600,
  },
  {
    id: 'mistralai/mistral-large-4-0',
    apiModel: 'mistralai/mistral-large-4-0',
    name: 'Mistral Large 4',
    shortName: 'Mistral Large 4',
    vendor: 'Mistral AI',
    provider: 'openrouter',
    inPerM: 0.70,
    outPerM: 2.10,
    cacheReadPerM: 0.07,
    cacheMode: 'auto',
    reasoningMode: 'low',
    minMaxTokens: 2400,
    minTimeoutMs: 35000,
  },
  {
    id: 'deepseek:deepseek-v4-pro',
    apiModel: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    shortName: 'DeepSeek V4 Pro',
    vendor: 'DeepSeek',
    provider: 'deepseek',
    inPerM: 0.66,
    outPerM: 1.98,
    cacheReadPerM: 0.022,
    cacheMode: 'auto',
  },
];

const MODEL_BY_ID = Object.fromEntries(MODEL_CATALOG.map((m) => [m.id, m]));
const DEFAULT_ARENA_10 = MODEL_CATALOG.slice(0, 10).map((m) => m.id);
const DEFAULT_BOT_MODELS = Array.from({ length: 20 }, (_, i) => DEFAULT_ARENA_10[i % DEFAULT_ARENA_10.length]);

function normalizeModelId(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'deepseek:deepseek-flash';
  if (MODEL_BY_ID[s]) return s;
  const low = s.toLowerCase();
  if (low === 'deepseek-chat' || low === 'deepseek-flash' || low === 'deepseek-v4.1-flash' || low === 'deepseek/deepseek-v4.1-flash') {
    return 'deepseek:deepseek-flash';
  }
  if (low === 'deepseek-v4-pro' || low === 'deepseek-reasoner') {
    return 'deepseek:deepseek-v4-pro';
  }
  if (low.startsWith('deepseek:')) return 'deepseek:' + s.slice('deepseek:'.length);
  return s;
}

function resolveModelSpec(rawModel) {
  const id = normalizeModelId(rawModel);
  if (MODEL_BY_ID[id]) return { ...MODEL_BY_ID[id] };
  if (id.startsWith('deepseek:')) {
    const apiModel = id.slice('deepseek:'.length) || 'deepseek-flash';
    return {
      id,
      apiModel,
      name: apiModel,
      shortName: apiModel,
      vendor: 'DeepSeek',
      provider: 'deepseek',
      inPerM: 0.15,
      outPerM: 0.60,
      cacheReadPerM: 0.003,
      cacheMode: 'auto',
    };
  }
  const explicitCache = /^(anthropic|qwen|google)\//i.test(id);
  const short = id.includes('/') ? id.split('/').slice(1).join('/') : id;
  return {
    id,
    apiModel: id,
    name: short,
    shortName: short.slice(0, 22),
    vendor: id.includes('/') ? id.split('/')[0] : 'OpenRouter',
    provider: 'openrouter',
    inPerM: 1.0,
    outPerM: 3.0,
    cacheReadPerM: 0.1,
    cacheMode: explicitCache ? 'explicit' : 'auto',
  };
}

function normalizeBotModels(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {}
    }
    if (!list.length) list = s.split(',').map((x) => x.trim()).filter(Boolean);
  }
  return Array.from({ length: 20 }, (_, i) => normalizeModelId(list[i] || DEFAULT_BOT_MODELS[i]));
}

function botSlotIndex(login) {
  const base = String(login || '').trim().replace(/_\d+$/, '');
  const idx = BOT_NAMES.findIndex((n) => n.toLowerCase() === base.toLowerCase());
  return idx;
}

function getModelForBot(login, botModels, fallbackSeatIdx = 0) {
  const arr = Array.isArray(botModels) && botModels.length ? botModels : DEFAULT_BOT_MODELS;
  const slot = botSlotIndex(login);
  const idx = slot >= 0 ? slot : Math.max(0, Number(fallbackSeatIdx) || 0);
  return resolveModelSpec(arr[idx % arr.length]);
}

function normalizeLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'kk' || s === 'kz' || s === 'kaz' || s === 'kazakh') return 'kk';
  if (s === 'ru' || s === 'rus' || s === 'russian') return 'ru';
  return 'en';
}

module.exports = {
  BOT_NAMES,
  MODEL_CATALOG,
  MODEL_BY_ID,
  DEFAULT_ARENA_10,
  DEFAULT_BOT_MODELS,
  normalizeModelId,
  resolveModelSpec,
  normalizeBotModels,
  botSlotIndex,
  getModelForBot,
  normalizeLang,
};
