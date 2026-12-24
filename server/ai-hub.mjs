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
import crypto from 'node:crypto';
import dns from 'node:dns/promises';

const BASE_DATA_DIR = process.env.CS_DATA_DIR
  ? path.resolve(process.env.CS_DATA_DIR)
  : path.join(process.env.CS_ROOT ? path.resolve(process.env.CS_ROOT) : process.cwd(), 'data');
const DATA_DIR = BASE_DATA_DIR;
const CONFIG_PATH = path.join(DATA_DIR, 'ai-config.json');
const PATCH_KEYS = new Set(['apiKey', 'baseUrl', 'model', 'enabled']);

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 5) return '…';
  return `${key.slice(0, 3)}…${key.slice(-2)}`;
}

// ---------- SSRF / private-network protection ----------
// Only public http(s) endpoints are allowed by default. Local providers
// (Ollama, LM Studio, vLLM) require CS_ALLOW_PRIVATE_PROVIDERS=1; cloud
// metadata endpoints are always blocked.

function allowPrivateProviders() {
  return ['1', 'true', 'yes', 'on'].includes(
    String(process.env.CS_ALLOW_PRIVATE_PROVIDERS || '').trim().toLowerCase(),
  );
}

function parseIPv4(host) {
  const parts = String(host).split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIPv6(raw) {
  let h = String(raw || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.includes('%')) return null; // zone ids rejected
  if (h.includes('.')) {
    const idx = h.lastIndexOf(':');
    if (idx === -1) return null;
    const v4 = parseIPv4(h.slice(idx + 1));
    if (!v4) return null;
    h = `${h.slice(0, idx + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const dbl = h.indexOf('::');
  let groups;
  if (dbl !== -1) {
    if (h.indexOf('::', dbl + 2) !== -1) return null;
    const left = h.slice(0, dbl);
    const right = h.slice(dbl + 2);
    const l = left ? left.split(':') : [];
    const r = right ? right.split(':') : [];
    if (l.length + r.length >= 8) return null;
    groups = [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
  } else {
    groups = h.split(':');
    if (groups.length !== 8) return null;
  }
  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function classifyIPv4(p) {
  const [a, b, c] = p;
  if (a === 0) return 'blocked';
  if (a === 10) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'blocked'; // CGNAT
  if (a === 127) return 'private';
  if (a === 169 && b === 254) return 'blocked'; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'blocked';
  if (a === 198 && b === 51 && c === 100) return 'blocked';
  if (a === 203 && b === 0 && c === 113) return 'blocked';
  if (a === 198 && (b === 18 || b === 19)) return 'blocked';
  if (a >= 224) return 'blocked';
  return 'public';
}

function classifyIpAddress(ip) {
  const bare = String(ip || '').trim();
  const v4 = parseIPv4(bare);
  if (v4) return classifyIPv4(v4);
  const v6 = parseIPv6(bare);
  if (!v6) return 'blocked';
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    return classifyIPv4([(v6[6] >> 8) & 255, v6[6] & 255, (v6[7] >> 8) & 255, v6[7] & 255]);
  }
  if (v6.every((x) => x === 0)) return 'blocked';
  if (v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1) return 'private'; // ::1
  if ((v6[0] & 0xff00) === 0xff00) return 'blocked'; // multicast
  if (v6[0] === 0xfd00 && v6[1] === 0x0ec2 && v6.slice(2, 7).every((x) => x === 0) && v6[7] === 0x0254) {
    return 'blocked'; // AWS IMDS IPv6
  }
  if ((v6[0] & 0xfe00) === 0xfc00) return 'private'; // ULA fc00::/7
  if ((v6[0] & 0xffc0) === 0xfe80) return 'blocked'; // link-local
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return 'blocked'; // documentation
  return 'public';
}

function hostnameAlwaysBlocked(h) {
  return new Set([
    'metadata.google.internal', 'metadata', 'instance-data',
    'metadata.azure.internal', 'metadata.aws.internal',
  ]).has(h);
}

function hostnameIsLocal(h) {
  return h === 'localhost'
    || h.endsWith('.localhost')
    || h.endsWith('.local')
    || h.endsWith('.internal')
    || h.endsWith('.lan')
    || h.endsWith('.home.arpa')
    || h.endsWith('.corp')
    || h.endsWith('.intranet')
    || h.endsWith('.private')
    || !h.includes('.');
}

function validateProviderHost(hostname) {
  const allowPrivate = allowPrivateProviders();
  const bare = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!bare) throw new Error('baseUrl requires a host');
  const literal = bare.includes(':') || /^\d+(?:\.\d+){3}$/.test(bare);
  if (literal) {
    // Let URL give us the canonical form; malformed literals are rejected.
    const cls = classifyIpAddress(bare);
    if (cls === 'blocked') throw new Error('baseUrl host is not allowed (private/metadata addresses are blocked)');
    if (cls === 'private' && !allowPrivate) {
      throw new Error('baseUrl host is a private/local address (set CS_ALLOW_PRIVATE_PROVIDERS=1 to allow local providers)');
    }
    return;
  }
  const h = bare.replace(/\.+$/, '').toLowerCase();
  if (!h || /[\s\x00-\x1f]/.test(h)) throw new Error('invalid baseUrl host');
  if (hostnameAlwaysBlocked(h)) throw new Error('baseUrl host is not allowed');
  if (hostnameIsLocal(h) && !allowPrivate) {
    throw new Error('baseUrl host is a private/local hostname (set CS_ALLOW_PRIVATE_PROVIDERS=1 to allow local providers)');
  }
}

function validateBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/[\s\x00-\x1f]/.test(trimmed)) throw new Error('invalid baseUrl');
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw new Error('invalid baseUrl'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('baseUrl must use http: or https:');
  }
  if (parsed.username || parsed.password) throw new Error('baseUrl must not include credentials');
  if (!parsed.hostname) throw new Error('baseUrl requires a host');
  validateProviderHost(parsed.hostname);
  return trimmed;
}

async function assertAllowedBaseUrl(raw) {
  const trimmed = validateBaseUrl(raw);
  if (!trimmed) return;
  const parsed = new URL(trimmed);
  const bare = parsed.hostname.replace(/^\[|\]$/g, '');
  const isLiteral = bare.includes(':') || /^\d+(?:\.\d+){3}$/.test(bare);
  if (isLiteral) return;
  const port = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' ? 443 : 80);
  let timer;
  let addrs;
  try {
    addrs = await Promise.race([
      dns.lookup(bare, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('baseUrl host resolution timed out')), 5000);
        timer.unref?.();
      }),
    ]);
  } catch (e) {
    throw new Error(e?.message === 'baseUrl host resolution timed out'
      ? e.message
      : `baseUrl host could not be resolved: ${e?.message || e}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const allowPrivate = allowPrivateProviders();
  if (!Array.isArray(addrs) || addrs.length === 0) throw new Error('baseUrl host could not be resolved');
  for (const rec of addrs) {
    const cls = classifyIpAddress(rec.address);
    if (cls === 'blocked') throw new Error('baseUrl resolves to a blocked address');
    if (cls === 'private' && !allowPrivate) {
      throw new Error('baseUrl resolves to a private/local address (set CS_ALLOW_PRIVATE_PROVIDERS=1 to allow local providers)');
    }
  }
}

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export { validateBaseUrl };

export const PROVIDERS = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4o', 'gpt-4.1'],
    keyHint: 'OPENAI_API_KEY',
    envVar: 'OPENAI_API_KEY',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: ['claude-sonnet-4-5', 'claude-3-5-haiku-latest', 'claude-opus-4-1'],
    keyHint: 'ANTHROPIC_API_KEY',
    envVar: 'ANTHROPIC_API_KEY',
  },
  google: {
    id: 'google',
    label: 'Google Gemini',
    kind: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-pro'],
    keyHint: 'GEMINI_API_KEY',
    envVar: 'GEMINI_API_KEY',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'DEEPSEEK_API_KEY',
    envVar: 'DEEPSEEK_API_KEY',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'qwen2.5-32b'],
    keyHint: 'GROQ_API_KEY',
    envVar: 'GROQ_API_KEY',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'meta-llama/llama-3.3-70b-instruct'],
    keyHint: 'OPENROUTER_API_KEY',
    envVar: 'OPENROUTER_API_KEY',
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    models: ['llama3.2', 'qwen2.5-coder', 'deepseek-coder-v2'],
    keyHint: 'not required',
    envVar: '',
  },
  zai: {
    id: 'zai',
    label: 'Z.AI',
    kind: 'zai',
    baseUrl: '',
    models: ['glm-4.6', 'glm-4.5-air'],
    keyHint: 'ZAI_API_KEY (or the sandbox SDK)',
    envVar: 'ZAI_API_KEY',
  },
};

const DEFAULT_CONFIG = {
  providers: {},
  active: { provider: 'zai', model: 'glm-4.6' },
};

let config = null;

export function loadConfig() {
  if (config) return config;
  let loaded = null;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('ai config is not an object');
      }
      loaded = {
        active: (parsed.active && typeof parsed.active === 'object' && !Array.isArray(parsed.active))
          ? { ...DEFAULT_CONFIG.active, ...parsed.active }
          : { ...DEFAULT_CONFIG.active },
        providers: (parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers))
          ? { ...parsed.providers }
          : {},
      };
    } catch (e) {
      const backup = `${CONFIG_PATH}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(CONFIG_PATH, backup);
        console.error(`ai config corrupt (${e.message}); backed up to ${backup}`);
      } catch {
        console.error(`ai config corrupt (${e.message}); failed to back up`);
      }
    }
  }
  config = loaded || { active: { ...DEFAULT_CONFIG.active }, providers: {} };
  return config;
}

export function saveConfig(next) {
  const tmp = path.join(DATA_DIR, `.ai-config.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_PATH);
    config = next;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error('ai config save failed:', e.message);
  }
  return config;
}

function effectiveEnvKey(def, user) {
  if (!def.envVar) return '';
  const customBase = !!user.baseUrl && normalizeBaseUrl(user.baseUrl) !== normalizeBaseUrl(def.baseUrl);
  if (customBase) return '';
  return process.env[def.envVar] || '';
}

export function getProviderConfig(id) {
  const cfg = loadConfig();
  const def = Object.hasOwn(PROVIDERS, id)
    ? PROVIDERS[id]
    : { id, label: id, kind: 'openai', baseUrl: '', models: [], keyHint: '', envVar: '' };
  const user = Object.hasOwn(cfg.providers, id) && cfg.providers[id] && typeof cfg.providers[id] === 'object'
    ? cfg.providers[id]
    : {};
  const envKey = effectiveEnvKey(def, user);
  return {
    ...def,
    apiKey: user.apiKey || envKey,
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
      const user = Object.hasOwn(cfg.providers, def.id) && cfg.providers[def.id] ? cfg.providers[def.id] : {};
      const envKey = effectiveEnvKey(def, user);
      return {
        id: def.id,
        label: def.label,
        kind: def.kind,
        models: def.models,
        keyHint: def.keyHint,
        baseUrl: user.baseUrl || def.baseUrl,
        model: user.model || def.models[0] || '',
        enabled: !!user.enabled,
        hasKey: !!(user.apiKey || envKey),
        keyPreview: maskKey(user.apiKey),
      };
    }),
  };
}

export function setActive(provider, model) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('unknown provider');
  const cfg = loadConfig();
  const next = {
    ...cfg,
    active: { provider, model: model == null ? '' : String(model) },
    providers: { ...cfg.providers },
  };
  saveConfig(next);
  return config.active;
}

export function setProvider(id, patch) {
  if (!Object.hasOwn(PROVIDERS, id)) throw new Error('unknown provider');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('patch must be an object');
  }
  const def = PROVIDERS[id];
  const cfg = loadConfig();
  const prev = Object.hasOwn(cfg.providers, id) && cfg.providers[id] ? cfg.providers[id] : {};
  const updated = { ...prev };
  const hasNewKey = Object.hasOwn(patch, 'apiKey') && typeof patch.apiKey === 'string' && patch.apiKey.length > 0;

  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) continue;
    const val = patch[key];
    if (key === 'baseUrl') {
      const nextUrl = validateBaseUrl(val);
      const prevEffective = normalizeBaseUrl(prev.baseUrl || def.baseUrl);
      const nextEffective = normalizeBaseUrl(nextUrl || def.baseUrl);
      if (nextEffective !== prevEffective && !hasNewKey) {
        // Avoid sending an existing stored API key to a different origin.
        updated.apiKey = '';
      }
      updated.baseUrl = nextUrl;
    } else if (key === 'apiKey') {
      updated.apiKey = typeof val === 'string' ? val : '';
    } else if (key === 'model') {
      updated.model = typeof val === 'string' ? val : '';
    } else if (key === 'enabled') {
      updated.enabled = !!val;
    }
  }

  const next = {
    ...cfg,
    active: { ...cfg.active },
    providers: { ...cfg.providers, [id]: updated },
  };
  saveConfig(next);
  return config.providers[id] || {};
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
    redirect: 'error',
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
    redirect: 'error',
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
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      system_instruction: system ? { parts: [{ text: system }] } : undefined,
      contents,
      generationConfig: { temperature, maxOutputTokens: maxTokens },
    }),
    redirect: 'error',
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
async function zaiChat({ baseUrl, model, messages, temperature, maxTokens, timeoutMs, apiKey }) {
  // Prefer the configured endpoint/key when present, otherwise fall back to
  // the sandbox SDK that ships with the project.
  if (apiKey) {
    const base = baseUrl || process.env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4';
    return openaiChat({ baseUrl: base, apiKey, model, messages, temperature, maxTokens, timeoutMs });
  }
  if (!zaiPromise) {
    zaiPromise = import('z-ai-web-dev-sdk')
      .then((m) => m.default.create())
      .catch((e) => { zaiPromise = null; throw e; });
  }
  const zai = await zaiPromise;
  let timer;
  try {
    const completion = await Promise.race([
      zai.chat.completions.create({ messages, thinking: { type: 'disabled' } }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('LLM timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return completion.choices?.[0]?.message?.content ?? '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isRetryable(errMsg) {
  const msg = String(errMsg || '');
  return /^\s*(?:429|5\d\d)\b/.test(msg)
    || /rate[\s_]limit|timeout|econn|fetch failed/i.test(msg);
}

/**
 * Unified chat completion across every configured provider.
 * @param {{provider?:string, model?:string, messages:Array, temperature?:number, maxTokens?:number, timeoutMs?:number}} opts
 */
export async function chatCompletion(opts = {}) {
  const cfg = loadConfig();
  const providerId = opts.provider || cfg.active.provider || 'zai';
  const activeModel = providerId === cfg.active.provider ? cfg.active.model : '';
  const p = getProviderConfig(providerId);
  const model = opts.model || activeModel || p.model || (Object.hasOwn(PROVIDERS, providerId) ? PROVIDERS[providerId].models[0] : '') || '';
  const base = {
    apiKey: p.apiKey,
    baseUrl: p.baseUrl,
    model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.4,
    maxTokens: opts.maxTokens ?? 4096,
    timeoutMs: opts.timeoutMs ?? 120_000,
  };
  switch (p.kind) {
    case 'anthropic':
      if (!base.apiKey) throw new Error('Anthropic API key not configured');
      if (!String(base.baseUrl || '').trim()) throw new Error('provider base URL not configured');
      await assertAllowedBaseUrl(base.baseUrl);
      return anthropicChat(base);
    case 'google':
      if (!base.apiKey) throw new Error('Gemini API key not configured');
      if (!String(base.baseUrl || '').trim()) throw new Error('provider base URL not configured');
      await assertAllowedBaseUrl(base.baseUrl);
      return googleChat(base);
    case 'zai':
      if (base.apiKey) {
        base.baseUrl = base.baseUrl || process.env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4';
        await assertAllowedBaseUrl(base.baseUrl);
      }
      return zaiChat(base);
    case 'openai':
    default:
      if (!String(base.baseUrl || '').trim()) throw new Error('provider base URL not configured');
      await assertAllowedBaseUrl(base.baseUrl);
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
      const keepModel = id === preferred || (!preferred && id === cfg.active.provider);
      const callOpts = keepModel ? opts : { ...opts, model: undefined };
      const text = await chatCompletion({ ...callOpts, provider: id, messages });
      return { text, provider: id };
    } catch (e) {
      lastErr = e;
      if (!isRetryable(e?.message || e)) break;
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
    maxTokens: 64,
    temperature: 0,
    timeoutMs: 20_000,
  });
  return { ok: true, ms: Date.now() - started, sample: text.slice(0, 40) };
}
