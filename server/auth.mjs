// ============================================================
// Accounts: username + password (scrypt), signed HMAC session cookies,
// a persisted session registry (revocation on logout, survives restarts)
// and login throttling — file-format and token-compatible with the Rust
// backend (`backend/src/auth.rs`).
//
// Files (all gitignored, 0600):
//   data/users.json     { username: { username, salt, hash, kdf, logN, r, p, color, createdAt } }
//   data/session-secret 32 random bytes as hex
//   data/sessions.json  { sessions: { jti: { u, exp } } }
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

const BASE_DATA_DIR = process.env.CS_DATA_DIR
  ? path.resolve(process.env.CS_DATA_DIR)
  : path.join(process.env.CS_ROOT ? path.resolve(process.env.CS_ROOT) : process.cwd(), 'data');
const DATA_DIR = BASE_DATA_DIR;
const USERS_PATH = path.join(DATA_DIR, 'users.json');
const SESSIONS_PATH = path.join(DATA_DIR, 'sessions.json');
const SECRET_PATH = path.join(DATA_DIR, 'session-secret');

const COLORS = ['#4c8dff', '#9d7cff', '#4fb286', '#e08e45', '#d16a86', '#56b6c2', '#c678dd', '#7fbf7f'];
const SESSION_MAX_AGE = 60 * 60 * 24 * 14; // seconds
const MAX_NAME = 24;
const MIN_PASS = 8;
const MAX_PASS = 1024;
const MAX_USERS = 10_000;
// New hashes: scrypt N=2^15, r=8, p=1. Records without explicit params
// (older Node builds) used Node's default N=2^14, r=8, p=1.
const SCRYPT_LOG_N = 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const LEGACY_LOG_N = 14;
const MAX_SESSIONS = 2000;
const MAX_SESSIONS_PER_USER = 20;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60_000;
const THROTTLE_MAP_CAP = 4096;
const COOKIE_SECURE = !['0', 'false', 'no'].includes(
  String(process.env.CS_COOKIE_SECURE || '').trim().toLowerCase(),
);
const DUMMY_SALT = Buffer.alloc(16);

export const SESSION_COOKIE = 'cloudstudio-session';

let users = null;
let sessionSecret = null;
// jti -> { u: username, exp: epoch ms }
const sessions = new Map();
const throttle = new Map(); // key -> { count, last }

const sessionSweep = setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [jti, s] of sessions) {
    if (now > s.exp) {
      sessions.delete(jti);
      changed = true;
    }
  }
  if (throttle.size > 0) {
    for (const [key, rec] of throttle) {
      if (now - rec.last >= LOGIN_LOCK_MS) throttle.delete(key);
    }
  }
  if (changed) saveSessions();
}, 15 * 60_000);
sessionSweep.unref?.();

// ---------- atomic persistence ----------

function writeJsonAtomic(filePath, value) {
  const tmp = path.join(DATA_DIR, `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error(`save failed (${path.basename(filePath)}):`, e.message);
    return false;
  }
}

function loadUsers() {
  if (users) return users;
  const store = Object.create(null);
  if (fs.existsSync(USERS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('users store is not an object');
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) store[k] = v;
      }
    } catch (e) {
      const backup = `${USERS_PATH}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(USERS_PATH, backup);
        console.error(`users store corrupt (${e.message}); backed up to ${backup}`);
      } catch {
        console.error(`users store corrupt (${e.message}); failed to back up`);
      }
    }
  }
  users = store;
  return users;
}

function saveUsers() {
  return writeJsonAtomic(USERS_PATH, users);
}

function loadSessionSecret() {
  if (sessionSecret) return sessionSecret;
  try {
    const text = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0 && text.length >= 64) {
      sessionSecret = Buffer.from(text, 'hex');
      return sessionSecret;
    }
  } catch { /* missing or unreadable: create below */ }
  sessionSecret = crypto.randomBytes(32);
  const tmp = path.join(DATA_DIR, `.session-secret.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, sessionSecret.toString('hex'), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmp, SECRET_PATH);
    try { fs.chmodSync(SECRET_PATH, 0o600); } catch { /* ignore */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error('session-secret save failed:', e.message);
  }
  return sessionSecret;
}

function loadSessions() {
  if (!fs.existsSync(SESSIONS_PATH)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
    const list = parsed && parsed.sessions;
    if (!list || typeof list !== 'object' || Array.isArray(list)) return;
    const store = loadUsers();
    const now = Date.now();
    for (const [jti, rec] of Object.entries(list)) {
      if (!rec || typeof rec !== 'object') continue;
      const u = typeof rec.u === 'string' ? rec.u : '';
      const exp = Number(rec.exp);
      if (!u || !Number.isFinite(exp) || exp <= now) continue;
      if (!Object.hasOwn(store, u)) continue;
      sessions.set(jti, { u, exp });
    }
  } catch (e) {
    console.error(`sessions store unreadable (${e.message}); ignoring`);
  }
}

function saveSessions() {
  const out = Object.create(null);
  for (const [jti, rec] of sessions) out[jti] = { u: rec.u, exp: rec.exp };
  return writeJsonAtomic(SESSIONS_PATH, { sessions: out });
}

// ---------- password hashing ----------

async function hashPasswordParams(password, saltBuf, logN = LEGACY_LOG_N, r = 8, p = 1) {
  const N = 1 << logN;
  const maxmem = Math.max(64 * 1024 * 1024, 128 * N * r + 4 * 1024 * 1024);
  const buf = await scryptAsync(password, saltBuf, 32, { N, r, p, maxmem });
  return buf.toString('hex');
}

function recordParams(rec) {
  const ln = Number(rec?.logN);
  const logN = Number.isInteger(ln) && ln >= 10 && ln <= 17 ? ln : LEGACY_LOG_N;
  const rr = Number(rec?.r);
  const r = Number.isInteger(rr) && rr >= 1 && rr <= 16 ? rr : 8;
  const pp = Number(rec?.p);
  const p = Number.isInteger(pp) && pp >= 1 && pp <= 4 ? pp : 1;
  return { logN, r, p };
}

function matchesHexHash(attemptHex, storedHex) {
  if (typeof storedHex !== 'string' || attemptHex.length !== storedHex.length || !storedHex) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(attemptHex, 'utf8'), Buffer.from(storedHex, 'utf8'));
  } catch {
    return false;
  }
}

export function validateCredentials(username, password) {
  const name = String(username || '').trim();
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return { error: 'Username: letters, numbers, _ . - only' };
  if (name.length > MAX_NAME) return { error: `Username: max ${MAX_NAME} characters` };
  if (typeof password !== 'string') return { error: `Password: at least ${MIN_PASS} characters` };
  if (password.length < MIN_PASS) return { error: `Password: at least ${MIN_PASS} characters` };
  if (password.length > MAX_PASS) return { error: `Password: max ${MAX_PASS} characters` };
  return { name, password };
}

export async function register(username, password) {
  const v = validateCredentials(username, password);
  if (v.error) return { error: v.error };
  const store = loadUsers();
  if (Object.hasOwn(store, v.name)) return { error: 'That username is taken' };
  if (Object.keys(store).length >= MAX_USERS) return { error: 'User limit reached' };
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashPasswordParams(v.password, Buffer.from(salt, 'hex'), SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P);
  if (Object.hasOwn(store, v.name)) return { error: 'That username is taken' };
  if (Object.keys(store).length >= MAX_USERS) return { error: 'User limit reached' };
  const color = COLORS[Object.keys(store).length % COLORS.length];
  store[v.name] = {
    username: v.name,
    salt,
    hash,
    kdf: 'scrypt',
    logN: SCRYPT_LOG_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    color,
    createdAt: Date.now(),
  };
  if (!saveUsers()) {
    delete store[v.name];
    return { error: 'failed to save users' };
  }
  return { user: { username: v.name, color } };
}

function throttleKey(username, ip) {
  return `${ip || ''}|${String(username || '').trim().toLowerCase()}`;
}

function isThrottled(key) {
  const rec = throttle.get(key);
  if (!rec) return false;
  return rec.count >= LOGIN_MAX_FAILURES && Date.now() - rec.last < LOGIN_LOCK_MS;
}

function recordFailure(key) {
  const now = Date.now();
  if (throttle.size >= THROTTLE_MAP_CAP && !throttle.has(key)) {
    for (const [k, rec] of throttle) {
      if (now - rec.last >= LOGIN_LOCK_MS) throttle.delete(k);
    }
    if (throttle.size >= THROTTLE_MAP_CAP) throttle.clear();
  }
  const rec = throttle.get(key) || { count: 0, last: now };
  if (now - rec.last > LOGIN_LOCK_MS) {
    rec.count = 0;
  }
  rec.count += 1;
  rec.last = now;
  throttle.set(key, rec);
}

export async function login(username, password, ip = '') {
  const key = throttleKey(username, ip);
  if (isThrottled(key)) return { error: 'Too many failed attempts. Try again later.' };
  const store = loadUsers();
  const name = String(username || '').trim();
  const rec = Object.hasOwn(store, name) ? store[name] : null;
  const pass = typeof password === 'string' ? password : '';
  if (!rec || typeof password !== 'string' || pass.length > MAX_PASS) {
    // Hash anyway to reduce username-enumeration timing differences.
    try { await hashPasswordParams(pass.slice(0, MAX_PASS), DUMMY_SALT, LEGACY_LOG_N, 8, 1); } catch { /* ignore */ }
    recordFailure(key);
    return { error: 'Unknown username or wrong password' };
  }
  const saltStr = typeof rec.salt === 'string' ? rec.salt : '';
  const { logN, r, p } = recordParams(rec);
  let ok = false;
  if (/^[0-9a-fA-F]+$/.test(saltStr) && saltStr.length % 2 === 0) {
    try {
      const attemptHex = await hashPasswordParams(pass, Buffer.from(saltStr, 'hex'), logN, r, p);
      ok = matchesHexHash(attemptHex, rec.hash);
    } catch { ok = false; }
  }
  if (!ok && saltStr) {
    // Legacy fallback: older Node builds passed the hex string directly as UTF-8 bytes.
    try {
      const attemptUtf8 = await hashPasswordParams(pass, saltStr, logN, r, p);
      ok = matchesHexHash(attemptUtf8, rec.hash);
    } catch { ok = false; }
  }
  if (!ok) {
    recordFailure(key);
    return { error: 'Unknown username or wrong password' };
  }
  throttle.delete(key);
  return { user: { username: rec.username, color: rec.color || '#4c8dff' } };
}

// ---------- signed sessions ----------

function sign(payload) {
  loadSessionSecret();
  return crypto.createHmac('sha256', sessionSecret).update(payload, 'utf8').digest('hex');
}

function parseToken(token) {
  if (typeof token !== 'string') return null;
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return null;
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = sign(body);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function createSession(username) {
  loadSessionsIfNeeded();
  const jti = crypto.randomBytes(16).toString('hex');
  const exp = Date.now() + SESSION_MAX_AGE * 1000;
  const payload = Buffer.from(JSON.stringify({ u: username, exp, jti }), 'utf8').toString('base64url');
  const token = `${payload}.${sign(payload)}`;
  const now = Date.now();
  for (const [k, rec] of sessions) {
    if (rec.exp <= now) sessions.delete(k);
  }
  // Cap sessions per user (evict soonest expiry) and overall.
  const owned = [];
  for (const [k, rec] of sessions) {
    if (rec.u === username) owned.push([rec.exp, k]);
  }
  owned.sort((x, y) => x[0] - y[0]);
  while (owned.length >= MAX_SESSIONS_PER_USER) {
    const [exp0, k] = owned.shift();
    if (exp0 === undefined) break;
    sessions.delete(k);
  }
  while (sessions.size >= MAX_SESSIONS) {
    let oldestKey = null;
    let oldestExp = Infinity;
    for (const [k, rec] of sessions) {
      if (rec.exp < oldestExp) {
        oldestExp = rec.exp;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    sessions.delete(oldestKey);
  }
  sessions.set(jti, { u: username, exp });
  saveSessions();
  return token;
}

function sessionCookieHeader(token) {
  const secure = COOKIE_SECURE ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure}`;
}

export function sessionCookie(username) {
  return sessionCookieHeader(createSession(username));
}

export function clearCookie() {
  const secure = COOKIE_SECURE ? '; Secure' : '';
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`;
}

export function userForCookie(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken : '';
  const payload = parseToken(token);
  if (!payload) return null;
  const exp = Number(payload.exp);
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  const username = typeof payload.u === 'string' ? payload.u : '';
  if (!jti || !username || !Number.isFinite(exp) || Date.now() > exp) return null;
  loadSessionsIfNeeded();
  const rec = sessions.get(jti);
  if (!rec || rec.u !== username || rec.exp < Date.now()) return null;
  const store = loadUsers();
  if (!Object.hasOwn(store, username)) return null;
  return { username, color: store[username].color || '#4c8dff' };
}

let sessionsLoaded = false;
function loadSessionsIfNeeded() {
  if (sessionsLoaded) return;
  sessionsLoaded = true;
  loadSessions();
}

export function revokeCookie(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken : '';
  const payload = parseToken(token);
  if (!payload || typeof payload.jti !== 'string') return false;
  loadSessionsIfNeeded();
  const removed = sessions.delete(payload.jti);
  if (removed) saveSessions();
  return removed;
}

// Backwards-compatible aliases.
export function userForToken(token) {
  return userForCookie(token);
}

export function destroySession(token) {
  revokeCookie(token);
  return true;
}

/** Extract a cookie value from a request's cookie header. */
export function cookieFromReq(req, name) {
  const raw = req.headers?.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}
