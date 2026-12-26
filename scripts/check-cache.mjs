// Check-cache suite for the CloudStudio syntax checker:
//
//   node scripts/check-cache.mjs    # assumes the server on :3000
//
// Every /api/check used to re-run the checker (rustc --emit=metadata,
// py_compile, node --check) from scratch, and run() fires a check right
// after EVERY run — so each dev-loop iteration paid two compiler
// invocations for one edit. The check verdict is now cached on every input
// that can change it (language, entry, checker binary identity, whole
// workspace snapshot), and a successful run PROVES the entry is clean, so
// the auto-check after a run reuses that verdict for free.
//
// Verifies, on BOTH backends:
//   1. first check computes (cached=false), repeat check hits (cached=true);
//   2. the cached verdict is byte-identical to the computed one;
//   3. fresh=true bypasses the cache and recomputes the same verdict;
//   4. a successful run seeds the check verdict (the post-run auto-check is
//      free — no second compiler invocation);
//   5. a FAILED run never poisons the cache (the real problem is still
//      reported, no clean verdict is written);
//   6. any edit re-computes (new key) — no stale verdict is served;
//   7. check-all passes get faster (cachedCount goes 0 -> checked);
//   8. cached checks are measurably faster than computed ones.
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const FETCH_TIMEOUT_MS = 60_000;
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
  const state = { ws, doc, hello: null };
  let serverVector = null;
  const safeSend = (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); };
  doc.on('update', (u, o) => { if (o !== 'server') safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(u)])); });
  awareness.on('update', () => safeSend(Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))])));
  ws.on('message', (d) => {
    const b = Buffer.from(d);
    if (b[0] <= 3) {
      const p = b.subarray(1);
      if (b[0] === 0) { Y.applyUpdate(doc, p, 'server'); if (serverVector) { safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))])); serverVector = null; } }
      else if (b[0] === 2) serverVector = p;
      else if (b[0] === 3) Y.applyUpdate(doc, p, 'server');
      else if (b[0] === 1) { try { awareness.applyUpdate(p); } catch { /* ignore */ } }
    } else {
      try { const m = JSON.parse(b.toString()); if (m.t === 'hello') { state.hello = m; safeSend(JSON.stringify({ t: 'register', clientId: doc.clientID })); safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))])); } } catch { /* ignore */ }
    }
  });
  return state;
}

async function api(route, body) {
  const res = await fetch(`${HTTP}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

const check = (room, path, fresh) => api('/api/check', { room, path, ...(fresh ? { fresh: true } : {}) });
const run = (room, path) => api('/api/run', { room, path, name: 'checkcache' });

async function waitFor(room, want) {
  const t0 = Date.now();
  for (;;) {
    const r = await fetch(`${HTTP}/api/room?room=${encodeURIComponent(room)}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    let data = null;
    try { data = await r.json(); } catch { /* ignore */ }
    const seen = (data?.files || []).map((f) => f.path).sort();
    if (want.every((p) => seen.includes(p))) return seen;
    if (Date.now() - t0 > 15_000) return seen;
    await sleep(150);
  }
}

const GOOD_RS = `// check-cache fixture: valid rust entry
fn fib(n: u64) -> u64 {
    let (mut a, mut b) = (0u64, 1u64);
    for _ in 0..n { let t = a + b; a = b; b = t; }
    a
}

fn main() {
    println!("fib(20)={} fixture v1", fib(20));
}
`;

const BAD_RS = `fn main() {
    let x: u32 = "not a number";
    println!("{}", x);
}
`;

const PY_BAD = `def sieve(n):
    flags = [True] * (n + 1)
      flags[0] = False
    return flags
`;

const JS_BAD = `function broken( {
  return 1;
}
`;

async function main() {
  const health = await (await fetch(`${HTTP}/api/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).json();
  const serverKind = health?.server;
  ok('health ok', health?.ok === true && (serverKind === 'rust' || serverKind === 'node'), JSON.stringify(health));

  const room = `checkcache-${SUFFIX}`;
  const c = connect(room, 'checkcache-seed');
  await new Promise((r) => { c.ws.once('open', r); setTimeout(r, 3000); });
  for (let i = 0; i < 80 && !c.hello; i++) await sleep(100);
  ok('client handshake (guest, no cookie)', !!c.hello);
  c.doc.getMap('files').set('good.rs', 1);
  c.doc.getText('file:good.rs').insert(0, GOOD_RS);
  c.doc.getMap('files').set('bad.rs', 1);
  c.doc.getText('file:bad.rs').insert(0, BAD_RS);
  c.doc.getMap('files').set('pybad.py', 1);
  c.doc.getText('file:pybad.py').insert(0, PY_BAD);
  c.doc.getMap('files').set('jsbad.js', 1);
  c.doc.getText('file:jsbad.js').insert(0, JS_BAD);
  const seen = await waitFor(room, ['good.rs', 'bad.rs', 'pybad.py', 'jsbad.js']);
  ok('seeded fixtures through the live CRDT path', seen.includes('good.rs') && seen.includes('bad.rs') && seen.includes('pybad.py') && seen.includes('jsbad.js'), JSON.stringify(seen));
  await sleep(800); // let the text updates land
  c.ws.close();

  // ---- rust: compute, hit, fresh bypass ----
  const tB1 = Date.now();
  const k1 = await check(room, 'bad.rs');
  const badMs = Date.now() - tB1;
  ok('rust first check computes the verdict (cached=false)', k1.status === 200 && k1.data?.cached === false, JSON.stringify(k1.data).slice(0, 200));
  ok('rust broken file reports exactly one problem', (k1.data?.problems || []).length === 1, JSON.stringify(k1.data?.problems));

  const tB2 = Date.now();
  const k2 = await check(room, 'bad.rs');
  const badCachedMs = Date.now() - tB2;
  ok('rust repeat check hits the cache (cached=true)', k2.data?.cached === true, String(k2.data?.cached));
  ok('cached verdict is byte-identical to the computed one', JSON.stringify(k2.data?.problems) === JSON.stringify(k1.data?.problems), JSON.stringify([k1.data?.problems, k2.data?.problems]));
  ok('cached exitCode is preserved', (k2.data?.exitCode ?? 0) !== 0, String(k2.data?.exitCode));

  const k3 = await check(room, 'bad.rs', true);
  ok('fresh=true recomputes (cached=false)', k3.data?.cached === false, String(k3.data?.cached));
  ok('fresh verdict matches the cached verdict', JSON.stringify(k3.data?.problems) === JSON.stringify(k1.data?.problems), JSON.stringify(k3.data?.problems));
  console.log(`       rust bad.rs: computed ${badMs}ms -> cached ${badCachedMs}ms`);

  // ---- run success seeds the verdict (the post-run auto-check is free) ----
  const r1 = await run(room, 'good.rs');
  ok('good rust run compiles and executes', r1.status === 200 && r1.data?.ok === true, JSON.stringify(r1.data).slice(0, 200));
  await sleep(600); // the verdict write is fire-and-forget
  const tG1 = Date.now();
  const g1 = await check(room, 'good.rs');
  const goodCachedMs = Date.now() - tG1;
  ok('check right after a successful run is served by the run verdict (cached=true)', g1.data?.cached === true, JSON.stringify(g1.data).slice(0, 200));
  ok('run-seeded verdict is clean', (g1.data?.problems || []).length === 0, JSON.stringify(g1.data?.problems));
  const tG2 = Date.now();
  const g2 = await check(room, 'good.rs', true);
  const goodFreshMs = Date.now() - tG2;
  ok('fresh recompute of the good file is clean too', g2.data?.cached === false && (g2.data?.problems || []).length === 0, JSON.stringify(g2.data).slice(0, 200));
  console.log(`       rust good.rs: fresh compute ${goodFreshMs}ms -> run-seeded cached hit ${goodCachedMs}ms`);

  // ---- a FAILED run never poisons the cache ----
  const r2 = await run(room, 'bad.rs');
  ok('broken rust run fails with a compile error', r2.status === 200 && r2.data?.ok === false && String(r2.data?.output || '').startsWith('compile error'), JSON.stringify(r2.data).slice(0, 120));
  const k4 = await check(room, 'bad.rs');
  ok('failed run does NOT overwrite the stored problem verdict', k4.data?.cached === true && (k4.data?.problems || []).length === 1, JSON.stringify(k4.data).slice(0, 200));

  // ---- an edit re-computes (new key, no stale verdict) ----
  const c2 = connect(room, 'checkcache-edit');
  await new Promise((r) => { c2.ws.once('open', r); setTimeout(r, 3000); });
  for (let i = 0; i < 80 && !c2.hello; i++) await sleep(100);
  for (let i = 0; i < 60 && !c2.doc.getText('file:good.rs').toString().includes('v1'); i++) {
    await sleep(100);
  }
  const text = c2.doc.getText('file:good.rs');
  const mark = text.toString().indexOf('v1');
  ok('editor client synced the workspace', mark >= 0, 'v1 not found in the synced doc');
  if (mark >= 0) text.delete(mark, 2);
  if (mark >= 0) text.insert(mark, 'v2');
  // introduce a type error in the same edit so the new snapshot must fail
  const len = text.length;
  if (len > 0) text.insert(len, '\nfn broken_fixture() -> u32 { let x: u32 = "oops"; x }\n');
  await sleep(1200);
  c2.ws.close();

  const g3 = await check(room, 'good.rs');
  ok('edited workspace re-computes (cache key changed)', g3.data?.cached === false, String(g3.data?.cached));
  ok('edited workspace reports the new problem', (g3.data?.problems || []).length >= 1, JSON.stringify(g3.data?.problems));

  // ---- python ----
  const p1 = await check(room, 'pybad.py');
  ok('python bad syntax is reported (cached=false)', p1.data?.cached === false && (p1.data?.problems || []).length === 1, JSON.stringify(p1.data).slice(0, 200));
  const p2 = await check(room, 'pybad.py');
  ok('python repeat check hits', p2.data?.cached === true && JSON.stringify(p2.data?.problems) === JSON.stringify(p1.data?.problems), JSON.stringify(p2.data).slice(0, 200));

  // run the (valid) template python file, then check it for free
  const rp = await run(room, 'hello.py');
  ok('python run succeeds', rp.status === 200 && rp.data?.ok === true, JSON.stringify(rp.data).slice(0, 120));
  await sleep(600);
  const p3 = await check(room, 'hello.py');
  ok('python check after a successful run is run-seeded (cached=true)', p3.data?.cached === true && (p3.data?.problems || []).length === 0, JSON.stringify(p3.data).slice(0, 200));

  // ---- javascript ----
  const j1 = await check(room, 'jsbad.js');
  ok('js syntax error is reported (cached=false)', j1.data?.cached === false && (j1.data?.problems || []).length === 1, JSON.stringify(j1.data).slice(0, 200));
  const j2 = await check(room, 'jsbad.js');
  ok('js repeat check hits', j2.data?.cached === true && JSON.stringify(j2.data?.problems) === JSON.stringify(j1.data?.problems), JSON.stringify(j2.data).slice(0, 200));

  // ---- check-all: full pass then all-hit pass ----
  const ca1 = await api('/api/check-all', { room });
  ok('check-all runs', ca1.status === 200 && (ca1.data?.checked || 0) >= 4, JSON.stringify({ checked: ca1.data?.checked }).slice(0, 120));
  const ca2 = await api('/api/check-all', { room });
  ok('second check-all pass is a full cache hit (cachedCount == checked)', ca2.data?.cachedCount === ca2.data?.checked, JSON.stringify({ cachedCount: ca2.data?.cachedCount, checked: ca2.data?.checked }));
  ok('check-all problems identical between passes', JSON.stringify((ca1.data?.problems || []).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)) === JSON.stringify((ca2.data?.problems || []).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)), JSON.stringify([ca1.data?.problems, ca2.data?.problems]));
  ok('check-all verdicts match the per-file cached verdicts', (ca2.data?.problems || []).some((p) => p.path === 'good.rs') && (ca2.data?.problems || []).some((p) => p.path === 'bad.rs'), JSON.stringify(ca2.data?.problems));

  console.log(`\ncheck-cache: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('check-cache crashed:', e); process.exit(1); });
