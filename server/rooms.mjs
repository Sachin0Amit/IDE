// Room state: authoritative Y.Doc per room, event log (JSONL), checkpoints,
// and a server-side Awareness mirror used for presence + AI cursor injection.
import * as Y from 'yjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness.js';

const BASE_DATA_DIR = process.env.CS_DATA_DIR
  ? path.resolve(process.env.CS_DATA_DIR)
  : path.join(process.env.CS_ROOT ? path.resolve(process.env.CS_ROOT) : process.cwd(), 'data');
const DATA_DIR = path.join(BASE_DATA_DIR, 'rooms');
fs.mkdirSync(DATA_DIR, { recursive: true });

const MAX_ROOMS = 200;
const MAX_BRIDGE_OUTPUT = 256 * 1024;
const RESERVED_WIN = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// Group-commit window for the room event log (ms): instead of one append
// write per event, log lines are staged in memory and coalesced into a
// single append write per window (the classic WAL/append-log trade-off —
// the same idea behind PostgreSQL group commit and Redis AOF everysec).
// Checkpoints, workspace materialisation and eviction force-flush.
const LOG_FLUSH_WINDOW_MS = 250;
// Stage at most this many lines before an inline flush (bounds staged
// memory under a burst).
const FLUSH_BATCH_MAX = 64;

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

// The { path: text } snapshot of a replayed doc — the response shape of
// /api/replay/state on both backends (mirrors files_of_doc in room.rs).
function filesOfDoc(doc) {
  const out = Object.create(null);
  for (const p of doc.getMap('files').keys()) out[p] = doc.getText(`file:${p}`).toString();
  return out;
}

function packBinary(prefix, payload) {
  const msg = new Uint8Array(payload.length + 1);
  msg[0] = prefix;
  msg.set(payload, 1);
  return msg;
}

function safeSend(sock, data) {
  if (!sock || sock.readyState !== 1) return false;
  try {
    sock.send(data);
    return true;
  } catch {
    return false;
  }
}

export function isValidPath(p) {
  if (typeof p !== 'string') return false;
  if (!p || p.length > 120 || p.includes('\\') || p.includes('\0')) return false;
  return p.split('/').every((s) => !!s && s !== '.' && s !== '..');
}

// ---------- project templates ----------
// server/templates.json is the single source of truth shared by BOTH backends
// (the Rust one include_str!s the same file). A room whose name is exactly a
// template id, or `<template id>-<token>` (token: 4+ chars of [A-Za-z0-9_]),
// seeds from that template instead of the demo files — room creation stays
// passive (a GET creates the room), so no write auth is needed to start one.
const TEMPLATES = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./templates.json', import.meta.url), 'utf8'));
  } catch {
    return {};
  }
})();

export function templateFor(name) {
  if (typeof name !== 'string' || !name) return null;
  for (const id of Object.keys(TEMPLATES)) {
    if (name === id) return { id, files: TEMPLATES[id].files };
    const rest = name.slice(id.length + 1);
    if (name.startsWith(id + '-') && rest.length >= 4 && /^[A-Za-z0-9_]+$/.test(rest)) {
      return { id, files: TEMPLATES[id].files };
    }
  }
  return null;
}

export function templateList() {
  return Object.entries(TEMPLATES).map(([id, t]) => ({
    id,
    label: t.label || id,
    description: t.description || '',
    files: Object.keys(t.files || {}).sort(),
  }));
}

const DEMO_FILES = {
  'hello.py': `# Welcome to CloudStudio — a real-time collaborative code editor\n# Open this same URL in another tab (or on your phone) and watch the cursors.\n#\n# Ask the AI peer to change this file from the Agent panel on the right.\n\ndef greet(name: str) -> str:\n    return f"Hello, {name}! Welcome to the collaborative sandbox."\n\n\ndef fib(n: int) -> int:\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a\n\n\nif __name__ == "__main__":\n    print(greet("builder"))\n    print("fib(10) =", fib(10))\n`,
  'app.js': `// A tiny playground. Press "Run" in the toolbar to execute it.\nconst numbers = [3, 1, 4, 1, 5, 9, 2, 6];\n\nconst total = numbers.reduce((a, b) => a + b, 0);\nconst evens = numbers.filter((n) => n % 2 === 0);\n\nconsole.log("numbers:", numbers.join(", "));\nconsole.log("sum:", total);\nconsole.log("evens:", evens.join(", "));\nconsole.log("sorted:", [...numbers].sort((a, b) => a - b).join(", "));\n`,
  'index.html': `<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8" />\n    <title>CloudStudio preview</title>\n    <style>\n      body { font-family: system-ui, sans-serif; background: #0b0e14; color: #e6e9ef;\n             display: grid; place-items: center; height: 100vh; margin: 0; }\n      .card { padding: 2rem 3rem; border: 1px solid #2a3140; border-radius: 12px; }\n      h1 { margin: 0 0 .5rem; font-size: 1.4rem; }\n      p { margin: 0; color: #8b93a7; }\n    </style>\n  </head>\n  <body>\n    <div class="card">\n      <h1>It renders.</h1>\n      <p>Edit this file and press Preview.</p>\n    </div>\n  </body>\n</html>\n`,
  'README.md': `# CloudStudio workspace\n\n- **Edit together**: every cursor you see is a live peer.\n- **Run code**: the Run button executes in an isolated subprocess sandbox (10s timeout).\n- **Ask the AI**: the Agent panel is an AI peer with its own cursor — it edits files live.\n- **Replay**: the Replay tab scrubs through the full session history.\n- **Diff**: save a checkpoint, then diff your live workspace against it.\n`,
};

export class Room {
  constructor(name) {
    this.name = name;
    this.doc = new Y.Doc();
    this.awareness = new Awareness(new Y.Doc());
    this.log = [];
    this.nextId = 1;
    this.conns = new Map(); // ws -> { id, name, color, clientId }
    this.bots = new Map(); // name -> BotPeer (simulated collaborators)
    this.agents = new Map(); // id -> AgentPeer (LLM-driven peers)
    this.bridge = null; // WebSocket to the user's local bridge, if any
    this.bridgePending = new Map(); // request id -> { resolve, reject, timer }
    this.approvals = new Map(); // approval id -> { resolve, timer, agentId, action }
    this.approvalPolicy = 'ask';
    this.voice = new Map(); // clientId -> { name, color } (participants in the voice call)
    this.lastActivity = Date.now();
    // Changes whenever the room is recreated (server restart). Clients use it
    // to detect that their local document belongs to a previous incarnation.
    this.epoch = crypto.randomBytes(6).toString('hex');
    // Client ids that legitimately own structs in this room. Used to reject
    // documents pushed by a page left over from a previous incarnation.
    this.knownClients = new Set([this.doc.clientID]);
    this.aiTimer = null;
    this.logPath = path.join(DATA_DIR, `${sanitize(name)}.jsonl`);
    // group-commit: staged log lines awaiting the coalescing flusher
    this.pending = [];
    // memoised /api/replay body, keyed on the log length (see replayResponse)
    this.replayCache = null;
    // replay-state cursor for /api/replay/state (see stateAtIndex)
    this.stateCache = null;
    this.load();
    // attach the update handler BEFORE seeding so the seed itself is persisted
    this.doc.on('update', (update, origin) => {
      if (origin === 'load' || origin === 'replay') return;
      try {
        for (const st of Y.decodeUpdate(update).structs) this.knownClients.add(st.id.client);
      } catch { /* ignore */ }
      const actor = origin === 'ai' ? 'ai' : origin === 'system' ? 'system' : (origin && origin.name) || 'user';
      this.appendLog({ type: 'y', actor, u: b64(update) });
      const msg = packBinary(0, update);
      for (const sock of this.conns.keys()) {
        if (!(origin && origin.sock === sock)) {
          safeSend(sock, msg);
        }
      }
    });
    this.seedIfNeeded();
  }

  // ---------- persistence ----------
  load() {
    if (!fs.existsSync(this.logPath)) return;
    const lines = fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        e.id = this.nextId++;
        this.log.push(e);
      } catch { /* skip corrupt line */ }
    }
    // Cold-load fast path: a valid doc snapshot (written at checkpoints and
    // at graceful shutdown — see writeSnapshot) replaces the per-update
    // replay of the log's covered prefix with ONE state-update apply, and
    // only the tail after the snapshot point is replayed. The snapshot is
    // trusted when its covered prefix is a prefix of this log: logs are
    // append-only (ids are assigned by position at load), so logLen <= len
    // pins the covered history exactly; a longer, foreign or corrupt
    // snapshot silently falls back to the full replay — the slow path is
    // always correct, the fast path is only ever taken when provably
    // current. Snapshots are portable yjs/yrs v1 state updates.
    if (!this.log.length) return;
    let after = 0;
    try {
      const snap = JSON.parse(fs.readFileSync(this.logPath.replace(/\.jsonl$/, '.snap'), 'utf8'));
      if (snap && Number.isFinite(snap.logLen) && snap.logLen > 0 && snap.logLen <= this.log.length) {
        Y.applyUpdate(this.doc, unb64(snap.u), 'load');
        after = snap.logLen;
      }
    } catch { /* fall back to the full replay */ }
    for (const e of this.log) {
      if (e.id <= after) continue;
      if (e.type === 'y') Y.applyUpdate(this.doc, unb64(e.u), 'load');
    }
  }

  // Materialise the doc state as a portable v1 state update and write it
  // next to the log as <room>.snap (tmp + rename, atomic). The next cold
  // load applies this ONE update instead of replaying the room's whole
  // history. Written at durability moments — checkpoint and graceful
  // shutdown — so the file on disk always covers exactly the flushed log.
  // A corrupt or stale snapshot is simply ignored at load (the replay path
  // is the source of truth, never the snapshot).
  writeSnapshot() {
    try {
      const snap = JSON.stringify({
        v: 1,
        logLen: this.log.length,
        lastId: this.log.length ? this.log[this.log.length - 1].id : 0,
        ts: Date.now(),
        u: b64(Y.encodeStateAsUpdate(this.doc)),
      });
      const tmp = this.logPath.replace(/\.jsonl$/, '.snap.tmp');
      fs.writeFileSync(tmp, snap);
      fs.renameSync(tmp, this.logPath.replace(/\.jsonl$/, '.snap'));
    } catch { /* best effort — the replay path remains the source of truth */ }
  }

  appendLog(entry) {
    this.lastActivity = Date.now();
    const e = { id: this.nextId++, ts: Date.now(), ...entry };
    this.log.push(e);
    // the log changed: drop the memoised replay body now (the key would
    // reject it anyway, and this releases the memory immediately)
    this.replayCache = null;
    // ...and the replay-state cursor, whose doc is now behind the log
    this.stateCache = null;
    // group-commit: stage the serialized line; the flusher coalesces the
    // window's events into one append write (checkpoints, workspace
    // materialisation and eviction force-flush straight away).
    this.pending.push(JSON.stringify(e));
    if (this.pending.length >= FLUSH_BATCH_MAX) this.flushLog();
    return e;
  }

  // Force every staged log line onto disk now, as one append write
  // (records are never split — whole lines, in order).
  flushLog() {
    if (!this.pending.length) return;
    const chunk = this.pending.join('\n') + '\n';
    this.pending.length = 0;
    try { fs.appendFileSync(this.logPath, chunk); } catch { /* best effort */ }
  }

  seedIfNeeded() {
    const files = this.doc.getMap('files');
    if (files.size > 0) return;
    const tpl = templateFor(this.name);
    const seed = tpl ? tpl.files : DEMO_FILES;
    this.doc.transact(() => {
      for (const [p, content] of Object.entries(seed)) {
        files.set(p, 1);
        this.doc.getText(`file:${p}`).insert(0, content);
      }
    }, 'system');
    this.appendLog({ type: 'system', text: tpl ? `workspace seeded from template "${tpl.id}"` : 'workspace seeded' });
  }

  // ---------- files ----------
  filePaths() {
    return [...this.doc.getMap('files').keys()].sort();
  }

  fileText(p) {
    return this.doc.getText(`file:${p}`).toString();
  }

  filesSnapshot() {
    const out = Object.create(null);
    for (const p of this.filePaths()) out[p] = this.fileText(p);
    return out;
  }

  createFile(p) {
    p = String(p || '').trim().replace(/^\/+/, '');
    if (!isValidPath(p)) {
      throw new Error('invalid file name');
    }
    this.doc.transact(() => {
      this.doc.getMap('files').set(p, 1);
      this.doc.getText(`file:${p}`);
    });
    return p;
  }

  deleteFile(p) {
    this.doc.transact(() => {
      this.doc.getMap('files').delete(p);
      const t = this.doc.getText(`file:${p}`);
      if (t.length > 0) t.delete(0, t.length);
    });
  }

  renameFile(from, toRaw) {
    const to = String(toRaw || '').trim().replace(/^\/+/, '');
    if (!isValidPath(to)) {
      throw new Error('invalid file name');
    }
    const files = this.doc.getMap('files');
    if (!files.has(from)) throw new Error('source file not found');
    if (files.has(to)) throw new Error('destination already exists');
    this.doc.transact(() => {
      const oldT = this.doc.getText(`file:${from}`);
      const content = oldT.toString();
      files.delete(from);
      if (oldT.length > 0) oldT.delete(0, oldT.length);
      files.set(to, 1);
      if (content) this.doc.getText(`file:${to}`).insert(0, content);
    });
    return to;
  }

  terminalHistory(limit = 60) {
    const n = Math.floor(Number(limit));
    if (!Number.isFinite(n) || n <= 0) return [];
    const out = [];
    for (const e of this.log) {
      if (e.type !== 'terminal') continue;
      if (e.clear) { out.length = 0; continue; }
      out.push({ id: e.id, ts: e.ts, actor: e.actor || 'user', cmd: e.cmd || '', output: e.output || '', clear: false });
    }
    return out.slice(-n);
  }

  recordTerminal(actor, cmd, output, clear = false) {
    const e = this.appendLog({
      type: 'terminal',
      actor: String(actor || 'user').slice(0, 24),
      cmd: String(cmd || '').slice(0, 500),
      output: String(output || '').slice(0, 8000),
      clear: !!clear,
    });
    const entry = { id: e.id, ts: e.ts, actor: e.actor, cmd: e.cmd, output: e.output, clear: !!clear };
    this.broadcastJson({ t: 'terminal', entry });
    return entry;
  }

  // ---------- chat / events ----------
  chatHistory(limit = 100) {
    const n = Math.floor(Number(limit));
    if (!Number.isFinite(n) || n <= 0) return [];
    return this.log
      .filter((e) => e.type === 'chat' || e.type === 'agent-status' || e.type === 'exec')
      .slice(-n)
      .map(({ id, ts, type, role, author, actor, text, path: p, ok, timedOut, output, durationMs }) => ({
        id, ts, type, role, author, actor, text, path: p, ok,
        timedOut: type === 'exec' ? !!timedOut : undefined,
        output, durationMs,
      }));
  }

  checkpoints() {
    return this.log
      .filter((e) => e.type === 'checkpoint')
      .map(({ id, ts, label, files }) => ({ id, ts, label, files }))
      .slice(-30);
  }

  saveCheckpoint(label) {
    const e = this.appendLog({ type: 'checkpoint', label: label || 'checkpoint', files: this.filesSnapshot() });
    // a checkpoint is a recovery point: it must be on disk right away
    this.flushLog();
    // and it is the natural doc-snapshot point: the log is flushed and the
    // next cold load can restore from here instead of replaying
    this.writeSnapshot();
    this.broadcastJson({ t: 'checkpoints', checkpoints: this.checkpoints() });
    return e;
  }

  replayEvents() {
    return this.log.map((e) => ({
      id: e.id, ts: e.ts, type: e.type, actor: e.actor || null,
      label: e.label || null, text: e.type === 'chat' ? e.text : null,
      role: e.role || null, path: e.path || null, tool: e.tool || null,
    }));
  }

  // Memoised /api/replay response: the event projection plus its JSON
  // serialization is roughly half of a big-room replay request (~60-90 ms
  // at 15k events), and repeat opens of an unchanged room must not pay it
  // again. Cache-aside keyed on the log length — every append clears the
  // entry, so a stale body can never be served. Returns the body plus
  // whether it was served from the cache.
  replayResponse() {
    const n = this.log.length;
    if (this.replayCache) {
      if (this.replayCache.n === n) return { body: this.replayCache.body, hit: true };
      this.replayCache = null; // log changed since the cached snapshot
    }
    const body = JSON.stringify({ events: this.replayEvents(), count: n });
    this.replayCache = { n, body };
    return { body, hit: false };
  }

  // Files snapshot at a replay index, with a per-room incremental cursor —
  // the exact mirror of backend/src/room.rs state_at_index. Returns the
  // files plus whether the request was served without any replay work.
  stateAtIndex(index) {
    const logLen = this.log.length;
    const c = this.stateCache;
    // Fast path (same index again) and forward path (scrub/play moved
    // ahead): the cursor keeps the last materialised doc, so a forward
    // request applies only the updates between the cursor and the index.
    if (c && c.logLen === logLen && index >= c.index) {
      if (index > c.index) {
        for (const e of this.log) {
          if (e.id <= c.index) continue;
          if (e.id > index) break;
          if (e.type === 'y') Y.applyUpdate(c.doc, unb64(e.u), 'replay');
        }
        c.index = index;
        c.files = filesOfDoc(c.doc);
        return { files: c.files, hit: false };
      }
      return { files: c.files, hit: true };
    }
    // Rebuild: fresh doc, replay every update up to the index, then
    // remember the result as the new cursor. The old cursor is dropped
    // FIRST so its doc is collectable while the new one is being built
    // (keeps the peak live set at one replay doc).
    this.stateCache = null;
    const doc = new Y.Doc();
    for (const e of this.log) {
      if (e.id > index) break;
      if (e.type === 'y') Y.applyUpdate(doc, unb64(e.u), 'replay');
    }
    const files = filesOfDoc(doc);
    this.stateCache = { logLen, index, doc, files };
    return { files, hit: false };
  }

  // ---------- transport helpers ----------
  broadcastJson(obj, exceptSock) {
    const s = JSON.stringify(obj);
    for (const sock of this.conns.keys()) {
      if (sock !== exceptSock) safeSend(sock, s);
    }
  }

  broadcastRaw(prefix, payload, exceptSock) {
    const msg = packBinary(prefix, payload);
    for (const sock of this.conns.keys()) {
      if (sock !== exceptSock) safeSend(sock, msg);
    }
  }

  addConn(sock, meta) {
    this.lastActivity = Date.now();
    this.conns.set(sock, meta);
    // awareness snapshot + room metadata; CRDT sync starts when the client
    // sends its state vector (proper sync handshake, see handleSyncVector)
    const states = [...this.awareness.getStates().keys()];
    if (states.length > 0) {
      safeSend(sock, packBinary(1, encodeAwarenessUpdate(this.awareness, states)));
    }
    for (const bot of this.bots.values()) {
      const bStates = [...bot.awareness.getStates().keys()];
      if (bStates.length > 0) {
        safeSend(sock, packBinary(1, encodeAwarenessUpdate(bot.awareness, bStates)));
      }
    }
    for (const agent of this.agents.values()) {
      const aStates = [...agent.awareness.getStates().keys()];
      if (aStates.length > 0) {
        safeSend(sock, packBinary(1, encodeAwarenessUpdate(agent.awareness, aStates)));
      }
    }
    safeSend(sock, JSON.stringify({
      t: 'hello', room: this.name, epoch: this.epoch,
      // a brand-new room has nothing but the seed; a client that already
      // holds files for it is a page left over from a previous incarnation
      fresh: this.log.length <= 2,
      chat: this.chatHistory(80),
      terminal: this.terminalHistory(60),
      checkpoints: this.checkpoints(),
      annotations: this.annotations(),
      approvals: this.pendingApprovals(),
      eventCount: this.log.length,
    }));
    this.sendPresence();
  }

  // sync step: client tells us what it has; we answer with what it misses
  // plus our own state vector so it can send back only what we miss
  handleSyncVector(sock, vector) {
    const diff = Y.encodeStateAsUpdate(this.doc, vector);
    const ourVector = Y.encodeStateVector(this.doc);
    safeSend(sock, packBinary(2, ourVector));
    safeSend(sock, packBinary(3, diff));
  }

  removeConn(sock) {
    this.lastActivity = Date.now();
    const meta = this.conns.get(sock);
    this.conns.delete(sock);
    if (meta && meta.clientId != null && this.awareness.meta.has(meta.clientId)) {
      let ownedByOther = false;
      for (const otherMeta of this.conns.values()) {
        if (otherMeta.clientId === meta.clientId) {
          ownedByOther = true;
          break;
        }
      }
      if (!ownedByOther) {
        removeAwarenessStates(this.awareness, [meta.clientId], 'server');
        this.broadcastRaw(1, encodeAwarenessUpdate(this.awareness, [meta.clientId]));
      }
    }
    this.sendPresence();
  }

  sendPresence() {
    const peers = [];
    const addState = (clientId, state) => {
      if (!state || !state.user) return;
      peers.push({
        clientId,
        name: state.user.name,
        color: state.user.color,
        file: state.file || null,
        ai: !!state.user.ai,
        agentId: state.user.agentId || null,
        // the legacy AI writes into the room doc, so its CRDT client id differs
        // from its awareness id — publish it so clients can attribute edits
        docClientId: state.user.ai === true && !state.user.agentId ? this.doc.clientID : undefined,
      });
    };
    for (const [clientId, state] of this.awareness.getStates()) addState(clientId, state);
    for (const bot of this.bots.values()) {
      for (const [clientId, state] of bot.awareness.getStates()) addState(clientId, state);
    }
    for (const agent of this.agents.values()) {
      for (const [clientId, state] of agent.awareness.getStates()) addState(clientId, state);
    }
    this.broadcastJson({ t: 'presence', peers });
  }

  // Apply an update authored by another Y.Doc (a simulated peer) into the
  // room doc. The structs keep their original client id, so every viewer can
  // attribute the change to that peer.
  applyExternalUpdate(update, source) {
    // Bot docs are server-side and trusted; adopt their client ids first so
    // the foreign-struct guard in ws.mjs never rejects their work.
    try {
      for (const st of Y.decodeUpdate(update).structs) this.knownClients.add(st.id.client);
    } catch { /* ignore */ }
    Y.applyUpdate(this.doc, update, { name: source.name, color: source.color, bot: true });
  }

  // ---------- local bridge ----------
  _rejectBridgePending(reason) {
    for (const [, pending] of this.bridgePending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.bridgePending.clear();
  }

  attachBridge(ws) {
    this.lastActivity = Date.now();
    if (this.bridge && this.bridge !== ws) {
      this._rejectBridgePending('local bridge replaced');
      try { this.bridge.close(); } catch { /* ignore */ }
    }
    this.bridge = ws;
    this.broadcastJson({ t: 'bridge', connected: true });
    this.sendPresence();
  }

  detachBridge(ws) {
    if (this.bridge === ws) {
      this.bridge = null;
      this._rejectBridgePending('local bridge disconnected');
      this.broadcastJson({ t: 'bridge', connected: false });
      this.sendPresence();
    }
  }

  bridgeCall(tool, args, timeoutMs = 30_000) {
    if (!this.bridge) return Promise.reject(new Error('no local bridge connected'));
    const id = crypto.randomBytes(6).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.bridgePending.delete(id);
        reject(new Error('local bridge timed out'));
      }, timeoutMs);
      timer.unref?.();
      this.bridgePending.set(id, { resolve, reject, timer });
      if (!safeSend(this.bridge, JSON.stringify({ t: 'bridge-exec', id, tool, args }))) {
        clearTimeout(timer);
        this.bridgePending.delete(id);
        reject(new Error('failed to send to local bridge'));
      }
    });
  }

  handleBridgeMessage(ws, msg) {
    if (msg?.t !== 'bridge-result') return false;
    if (this.bridge !== ws) return true;
    const pending = this.bridgePending.get(msg.id);
    if (!pending) return true;
    clearTimeout(pending.timer);
    this.bridgePending.delete(msg.id);
    pending.resolve({
      ok: msg.ok !== false,
      output: String(msg.output || '').slice(0, MAX_BRIDGE_OUTPUT),
      error: msg.error ? String(msg.error).slice(0, 2000) : null,
    });
    return true;
  }

  // ---------- voice conference ----------
  // WebRTC is peer-to-peer; the server only relays signalling and tracks
  // who is in the call so joiners can learn the current participants.
  sendToClient(clientId, obj) {
    const s = JSON.stringify(obj);
    for (const [sock, meta] of this.conns) {
      if (meta.clientId === clientId) {
        return safeSend(sock, s);
      }
    }
    return false;
  }

  voiceMembers() {
    return [...this.voice.entries()].map(([clientId, v]) => ({ clientId, ...v }));
  }

  voiceJoin(clientId, name, color) {
    this.voice.set(clientId, { name, color });
    return this.voiceMembers();
  }

  voiceLeave(clientId) {
    const was = this.voice.delete(clientId);
    if (was) this.broadcastJson({ t: 'voice', kind: 'leave', clientId });
    return was;
  }

  // ---------- approval gates ----------
  // Consequential agent actions pause here until a human approves them.
  requestApproval(agentId, name, color, action) {
    const id = crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.approvals.delete(id);
        this.broadcastJson({ t: 'approval-resolved', id, ok: false });
        resolve(false);
      }, 180_000);
      timer.unref?.();
      this.approvals.set(id, { resolve, timer, agentId, action, name, color });
      this.broadcastJson({ t: 'approval', id, agentId, name, color, action });
    });
  }

  pendingApprovals() {
    return [...this.approvals.entries()].map(([id, a]) => ({
      id, agentId: a.agentId, name: a.name, color: a.color, action: a.action,
    }));
  }

  resolveApproval(id, ok) {
    const a = this.approvals.get(id);
    if (!a) return false;
    clearTimeout(a.timer);
    this.approvals.delete(id);
    a.resolve(!!ok);
    this.broadcastJson({ t: 'approval-resolved', id, ok: !!ok });
    return true;
  }

  cancelApprovalsFor(agentId) {
    for (const [id, a] of [...this.approvals.entries()]) {
      if (a.agentId === agentId) {
        clearTimeout(a.timer);
        this.approvals.delete(id);
        a.resolve(false);
        this.broadcastJson({ t: 'approval-resolved', id, ok: false });
      }
    }
  }

  // ---------- agent annotations (Skydive-style callouts) ----------
  annotate(agentId, name, color, filePath, line, text) {
    const e = this.appendLog({ type: 'annotation', agentId, name, color, path: filePath, line, text });
    this.broadcastJson({
      t: 'annotation', id: e.id, ts: e.ts, agentId, name, color, path: filePath, line, text,
    });
    return e;
  }

  annotations(limit = 40) {
    const n = Math.floor(Number(limit));
    if (!Number.isFinite(n) || n <= 0) return [];
    return this.log
      .filter((e) => e.type === 'annotation')
      .slice(-n)
      .map(({ id, ts, agentId, name, color, path: p, line, text }) => ({ id, ts, agentId, name, color, path: p, line, text }));
  }

  // ---------- agent helpers ----------
  onAgentFinished(_agent) {
    this.broadcastJson({ t: 'agents', agents: [...this.agents.values()].map((a) => ({
      id: a.id, name: a.name, color: a.color, state: a.state, task: a.task, error: a.error,
    })) });
  }

  // Materialise the room's files on disk so shell tools can operate on them.
  workspaceDir() {
    const dir = path.resolve(BASE_DATA_DIR, 'workspaces', sanitize(this.name));
    // the workspace is materialised from the live doc — make the staged
    // event log catch up first so the on-disk pair (jsonl + files) is
    // consistent for the shell tools that operate here
    this.flushLog();
    fs.mkdirSync(dir, { recursive: true });
    const realDir = fs.realpathSync(dir);
    const rootPrefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
    for (const p of this.filePaths()) {
      if (!isValidPath(p)) continue;
      const full = path.resolve(realDir, p);
      if (!full.startsWith(rootPrefix)) continue;
      if (hasSymlinkSegment(realDir, p)) continue;
      try {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const realParent = fs.realpathSync(path.dirname(full));
        if (realParent !== realDir && !realParent.startsWith(rootPrefix)) continue;
        try {
          if (fs.lstatSync(full).isSymbolicLink()) continue;
        } catch (err) {
          if (err?.code !== 'ENOENT') continue;
        }
        fs.writeFileSync(full, this.fileText(p));
      } catch { /* ignore */ }
    }
    return realDir;
  }

  broadcastAwareness(awareness, clients) {
    try {
      this.broadcastRaw(1, encodeAwarenessUpdate(awareness, clients));
    } catch { /* ignore */ }
  }

  // AI presence: a fake peer whose cursor the editor renders like any human's
  setAiCursor(file, index = 0, active = true) {
    const ytext = this.doc.getText(`file:${file}`);
    const pos = Y.createRelativePositionFromTypeIndex(ytext, Math.max(0, Math.min(index, ytext.length)));
    const json = Y.relativePositionToJSON(pos);
    this.awareness.setLocalStateField('user', { name: 'AI Agent', color: '#f5a524', ai: true });
    this.awareness.setLocalStateField('file', file);
    this.awareness.setLocalStateField('cursor', { anchor: json, head: json });
    this.broadcastRaw(1, encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
    this.sendPresence();
    if (this.aiTimer) clearTimeout(this.aiTimer);
    if (active) {
      this.aiTimer = setTimeout(() => {
        removeAwarenessStates(this.awareness, [this.awareness.clientID], 'server');
        this.broadcastRaw(1, encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
        this.sendPresence();
      }, 12000);
      this.aiTimer.unref?.();
    }
  }
}

function hasSymlinkSegment(realRoot, relPath) {
  let cur = realRoot;
  for (const seg of relPath.split('/')) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

const rooms = new Map();

// Group-commit flusher: coalesce every room's staged log lines into one
// append write per window. unref()'d so it never keeps the process alive
// (the HTTP server does that); the exit hook flushes what is staged when
// the process ends normally.
const flushTimer = setInterval(() => {
  for (const r of rooms.values()) r.flushLog();
}, LOG_FLUSH_WINDOW_MS);
flushTimer.unref();
process.on('exit', () => {
  for (const r of rooms.values()) r.flushLog();
});
// SIGTERM/SIGINT: flush the staged lines and leave a doc snapshot per room
// (so the next cold load restores from it instead of replaying the whole
// history), then go down (Node would otherwise terminate without running
// the 'exit' hook).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    for (const r of rooms.values()) {
      r.flushLog();
      r.writeSnapshot();
    }
    process.exit(0);
  });
}

function evictIdleRooms() {
  if (rooms.size < MAX_ROOMS) return;
  // Evict oldest-idle rooms until under the cap: one allocation-free O(n)
  // min-scan per eviction (mirrors backend/src/state.rs) replaces the old
  // collect-everything + full sort of all idle rooms.
  while (rooms.size >= MAX_ROOMS) {
    let oldestKey = null;
    let oldestRoom = null;
    let oldestTs = Infinity;
    for (const [k, r] of rooms) {
      if (r.conns.size !== 0 || r.bots.size !== 0 || r.agents.size !== 0 || r.bridge || r.approvals.size !== 0) continue;
      if (r.lastActivity < oldestTs) {
        oldestTs = r.lastActivity;
        oldestKey = k;
        oldestRoom = r;
      }
    }
    if (!oldestKey) break;
    if (oldestRoom.aiTimer) { clearTimeout(oldestRoom.aiTimer); oldestRoom.aiTimer = null; }
    oldestRoom.flushLog(); // keep every staged event before the room goes away
    try { oldestRoom.awareness.destroy(); } catch { /* ignore */ }
    try { oldestRoom.doc.destroy(); } catch { /* ignore */ }
    rooms.delete(oldestKey);
  }
}

export function roomCount() {
  return rooms.size;
}

export function getRoom(name) {
  const safe = sanitize(name);
  if (!rooms.has(safe)) {
    evictIdleRooms();
    rooms.set(safe, new Room(safe));
  }
  const room = rooms.get(safe);
  room.lastActivity = Date.now();
  return room;
}

function sanitize(name) {
  const s = String(name || 'studio').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!s || RESERVED_WIN.test(s)) return 'studio';
  return s;
}
