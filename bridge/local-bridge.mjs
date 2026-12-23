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
// Optional: --token <secret> (must match BRIDGE_TOKEN on the server).
// ============================================================

import { WebSocket } from 'ws';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const ROOT = path.resolve(arg('dir', process.cwd()));
const ROOM = arg('room', 'studio');
const URL_BASE = arg('url', 'ws://localhost:3000');
const TOKEN = arg('token', process.env.BRIDGE_TOKEN || '');

if (!fs.existsSync(ROOT)) {
  console.error(`[bridge] directory does not exist: ${ROOT}`);
  process.exit(1);
}

const url = `${URL_BASE.replace(/\/$/, '')}/ws?room=${encodeURIComponent(ROOM)}&name=${encodeURIComponent('Local Bridge')}&color=%23d99a4e&bridge=1${TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : ''}`;
const ws = new WebSocket(url);

function safePath(p) {
  const full = path.resolve(ROOT, String(p || '.'));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  return full;
}

async function handle(msg) {
  const { id, tool, args = {} } = msg;
  try {
    let output = '';
    if (tool === 'exec') {
      const cwd = safePath(args.cwd) || ROOT;
      const { stdout, stderr } = await execAsync(String(args.cmd || ''), {
        cwd,
        timeout: 30_000,
        maxBuffer: 1024 * 512,
        shell: process.env.SHELL || '/bin/sh',
      });
      output = `${stdout}${stderr}`.trim();
    } else if (tool === 'read_file') {
      const full = safePath(args.path);
      if (!full) throw new Error('path outside bridge root');
      output = fs.readFileSync(full, 'utf8').slice(0, 200_000);
    } else if (tool === 'write_file') {
      const full = safePath(args.path);
      if (!full) throw new Error('path outside bridge root');
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(args.content ?? ''));
      output = `wrote ${Buffer.byteLength(String(args.content ?? ''))} bytes`;
    } else if (tool === 'list_dir') {
      const full = safePath(args.path) || ROOT;
      output = fs.readdirSync(full, { withFileTypes: true })
        .map((d) => `${d.isDirectory() ? 'd' : '-'} ${d.name}`)
        .join('\n');
    } else {
      throw new Error(`unknown bridge tool: ${tool}`);
    }
    ws.send(JSON.stringify({ t: 'bridge-result', id, ok: true, output }));
  } catch (e) {
    ws.send(JSON.stringify({ t: 'bridge-result', id, ok: false, output: `${e.stdout || ''}${e.stderr || ''}`.trim(), error: e.message }));
  }
}

ws.on('open', () => {
  console.log(`[bridge] connected to room "${ROOM}" — serving ${ROOT}`);
  console.log('[bridge] agents can now read/write files and run commands inside that directory.');
});

ws.on('message', (data) => {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch { return; }
  if (msg.t === 'bridge-exec') handle(msg);
});

ws.on('close', () => {
  console.log('[bridge] disconnected — retrying in 3s');
  setTimeout(() => process.exit(0), 3000);
});
ws.on('error', (e) => console.error('[bridge] error:', e.message));
