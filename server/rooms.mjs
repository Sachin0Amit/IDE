// Room state: authoritative Y.Doc per room, event log (JSONL), checkpoints,
// and a server-side Awareness mirror used for presence + AI cursor injection.
import * as Y from 'yjs';
import fs from 'node:fs';
import path from 'node:path';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness.js';

const DATA_DIR = path.join(process.cwd(), 'data', 'rooms');
fs.mkdirSync(DATA_DIR, { recursive: true });

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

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
    this.aiTimer = null;
    this.logPath = path.join(DATA_DIR, `${sanitize(name)}.jsonl`);
    this.load();
    // attach the update handler BEFORE seeding so the seed itself is persisted
    this.doc.on('update', (update, origin) => {
      if (origin === 'load' || origin === 'replay') return;
      const actor = origin === 'ai' ? 'ai' : origin === 'system' ? 'system' : (origin && origin.name) || 'user';
      this.appendLog({ type: 'y', actor, u: b64(update) });
      const msg = new Uint8Array(update.length + 1);
      msg[0] = 0;
      msg.set(update, 1);
      for (const sock of this.conns.keys()) {
        if (!(origin && origin.sock === sock)) {
          try { sock.send(msg); } catch { /* ignore broken pipe */ }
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
        if (e.type === 'y') Y.applyUpdate(this.doc, unb64(e.u), 'load');
      } catch { /* skip corrupt line */ }
    }
  }

  appendLog(entry) {
    const e = { id: this.nextId++, ts: Date.now(), ...entry };
    this.log.push(e);
    try { fs.appendFileSync(this.logPath, JSON.stringify(e) + '\n'); } catch { /* best effort */ }
    return e;
  }

  seedIfNeeded() {
    const files = this.doc.getMap('files');
    if (files.size > 0) return;
    this.doc.transact(() => {
      for (const [p, content] of Object.entries(DEMO_FILES)) {
        files.set(p, 1);
        this.doc.getText(`file:${p}`).insert(0, content);
      }
    }, 'system');
    this.appendLog({ type: 'system', text: 'workspace seeded' });
  }

  // ---------- files ----------
  filePaths() {
    return [...this.doc.getMap('files').keys()].sort();
  }

  fileText(p) {
    return this.doc.getText(`file:${p}`).toString();
  }

  filesSnapshot() {
    const out = {};
    for (const p of this.filePaths()) out[p] = this.fileText(p);
    return out;
  }

  createFile(p) {
    p = String(p || '').trim().replace(/^\/+/, '');
    if (!p || p.includes('..') || p.length > 120) throw new Error('invalid file name');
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

  // ---------- chat / events ----------
  chatHistory(limit = 100) {
    return this.log
      .filter((e) => e.type === 'chat' || e.type === 'agent-status' || e.type === 'exec')
      .slice(-limit)
      .map(({ id, ts, type, role, author, text, path, ok, output, durationMs }) => ({
        id, ts, type, role, author, text, path, ok, output, durationMs,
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

  stateAtIndex(index) {
    const doc = new Y.Doc();
    for (const e of this.log) {
      if (e.id > index) break;
      if (e.type === 'y') Y.applyUpdate(doc, unb64(e.u), 'replay');
    }
    const out = {};
    for (const p of doc.getMap('files').keys()) out[p] = doc.getText(`file:${p}`).toString();
    return out;
  }

  // ---------- transport helpers ----------
  broadcastJson(obj, exceptSock) {
    const s = JSON.stringify(obj);
    for (const sock of this.conns.keys()) {
      if (sock !== exceptSock) { try { sock.send(s); } catch { /* ignore */ } }
    }
  }

  broadcastRaw(prefix, payload, exceptSock) {
    const msg = new Uint8Array(payload.length + 1);
    msg[0] = prefix;
    msg.set(payload, 1);
    for (const sock of this.conns.keys()) {
      if (sock !== exceptSock) { try { sock.send(msg); } catch { /* ignore */ } }
    }
  }

  addConn(sock, meta) {
    this.conns.set(sock, meta);
    // awareness snapshot + room metadata; CRDT sync starts when the client
    // sends its state vector (proper sync handshake, see handleSyncVector)
    const states = [...this.awareness.getStates().keys()];
    if (states.length > 0) {
      sock.send(new Uint8Array([1, ...encodeAwarenessUpdate(this.awareness, states)]));
    }
    sock.send(JSON.stringify({
      t: 'hello', room: this.name,
      chat: this.chatHistory(80),
      checkpoints: this.checkpoints(),
      eventCount: this.log.length,
    }));
    this.sendPresence();
  }

  // sync step: client tells us what it has; we answer with what it misses
  // plus our own state vector so it can send back only what we miss
  handleSyncVector(sock, vector) {
    const diff = Y.encodeStateAsUpdate(this.doc, vector);
    const ourVector = Y.encodeStateVector(this.doc);
    const m1 = new Uint8Array(ourVector.length + 1);
    m1[0] = 2;
    m1.set(ourVector, 1);
    sock.send(m1);
    const m2 = new Uint8Array(diff.length + 1);
    m2[0] = 3;
    m2.set(diff, 1);
    sock.send(m2);
  }

  removeConn(sock) {
    const meta = this.conns.get(sock);
    this.conns.delete(sock);
    if (meta && meta.clientId != null && this.awareness.meta.has(meta.clientId)) {
      removeAwarenessStates(this.awareness, [meta.clientId], 'server');
      this.broadcastRaw(1, encodeAwarenessUpdate(this.awareness, [meta.clientId]));
    }
    this.sendPresence();
  }

  sendPresence() {
    const peers = [];
    for (const [clientId, state] of this.awareness.getStates()) {
      if (!state || !state.user) continue;
      peers.push({ clientId, name: state.user.name, color: state.user.color, file: state.file || null, ai: !!state.user.ai });
    }
    this.broadcastJson({ t: 'presence', peers });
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
    }
  }
}

const rooms = new Map();
export function getRoom(name) {
  const safe = sanitize(name);
  if (!rooms.has(safe)) rooms.set(safe, new Room(safe));
  return rooms.get(safe);
}

function sanitize(name) {
  const s = String(name || 'studio').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  return s || 'studio';
}
