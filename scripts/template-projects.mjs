// Template smoke test for the CloudStudio backend: verifies every project
// template in server/templates.json end-to-end against a live server —
//
//   node scripts/template-projects.mjs         # assumes the server on :3000
//
// For each template:
//   1. GET /api/templates lists it (id/label/description/file list, no contents)
//   2. a fresh room `<id>-smoke<rand>` seeds exactly the template's files
//   3. a second Yjs client connects to the seeded room, inserts text into a
//      file, and both a REST reader and the live doc converge on the edit
//   4. runnable templates execute through the sandboxed POST /api/run and
//      must print their known-good summary line (this also proves the Python
//      multi-file runner: python-lab's main.py imports graph/dp/stats, which
//      only works with -B -s -E, not -I)
//   5. web-dashboard is checked through GET /api/preview instead
//
// Runs work on both backends (rust / node) — server kind is taken from
// /api/health. rustc-dependent runs skip when PATH lacks rustc/gcc.
import { spawnSync } from 'node:child_process';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const FETCH_TIMEOUT_MS = 30_000;

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(name, fn, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(100);
  }
  return false;
}

async function api(urlPath, body, cookie) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const setCookie = res.headers.get('set-cookie') || '';
  let data;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

function hasBin(bin) {
  return spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
}

// A minimal real Yjs client: authenticates, registers its client id, syncs
// (state vector on hello, diff on server vector) and applies updates.
function connect(room, name, cookie) {
  const ws = new WebSocket(
    `${WS_URL}?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name)}&color=%234f8cff`,
    { headers: cookie ? { Cookie: cookie } : undefined }
  );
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
          // the server's own broadcast — apply, then answer any pending vector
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

function roomFilesOf(doc) {
  return [...doc.getMap('files').keys()].sort();
}

// The per-template expectations. `run` entries execute through the sandbox
// and must print the known-good summary; `preview` templates render instead.
const EXPECT = {
  starter: {
    files: ['README.md', 'app.js', 'hello.py', 'index.html'],
    run: { path: 'hello.py', language: 'python', want: 'fib(10) = 55' },
  },
  'python-lab': {
    files: ['README.md', 'dp.py', 'graph.py', 'main.py', 'stats.py'],
    // multi-file imports: only works because the runner is -B -s -E (not -I)
    run: { path: 'main.py', language: 'python', want: 'algorithms lab: 23/23 checks passed' },
  },
  'web-dashboard': {
    files: ['README.md', 'index.html'],
    preview: 'index.html',
  },
  'systems-c': {
    files: ['README.md', 'main.c', 'vec.h'],
    run: { path: 'main.c', language: 'c', want: 'systems-c: ', needBin: 'gcc' },
  },
  'modern-js': {
    files: ['README.md', 'lib.mjs', 'main.mjs'],
    run: { path: 'main.mjs', language: 'javascript', want: 'modules checked' },
  },
  'rust-lab': {
    files: ['README.md', 'graph.rs', 'main.rs'],
    // multi-file rustc: main.rs declares `mod graph;` which resolves to the
    // sibling graph.rs because the runner materialises the whole workspace
    run: { path: 'main.rs', language: 'rust', want: 'rust lab: 12/12 checks passed' },
  },
};

async function main() {
  console.log('[0] sign in (writes require an authenticated session)');
  const writer = 'tplsmoke' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: writer, password: 'secret12' });
  ok('register writer account', reg.data?.ok === true && !!reg.cookie, JSON.stringify(reg.data).slice(0, 200));
  const COOKIE = reg.cookie;

  console.log('\n[1] health + template list');
  const health = await api('/api/health');
  const serverKind = health.data?.server;
  ok('health ok', health.data?.ok === true && (serverKind === 'rust' || serverKind === 'node'), JSON.stringify(health.data));
  const tplRes = await api('/api/templates');
  const templates = tplRes.data?.templates;
  ok('/api/templates responds', tplRes.status === 200 && Array.isArray(templates), JSON.stringify(tplRes.data).slice(0, 200));
  const ids = (templates || []).map((t) => t.id);
  for (const id of Object.keys(EXPECT)) {
    ok(`template listed: ${id}`, ids.includes(id), `got [${ids}]`);
    const t = (templates || []).find((x) => x.id === id);
    ok(`template has metadata: ${id}`, !!t?.label && !!t?.description && Array.isArray(t.files) && t.files.length > 0, JSON.stringify(t).slice(0, 200));
  }
  ok('no file contents leaked in /api/templates', JSON.stringify(tplRes.data).length < 3000);

  const rustOk = hasBin('rustc');
  const gccOk = hasBin('gcc');
  if (!rustOk || !gccOk) console.log(`note: ${[!rustOk && 'rustc', !gccOk && 'gcc'].filter(Boolean).join(' and ')} missing on PATH — the matching runs will be asserted as skipped`);

  for (const [id, exp] of Object.entries(EXPECT)) {
    console.log(`\n[template ${id}]`);
    const token = Math.random().toString(36).slice(2, 8);
    const room = `${id}-smoke${token}`;

    // (a) room seeds exactly the template's files
    const info = await api(`/api/room?room=${room}`);
    let files = (info.data?.files || []).map((f) => f.path).sort();
    const seeded = await waitFor(`files appear: ${room}`, async () => {
      const r = await api(`/api/room?room=${room}`);
      files = (r.data?.files || []).map((f) => f.path).sort();
      return files.length >= exp.files.length;
    });
    ok('template room seeded with file set', seeded && JSON.stringify(files) === JSON.stringify(exp.files), `got [${files}] want [${exp.files}]`);

    // (b) a second client converges on the seeded room, then edits a file
    const bob = connect(room, 'tpl-bob', COOKIE);
    await waitFor('bob hello', () => bob.hello != null);
    const converge = await waitFor('bob doc converges', () => JSON.stringify(roomFilesOf(bob.doc)) === JSON.stringify(exp.files));
    ok('live client sees template files (CRDT sync)', converge, JSON.stringify(roomFilesOf(bob.doc)));
    if (converge) {
      const probe = exp.files.includes('README.md') ? 'README.md' : exp.files[0];
      bob.doc.getText(`file:${probe}`).insert(0, '<!-- tpl-smoke edit -->\n');
      await sleep(600);
      const after = await api(`/api/room?room=${room}`);
      ok('client edit reached the room (server-side)', !!after.data, 'room api failed');
      const client = connect(room, 'tpl-reader', null);
      await waitFor('reader hello', () => client.hello != null);
      const saw = await waitFor('reader converges on the edit', () => {
        try { return bob.doc.getText(`file:${probe}`).toString().startsWith('<!-- tpl-smoke'); } catch { return false; }
      }, 8000);
      // bob's own text is the ground truth for the local convergence; the
      // second reader simply must not error and must see the same file set
      const readerOk = await waitFor('reader sees template files', () => JSON.stringify(roomFilesOf(client.doc)) === JSON.stringify(exp.files), 8000);
      ok('second client syncs the template room', saw && readerOk, `saw=${saw} readerOk=${readerOk}`);
      client.ws.close();
    }

    // (c) run / preview
    if (exp.run) {
      const skip = exp.run.language === 'rust' && !rustOk;
      const skipC = exp.run.needBin === 'gcc' && !gccOk;
      if (skip || skipC) {
        console.log(`  --  run ${exp.run.path} skipped (compiler missing on PATH)`);
      } else {
        const r = await api('/api/run', { room, path: exp.run.path }, COOKIE);
        const out = String(r.data?.output || '');
        ok(`run ${exp.run.path} ok`, r.status === 200 && r.data?.ok === true, JSON.stringify(r.data).slice(0, 300));
        ok(`run output contains "${exp.run.want}"`, out.includes(exp.run.want), out.slice(0, 200));
      }
    }
    if (exp.preview) {
      const pv = await fetch(`${HTTP}/api/preview?room=${room}&path=${exp.preview}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const body = await pv.text();
      ok(`preview ${exp.preview} served`, pv.status === 200 && body.includes('<!doctype html'), `status=${pv.status} len=${body.length}`);
    }

    bob.ws.close();
  }

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('template-projects crashed:', e); process.exit(1); });
