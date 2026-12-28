// Protocol smoke test for the CloudStudio backend: two real Yjs clients
// (using the same libraries the browser uses) connect over WebSocket and
// verify CRDT convergence, presence, chat, voice signalling, the
// stale-struct guard, the sandboxed runner (rust), auth, precompressed
// static serving and optionally agents.
//
// Sign-in is an optional identity, not a feature gate: guests hold full
// write access. This test exercises BOTH paths — a signed-in session
// (cookie on the API calls and the WebSocket upgrade, like a signed-in
// browser) and cookie-less guests (CRDT writes, run, terminal, checkpoint)
// to keep the no-gatekeeping policy from regressing on either backend.
//
//   node scripts/protocol-smoke.mjs            # assumes the server on :3000
//   node scripts/protocol-smoke.mjs --with-ai  # also run live AI agent checks
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const ROOM = 'smoke-' + Math.random().toString(36).slice(2, 8);
const WITH_AI = process.argv.includes('--with-ai');
const FETCH_TIMEOUT_MS = 30_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function safeSend(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(data);
    return true;
  }
  return false;
}

function connect(name, color, cookie) {
  const headers = cookie ? { Cookie: cookie } : undefined;
  const ws = new WebSocket(
    `${WS_URL}?room=${ROOM}&name=${encodeURIComponent(name)}&color=${encodeURIComponent(color)}`,
    { headers }
  );
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const state = {
    ws, doc, awareness, hello: null, presence: [], chats: [], voice: [],
    execs: [], checkpoints: null, agentEvents: [], agentsRoster: null,
    closed: false, errors: [],
  };
  let serverVector = null;

  ws.on('error', (err) => {
    state.errors.push(err.message);
  });

  doc.on('update', (update, origin) => {
    if (origin !== 'server') {
      safeSend(ws, Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
    }
  });
  awareness.on('update', () => {
    safeSend(ws, Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))]));
  });

  ws.on('message', (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (isBinary || buf[0] <= 3) {
      const payload = buf.subarray(1);
      if (buf[0] === 0) Y.applyUpdate(doc, payload, 'server');
      else if (buf[0] === 1) applyAwarenessUpdate(awareness, payload, 'server');
      else if (buf[0] === 2) serverVector = payload;
      else if (buf[0] === 3) {
        Y.applyUpdate(doc, payload, 'server');
        if (serverVector) {
          safeSend(ws, Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))]));
        }
      }
      return;
    }
    try {
      const msg = JSON.parse(buf.toString('utf8'));
      if (msg.t === 'hello') {
        state.hello = msg;
        safeSend(ws, JSON.stringify({ t: 'register', clientId: doc.clientID }));
        safeSend(ws, Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))]));
      } else if (msg.t === 'presence') state.presence = msg.peers || [];
      else if (msg.t === 'chat') state.chats.push(msg);
      else if (msg.t === 'voice') state.voice.push(msg);
      else if (msg.t === 'exec') state.execs.push(msg);
      else if (msg.t === 'checkpoints') state.checkpoints = msg;
      else if (msg.t === 'agents') {
        state.agentsRoster = msg.agents || [];
        state.agentEvents.push(msg);
      } else if (msg.t === 'agent-status' || msg.t === 'agent-action' || msg.t === 'agent-done') {
        state.agentEvents.push(msg);
      }
    } catch { /* ignore */ }
  });
  ws.on('close', () => { state.closed = true; });
  return state;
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

function hasRustc() {
  const res = spawnSync('rustc', ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

async function main() {
  console.log(`room: ${ROOM}`);
  console.log('\n[0] sign in (writes require an authenticated session)');
  const writer = 'smoke_' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: writer, password: 'secret12' });
  ok('register writer account', reg.data?.ok === true && !!reg.cookie, JSON.stringify(reg.data).slice(0, 200));
  const COOKIE = reg.cookie;

  console.log('\n[1] health + room api');
  const health = await api('/api/health');
  const serverKind = health.data?.server;
  ok('health ok', health.data?.ok === true && (serverKind === 'rust' || serverKind === 'node'), JSON.stringify(health.data));
  const roomInfo = await api(`/api/room?room=${ROOM}`);
  ok('room api lists seeded files', Array.isArray(roomInfo.data?.files) && roomInfo.data.files.length > 0);

  console.log('\n[2] two clients connect, CRDT converges');
  const alice = connect('Alice', '#5b9dff', COOKIE);
  const bob = connect('Bob', '#2dd4a7', COOKIE);
  ok('alice hello', await waitFor('hello', () => !!alice.hello));
  ok('bob hello', await waitFor('hello', () => !!bob.hello));
  ok('hello carries epoch + chat + checkpoints', typeof alice.hello?.epoch === 'string' && Array.isArray(alice.hello?.chat) && Array.isArray(alice.hello?.checkpoints));
  ok('room fresh flag', alice.hello?.fresh === true);

  // alice creates a rust file and types into it
  alice.doc.transact(() => {
    alice.doc.getMap('files').set('smoke.rs', 1);
    alice.doc.getText('file:smoke.rs').insert(0, 'fn main() { println!("hello from the smoke test"); }\n');
  });
  ok('bob receives alice\'s edits', await waitFor('doc sync', () =>
    bob.doc.getText('file:smoke.rs').toString().includes('hello from the smoke test')));
  ok('bob sees the file in the room map', bob.doc.getMap('files').has('smoke.rs'));

  // bob edits back
  bob.doc.getText('file:smoke.rs').insert(0, '// by bob\n');
  ok('alice receives bob\'s edit', await waitFor('doc sync back', () =>
    alice.doc.getText('file:smoke.rs').toString().startsWith('// by bob')));

  console.log('\n[3] presence + awareness relay');
  bob.awareness.setLocalStateField('file', 'smoke.rs');
  bob.awareness.setLocalStateField('user', { name: 'Bob', color: '#2dd4a7' });
  ok('alice presence lists bob', await waitFor('presence', () =>
    alice.presence.some((p) => p.clientId === bob.doc.clientID && p.name === 'Bob')));
  await sleep(600);
  ok('bob cursor state reached alice', alice.awareness.getStates().get(bob.doc.clientID)?.user?.name === 'Bob');

  console.log('\n[4] chat broadcast');
  safeSend(alice.ws, JSON.stringify({ t: 'chat', text: 'hello from alice' }));
  ok('bob sees the chat message', await waitFor('chat', () =>
    bob.chats.some((m) => m.msg?.author === 'Alice' && m.msg?.text === 'hello from alice')));
  const chatInLog = await api(`/api/room?room=${ROOM}`);
  ok('chat persisted in room history', chatInLog.data.chat.some((m) => m.text === 'hello from alice'));

  console.log('\n[5] voice signalling relay');
  safeSend(alice.ws, JSON.stringify({ t: 'voice', kind: 'join' }));
  ok('joiner receives members list', await waitFor('members', () =>
    alice.voice.some((m) => m.kind === 'members')));
  safeSend(bob.ws, JSON.stringify({ t: 'voice', kind: 'join' }));
  ok('others receive join event', await waitFor('voice join', () =>
    alice.voice.some((m) => m.kind === 'join' && m.name === 'Bob')));
  safeSend(alice.ws, JSON.stringify({ t: 'voice', kind: 'offer', to: bob.doc.clientID, payload: { sdp: 'fake' } }));
  ok('offer relayed to bob', await waitFor('offer relay', () =>
    bob.voice.some((m) => m.kind === 'offer' && m.from === alice.doc.clientID)));

  console.log('\n[6] stale-struct guard (unregistered page is dropped)');
  const evil = new Y.Doc();
  evil.getMap('files').set('evil.js', 1);
  evil.getText('file:evil.js').insert(0, 'stale content from a dead page');
  // Authenticated like the others, but never sends `register` — the update
  // must be dropped by the known-client guard, not by the auth check.
  const evilWs = new WebSocket(
    `${WS_URL}?room=${ROOM}&name=Evil&color=%23ff0000`,
    { headers: { Cookie: COOKIE } }
  );
  evilWs.on('error', () => { /* expected if server closes */ });
  await new Promise((resolve, reject) => {
    evilWs.once('open', resolve);
    evilWs.once('error', reject);
  });
  const evilUpdate = Y.encodeStateAsUpdate(evil);
  safeSend(evilWs, Buffer.concat([Buffer.from([0]), Buffer.from(evilUpdate)])); // never registers
  await sleep(1500);
  ok('unregistered structs dropped', !alice.doc.getMap('files').has('evil.js') && !bob.doc.getMap('files').has('evil.js'));
  evilWs.close();

  console.log('\n[7] sandboxed runner (rust + python)');
  if (serverKind === 'node' && !hasRustc()) {
    console.log(' skip rust runner check (node backend without rustc installed)');
  } else {
    const run = await api('/api/run', { room: ROOM, path: 'smoke.rs', name: 'Alice' }, COOKIE);
    ok('rust file executes', run.data?.ok === true && (run.data?.output || '').includes('hello from the smoke test'), JSON.stringify(run.data).slice(0, 200));
    ok('exec event broadcast to peers', await waitFor('exec', () => bob.execs.some((m) => m.msg?.path === 'smoke.rs')));
  }
  const runPy = await api('/api/run', { room: ROOM, path: 'hello.py', name: 'Alice' }, COOKIE);
  ok('python file executes', runPy.data?.ok === true, JSON.stringify(runPy.data).slice(0, 200));

  console.log('\n[8] checkpoints + terminal + preview + replay');
  const cp = await api('/api/checkpoint', { room: ROOM, label: 'smoke checkpoint' }, COOKIE);
  ok('checkpoint saved', cp.data?.ok === true && cp.data?.checkpoints?.some((c) => c.label === 'smoke checkpoint'));
  ok('checkpoint broadcast to peers', await waitFor('checkpoints', () => bob.checkpoints?.checkpoints?.some((c) => c.label === 'smoke checkpoint')));
  const term = await api('/api/terminal', { room: ROOM, cmd: 'ls' }, COOKIE);
  ok('terminal ls lists files', (term.data?.output || '').includes('smoke.rs'));
  const prev = await fetch(`${HTTP}/api/preview?room=${ROOM}&path=index.html`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  ok('preview serves html', prev.status === 200 && (await prev.text()).includes('<'));
  const replay = await api(`/api/replay?room=${ROOM}`);
  ok('replay events exist', Array.isArray(replay.data?.events) && replay.data.events.length > 0);

  console.log('\n[9] guests: sign-in is optional — no feature gate');
  // WebSocket: a cookie-less client must be a full peer (CRDT writes land).
  const guest = connect('GuestZoe', '#c678dd', null);
  await new Promise((resolve, reject) => {
    guest.ws.once('open', resolve);
    guest.ws.once('error', reject);
  });
  await waitFor('guest hello', () => guest.hello !== null);
  ok('guest socket accepted without a cookie', !guest.closed && guest.hello !== null);
  guest.doc.getText('file:guest.js').insert(0, 'guest-written');
  ok('guest CRDT write propagates to signed-in peers', await waitFor('guest update', () =>
    alice.doc.getText('file:guest.js').toString() === 'guest-written'));
  guest.ws.close();

  // REST: cookie-less POSTs to run/terminal/checkpoint must never 401.
  const guestRun = await api('/api/run', { room: ROOM, path: 'hello.py', name: 'GuestZoe' });
  ok('guest can run code (no 401)', guestRun.status === 200 && guestRun.data?.ok === true,
    JSON.stringify(guestRun.data).slice(0, 120));
  const guestTerm = await api('/api/terminal', { room: ROOM, cmd: 'ls', name: 'GuestZoe' });
  ok('guest can use the terminal (no 401)', guestTerm.status === 200 && (guestTerm.data?.output || '').includes('smoke.rs'));
  const guestCp = await api('/api/checkpoint', { room: ROOM, label: 'guest checkpoint' });
  ok('guest can save a checkpoint (no 401)', guestCp.data?.ok === true);
  ok('guest run attributed to the declared name', await waitFor('guest exec', () =>
    bob.execs.some((m) => m.msg?.actor === 'GuestZoe')));

  console.log('\n[10] auth: register, cookie session, me, logout');
  const user = 'smoke_' + Math.random().toString(36).slice(2, 8);
  const reg2 = await api('/api/auth/register', { username: user, password: 'secret12' });
  ok('register returns user', reg2.data?.ok === true && reg2.data?.user?.username === user);
  const me = await api('/api/auth/me', null, reg2.cookie);
  ok('me returns the session user', me.data?.user?.username === user);
  const bad = await api('/api/auth/login', { username: user, password: 'wrong-pass' });
  ok('wrong password rejected', bad.data?.ok === false);
  const out = await api('/api/auth/logout', {}, reg2.cookie);
  ok('logout ok', out.data?.ok === true);

  if (WITH_AI) {
    console.log('\n[11] legacy AI agent (Z.AI) round trip');
    const agent = await api('/api/agent', { room: ROOM, message: 'Reply with exactly: smoke-ready', mode: 'ask' }, COOKIE);
    ok('agent accepted (202)', agent.status === 202);
    const gotDone = await waitFor('legacy agent done', () =>
      bob.chats.some((m) => m.msg?.role === 'ai') && bob.agentEvents.some((e) => e.t === 'agent-done'), 90000);
    const aiMsgs = bob.chats.filter((m) => m.msg?.role === 'ai').map((m) => String(m.msg?.text || ''));
    const hasLegacyErr = aiMsgs.some((t) => /^Agent error:/i.test(t));
    ok('legacy agent replied cleanly without error', gotDone && !hasLegacyErr, aiMsgs.join(' | ').slice(0, 200));

    console.log('\n[12] multi-agent engine (spawn → status → done)');
    const spawn = await api('/api/ai/agents', { room: ROOM, task: 'Say "smoke agents work" and do nothing else. Use {"say": "...", "actions": []}.', speed: 'fast' }, COOKIE);
    const agentId = spawn.data?.agent?.id;
    ok('agent spawned', spawn.data?.ok === true && !!agentId);
    ok('agent turn events streamed', await waitFor('agent events', () =>
      bob.agentEvents.some((e) => e.t === 'agent-action' && e.action?.tool === 'turn-start'), 90000));
    const finished = await waitFor('agent finished', () =>
      (bob.agentsRoster || []).some((a) => a.id === agentId && a.state !== 'working' && a.state !== 'queued'), 90000);
    const finalAgent = (bob.agentsRoster || []).find((a) => a.id === agentId);
    ok('agent completed with state=done and no error', finished && finalAgent?.state === 'done' && !finalAgent?.error, JSON.stringify(finalAgent));
  } else {
    console.log('\n[11-12] live AI agent checks skipped (pass --with-ai to enable)');
  }

  console.log('\n[13] demo bots');
  const demo = await api('/api/demo', { room: ROOM, on: true, count: 2 }, COOKIE);
  ok('demo bots started', demo.data?.ok === true && demo.data?.bots?.length === 2);
  const roster = await api(`/api/ai/agents?room=${ROOM}`);
  ok('agents roster endpoint works', Array.isArray(roster.data?.agents));
  await api('/api/demo', { room: ROOM, on: false }, COOKIE);
  ok('demo bots stopped', (await api(`/api/demo?room=${ROOM}`)).data?.active === false);

  console.log('\n[14] static assets (precompressed, immutable, traversal-safe)');
  // Raw http GET — undici/fetch transparently decompresses and would hide
  // the wire bytes and Content-Encoding.
  const rawGet = (urlPath, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request(HTTP + urlPath, { headers, method, timeout: 10000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout ' + urlPath)));
    req.on('error', reject);
    req.end();
  });
  // The Node backend serves the classic build dir, the Rust backend serves
  // the static export — both carry the same hashed chunk names.
  const chunkDir = [
    path.join(REPO_ROOT, '.next', 'static', 'chunks'),
    path.join(REPO_ROOT, 'out', '_next', 'static', 'chunks'),
  ].find((d) => fs.existsSync(d));
  if (!chunkDir) {
    console.log('  skipped (no built static assets found)');
  } else {
    const jsFiles = fs.readdirSync(chunkDir).filter((f) => f.endsWith('.js'))
      .map((f) => path.join(chunkDir, f))
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    const staticPath = '/_next/static/chunks/' + path.basename(jsFiles[0]);
    const identity = await rawGet(staticPath);
    ok('static identity 200', identity.status === 200 && identity.buf.length > 1000, String(identity.status));
    const br = await rawGet(staticPath, { 'Accept-Encoding': 'br' });
    ok('brotli variant served', br.status === 200 && br.headers['content-encoding'] === 'br',
      `enc=${br.headers['content-encoding'] || 'none'} bytes=${br.buf.length}`);
    ok('brotli bytes decompress to identity', br.headers['content-encoding'] === 'br' &&
      zlib.brotliDecompressSync(br.buf).equals(identity.buf));
    ok('brotli wire smaller than identity', br.buf.length < identity.buf.length / 2);
    const gz = await rawGet(staticPath, { 'Accept-Encoding': 'gzip' });
    ok('gzip variant decompresses to identity', gz.headers['content-encoding'] === 'gzip' &&
      zlib.gunzipSync(gz.buf).equals(identity.buf));
    ok('Vary: Accept-Encoding on static', String(br.headers.vary || '').toLowerCase().includes('accept-encoding'),
      `vary=${br.headers.vary}`);
    ok('immutable cache-control on static', String(br.headers['cache-control'] || '').includes('immutable'),
      `cc=${br.headers['cache-control']}`);
    const head = await rawGet(staticPath, { 'Accept-Encoding': 'br' }, 'HEAD');
    ok('static HEAD answered without body', head.status === 200 && head.buf.length === 0);
    const trav = await rawGet('/_next/static/../package.json');
    ok('static path traversal blocked', trav.status !== 200 || !trav.buf.toString().includes('"name"'),
      String(trav.status));
    const missing = await rawGet('/_next/static/chunks/definitely-missing.js');
    ok('missing static asset 404s', missing.status === 404, String(missing.status));
    // Both backends may differ on ETag (tower-http precompressed serves none);
    // the invariant asserted here: whenever an ETag exists, INM must revalidate.
    if (identity.headers.etag) {
      const notMod = await rawGet(staticPath, { 'If-None-Match': identity.headers.etag });
      ok('If-None-Match revalidates to 304', notMod.status === 304, String(notMod.status));
    } else if (serverKind === 'node') {
      ok('node static emits ETag', false, 'no etag header on identity response');
    }
  }

  alice.ws.close();
  bob.ws.close();

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('smoke crashed:', e); process.exit(1); });
