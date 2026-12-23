// ============================================================
// AI hub — one interface to many model providers.
//
// Providers are configured at runtime (Settings → AI providers) and stored
// in data/ai-config.json. Nothing is hardcoded: OpenAI-compatible endpoints
// (OpenAI, DeepSeek, Groq, OpenRouter, Ollama, LM Studio, vLLM…) all work
// through the same path, and Anthropic / Gemini have native adapters.
// ============================================================

import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.join(process.cwd(), 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'ai-config.json');

export const PROVIDERS = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4o', 'gpt-4.1'],
    keyHint: 'OPENAI_API_KEY',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: ['claude-sonnet-4-5', 'claude-3-5-haiku-latest', 'claude-opus-4-1'],
    keyHint: 'ANTHROPIC_API_KEY',
  },
  google: {
    id: 'google',
    label: 'Google Gemini',
    kind: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-pro'],
    keyHint: 'GEMINI_API_KEY',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'DEEPSEEK_API_KEY',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'qwen-2.5-32b'],
    keyHint: 'GROQ_API_KEY',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'meta-llama/llama-3.3-70b-instruct'],
    keyHint: 'OPENROUTER_API_KEY',
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    models: ['llama3.2', 'qwen2.5-coder', 'deepseek-coder-v2'],
    keyHint: 'not required',
  },
  zai: {
    id: 'zai',
    label: 'Z.AI',
    kind: 'zai',
    baseUrl: '',
    models: ['glm-4.6', 'glm-4.5-air'],
    keyHint: 'ZAI_API_KEY (or the sandbox SDK)',
  },
};

const DEFAULT_CONFIG = {
  providers: {},
  active: { provider: 'zai', model: 'glm-4.6' },
};

let config = null;

export function loadConfig() {
  if (config) return config;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
    }
  } catch { /* corrupt config — start clean */ }
  config ||= { ...DEFAULT_CONFIG, providers: {} };
  config.providers ||= {};
  return config;
}

export function saveConfig(next) {
  config = next;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2));
  } catch (e) {
    console.error('ai config save failed:', e.message);
  }
  return config;
}

export function getProviderConfig(id) {
  const cfg = loadConfig();
  const def = PROVIDERS[id] || { id, label: id, kind: 'openai', baseUrl: '', models: [], keyHint: '' };
  const user = cfg.providers[id] || {};
  return {
    ...def,
    apiKey: user.apiKey || process.env[def.keyHint] || '',
    model: user.model || def.models[0] || '',
    baseUrl: user.baseUrl || def.baseUrl,
    enabled: !!user.enabled,
  };
}

export function publicConfig() {
  const cfg = loadConfig();
  return {
    active: cfg.active,
    providers: Object.values(PROVIDERS).map((def) => {
      const user = cfg.providers[def.id] || {};
      return {
        id: def.id,
        label: def.label,
        kind: def.kind,
        models: def.models,
        keyHint: def.keyHint,
        baseUrl: user.baseUrl || def.baseUrl,
        model: user.model || def.models[0] || '',
        enabled: !!user.enabled,
        hasKey: !!(user.apiKey || process.env[def.keyHint]),
        keyPreview: user.apiKey ? `${user.apiKey.slice(0, 3)}…${user.apiKey.slice(-2)}` : '',
      };
    }),
  };
}

export function setActive(provider, model) {
  const cfg = loadConfig();
  cfg.active = { provider, model };
  saveConfig(cfg);
  return cfg.active;
}

export function setProvider(id, patch) {
  const cfg = loadConfig();
  cfg.providers[id] = { ...(cfg.providers[id] || {}), ...patch };
  saveConfig(cfg);
  return cfg.providers[id];
}

// ---------- completion ----------

function messagesToOpenAI(messages) {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

async function openaiChat({ baseUrl, apiKey, model, messages, temperature, maxTokens, timeoutMs }) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: messagesToOpenAI(messages),
      temperature,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

async function anthropicChat({ baseUrl, apiKey, model, messages, temperature, maxTokens, timeoutMs }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      system: system || undefined,
      messages: rest.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
      max_tokens: maxTokens,
      temperature,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.content?.map((c) => c.text || '').join('') ?? '';
}

async function googleChat({ baseUrl, apiKey, model, messages, temperature, maxTokens, timeoutMs }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const contents = rest.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: system ? { parts: [{ text: system }] } : undefined,
      contents,
      generationConfig: { temperature, maxOutputTokens: maxTokens },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? '';
}

let zaiPromise = null;
async function zaiChat({ model, messages, temperature, maxTokens, timeoutMs, apiKey }) {
  // Prefer the configured endpoint/key when present, otherwise fall back to
  // the sandbox SDK that ships with the project.
  if (apiKey) {
    const base = process.env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4';
    return openaiChat({ baseUrl: base, apiKey, model, messages, temperature, maxTokens, timeoutMs });
  }
  if (!zaiPromise) {
    zaiPromise = import('z-ai-web-dev-sdk')
      .then((m) => m.default.create())
      .catch((e) => { zaiPromise = null; throw e; });
  }
  const zai = await zaiPromise;
  const completion = await Promise.race([
    zai.chat.completions.create({ messages, thinking: { type: 'disabled' } }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('LLM timeout')), timeoutMs)),
  ]);
  return completion.choices?.[0]?.message?.content ?? '';
}

/**
 * Unified chat completion across every configured provider.
 * @param {{provider?:string, model?:string, messages:Array, temperature?:number, maxTokens?:number, timeoutMs?:number}} opts
 */
export async function chatCompletion(opts = {}) {
  const cfg = loadConfig();
  const providerId = opts.provider || cfg.active.provider || 'zai';
  const model = opts.model || cfg.active.model || PROVIDERS[providerId]?.models[0] || '';
  const p = getProviderConfig(providerId);
  const base = {
    apiKey: p.apiKey,
    baseUrl: p.baseUrl,
    model: model || p.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.4,
    maxTokens: opts.maxTokens ?? 4096,
    timeoutMs: opts.timeoutMs ?? 120_000,
  };
  switch (p.kind) {
    case 'anthropic':
      if (!base.apiKey) throw new Error('Anthropic API key not configured');
      return anthropicChat(base);
    case 'google':
      if (!base.apiKey) throw new Error('Gemini API key not configured');
      return googleChat(base);
    case 'zai':
      return zaiChat(base);
    case 'openai':
    default:
      return openaiChat(base);
  }
}

/**
 * Try the preferred provider first, then fall back to any other provider
 * that is configured and enabled — so a rate-limited or down model does not
 * stall the whole room.
 */
export async function chatWithFallback(preferred, messages, opts = {}) {
  const cfg = loadConfig();
  const order = [];
  if (preferred) order.push(preferred);
  for (const [id, p] of Object.entries(cfg.providers)) {
    if (p?.enabled && !order.includes(id)) order.push(id);
  }
  if (!order.includes(cfg.active.provider)) order.push(cfg.active.provider);
  if (!order.length) order.push('zai');

  let lastErr = null;
  for (const id of order) {
    try {
      const text = await chatCompletion({ ...opts, provider: id, messages });
      return { text, provider: id };
    } catch (e) {
      lastErr = e;
      const msg = String(e.message || '');
      const retryable = /429|rate|timeout|5\d\d|ECONN|fetch failed/i.test(msg);
      if (!retryable) break;
    }
  }
  throw lastErr || new Error('no provider available');
}

/** Quick connectivity check used by the settings UI. */
export async function testProvider(id) {
  const started = Date.now();
  const text = await chatCompletion({
    provider: id,
    messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
    maxTokens: 8,
    temperature: 0,
    timeoutMs: 20_000,
  });
  return { ok: true, ms: Date.now() - started, sample: text.slice(0, 40) };
}
