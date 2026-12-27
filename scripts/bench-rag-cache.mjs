// RAG index-cost bench: measures the per-call cost of buildIndex() and
// composeContext() on a realistic workspace, plus the sha256 digest cost that
// a snapshot-keyed index cache would pay as its cache key.
//   offline mode: node bench-rag-cache.mjs offline   (imports server/rag.mjs)
//   api mode:     node bench-rag-cache.mjs api <node|rust> [room]
//     - seeds a room with the same workspace over the real CRDT path,
//       then times /api/ai/rag?pipeline=hyper over repeated identical calls
//       (the agent-loop steady state: same workspace, different queries).
import { buildIndex, composeContext } from '../server/rag.mjs';
import crypto from 'node:crypto';

const HTTP = 'http://127.0.0.1:3000';
const WS_URL = 'ws://127.0.0.1:3000/ws';

// ---------- realistic workspace fixture (~30 files, mixed sizes) ----------
const cachePy = `# LRU cache used to avoid recomputing expensive results.
class LRUCache:
    """Least recently used cache with a bounded capacity."""
    def __init__(self, capacity):
        self.capacity = capacity
        self.map = {}
        self.order = []

    def get(self, key):
        if key not in self.map:
            return None
        self.order.remove(key)
        self.order.append(key)
        return self.map[key]

    def put(self, key, value):
        if key in self.map:
            self.order.remove(key)
        self.map[key] = value
        self.order.append(key)
        if len(self.order) > self.capacity:
            self._evict()

    def _evict(self):
        oldest = self.order.pop(0)
        del self.map[oldest]
`;
const weatherPy = `# weather station ingest
def read_sensor(station):
    """Read humidity from a weather station."""
    return {"humidity": station.humidity, "forecast": station.forecast}

def windchill(temp, wind):
    """Compute the windchill index."""
    return 13.12 + 0.6215 * temp - 11.37 * (wind ** 0.16) + 0.3965 * temp * (wind ** 0.16)
`;
const sievePy = `# prime sieve utilities
def sieve_of_eratosthenes(limit):
    """Return all primes up to limit using the sieve of Eratosthenes."""
    flags = [True] * (limit + 1)
    flags[0] = flags[1] = False
    primes = []
    for n in range(2, limit + 1):
        if flags[n]:
            primes.append(n)
            for m in range(n * n, limit + 1, n):
                flags[m] = False
    return primes

class PrimeCounter:
    """Count primes below a bound, memoised per bound."""
    def __init__(self):
        self._memo = {}
    def count_below(self, bound):
        if bound not in self._memo:
            self._memo[bound] = len(sieve_of_eratosthenes(bound))
        return self._memo[bound]
`;
const graphPy = `# directed graph engine with async traversal
import asyncio

class GraphEngine:
    """Async breadth-first traversal over a directed graph."""

    def __init__(self, edges):
        self.adj = {}
        for (a, b) in edges:
            self.adj.setdefault(a, []).append(b)

    async def bfs(self, start):
        """Return vertices reachable from start, level by level."""
        seen = {start}
        frontier = [start]
        levels = []
        while frontier:
            levels.append(list(frontier))
            nxt = []
            for v in frontier:
                for w in self.adj.get(v, []):
                    if w not in seen:
                        seen.add(w)
                        nxt.append(w)
            await asyncio.sleep(0)
            frontier = nxt
        return levels

    def shortest_path(self, src, dst):
        """BFS shortest path (unweighted edges)."""
        from collections import deque
        parent = {src: None}
        q = deque([src])
        while q:
            v = q.popleft()
            if v == dst:
                path = []
                while v is not None:
                    path.append(v)
                    v = parent[v]
                return path[::-1]
            for w in self.adj.get(v, []):
                if w not in parent:
                    parent[w] = v
                    q.append(w)
        return None
`;
const FILLER = (i) => `# module ${i}: assorted helpers
def helper_${i}(value):
    """Helper routine ${i} that transforms a value."""
    return value * 2 + ${i}

def formatter_${i}(record):
    """Format a record for module ${i} output."""
    return f"{record}:{${i}}"

class Box_${i}:
    """Container ${i} holding a payload and a label."""
    def __init__(self, payload, label):
        self.payload = payload
        self.label = label
    def describe(self):
        return f"box ${i}: {self.label} ({len(self.payload)} bytes)"

def transform_${i}(items):
    """Apply the helper of module ${i} to every item."""
    return [helper_${i}(x) for x in items]

class Registry_${i}:
    """Registry ${i} mapping labels to payloads, with a bounded memo."""
    def __init__(self):
        self._entries = {}
        self._memo = {}
    def register(self, label, payload):
        self._entries[label] = payload
        self._memo.pop(label, None)
    def lookup(self, label):
        if label not in self._memo:
            self._memo[label] = formatter_${i}(label)
        return self._memo[label]
`;
const files = {
  'cache.py': cachePy,
  'weather.py': weatherPy,
  'sieve.py': sievePy,
  'graph.py': graphPy,
};
const NMOD = Number(process.env.NMOD || 26);
for (let i = 0; i < NMOD; i++) files[`mod${String(i).padStart(2, '0')}.py`] = FILLER(i);

const totalChars = Object.values(files).reduce((a, s) => a + s.length, 0);
const QUERIES = [
  'how do we avoid recomputing expensive results',
  'where is humidity measured',
  'windchill calculation',
  'prime counting below a bound',
  'async breadth first traversal',
  'shortest path between two vertices',
];

// ---------- offline micro-bench ----------
function offline() {
  console.log(`workspace: ${Object.keys(files).length} files, ${totalChars} chars`);
  const idx = buildIndex(files);
  console.log(`indexed: ${idx.n} chunks, ${idx.defChunks?.size ?? '?'} symbols`);

  const timeIt = (fn, n) => {
    // warmup
    for (let i = 0; i < 3; i++) fn();
    const t = [];
    for (let i = 0; i < n; i++) {
      const t0 = process.hrtime.bigint();
      fn();
      t.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    t.sort((a, b) => a - b);
    const mean = t.reduce((a, b) => a + b, 0) / t.length;
    return { mean, p50: t[Math.floor(t.length / 2)], p95: t[Math.floor(t.length * 0.95)] };
  };
  const f = (x) => x.toFixed(2);

  const bi = timeIt(() => buildIndex(files), 40);
  console.log(`buildIndex      mean ${f(bi.mean)} ms  p50 ${f(bi.p50)}  p95 ${f(bi.p95)}`);

  let qi = 0;
  const cc = timeIt(() => {
    composeContext(files, QUERIES[qi++ % QUERIES.length], { pipeline: 'hyper' });
  }, 40);
  console.log(`composeContext  mean ${f(cc.mean)} ms  p50 ${f(cc.p50)}  p95 ${f(cc.p95)}  (hyper, rotating queries, UNCHANGED workspace)`);

  const canon = Object.keys(files).sort().map((p) => `${p}\u0000${files[p]}`).join('\u0001');
  const dh = timeIt(() => crypto.createHash('sha256').update(canon).digest('hex'), 200);
  console.log(`digest(sha256)  mean ${f(dh.mean)} ms  (proposed cache-key cost)`);

  // agent-loop simulation: 12 turns, one file edited before turn 7
  const t0 = process.hrtime.bigint();
  let rebuilds = 0;
  let lastKey = null;
  for (let turn = 1; turn <= 12; turn++) {
    const key = crypto.createHash('sha256').update(
      Object.keys(files).sort().map((p) => `${p}\u0000${files[p]}`).join('\u0001')).digest('hex');
    if (key !== lastKey) { buildIndex(files); rebuilds++; lastKey = key; }
    if (turn === 6) files['mod13.py'] = FILLER(13) + '\n# edited by agent turn 6\n';
    composeContext(files, QUERIES[turn % QUERIES.length], { pipeline: 'hyper' });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`agent-loop sim: 12 turns, ${rebuilds} index builds, total ${f(ms)} ms`);
}

// ---------- api bench ----------
async function apiMode(backend, room) {
  const wsMod = await import('ws');
  const WebSocket = wsMod.default ?? wsMod.WebSocket;
  const yjsMod = await import('yjs');
  const Y = yjsMod.default ?? yjsMod;

  const doc = new Y.Doc();
  const ws = new WebSocket(`${WS_URL}?room=${encodeURIComponent(room)}&name=bench&color=%234f8cff`);
  let serverVector = null;
  let hello = null;
  doc.on('update', (u, origin) => {
    if (origin !== 'server' && ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(u)]));
  });
  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length > 0 && buf[0] <= 3) {
      const p = buf.subarray(1);
      if (buf[0] === 0) { Y.applyUpdate(doc, p, 'server'); if (serverVector) { ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))])); serverVector = null; } }
      else if (buf[0] === 2) serverVector = p;
      else if (buf[0] === 3) Y.applyUpdate(doc, p, 'server');
    } else {
      try {
        const msg = JSON.parse(buf.toString());
        if (msg.t === 'hello') {
          hello = msg;
          ws.send(JSON.stringify({ t: 'register', clientId: doc.clientID }));
          ws.send(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))]));
        }
      } catch { /* ignore */ }
    }
  });
  await new Promise((r) => { const t = setTimeout(r, 3000); ws.once('open', () => { clearTimeout(t); r(); }); });
  // wait for the server hello handshake before seeding (same as the suites)
  for (let i = 0; i < 40 && !hello; i++) await new Promise((r) => setTimeout(r, 100));
  if (!hello) { console.error('hello handshake failed'); process.exit(1); }

  // seed files
  for (const [p, c] of Object.entries(files)) {
    doc.getMap('files').set(p, 1);
    doc.getText(`file:${p}`).insert(0, c);
  }
  // wait until seeded server-side (files visible via /api/room)
  let seeded = false;
  for (let i = 0; i < 80 && !seeded; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const res = await fetch(`${HTTP}/api/room?room=${encodeURIComponent(room)}`);
      const d = await res.json();
      const paths = (d.files || []).map((f) => f.path);
      if (Object.keys(files).every((p) => paths.includes(p))) {
        const probe = await fetch(`${HTTP}/api/ai/rag?room=${encodeURIComponent(room)}&q=probe&pipeline=hyper&topK=4`);
        const pd = await probe.json();
        seeded = (pd?.chunks?.length ?? 0) > 0 && pd?.stats?.indexed > 0;
      }
    } catch { /* retry */ }
  }
  if (!seeded) { console.error('seed never indexed'); process.exit(1); }
  console.log(`seeded room ${room} on ${backend}: ${Object.keys(files).length} files, ${totalChars} chars`);

  // warmup + timed identical-workspace calls (rotating queries = agent loop)
  const call = async (q) => {
    const t0 = process.hrtime.bigint();
    const res = await fetch(`${HTTP}/api/ai/rag?room=${encodeURIComponent(room)}&q=${encodeURIComponent(q)}&pipeline=hyper&topK=8`);
    await res.json();
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  for (const q of QUERIES) await call(q); // warmup
  const samples = [];
  for (let i = 0; i < 40; i++) samples.push(await call(QUERIES[i % QUERIES.length]));
  samples.sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  console.log(`GET /api/ai/rag (hyper, unchanged workspace): mean ${mean.toFixed(2)} ms  p50 ${samples[20].toFixed(2)}  p95 ${samples[38].toFixed(2)}  n=40`);
  ws.close();
}

const mode = process.argv[2] || 'offline';
if (mode === 'offline') offline();
else if (mode === 'api') apiMode(process.argv[3] || 'node', process.argv[4] || 'benchrag');
else { console.error('usage: bench-rag-cache.mjs offline | api <node|rust> [room]'); process.exit(2); }
