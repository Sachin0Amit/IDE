// HyperRAG suite — verifies the nine-stage retrieval pipeline against a
// live server on BOTH backends:
//
//   node scripts/hyper-rag.mjs     # assumes the server on :3000
//
// 1. seeds a labelled workspace through the live CRDT path (no sign-in);
// 2. runs adversarial queries that BM25 alone fails and asserts the full
//    pipeline ranks the right chunk first;
// 3. compares the pipeline against the legacy bm25 pipeline on the same
//    room and asserts a measurable quality lift (recall / MRR / density);
// 4. checks compression, topK capping, empty-query behaviour and the
//    stage trace;
// 5. prints HYPERDIGEST — a canonical digest of the ranked set — so the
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
  const t0 = Date.now();
  let seen = null;
  for (;;) {
    const r = await fetch(`${HTTP}/api/room?room=${encodeURIComponent(room)}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    let data = null;
    try { data = await r.json(); } catch { /* ignore */ }
    seen = (data?.files || []).map((f) => f.path).sort();
    if (want.every((p) => seen.includes(p))) return seen;
    if (Date.now() - t0 > 15_000) return seen;
    await sleep(150);
  }
}

/**
 * The file *map* arrives before the file *text*, so a room can list every
 * path while its contents are still empty — which would drop the request
 * into the small-workspace path. Wait until the retrieval index is built
 * (stats.indexed > 0) before measuring anything.
 */
async function waitForIndexed(room, probeQuery) {
  const t0 = Date.now();
  for (;;) {
    const r = await rag(room, probeQuery, { topK: 1, pipeline: 'hyper' });
    if ((r.data?.stats?.indexed || 0) > 0) return true;
    if (Date.now() - t0 > 15_000) return false;
    await sleep(200);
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

/**
 * Order-sensitive digest of every query's ranked set. Scores are rounded
 * to 1e-3 so a last-digit float difference between the JS and Rust f64
 * paths cannot break parity, while a real ranking difference still does.
 */
function digestOfRuns(runs) {
  const canon = runs
    .map(({ chunks }) => chunks.map((c) => `${c.path}:${c.startLine}-${c.endLine}:${Math.round((c.score || 0) * 1e3)}`).join(','))
    .join('|');
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

// ---------- fixture: a plausible multi-module project ----------

const AUTH = `# session authentication
def verify_token(token, secret):
    """Validate a session token signature and expiry."""
    if not token or not secret:
        raise ValueError("missing token")
    payload = decode(token)
    if payload.exp < now():
        raise TokenExpired("token is no longer valid")
    return payload.sub

class TokenExpired(Exception):
    """Raised when a session token has expired."""
    pass
`;
const ROUTES = `# http routes for the account area
def login(request):
    """Handle the sign in form for an account."""
    user = verify_token(request.form.get("token"), SECRET)
    session = create_session(user)
    return render("account.html", session=session)

def logout(request):
    """End the session for an account."""
    request.session.clear()
    return redirect("/")
`;
const PRICING = `# price calculation for the shop
def total_price(items, tax_rate):
    """Sum line items and apply tax."""
    subtotal = sum(i.price * i.qty for i in items)
    return subtotal * (1 + tax_rate)

def apply_discount(amount, coupon):
    """Apply a coupon to an amount."""
    return amount * (1 - coupon.percent)
`;
const BILLING = `# invoice generation
def render_invoice(order):
    """Build the printable invoice for an order."""
    lines = [f"{i.sku} x{i.qty}" for i in order.items]
    return "\\n".join(lines) + f"\\nTOTAL {order.total}"
`;
const CACHE = `# memoisation helper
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
const REPORT = `# quarterly report generator
def quarterly_report(rows):
    """Render the quarterly report from row data."""
    header = "Q1,Q2,Q3,Q4"
    body = "\\n".join(f"{r.label},{r.value}" for r in rows)
    footer = "end of report"
    return header + "\\n" + body + "\\n" + footer

def annotate(section):
    """Annotate a report section with notes."""
    return section + " [annotated]"

def collapse(section):
    """Collapse a report section."""
    return section.replace("\\n", " ")

def summarise(section):
    """Summarise a report section."""
    return section[:80]

def reflow(section):
    """Reflow a report section."""
    return section.replace("  ", " ")
`;
const DUP_A = `def duplicate_handler(request):
    """Handle a duplicated request."""
    return request.body
`;
const DUP_B = `def duplicate_handler(request):
    """Handle a duplicated request."""
    return request.body
`;
const SHIPPING = `# carrier integration
def label_for(order):
    """Return a shipping label for an order."""
    return f"{order.name}\\n{order.street}\\n{order.city}"
`;
const INVENTORY = `# stock bookkeeping
def adjust_stock(sku, delta):
    """Apply a stock movement for a sku."""
    levels[sku] = levels.get(sku, 0) + delta
    return levels[sku]
`;

// filler modules push the room over the 6000-char small-workspace
// threshold so the pipeline actually runs; each has its own vocabulary so
// it cannot be mistaken for an answer.
function filler(marker, words, count = 60) {
  const lines = [`# ${marker} — ${words.join(' ')} module`];
  for (let i = 1; i <= count; i++) {
    const w = words[i % words.length];
    lines.push(`def ${w}_${i}(value):`, `    """${marker} helper ${i}."""`, `    return value + ${i}`, '');
  }
  return lines.join('\n');
}
const FILLERS = {
  'filler_weather.py': filler('weather', ['weather', 'barometer', 'humidity', 'forecast', 'windchill']),
  'filler_recipes.py': filler('recipes', ['recipe', 'ingredient', 'kitchen', 'whisk']),
  'filler_planets.py': filler('planets', ['planet', 'orbit', 'telescope', 'asteroid']),
  'filler_chords.py': filler('chords', ['chord', 'guitar', 'fret', 'arpeggio']),
};

const FILES = {
  ...FILLERS,
  'auth.py': AUTH,
  'routes.py': ROUTES,
  'pricing.py': PRICING,
  'billing.py': BILLING,
  'cache.py': CACHE,
  'report.py': REPORT,
  'dup_a.py': DUP_A,
  'dup_b.py': DUP_B,
  'shipping.py': SHIPPING,
  'inventory.py': INVENTORY,
};

// (query, relevant path, note)
const QUERIES = [
  ['what happens during login when a session token is checked', 'auth.py', 'symbol graph: caller -> definition'],
  ['caching behaviour when capacity is exceeded', 'cache.py', 'morphology + thesaurus'],
  ['how do we purge stale entries', 'cache.py', 'thesaurus: purge -> evict'],
  ['printing an order document for the customer', 'billing.py', 'paraphrase, no shared informative token'],
  ['duplicated request handling', 'dup_a.py', 'near-duplicate pair'],
  ['what does the report footer say', 'report.py', 'compression density'],
  ['which exceptions can sign in raise', 'auth.py', 'multi-hop symbol'],
  ['apply a coupon to an amount', 'pricing.py', 'lexical control'],
  ['adjust the stock level for a sku', 'inventory.py', 'lexical control'],
  ['label for a shipment', 'shipping.py', 'lexical control'],
];

const room = `hyper-${SUFFIX}`;
const c = connect(room, 'hyper-seed');
await new Promise((r) => { c.ws.once('open', r); setTimeout(r, 3000); });
const hello = await (async () => {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if (c.hello) return true;
    await sleep(100);
  }
  return false;
})();
ok('client handshake (guest, no cookie)', hello);
for (const [p, content] of Object.entries(FILES)) seedFile(c, p, content);
const seen = await waitForFiles(room, Object.keys(FILES));
ok('seeded labelled workspace through the live CRDT path', Object.keys(FILES).every((p) => seen.includes(p)), JSON.stringify(seen));
ok('workspace text arrived (retrieval index is live)', await waitForIndexed(room, 'token'), 'index never became non-empty');
c.ws.close();

// ---------- pipeline quality ----------

function scoreRuns(runs) {
  let recall = 0; let mrr = 0; let density = 0; let files = 0;
  for (const { chunks, rel } of runs) {
    const paths = chunks.map((x) => x.path);
    const rank = paths.indexOf(rel);
    if (rank >= 0) { recall++; mrr += 1 / (rank + 1); }
    files += new Set(paths).size;
    const chars = chunks.reduce((n, x) => n + (x.chars || 0), 0);
    const relChars = chunks.reduce((n, x) => n + (x.path === rel ? (x.chars || 0) : 0), 0);
    density += chars > 0 ? relChars / chars : 0;
  }
  const n = runs.length;
  return { recall: recall / n, mrr: mrr / n, density: density / n, files: files / n };
}

const hyperRuns = [];
const baseRuns = [];
for (const [q, rel] of QUERIES) {
  const h = await rag(room, q, { topK: 8, pipeline: 'hyper' });
  const b = await rag(room, q, { topK: 8, pipeline: 'bm25' });
  hyperRuns.push({ chunks: h.data?.chunks || [], rel });
  baseRuns.push({ chunks: b.data?.chunks || [], rel });
}
const hyper = scoreRuns(hyperRuns);
const base = scoreRuns(baseRuns);

console.log(`  hyper : recall@8=${hyper.recall.toFixed(3)} mrr=${hyper.mrr.toFixed(3)} relDensity=${hyper.density.toFixed(3)} uniqueFiles=${hyper.files.toFixed(2)}`);
console.log(`  bm25  : recall@8=${base.recall.toFixed(3)} mrr=${base.mrr.toFixed(3)} relDensity=${base.density.toFixed(3)} uniqueFiles=${base.files.toFixed(2)}`);

ok('hyper recall beats the BM25 baseline', hyper.recall > base.recall, `${hyper.recall} vs ${base.recall}`);
ok('hyper MRR beats the BM25 baseline', hyper.mrr > base.mrr, `${hyper.mrr} vs ${base.mrr}`);
ok('hyper keeps more of its context on the answer file', hyper.density > base.density, `${hyper.density} vs ${base.density}`);
ok('every adversarial query is answered in the top-3', hyperRuns.every((r) => r.chunks.slice(0, 3).some((x) => x.path === r.rel)),
  JSON.stringify(hyperRuns.map((r, i) => [QUERIES[i][0], r.chunks.slice(0, 3).map((x) => x.path)])));

// per-query detail for the log
for (let i = 0; i < QUERIES.length; i++) {
  const rank = hyperRuns[i].chunks.map((x) => x.path).indexOf(QUERIES[i][1]);
  console.log(`       ${rank === 0 ? 'OK ' : rank > 0 ? `#${rank + 1}` : 'MISS'}  ${QUERIES[i][0]}  [${QUERIES[i][2]}]`);
}

// ---------- behaviour checks ----------

const detail = await rag(room, 'what happens during login when a session token is checked', { topK: 8, pipeline: 'hyper' });
ok('hyper pipeline reports its stage trace', Array.isArray(detail.data?.stats?.stages) && detail.data.stats.stages.length === 3,
  JSON.stringify(detail.data?.stats?.stages));
ok('stage trace reports the symbol graph size', /symbols/.test(detail.data?.stats?.stages?.[0]?.detail || ''), detail.data?.stats?.stages?.[0]?.detail);
ok('coverage and confidence are reported', typeof detail.data?.stats?.coverage === 'number' && typeof detail.data?.stats?.confidence === 'number');
ok('expansion terms are observable', Array.isArray(detail.data?.stats?.expandedTerms), JSON.stringify(detail.data?.stats?.expandedTerms));
ok('compression is visible on long chunks', (detail.data?.chunks || []).some((x) => x.compressed === true),
  JSON.stringify((detail.data?.chunks || []).map((x) => [x.path, x.compressed, x.chars])));

const capped = await rag(room, 'apply a coupon to an amount', { topK: 2, pipeline: 'hyper' });
ok('topK caps the result count', (capped.data?.chunks || []).length <= 2, `len=${capped.data?.chunks?.length}`);

const empty = await rag(room, '', { pipeline: 'hyper' });
ok('empty query yields no chunks and a hint', (empty.data?.chunks || []).length === 0 && (empty.data?.contextPreview || '').includes('no chunks matched'));

const legacy = await rag(room, 'apply a coupon to an amount', { topK: 8, pipeline: 'bm25' });
ok('legacy pipeline stays selectable', legacy.data?.stats?.pipeline === 'bm25', String(legacy.data?.stats?.pipeline));

const t0 = Date.now();
const timed = await rag(room, 'how do we purge stale entries', { topK: 8, pipeline: 'hyper' });
const elapsed = Date.now() - t0;
ok('retrieval is server-side fast', elapsed < 800, `${elapsed}ms`);

console.log(`HYPERDIGEST ${digestOfRuns(hyperRuns)}`);

console.log(`\nhyper-rag: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
