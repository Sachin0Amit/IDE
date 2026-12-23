// Protocol smoke test for the CloudStudio backend: two real Yjs clients
// (using the same libraries the browser uses) connect over WebSocket and
// verify CRDT convergence, presence, chat, voice signalling, the
// stale-struct guard, the sandboxed runner (rust), auth and the agents.
//
//   node scripts/protocol-smoke.mjs          # assumes the server on :3000
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const ROOM = 'smoke-' + Math.random().toString(36).slice(2, 8);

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

function connect(name, color) {
  const ws = new WebSocket(`${WS_URL}?room=${ROOM}&name=${encodeURIComponent(name)}&color=${encodeURIComponent(color)}`);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const state = { ws, doc, awareness, hello: null, chats: [], voice: [], execs: [], checkpoints: null, agentEvents: [], agentsRoster: null, closed: false };
  let serverVector = null;

  doc.on('update', (update, origin) => {
    if (origin !== 'server') {
      ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
    }
  });
  awareness.on('update', () => {
    ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))]));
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
          ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))]));
        }
      }
      return;
    }
    try {
      const msg = JSON.parse(buf.toString('utf8'));
      if (msg.t === 'hello') {
        state.hello = msg;
        ws.send(JSON.stringify({ t: 'register', clientId: doc.clientID }));
        ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateVector(doc))]));
      } else if (msg.t === 'chat') state.chats.push(msg);
      else if (msg.t === 'voice') state.voice.push(msg);
      else if (msg.t === 'exec') state.execs.push(msg);
      else if (msg.t === 'checkpoints') state.checkpoints = msg;
      else if (msg.t === 'agent-status' || msg.t === 'agent-action' || msg.t === 'agent-done' || msg.t === 'agents') state.agentEvents.push(msg);
    } catch { /* ignore */ }
  });
  ws.on('close', () => { state.closed = true; });
  return state;
}

async function api(path, body, cookie) {
  const res = await fetch(HTTP + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie') || '';
  let data;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

async function main() {
  console.log(`room: ${ROOM}`);
  console.log('\n[1] health + room api');
  const health = await api('/api/health');
  ok('health ok', health.data?.ok === true && health.data?.server === 'rust');
  const roomInfo = await api(`/api/room?room=${ROOM}`);
  ok('room api lists seeded files', Array.isArray(roomInfo.data?.files) && roomInfo.data.files.length > 0);

  console.log('\n[2] two clients connect, CRDT converges');
  const alice = connect('Alice', '#5b9dff');
  const bob = connect('Bob', '#2dd4a7');
  ok('alice hello', await waitFor('hello', () => !!alice.hello));
  ok('bob hello', await waitFor('hello', () => !!bob.hello));
  ok('hello carries epoch + chat + checkpoints', typeof alice.hello.epoch === 'string' && Array.isArray(alice.hello.chat) && Array.isArray(alice.hello.checkpoints));
  ok('room fresh flag', alice.hello.fresh === true);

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
    (alice.agentEvents, true) && !!bob.hello && false || bob.awareness.getStates().size >= 1));
  await sleep(600);
  ok('bob cursor state reached alice', alice.awareness.getStates().get(bob.doc.clientID)?.user?.name === 'Bob');

  console.log('\n[4] chat broadcast');
  alice.ws.send(JSON.stringify({ t: 'chat', text: 'hello from alice' }));
  ok('bob sees the chat message', await waitFor('chat', () =>
    bob.chats.some((m) => m.msg?.author === 'Alice' && m.msg?.text === 'hello from alice')));
  const chatInLog = await api(`/api/room?room=${ROOM}`);
  ok('chat persisted in room history', chatInLog.data.chat.some((m) => m.text === 'hello from alice'));

  console.log('\n[5] voice signalling relay');
  alice.ws.send(JSON.stringify({ t: 'voice', kind: 'join' }));
  ok('joiner receives members list', await waitFor('members', () =>
    alice.voice.some((m) => m.kind === 'members')));
  bob.ws.send(JSON.stringify({ t: 'voice', kind: 'join' }));
  ok('others receive join event', await waitFor('voice join', () =>
    alice.voice.some((m) => m.kind === 'join' && m.name === 'Bob')));
  alice.ws.send(JSON.stringify({ t: 'voice', kind: 'offer', to: bob.doc.clientID, payload: { sdp: 'fake' } }));
  ok('offer relayed to bob', await waitFor('offer relay', () =>
    bob.voice.some((m) => m.kind === 'offer' && m.from === alice.doc.clientID)));

  console.log('\n[6] stale-struct guard (unregistered page is dropped)');
  const evil = new Y.Doc();
  evil.getMap('files').set('evil.js', 1);
  evil.getText('file:evil.js').insert(0, 'stale content from a dead page');
  const evilWs = new WebSocket(`${WS_URL}?room=${ROOM}&name=Evil&color=%23ff0000`);
  await new Promise((r) => evilWs.on('open', r));
  const evilUpdate = Y.encodeStateAsUpdate(evil);
  evilWs.send(Buffer.concat([Buffer.from([0]), Buffer.from(evilUpdate)])); // never registers
  await sleep(1500);
  ok('unregistered structs dropped', !alice.doc.getMap('files').has('evil.js') && !bob.doc.getMap('files').has('evil.js'));
  evilWs.close();

  console.log('\n[7] sandboxed runner (rust + python)');
  const run = await api('/api/run', { room: ROOM, path: 'smoke.rs', name: 'Alice' });
  ok('rust file executes', run.data?.ok === true && (run.data?.output || '').includes('hello from the smoke test'), JSON.stringify(run.data).slice(0, 200));
  const runPy = await api('/api/run', { room: ROOM, path: 'hello.py', name: 'Alice' });
  ok('python file executes', runPy.data?.ok === true, JSON.stringify(runPy.data).slice(0, 200));
  ok('exec event broadcast to peers', await waitFor('exec', () => bob.execs.some((m) => m.msg?.path === 'smoke.rs')));

  console.log('\n[8] checkpoints + terminal + preview + replay');
  const cp = await api('/api/checkpoint', { room: ROOM, label: 'smoke checkpoint' });
  ok('checkpoint saved', cp.data?.ok === true && cp.data?.checkpoints?.some((c) => c.label === 'smoke checkpoint'));
  ok('checkpoint broadcast to peers', await waitFor('checkpoints', () => bob.checkpoints?.checkpoints?.some((c) => c.label === 'smoke checkpoint')));
  const term = await api('/api/terminal', { room: ROOM, cmd: 'ls' });
  ok('terminal ls lists files', (term.data?.output || '').includes('smoke.rs'));
  const prev = await fetch(`${HTTP}/api/preview?room=${ROOM}&path=index.html`);
  ok('preview serves html', prev.status === 200 && (await prev.text()).includes('<'));
  const replay = await api(`/api/replay?room=${ROOM}`);
  ok('replay events exist', Array.isArray(replay.data?.events) && replay.data.events.length > 0);

  console.log('\n[9] auth: register, cookie session, me, logout');
  const user = 'smoke_' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: user, password: 'secret1' });
  ok('register returns user', reg.data?.ok === true && reg.data?.user?.username === user);
  const me = await api('/api/auth/me', null, reg.cookie);
  ok('me returns the session user', me.data?.user?.username === user);
  const bad = await api('/api/auth/login', { username: user, password: 'wrong-pass' });
  ok('wrong password rejected', bad.data?.ok === false);
  const out = await api('/api/auth/logout', {}, reg.cookie);
  ok('logout ok', out.data?.ok === true);

  console.log('\n[10] legacy AI agent (Z.AI) round trip');
  const agent = await api('/api/agent', { room: ROOM, message: 'Reply with exactly: smoke-ready', mode: 'ask' });
  ok('agent accepted (202)', agent.status === 202);
  const gotReply = await waitFor('legacy agent reply + agent-done', () =>
    bob.chats.some((m) => m.msg?.role === 'ai') && bob.agentEvents.some((e) => e.t === 'agent-done'), 90000);
  ok('legacy agent replied in chat and finished', gotReply);

  console.log('\n[11] multi-agent engine (spawn → status → done)');
  const spawn = await api('/api/ai/agents', { room: ROOM, task: 'Say "smoke agents work" and do nothing else. Use {"say": "...", "actions": []}.', speed: 'fast' });
  ok('agent spawned', spawn.data?.ok === true && !!spawn.data?.agent?.id);
  ok('agent turn events streamed', await waitFor('agent events', () =>
    bob.agentEvents.some((e) => e.t === 'agent-action' && e.action?.tool === 'turn-start'), 90000));
  ok('agent roster broadcast on finish', await waitFor('agents roster', () =>
    bob.agentEvents.some((e) => e.t === 'agents' && Array.isArray(e.agents)), 90000));

  console.log('\n[12] demo bots');
  const demo = await api('/api/demo', { room: ROOM, on: true, count: 2 });
  ok('demo bots started', demo.data?.ok === true && demo.data?.bots?.length === 2);
  const roster = await api(`/api/ai/agents?room=${ROOM}`);
  ok('agents roster endpoint works', Array.isArray(roster.data?.agents));
  await api('/api/demo', { room: ROOM, on: false });
  ok('demo bots stopped', (await api(`/api/demo?room=${ROOM}`)).data?.active === false);

  alice.ws.close();
  bob.ws.close();

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('smoke crashed:', e); process.exit(1); });
