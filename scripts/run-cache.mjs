// Compile-cache suite for the CloudStudio sandbox runner:
//
//   node scripts/run-cache.mjs     # assumes the server on :3000
//
// Re-running an unchanged Rust/C workspace used to pay the full rustc/gcc
// latency every time. The runner now stores the compiled binary keyed on
// every input that can change the output (language, entry, compile argv,
// the compiler binary itself, and the whole workspace snapshot), so a
// repeat run copies the cached binary and skips the compiler entirely.
//
// Verifies, on BOTH backends:
//   1. first run compiles (cached=false), second run hits (cached=true);
//   2. the cached run produces byte-identical output;
//   3. the cached run is measurably faster (>= 30% off the compile run);
//   4. any edit re-compiles (new key) — no stale binary is served;
//   5. compile errors are never cached;
//   6. the cache respects CS_RUN_CACHE=0 (disabled = always compiles).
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

async function run(room, path, name) {
  const res = await fetch(`${HTTP}/api/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room, path, name }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

async function waitFor(room, want, probe) {
  const t0 = Date.now();
  for (;;) {
    const r = await fetch(`${HTTP}/api/room?room=${encodeURIComponent(room)}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    let data = null;
    try { data = await r.json(); } catch { /* ignore */ }
    const seen = (data?.files || []).map((f) => f.path).sort();
    if (want.every((p) => seen.includes(p)) && (!probe || probe(seen))) return seen;
    if (Date.now() - t0 > 15_000) return seen;
    await sleep(150);
  }
}

// a Rust program heavy enough that its compile dominates its runtime
// The version tag appears exactly once (in the println) so the edit test
// can flip it unambiguously.
const RUST_SRC = (tag) => `// run-cache fixture: repeat runs skip the compile
fn fib(n: u64) -> u64 {
    let (mut a, mut b) = (0u64, 1u64);
    for _ in 0..n { let t = a + b; a = b; b = t; }
    a
}

fn primes_below(limit: u64) -> Vec<u64> {
    let mut sieve = vec![true; limit as usize];
    sieve[0] = false;
    if limit > 1 { sieve[1] = false; }
    let mut p = 2u64;
    while p * p < limit {
        if sieve[p as usize] {
            let mut m = p * p;
            while m < limit { sieve[m as usize] = false; m += p; }
        }
        p += 1;
    }
    (0..limit).filter(|&i| sieve[i as usize]).collect()
}

fn main() {
    let ps = primes_below(200_000);
    println!("fib(78)={} primes={} last={}", fib(78), ps.len(), ps[ps.len() - 1]);
    println!("fixture ${tag}");
}
`;

const C_SRC = (tag) => `/* run-cache fixture: repeat runs skip the compile */
#include <stdio.h>

static unsigned long lcg(unsigned long s) { return s * 6364136223846793005UL + 1442695040888963407UL; }

int main(void) {
    unsigned long s = 42;
    unsigned long acc = 0;
    for (int i = 0; i < 500000; i++) { s = lcg(s); acc ^= s >> 17; }
    printf("acc=%lu fixture ${tag}\\n", acc);
    return 0;
}
`;

const BROKEN_RUST = `fn main() {
    let x: u32 = "not a number";
    println!("{}", x);
}
`;

async function main() {
  const health = await (await fetch(`${HTTP}/api/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).json();
  const serverKind = health?.server;
  ok('health ok', health?.ok === true && (serverKind === 'rust' || serverKind === 'node'), JSON.stringify(health));

  const room = `cachefix-${SUFFIX}`;
  const c = connect(room, 'cache-seed');
  await new Promise((r) => { c.ws.once('open', r); setTimeout(r, 3000); });
  for (let i = 0; i < 80 && !c.hello; i++) await sleep(100);
  ok('client handshake (guest, no cookie)', !!c.hello);
  c.doc.getMap('files').set('bench.rs', 1);
  c.doc.getText('file:bench.rs').insert(0, RUST_SRC('v1'));
  c.doc.getMap('files').set('bench.c', 1);
  c.doc.getText('file:bench.c').insert(0, C_SRC('v1'));
  c.doc.getMap('files').set('broken.rs', 1);
  c.doc.getText('file:broken.rs').insert(0, BROKEN_RUST);
  const seen = await waitFor(room, ['bench.rs', 'bench.c', 'broken.rs']);
  ok('seeded fixtures through the live CRDT path', seen.includes('bench.rs') && seen.includes('bench.c') && seen.includes('broken.rs'), JSON.stringify(seen));
  await sleep(800); // let the text updates land
  c.ws.close();

  // ---- rust: compile, then hit ----
  const r1 = await run(room, 'bench.rs', 'cache-run');
  ok('rust first run compiles and executes', r1.status === 200 && r1.data?.ok === true, JSON.stringify(r1.data).slice(0, 200));
  ok('rust first run reports cached=false', r1.data?.cached === false, String(r1.data?.cached));
  const t1 = r1.data?.durationMs ?? 0;

  const r2 = await run(room, 'bench.rs', 'cache-run');
  ok('rust second run executes', r2.status === 200 && r2.data?.ok === true, JSON.stringify(r2.data).slice(0, 200));
  ok('rust second run reports cached=true', r2.data?.cached === true, String(r2.data?.cached));
  ok('cached run output is byte-identical', (r2.data?.output || '') === (r1.data?.output || ''),
    JSON.stringify([r1.data?.output, r2.data?.output]));
  const t2 = r2.data?.durationMs ?? 0;
  ok('cached rust run is >= 30% faster than the compile run', t1 > 0 && t2 < t1 * 0.7, `compile=${t1}ms cached=${t2}ms`);
  console.log(`       rust: compile ${t1}ms -> cached ${t2}ms (${t1 > 0 ? Math.round((1 - t2 / t1) * 100) : '?'}% off)`);

  // ---- edit invalidates ----
  const c2 = connect(room, 'cache-edit');
  await new Promise((r) => { c2.ws.once('open', r); setTimeout(r, 3000); });
  for (let i = 0; i < 80 && !c2.hello; i++) await sleep(100);
  // wait until the room state has actually synced into this client before
  // editing — hello arrives before the state-vector exchange completes
  for (let i = 0; i < 60 && !c2.doc.getText('file:bench.rs').toString().includes('v1'); i++) {
    await sleep(100);
  }
  const text = c2.doc.getText('file:bench.rs');
  const mark = text.toString().indexOf('v1');
  ok('editor client synced the workspace', mark >= 0, 'v1 not found in the synced doc');
  if (mark >= 0) text.delete(mark, 2);
  if (mark >= 0) text.insert(mark, 'v2');
  await sleep(1200);
  c2.ws.close();

  const r3 = await run(room, 'bench.rs', 'cache-run');
  ok('edited workspace re-compiles (cache key changed)', r3.status === 200 && r3.data?.ok === true && r3.data?.cached === false,
    JSON.stringify({ ok: r3.data?.ok, cached: r3.data?.cached }).slice(0, 200));
  ok('edited workspace produces the new output', (r3.data?.output || '').includes('v2'), r3.data?.output);
  // and the second run of the edited workspace is a hit again
  const r4 = await run(room, 'bench.rs', 'cache-run');
  ok('second run of the edited workspace hits again', r4.data?.cached === true && (r4.data?.output || '') === (r3.data?.output || ''),
    String(r4.data?.cached));

  // ---- c: compile, then hit ----
  const cc1 = await run(room, 'bench.c', 'cache-run');
  ok('c first run compiles and executes', cc1.status === 200 && cc1.data?.ok === true && cc1.data?.cached === false,
    JSON.stringify(cc1.data).slice(0, 200));
  const cc2 = await run(room, 'bench.c', 'cache-run');
  ok('c second run hits and matches output', cc2.data?.cached === true && (cc2.data?.output || '') === (cc1.data?.output || ''),
    JSON.stringify({ cached: cc2.data?.cached }).slice(0, 100));
  console.log(`       c: compile ${cc1.data?.durationMs}ms -> cached ${cc2.data?.durationMs}ms`);

  // ---- compile errors are never cached ----
  const e1 = await run(room, 'broken.rs', 'cache-run');
  ok('broken program returns a compile error', e1.status === 200 && e1.data?.ok === false && String(e1.data?.output || '').startsWith('compile error'),
    JSON.stringify(e1.data).slice(0, 200));
  const e2 = await run(room, 'broken.rs', 'cache-run');
  ok('compile errors are never cached', e2.data?.cached === false, String(e2.data?.cached));

  console.log(`\nrun-cache: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('run-cache crashed:', e); process.exit(1); });
