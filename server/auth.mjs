// ============================================================
// Accounts: username + password with scrypt hashing, plus signed
// session tokens kept in an httpOnly cookie. Persisted to
// data/users.json (gitignored). Sessions are in-memory, so a
// server restart asks users to sign in again.
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.join(process.cwd(), 'data');
const USERS_PATH = path.join(DATA_DIR, 'users.json');

const COLORS = ['#4c8dff', '#9d7cff', '#4fb286', '#e08e45', '#d16a86', '#56b6c2', '#c678dd', '#7fbf7f'];
const SESSION_HOURS = 24 * 14;
const MAX_NAME = 24;
const MIN_PASS = 6;

let users = null;
const sessions = new Map(); // token -> { username, expires }

function loadUsers() {
  if (users) return users;
  try {
    if (fs.existsSync(USERS_PATH)) users = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
  } catch { /* corrupt store — start fresh */ }
  users ||= {};
  return users;
}

function saveUsers() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
  } catch (e) {
    console.error('users save failed:', e.message);
  }
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

export function validateCredentials(username, password) {
  const name = String(username || '').trim();
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return { error: 'Username: letters, numbers, _ . - only' };
  if (name.length > MAX_NAME) return { error: `Username: max ${MAX_NAME} characters` };
  if (String(password || '').length < MIN_PASS) return { error: `Password: at least ${MIN_PASS} characters` };
  return { name, password: String(password) };
}

export function register(username, password) {
  const v = validateCredentials(username, password);
  if (v.error) return { error: v.error };
  const store = loadUsers();
  if (store[v.name]) return { error: 'That username is taken' };
  const salt = crypto.randomBytes(16).toString('hex');
  const color = COLORS[Object.keys(store).length % COLORS.length];
  store[v.name] = {
    username: v.name,
    salt,
    hash: hashPassword(v.password, salt),
    color,
    createdAt: Date.now(),
  };
  saveUsers();
  return { user: { username: v.name, color } };
}

export function login(username, password) {
  const store = loadUsers();
  const rec = store[String(username || '').trim()];
  if (!rec) return { error: 'Unknown username or wrong password' };
  const attempt = hashPassword(String(password || ''), rec.salt);
  const ok = attempt.length === rec.hash.length
    && crypto.timingSafeEqual(Buffer.from(attempt), Buffer.from(rec.hash));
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
  const rec = loadUsers()[s.username];
  if (!rec) return null;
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
