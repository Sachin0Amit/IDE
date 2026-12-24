// ============================================================
// Local bridge — lets an agent work on YOUR machine.
//
// The IDE server runs in the cloud/sandbox and cannot see your disk. Run
// this script on your own computer, point it at a project directory, and
// agents in the room can read/write files and run commands there — inside
// the directory you choose, nothing else.
//
//   node bridge/local-bridge.mjs --dir ~/code/my-app --room studio
//   node bridge/local-bridge.mjs --dir . --room studio --url ws://localhost:3000
//
// Auth: set BRIDGE_TOKEN env var (preferred) matching BRIDGE_TOKEN on server.
// ============================================================

import { WebSocket } from 'ws';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const MAX_READ_BYTES = 200_000;
const MAX_ERROR_OUTPUT = 256 * 1024;
const IS_WIN = process.platform === 'win32';

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1]
    : fallback;
}

const ROOT = path.resolve(arg('dir', process.cwd()));
const ROOM = arg('room', 'studio');
const URL_BASE = arg('url', 'ws://localhost:3000');
const CLI_TOKEN = arg('token', null);
const TOKEN = CLI_TOKEN ?? (process.env.BRIDGE_TOKEN || '');

if (CLI_TOKEN) {
  console.warn('[bridge] warning: --token exposes secrets in process lists; prefer the BRIDGE_TOKEN env var.');
}

let parsedBase;
try {
  parsedBase = new URL(URL_BASE);
} catch {
  console.error(`[bridge] invalid --url: ${URL_BASE}`);
  process.exit(1);
}
if (parsedBase.protocol !== 'ws:' && parsedBase.protocol !== 'wss:') {
  console.error(`[bridge] --url must use ws: or wss:, got: ${parsedBase.protocol}`);
  process.exit(1);
}
const isLocalHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedBase.hostname);
if (!isLocalHost && parsedBase.protocol === 'ws:' && !hasFlag('allow-insecure')) {
  console.error(`[bridge] refusing insecure ws:// connection to remote host "${parsedBase.hostname}". Use wss:// or pass --allow-insecure.`);
  process.exit(1);
}

if (!fs.existsSync(ROOT)) {
  console.error(`[bridge] directory does not exist: ${ROOT}`);
  process.exit(1);
}

const url = `${URL_BASE.replace(/\/$/, '')}/ws?room=${encodeURIComponent(ROOM)}&name=${encodeURIComponent('Local Bridge')}&color=%23d99a4e&bridge=1`;
const REAL_ROOT = fs.realpathSync(ROOT);
const ROOT_PREFIX = REAL_ROOT.endsWith(path.sep) ? REAL_ROOT : REAL_ROOT + path.sep;

let ws = null;
let closing = false;
let retryDelay = 3000;
let reconnectTimer = null;

function isInsideRoot(candidate) {
  return candidate === REAL_ROOT || candidate.startsWith(ROOT_PREFIX);
}

function safePath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return null;
  const full = path.resolve(REAL_ROOT, p);
  if (!isInsideRoot(full)) return null;
  const rel = path.relative(REAL_ROOT, full);
  if (!rel) return REAL_ROOT;

  // Walk segments from REAL_ROOT downward using lstatSync so dangling or
  // escaping symlinks cannot sneak past the root boundary.
  const segments = rel.split(path.sep);
  let cur = REAL_ROOT;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    cur = path.join(cur, seg);
    if (!isInsideRoot(cur)) return null;
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        // Non-existent tail under already-verified real ancestors.
        const remaining = segments.slice(i + 1);
        const tail = remaining.length ? path.join(cur, ...remaining) : cur;
        return isInsideRoot(tail) ? tail : null;
      }
      return null;
    }
    if (st.isSymbolicLink()) {
      let real;
      try {
        // Reject dangling symlinks (realpathSync throws ENOENT).
        real = fs.realpathSync(cur);
      } catch {
        return null;
      }
      if (!isInsideRoot(real)) return null;
      cur = real;
    }
  }
  return isInsideRoot(cur) ? cur : null;
}

function readCappedRegularFile(full, maxBytes) {
  const fd = fs.openSync(full, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    let offset = 0;
    while (offset < len) {
      const n = fs.readSync(fd, buf, offset, len - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

async function handle(msg) {
  const { id, tool, args = {} } = msg;
  try {
    let output = '';
    if (tool === 'exec') {
      let cwd = REAL_ROOT;
      if (args.cwd != null && String(args.cwd) !== '') {
        cwd = safePath(String(args.cwd));
        if (!cwd) throw new Error('cwd outside bridge root');
      }
      const childEnv = { ...process.env };
      delete childEnv.BRIDGE_TOKEN;
      const { stdout, stderr } = await execAsync(String(args.cmd || ''), {
        cwd,
        timeout: 30_000,
        maxBuffer: 1024 * 512,
        shell: IS_WIN ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh'),
        env: childEnv,
        windowsHide: true,
      });
      output = `${stdout}${stderr}`.trim();
    } else if (tool === 'read_file') {
      if (args.path == null || String(args.path) === '') throw new Error('path required');
      const full = safePath(String(args.path));
      if (!full) throw new Error('path outside bridge root');
      output = readCappedRegularFile(full, MAX_READ_BYTES);
    } else if (tool === 'write_file') {
      if (args.path == null || String(args.path) === '') throw new Error('path required');
      const full = safePath(String(args.path));
      if (!full) throw new Error('path outside bridge root');
      const content = String(args.content ?? '');
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      output = `wrote ${Buffer.byteLength(content)} bytes`;
    } else if (tool === 'list_dir') {
      let full = REAL_ROOT;
      if (args.path != null && String(args.path) !== '') {
        full = safePath(String(args.path));
        if (!full) throw new Error('path outside bridge root');
      }
      output = fs.readdirSync(full, { withFileTypes: true })
        .map((d) => `${d.isDirectory() ? 'd' : '-'} ${d.name}`)
        .join('\n');
    } else {
      throw new Error(`unknown bridge tool: ${tool}`);
    }
    send({ t: 'bridge-result', id, ok: true, output });
  } catch (e) {
    const errOut = `${e.stdout || ''}${e.stderr || ''}`.slice(0, MAX_ERROR_OUTPUT).trim();
    send({ t: 'bridge-result', id, ok: false, output: errOut, error: e.message });
  }
}

function connect() {
  if (closing) return;
  const opts = TOKEN ? { headers: { Authorization: `Bearer ${TOKEN}` } } : undefined;
  ws = new WebSocket(url, opts);

  ws.on('open', () => {
    retryDelay = 3000;
    console.log(`[bridge] connected to room "${ROOM}" — serving ${REAL_ROOT}`);
    console.log('[bridge] agents can now read/write files and run commands inside that directory.');
  });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.t === 'bridge-exec') handle(msg);
  });

  ws.on('close', () => {
    if (closing) return;
    console.log(`[bridge] disconnected — retrying in ${retryDelay / 1000}s`);
    reconnectTimer = setTimeout(connect, retryDelay);
    reconnectTimer.unref?.();
    retryDelay = Math.min(retryDelay * 1.5, 15_000);
  });

  ws.on('error', (e) => console.error('[bridge] error:', e.message));
}

const shutdown = () => {
  closing = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) { try { ws.close(); } catch { /* ignore */ } }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

connect();
