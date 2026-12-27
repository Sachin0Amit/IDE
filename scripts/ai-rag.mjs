// RAG suite for the CloudStudio backend — verifies the retrieval-augmented
// AI context against a live server:
//
//   node scripts/ai-rag.mjs     # assumes the server on :3000
//
// 1. a real Yjs client seeds rooms through the live CRDT path (no sign-in —
//    guests hold full write access);
// 2. /api/ai/rag answers with the BM25-ranked chunks and the exact context
//    the AI prompt would carry;
// 3. small workspaces keep the everything-included legacy context;
// 4. large workspaces rank the right file first (content match AND topic
//    match without any filename hint), the active file rides along in
//    full, and non-matching filler files stay out of the context;
// 5. RAGDIGEST prints a canonical digest of the retrieved set so the
//    orchestrator can diff Node vs Rust retrieval parity.
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness.js';
import crypto from 'node:crypto';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const FETCH_TIMEOUT_MS = 30_000;
const SUFFIX = Math.random().toString(36).slice(2, 8);

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(urlPath) {
  const res = await fetch(HTTP + urlPath, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

// A minimal real Yjs client (same handshake the other suites use).
function connect(room, name) {
  const ws = new WebSocket(`${WS_URL}?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name)}&color=%234f8cff`);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const state = { ws, doc, awareness, hello: null, closed: false, errors: [] };
  let serverVector = null;
  const safeSend = (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(data); };
  doc.on('update', (update, origin) => {
    if (origin !== 'server') safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
  });
  awareness.on('update', () => {
    safeSend(Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))]));
  });
  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length > 0 && buf[0] <= 3) {
      const payload = buf.subarray(1);
      try {
        if (buf[0] === 0) {
          Y.applyUpdate(doc, payload, 'server');
          if (serverVector) {
            safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))]));
            serverVector = null;
          }
        } else if (buf[0] === 2) {
          serverVector = payload;
        } else if (buf[0] === 3) {
          Y.applyUpdate(doc, payload, 'server');
        } else if (buf[0] === 1) {
          try { awareness.applyUpdate(payload); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    } else {
      try {
        const msg = JSON.parse(buf.toString());
        if (msg.t === 'hello') {
          state.hello = msg;
          safeSend(JSON.stringify({ t: 'register', clientId: doc.clientID }));
          safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))]));
        }
      } catch { /* ignore */ }
    }
  });
  ws.on('close', () => { state.closed = true; });
  ws.on('error', (err) => state.errors.push(err.message));
  return state;
}

function seedFile(state, path, content) {
  state.doc.getMap('files').set(path, 1);
  state.doc.getText(`file:${path}`).insert(0, content);
}

async function waitForFiles(room, want) {
  // Rooms seed a starter template when created, so the file set is a
  // superset of what we write — wait until every wanted file is present.
  const t0 = Date.now();
  let seen = null;
  for (;;) {
    const r = await api(`/api/room?room=${encodeURIComponent(room)}`);
    seen = (r.data?.files || []).map((f) => f.path).sort();
    if (want.every((p) => seen.includes(p))) return seen;
    if (Date.now() - t0 > 12_000) return seen;
    await sleep(150);
  }
}

async function rag(room, q, extra = {}) {
  const u = new URL(`${HTTP}/api/ai/rag`);
  u.searchParams.set('room', room);
  if (q) u.searchParams.set('q', q);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));
  const res = await fetch(u, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

function digestOf(data) {
  const canon = (data?.chunks || []).map((c) => `${c.path}:${c.startLine}-${c.endLine}`).sort().join('|');
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

// ---------- fixture content ----------

const SIEVE = `# prime sieve utilities
def sieve_of_eratosthenes(limit):
    """Classic prime sieve: returns all primes below limit."""
    if limit < 2:
        return []
    composite = [False] * (limit + 1)
    primes = []
    for candidate in range(2, limit + 1):
        if composite[candidate]:
            continue
        primes.append(candidate)
        for multiple in range(candidate * candidate, limit + 1, candidate):
            composite[multiple] = True
    return primes

def is_prime(n):
    """Trial division check for primality."""
    if n < 2:
        return False
    for divisor in range(2, int(n ** 0.5) + 1):
        if n % divisor == 0:
            return False
    return True

def prime_count(limit):
    """Count the primes below a limit using the sieve."""
    return len(sieve_of_eratosthenes(limit))

def largest_prime_below(limit):
    """Largest prime under a limit via the sieve."""
    primes = sieve_of_eratosthenes(limit)
    return primes[-1] if primes else None
`;

function fillerFile(marker, topicWords) {
  const lines = [
    `// ${marker} — ${topicWords.join(' ')} filler module`,
    `// generated filler for retrieval discrimination`,
  ];
  for (let i = 1; i <= 108; i++) {
    const w = topicWords[i % topicWords.length];
    lines.push(`const ${w}_${i} = "${marker} record ${i}"; // ${w} entry ${i}`);
  }
  return lines.join('\n');
}

// ---------- run ----------

const smallRoom = `rag-small-${SUFFIX}`;
const largeRoom = `rag-large-${SUFFIX}`;

const c1 = connect(smallRoom, 'rag-seed-1');
await new Promise((r) => { c1.ws.once('open', r); setTimeout(r, 3000); });
const hello1 = await (async () => {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if (c1.hello) return true;
    await sleep(100);
  }
  return false;
})();
ok('client handshake (guest, no cookie)', hello1);
seedFile(c1, 'sieve.py', SIEVE);
seedFile(c1, 'notes.txt', 'scratch notes for the room\n');
const smallSeen = await waitForFiles(smallRoom, ['sieve.py', 'notes.txt']);
ok('seeded small room through the live CRDT path', smallSeen.includes('sieve.py') && smallSeen.includes('notes.txt') && smallSeen.length >= 6, JSON.stringify(smallSeen));

const rs = await rag(smallRoom, 'prime sieve');
ok('guest can call /api/ai/rag (no sign-in, no cookie)', rs.status === 200 && rs.data?.ok === true);
ok('small workspace keeps the everything-included context', rs.data?.small === true);
ok('small context carries both files in full', (rs.data?.contextPreview || '').includes('--- sieve.py ---') && (rs.data.contextPreview || '').includes('--- notes.txt ---'));

c1.ws.close();

const c2 = connect(largeRoom, 'rag-seed-2');
await new Promise((r) => { c2.ws.once('open', r); setTimeout(r, 3000); });
const hello2 = await (async () => {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if (c2.hello) return true;
    await sleep(100);
  }
  return false;
})();
ok('second client handshake', hello2);

const LARGE_FILES = {
  'sieve.py': SIEVE,
  'weather.js': fillerFile('filler-weather', ['weather', 'barometer', 'humidity', 'forecast', 'windchill']),
  'recipes.py': fillerFile('filler-recipes', ['recipe', 'ingredient', 'kitchen', 'whisk']),
  'planets.c': fillerFile('filler-planets', ['planet', 'orbit', 'telescope', 'asteroid']),
  'chords.js': fillerFile('filler-chords', ['chord', 'guitar', 'fret', 'arpeggio']),
  'verbs.py': fillerFile('filler-verbs', ['verb', 'grammar', 'conjugation']),
};
for (const [p, content] of Object.entries(LARGE_FILES)) seedFile(c2, p, content);
const largeSeen = await waitForFiles(largeRoom, Object.keys(LARGE_FILES));
ok('seeded large workspace through the live CRDT path', Object.keys(LARGE_FILES).every((p) => largeSeen.includes(p)) && largeSeen.length >= 10, JSON.stringify(largeSeen));
const largeFileCount = largeSeen.length;
c2.ws.close();

const dq = await rag(largeRoom, 'fix the prime sieve', { activeFile: 'sieve.py' });
ok('large workspace uses RAG mode', dq.data?.small === false && (dq.data?.stats?.indexed || 0) >= 8);
ok('top-ranked chunk is sieve.py', dq.data?.chunks?.[0]?.path === 'sieve.py', JSON.stringify((dq.data?.chunks || []).slice(0, 3).map((c) => c.path)));
ok('active file rides along in full', (dq.data?.contextPreview || '').includes('Active file sieve.py (full):'));
ok('workspace file index present', (dq.data?.contextPreview || '').includes(`Workspace file index (${largeFileCount} files):`), `want (${largeFileCount} files)`);
ok('sieve content present in the context', (dq.data?.contextPreview || '').includes('sieve_of_eratosthenes'));
const preview = dq.data?.contextPreview || '';
ok('non-matching filler files stay out of the context', !preview.includes('filler-weather') && !preview.includes('filler-recipes') && !preview.includes('filler-planets') && !preview.includes('filler-chords') && !preview.includes('filler-verbs'));
ok('retrieval is server-side fast', (dq.data?.stats?.ms ?? 1e9) < 500, `ms=${dq.data?.stats?.ms}`);

const dw = await rag(largeRoom, 'how does the weather station report humidity');
ok('topic query (no filename hint) ranks weather.js first', dw.data?.chunks?.[0]?.path === 'weather.js', JSON.stringify((dw.data?.chunks || []).slice(0, 3).map((c) => c.path)));

const dk = await rag(largeRoom, 'fix the prime sieve', { topK: 2 });
ok('topK caps the result count', (dk.data?.chunks || []).length <= 2, `len=${(dk.data?.chunks || []).length}`);

const de = await rag(largeRoom, '');
ok('empty query yields no chunks and a hint', (de.data?.chunks || []).length === 0 && (de.data?.contextPreview || '').includes('no chunks matched'));

console.log(`RAGDIGEST ${digestOf(dq.data)} ${digestOf(dw.data)}`);

// ---------- snapshot-keyed index cache (both backends behave the same) ----------
// buildIndex is deterministic on the workspace snapshot, so /api/ai/rag
// memoises it behind a sha256 of the covered file set: a repeat call on an
// unchanged workspace is a cache hit with an identical ranked set, any edit
// produces a different key (a stale index can never be served), fresh=1
// recomputes and must return the same ranking as the cached answer.
const cacheRoom = `rag-cache-${SUFFIX}`;
const c3 = connect(cacheRoom, 'rag-seed-3');
await new Promise((r) => { c3.ws.once('open', r); setTimeout(r, 3000); });
const hello3 = await (async () => {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if (c3.hello) return true;
    await sleep(100);
  }
  return false;
})();
ok('cache-room client handshake', hello3);
seedFile(c3, 'sieve.py', SIEVE);
seedFile(c3, 'cache-a.py', fillerFile('filler-cache-a', ['alpha', 'registry', 'payload']));
seedFile(c3, 'cache-b.py', fillerFile('filler-cache-b', ['beta', 'formatter', 'record']));
await waitForFiles(cacheRoom, ['sieve.py', 'cache-a.py', 'cache-b.py']);

const k1 = await rag(cacheRoom, 'prime sieve');
const k2 = await rag(cacheRoom, 'prime sieve');
ok('repeat compose on an unchanged workspace hits the index cache',
  k1.data?.stats?.cached === false && k2.data?.stats?.cached === true,
  `first=${k1.data?.stats?.cached} second=${k2.data?.stats?.cached}`);
ok('cache hit returns the identical ranked set', digestOf(k1.data) === digestOf(k2.data),
  `${digestOf(k1.data)} vs ${digestOf(k2.data)}`);
ok('cache hit is reported in the stage trace', (k2.data?.stats?.stages?.[0]?.detail || '').includes('(cache hit)'),
  JSON.stringify(k2.data?.stats?.stages?.[0]));

seedFile(c3, 'sieve.py', SIEVE + '\n# cache invalidation probe\n');
await sleep(400); // let the edit reach the server doc before re-composing
const k3 = await rag(cacheRoom, 'prime sieve');
ok('workspace edit invalidates the cached index', k3.data?.stats?.cached === false,
  `cached=${k3.data?.stats?.cached}`);
const k4 = await rag(cacheRoom, 'prime sieve');
ok('re-index is cached again after the edit',
  k4.data?.stats?.cached === true && digestOf(k3.data) === digestOf(k4.data),
  `cached=${k4.data?.stats?.cached} ${digestOf(k3.data)} vs ${digestOf(k4.data)}`);

const kf = await rag(cacheRoom, 'prime sieve', { fresh: '1' });
ok('fresh=1 recomputes but returns the same ranking as the cached answer',
  kf.data?.stats?.cached === false && digestOf(kf.data) === digestOf(k4.data),
  `cached=${kf.data?.stats?.cached} ${digestOf(kf.data)} vs ${digestOf(k4.data)}`);

ok('small workspaces stay outside the index cache (no index built)',
  rs.data?.stats?.cached === false, JSON.stringify(rs.data?.stats));
c3.ws.close();

console.log(`\nrag: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
