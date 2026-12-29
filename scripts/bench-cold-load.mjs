// Cold-room load stall benchmark for the CloudStudio backend.
//
// Measures the cost a cold room open imposes on UNRELATED room traffic.
//   build   — server must be running on a FRESH data dir. Blasts
//             COLD_UPDATES CRDT updates into room `cold-bench` (same wire
//             flow as bench-log.mjs blast mode), waits out the group-commit
//             flush window and verifies the JSONL on disk. On exit the
//             heavy room exists on disk only.
//   measure — the server must have been RESTARTED on the same data dir
//             (registry empty, heavy room not loaded yet). Warms a light
//             room, probes it from a SEPARATE node process (one process
//             cannot run the trigger fetch and honest concurrent probes:
//             its own fetch pool serialises them and reports phantom
//             stalls — measured 2026-12-30), triggers the heavy room's
//             first load mid-window and reports probe latency percentiles
//             inside vs outside the load window plus the load duration.
//
//   node scripts/bench-cold-load.mjs build
//   node scripts/bench-cold-load.mjs measure
const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const fs = await import('node:fs');
const HEAVY = process.env.COLD_ROOM || 'cold-bench';
const LIGHT = 'light-cold';
const N = Number(process.env.COLD_UPDATES) || 15000;
const PROBE_MS = Number(process.env.COLD_PROBE_MS) || 15;
const WINDOW_MS = Number(process.env.COLD_WINDOW_MS) || 4000;
const FLUSH_WINDOW_MS = 600;
const CHUNK = 'x';

let COOKIE = '';

async function api(urlPath, body) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(COOKIE ? { Cookie: COOKIE } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A full protocol client, the same handshake the browser performs
// (shared shape with scripts/bench-log.mjs).
function makeClientFactory(WebSocket, Y) {
  return function makeClient(name) {
    const ws = new WebSocket(`${WS_URL}?room=${HEAVY}&name=${encodeURIComponent(name)}&color=%23fff`, {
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
          safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(state.doc))]));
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

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i];
}

async function auth() {
  const user = 'cold_' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: user, password: 'secret12' });
  if (!reg.data?.ok || !reg.cookie) throw new Error(`could not register: ${JSON.stringify(reg.data)}`);
  COOKIE = reg.cookie;
}

async function build() {
  const { WebSocket } = await import('ws');
  const Y = await import('yjs');
  const makeClient = makeClientFactory(WebSocket, Y);
  await auth();
  const sender = makeClient('Bench');
  await waitHello(sender);
  if (!sender.hello) throw new Error('no hello');
  await sleep(500); // let the seeded room sync settle

  const text = sender.doc.getText('file:main.js');
  const base = text.toString().length;
  const before = await api(`/api/replay?room=${HEAVY}`);
  const baseCount = before.data?.count;
  if (typeof baseCount !== 'number') throw new Error(`replay count unavailable: ${JSON.stringify(before.data)?.slice(0, 200)}`);

  sender.doc.on('update', (update, origin) => {
    if (origin !== 'server') sender.ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
  });
  for (let i = 0; i < N; i++) text.insert(text.length, CHUNK);
  let count = 0;
  await new Promise((resolve) => {
    const iv = setInterval(async () => {
      const r = await api(`/api/replay?room=${HEAVY}`);
      count = r.data?.count ?? -1;
      if (count >= baseCount + N) { clearInterval(iv); resolve(true); }
    }, 50);
    setTimeout(() => { clearInterval(iv); resolve(false); }, 180_000);
  });
  if (count < baseCount + N) throw new Error(`blast incomplete: ${count}/${baseCount + N}`);
  console.log(`build: ${count} events in room ${HEAVY}`);

  sender.ws.close();
  await sleep(FLUSH_WINDOW_MS);
  // (top-level fs import)
  const dir = process.env.CS_DATA_DIR || '/tmp/cs-cold';
  const logPath = `${dir}/rooms/${HEAVY}.jsonl`;
  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length;
  console.log(`build: log on disk = ${lines} lines (expect >= ${count}); ${lines >= count ? 'ok' : 'PERSISTENCE LOSS'}`);
  if (lines < count) process.exit(1);
  process.exit(0);
}

async function measure() {
  await auth();

  // warm the light room so probes hit the warm registry path, not creation
  const warm = await api(`/api/replay?room=${LIGHT}`);
  if (typeof warm.data?.count !== 'number') throw new Error(`light room replay unavailable: ${JSON.stringify(warm.data)?.slice(0, 200)}`);
  await sleep(200);

  const PROBE_PATH = process.env.COLD_PROBE_PATH || `/api/replay?room=${LIGHT}`;
  const { spawn } = await import('node:child_process');
  const probePath = new URL('./probe.mjs', import.meta.url).pathname;
  const samplesPath = `/tmp/probe-samples-${process.pid}.json`;
  const child = spawn(process.execPath, [probePath, PROBE_PATH, String(WINDOW_MS), String(PROBE_MS), samplesPath], { stdio: 'ignore' });

  await sleep(400); // child is up and probing
  const t0 = performance.now();
  // trigger with curl: a node fetch here would parse the multi-MB heavy
  // response in THIS process and perturb the box for the whole window
  // (measured 2026-12-30) — curl reads and discards it cheaply.
  const heavyMs = await new Promise((resolve) => {
    const c = spawn('curl', ['-s', '-o', '/dev/null', '-w', '%{time_total}', `${HTTP}/api/replay?room=${HEAVY}`]);
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('exit', () => resolve(parseFloat(out) * 1000));
  });
  const loadMs = heavyMs || (performance.now() - t0);
  // event count via /api/room (small JSON — a full replay here would again
  // perturb the box while the child probe window is still open)
  const heavyCount = await api(`/api/room?room=${HEAVY}`).then((r) => r.data?.eventCount);
  await new Promise((r) => child.on('exit', r));

  // child-relative trigger offset: child t0 ≈ our spawn moment, trigger at
  // ~400ms child-time (spawn skew is tens of ms — the window below pads it)
  const TRIGGER_CHILD_MS = 400;
  const raw = JSON.parse(fs.readFileSync(samplesPath, 'utf8')).samples;
  const during = raw.filter((s) => s.t >= TRIGGER_CHILD_MS - 120 && s.t <= TRIGGER_CHILD_MS + loadMs + 60).map((s) => s.ms).sort((a, b) => a - b);
  const pre = raw.filter((s) => s.t < TRIGGER_CHILD_MS - 120).map((s) => s.ms).sort((a, b) => a - b);
  const after = raw.filter((s) => s.t > TRIGGER_CHILD_MS + loadMs + 60).map((s) => s.ms).sort((a, b) => a - b);
  const fmt = (arr) => arr.length
    ? `p50=${pct(arr, 50).toFixed(1)}ms p95=${pct(arr, 95).toFixed(1)}ms max=${arr[arr.length - 1].toFixed(1)}ms n=${arr.length}`
    : 'n=0';
  console.log(`COLDLOAD-SUMMARY server=${process.env.CS_SERVER || '?'} heavyEvents=${typeof heavyCount === 'number' ? heavyCount : '?'} loadMs=${loadMs.toFixed(0)} probes during[${fmt(during)}] pre[${fmt(pre)}] after[${fmt(after)}]`);
  if (typeof heavyCount !== 'number' || heavyCount < N) {
    console.log('FAIL: heavy room did not load fully');
    process.exit(1);
  }
  process.exit(0);
}

const cmd = process.argv[2];
if (cmd === 'build') build().catch((e) => { console.error('bench crashed:', e); process.exit(1); });
else if (cmd === 'measure') measure().catch((e) => { console.error('bench crashed:', e); process.exit(1); });
else { console.error('usage: bench-cold-load.mjs build|measure'); process.exit(2); }
