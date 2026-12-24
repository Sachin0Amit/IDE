// ============================================================
// Accounts: username + password with scrypt hashing, plus signed
// session tokens kept in an httpOnly cookie. Persisted to
// data/users.json (gitignored). Sessions are in-memory, so a
// server restart asks users to sign in again.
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

const COLORS = ['#4c8dff', '#9d7cff', '#4fb286', '#e08e45', '#d16a86', '#56b6c2', '#c678dd', '#7fbf7f'];
const SESSION_HOURS = 24 * 14;
const MAX_NAME = 24;
const MIN_PASS = 6;
const MAX_PASS = 1024;
const MAX_USERS = 10_000;
const DUMMY_SALT = Buffer.from('00000000000000000000000000000000', 'hex');

let users = null;
const sessions = new Map(); // token -> { username, expires }

const sessionSweep = setInterval(() => {
  const now = Date.now();
  for (const [token, s] of sessions) {
    if (now > s.expires) sessions.delete(token);
  }
}, 15 * 60_000);
sessionSweep.unref?.();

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
        if (v && typeof v === 'object') store[k] = v;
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
  const tmp = path.join(DATA_DIR, `.users.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(users, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, USERS_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error('users save failed:', e.message);
  }
}

async function hashPassword(password, salt) {
  const buf = await scryptAsync(password, salt, 32);
  return buf.toString('hex');
}

function matchesHexHash(attemptHex, storedHex) {
  if (typeof storedHex !== 'string' || attemptHex.length !== storedHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(attemptHex, 'utf8'), Buffer.from(storedHex, 'utf8'));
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
  const hash = await hashPassword(v.password, Buffer.from(salt, 'hex'));
  if (Object.hasOwn(store, v.name)) return { error: 'That username is taken' };
  if (Object.keys(store).length >= MAX_USERS) return { error: 'User limit reached' };
  const color = COLORS[Object.keys(store).length % COLORS.length];
  store[v.name] = {
    username: v.name,
    salt,
    hash,
    color,
    createdAt: Date.now(),
  };
  saveUsers();
  return { user: { username: v.name, color } };
}

export async function login(username, password) {
  const store = loadUsers();
  const key = String(username || '').trim();
  const rec = Object.hasOwn(store, key) ? store[key] : null;
  if (!rec || typeof password !== 'string' || password.length > MAX_PASS) {
    // Run scrypt anyway to reduce username-enumeration timing differences.
    await hashPassword(typeof password === 'string' ? password.slice(0, MAX_PASS) : '', DUMMY_SALT);
    return { error: 'Unknown username or wrong password' };
  }
  const saltStr = typeof rec.salt === 'string' ? rec.salt : '';
  let ok = false;
  if (/^[0-9a-fA-F]+$/.test(saltStr) && saltStr.length % 2 === 0) {
    const attemptHexSalt = await hashPassword(password, Buffer.from(saltStr, 'hex'));
    ok = matchesHexHash(attemptHexSalt, rec.hash);
  }
  if (!ok && saltStr) {
    // Legacy fallback: older Node builds passed the hex string directly as UTF-8 bytes.
    const attemptUtf8Salt = await hashPassword(password, saltStr);
    ok = matchesHexHash(attemptUtf8Salt, rec.hash);
  }
  if (!ok) return { error: 'Unknown username or wrong password' };
  return { user: { username: rec.username, color: rec.color } };
}

export function createSession(username) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { username, expires: Date.now() + SESSION_HOURS * 3600_000 });
  return token;
}

export function userForToken(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) {
    sessions.delete(token);
    return null;
  }
  const store = loadUsers();
  if (!Object.hasOwn(store, s.username)) return null;
  const rec = store[s.username];
  return { username: rec.username, color: rec.color };
}

export function destroySession(token) {
  if (token) sessions.delete(token);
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

export const SESSION_COOKIE = 'cloudstudio-session';
