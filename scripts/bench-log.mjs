// Persistence-ingest benchmark for the CloudStudio backend.
//
// Three modes:
//   BENCH_MODE=paced (default) — a sender blasts N CRDT updates kept at most
//     MAX_INFLIGHT unconfirmed while a second live client counts the
//     broadcasts that come back; measures the sustained end-to-end round
//     trip (apply + persist + broadcast) exactly like a fast typist.
//   BENCH_MODE=blast — a single sender fires N updates as fast as the
//     socket allows (no second reader during the blast) while the benchmark
//     polls GET /api/replay's in-memory event count until every update has
//     been ingested; measures the pure server-side ingest rate of the
//     room pipeline (yrs apply + event-log persist). A fresh client then
//     connects to verify convergence, and the JSONL on disk is checked
//     after the flush window — batched or not, replay durability must hold.
//   BENCH_MODE=stream — like paced but without the in-flight throttle: one
//     writer bursting at full speed while a live receiver drains it; this
//     is the burst-with-slower-consumer scenario that exercises the WS
//     backpressure policy (a receiver that gets disconnected shows up as
//     a TIMEOUT with a short doc length).
//
//   node scripts/bench-log.mjs                     # server must be on :3000
//   BENCH_MODE=blast BENCH_UPDATES=4000 node scripts/bench-log.mjs
const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const ROOM = 'bench-' + Math.random().toString(36).slice(2, 8);
const N = Number(process.env.BENCH_UPDATES) || 1500;
const MODE = process.env.BENCH_MODE || 'paced';
const CHUNK = 'x';
const FLUSH_WINDOW_MS = 600;
// unpaced live-receiver stream: the burst scenario a fast AI writer with a
// momentarily slower consumer produces — exercises the backpressure policy
const BENCH_TIMEOUT_MS = 180_000;
const MAX_INFLIGHT = 64;

let COOKIE = '';

async function api(urlPath, body) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(COOKIE ? { Cookie: COOKIE } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A full protocol client, the same handshake the browser performs:
// hello -> register(clientId) -> sync step1 (2) -> sync step2 (3) -> done.
function makeClientFactory(WebSocket, Y) {
  return function makeClient(name) {
    const ws = new WebSocket(`${WS_URL}?room=${ROOM}&name=${encodeURIComponent(name)}&color=%23fff`, {
      headers: { Cookie: COOKIE },
    });
    const state = { ws, doc: new Y.Doc(), hello: null, yCount: 0 };
    const safeSend = (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(data); };
    ws.on('error', () => {});
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf[0] <= 3) {
        const payload = buf.subarray(1);
        if (buf[0] === 0) {
          state.yCount++;
          try { Y.applyUpdate(state.doc, payload, 'server'); } catch { /* ignore */ }
        } else if (buf[0] === 2) {
          safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(state.doc, payload))]));
        } else if (buf[0] === 3) {
          Y.applyUpdate(state.doc, payload, 'server');
          safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(state.doc))])); // full state as reply
        }
        return;
      }
      try {
        const msg = JSON.parse(buf.toString('utf8'));
        if (msg.t === 'hello') {
          state.hello = msg;
          safeSend(JSON.stringify({ t: 'register', clientId: state.doc.clientID }));
          safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(state.doc))]));
        }
      } catch { /* ignore */ }
    });
    return state;
  };
}

const waitHello = (s) => new Promise((r) => {
  const iv = setInterval(() => { if (s.hello) { clearInterval(iv); r(); } }, 20);
  setTimeout(() => { clearInterval(iv); r(); }, 15_000);
});

async function main() {
  const { WebSocket } = await import('ws');
  const Y = await import('yjs');
  const makeClient = makeClientFactory(WebSocket, Y);

  const user = 'bench_' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: user, password: 'secret12' });
  if (!reg.data?.ok || !reg.cookie) throw new Error(`could not register: ${JSON.stringify(reg.data)}`);
  COOKIE = reg.cookie;
  console.log(`room: ${ROOM} (signed in as ${user}, N=${N} updates, mode=${MODE})`);

  if (MODE === 'blast') {
    // ---- pure ingest rate: single writer, poll the in-memory log count ----
    const sender = makeClient('Bench');
    await waitHello(sender);
    await sleep(500); // let the seeded room sync settle

    const text = sender.doc.getText('file:main.js');
    const base = text.toString().length;
    const before = await api(`/api/replay?room=${ROOM}`);
    const baseCount = before.data?.count;
    if (typeof baseCount !== 'number') throw new Error(`replay count unavailable: ${JSON.stringify(before.data)?.slice(0, 200)}`);

    sender.doc.on('update', (update, origin) => {
      if (origin !== 'server') sender.ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
    });
    const t0 = Date.now();
    for (let i = 0; i < N; i++) text.insert(text.length, CHUNK);
    let count = 0;
    const done = await new Promise((resolve) => {
      const iv = setInterval(async () => {
        const r = await api(`/api/replay?room=${ROOM}`);
        count = r.data?.count ?? -1;
        if (count >= baseCount + N) { clearInterval(iv); resolve(true); }
      }, 50);
      setTimeout(() => { clearInterval(iv); resolve(false); }, BENCH_TIMEOUT_MS);
    });
    const dt = Date.now() - t0;
    const perSec = (N / (dt / 1000)).toFixed(0);
    console.log(`ingest: ${N} updates in ${dt} ms -> ${perSec} updates/sec ${done ? '' : '(TIMEOUT — floor estimate)'}`);

    // ---- convergence: a fresh client syncs and must see the whole document ----
    const verifier = makeClient('Verifier');
    await waitHello(verifier);
    await sleep(700);
    const live = text.toString();
    const seen = verifier.doc.getText('file:main.js').toString();
    const conv = live === seen && live.length === base + N;
    console.log(`convergence: ${conv ? 'ok' : 'FAILED'} (len=${live.length} vs ${seen.length})`);

    await durabilityCheck();
    sender.ws.close(); verifier.ws.close();
    await sleep(100);
    process.exit(conv ? 0 : 1);
  }

  // ---- paced mode: sustained throughput with a live second client ----
  // ('stream' = same flow without the in-flight throttle: a burst from one
  //  writer while a live receiver drains it)
  const sender = makeClient('Bench');
  const receiver = makeClient('Counter');
  await waitHello(sender); await waitHello(receiver);
  await sleep(500); // let the seeded room sync settle

  const text = sender.doc.getText('file:main.js');
  const base = text.toString().length;
  const baseCount = receiver.yCount;
  sender.doc.on('update', (update, origin) => {
    if (origin !== 'server') sender.ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
  });
  const t0 = Date.now();
  for (let i = 0; i < N; i++) {
    if (MODE === 'paced') {
      while (i - (receiver.yCount - baseCount) > MAX_INFLIGHT) await sleep(1);
    }
    text.insert(text.length, CHUNK);
  }
  const done = await new Promise((resolve) => {
    const iv = setInterval(() => {
      if (receiver.yCount - baseCount >= N) { clearInterval(iv); resolve(true); }
    }, 10);
    setTimeout(() => { clearInterval(iv); resolve(false); }, BENCH_TIMEOUT_MS);
  });
  const dt = Date.now() - t0;
  const perSec = (N / (dt / 1000)).toFixed(0);
  console.log(`ingest: ${N} updates in ${dt} ms -> ${perSec} updates/sec ${done ? '' : '(TIMEOUT — floor estimate)'}`);

  // ---- convergence check (correctness is not negotiable) ----
  await sleep(300);
  const live = text.toString();
  const seen = receiver.doc.getText('file:main.js').toString();
  const conv = live === seen && live.length === base + N;
  console.log(`convergence: ${conv ? 'ok' : 'FAILED'} (len=${live.length} vs ${seen.length})`);

  await durabilityCheck();
  sender.ws.close(); receiver.ws.close();
  await sleep(100);
  process.exit(conv ? 0 : 1);
}

// durability: log lines on disk after the flush window
async function durabilityCheck() {
  if (!process.env.CS_DATA_DIR) return;
  const fs = await import('node:fs');
  await sleep(FLUSH_WINDOW_MS);
  const logPath = `${process.env.CS_DATA_DIR}/rooms/${ROOM}.jsonl`;
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length;
    console.log(`log on disk: ${lines} events (expect >= ${N + 1}); ${lines >= N + 1 ? 'ok' : 'PERSISTENCE LOSS'}`);
  } catch (e) {
    console.log(`log on disk: MISSING (${e.message})`);
  }
}

main().catch((e) => { console.error('bench crashed:', e); process.exit(1); });
