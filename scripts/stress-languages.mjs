// Maximum-intensity runner stress test for the CloudStudio backend.
// Exercises every supported language across the /api/run sandbox:
// success paths, runtime errors, compile errors, timeouts, output caps,
// the syntax checker, and a concurrent burst of mixed-language runs.
//
// Writes require an authenticated session, so this signs in first and passes
// the cookie on both the WebSocket (seeding) and the REST calls.
//
//   node scripts/stress-languages.mjs     # server must be on :3000
const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const ROOM = 'stress-' + Math.random().toString(36).slice(2, 8);
const FETCH_TIMEOUT_MS = 30_000;

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}

let COOKIE = '';

async function api(urlPath, body) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(COOKIE ? { Cookie: COOKIE } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

async function runFile(filePath) {
  return api('/api/run', { room: ROOM, path: filePath, name: 'Stress' });
}

async function main() {
  console.log(`room: ${ROOM}`);
  const user = 'stress_' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: user, password: 'secret12' });
  if (!reg.data?.ok || !reg.cookie) throw new Error(`could not register writer account: ${JSON.stringify(reg.data)}`);
  COOKIE = reg.cookie;
  console.log(`signed in as ${user}`);

  console.log('\n[0] seed the room with test programs in every language');
  const { WebSocket } = await import('ws');
  const Y = await import('yjs');
  const ws = new WebSocket(`${WS_URL}?room=${ROOM}&name=Seeder&color=%23fff`, {
    headers: { Cookie: COOKIE },
  });
  const doc = new Y.Doc();
  let serverVector = null;
  let gotHello = false;
  let synced = false;

  const safeSend = (data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  };

  ws.on('error', (err) => {
    console.error('ws error:', err.message);
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  // outbound: local (non-server-origin) updates go to the hub
  doc.on('update', (update, origin) => {
    if (origin !== 'server') {
      safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(update)]));
    }
  });
  ws.on('message', (data, isBinary) => {
    const buf = Buffer.from(data);
    if (isBinary || buf[0] <= 3) {
      const payload = buf.subarray(1);
      if (buf[0] === 0) Y.applyUpdate(doc, payload, 'server');
      else if (buf[0] === 3) {
        Y.applyUpdate(doc, payload, 'server');
        if (serverVector) {
          safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))]));
        }
        synced = true;
      } else if (buf[0] === 2) serverVector = payload;
    } else {
      const m = JSON.parse(buf.toString());
      if (m.t === 'hello') {
        gotHello = true;
        safeSend(JSON.stringify({ t: 'register', clientId: doc.clientID }));
        safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))]));
      }
    }
  });

  const ready = await waitFor(() => gotHello && synced, 10_000);
  if (!ready) throw new Error('timed out waiting for hello + initial CRDT sync');

  const FILES = {
    // ---- success paths, one per language ----
    'ok_js.js': `const xs=[5,3,8,1]; console.log("js sum:", xs.reduce((a,b)=>a+b,0));`,
    'ok_py.py': `print("py ok:", 6*7)`,
    'ok_c.c': `#include <stdio.h>\nint main(){ printf("c ok: %d\\n", 123); return 0; }`,
    'ok_cpp.cpp': `#include <vector>\n#include <iostream>\nint main(){ std::vector<int> v{1,2,3}; int s=0; for(int x:v) s+=x; std::cout<<"cpp ok: "<<s<<"\\n"; }`,
    'ok_pl.pl': `print "perl ok: ", 7*6, "\\n";`,
    'ok_rs.rs': `fn main() { let mut s=0; for i in 1..=10 { s+=i; } println!("rust ok: {}", s); }`,
    // ---- failure paths ----
    'err_runtime_js.js': `throw new Error("boom-js");`,
    'err_runtime_py.py': `raise ValueError("boom-py")`,
    'err_compile_c.c': `int main(){ printf("no semicolon" return 0; }`,
    'err_compile_cpp.cpp': `int main(){ nonsense syntax here ]]}`,
    'err_compile_rs.rs': `fn main( { let x = ; }`,
    'err_runtime_pl.pl': `die "boom-perl\\n";`,
    // ---- timeout path (shared budget per stage) ----
    'loop_py.py': `while True:\n    pass`,
    'loop_js.js': `while(true){}`,
    'loop_c.c': `#include <stdio.h>\nint main(){ for(;;); }`,
    // ---- output cap path ----
    'flood_py.py': `for i in range(200000): print("x"*32)`,
    // ---- syntax checker cases ----
    'check_bad_js.js': `const a = {\n`,
    'check_ok_js.js': `const a = {x:1};\nconsole.log(a.x);`,
    'check_bad_py.py': `def f(:\n    pass`,
    'check_bad_rs.rs': `fn broken( {}`,
    'check_ok_rs.rs': `fn ok() -> i32 { 42 }\nfn main() { println!("{}", ok()); }`,
  };
  doc.transact(() => {
    for (const [p, content] of Object.entries(FILES)) {
      doc.getMap('files').set(p, 1);
      doc.getText(`file:${p}`).insert(0, content);
    }
  });
  const expectedFiles = Object.keys(FILES);
  const seeded = await waitFor(async () => {
    const info = await api(`/api/room?room=${ROOM}`);
    const present = new Set((info.data?.files || []).map((f) => f.path));
    return expectedFiles.every((f) => present.has(f));
  }, 15_000);
  if (!seeded) throw new Error('timed out waiting for seeded files to appear on server');

  console.log('\n[1] every language: success path');
  const r1 = await runFile('ok_js.js');
  ok('javascript runs', r1.data?.ok === true && (r1.data?.output || '').includes('js sum: 17'), JSON.stringify(r1.data).slice(0, 150));
  const r2 = await runFile('ok_py.py');
  ok('python runs', r2.data?.ok === true && (r2.data?.output || '').includes('py ok: 42'), JSON.stringify(r2.data).slice(0, 150));
  const r3 = await runFile('ok_c.c');
  ok('c compiles + runs', r3.data?.ok === true && (r3.data?.output || '').includes('c ok: 123'), JSON.stringify(r3.data).slice(0, 150));
  const r4 = await runFile('ok_cpp.cpp');
  ok('c++ compiles + runs (STL vector + range-for)', r4.data?.ok === true && (r4.data?.output || '').includes('cpp ok: 6'), JSON.stringify(r4.data).slice(0, 150));
  const r5 = await runFile('ok_pl.pl');
  ok('perl runs', r5.data?.ok === true && (r5.data?.output || '').includes('perl ok: 42'), JSON.stringify(r5.data).slice(0, 150));
  const r6 = await runFile('ok_rs.rs');
  ok('rust compiles + runs', r6.data?.ok === true && (r6.data?.output || '').includes('rust ok: 55'), JSON.stringify(r6.data).slice(0, 150));

  console.log('\n[2] failure paths: runtime errors report cleanly');
  const e1 = await runFile('err_runtime_js.js');
  ok('js runtime error → ok:false + message', e1.data?.ok === false && (e1.data?.output || '').includes('boom-js'), JSON.stringify(e1.data).slice(0, 150));
  const e2 = await runFile('err_runtime_py.py');
  ok('python exception → ok:false + traceback', e2.data?.ok === false && (e2.data?.output || '').includes('boom-py'), JSON.stringify(e2.data).slice(0, 150));
  const e3 = await runFile('err_runtime_pl.pl');
  ok('perl die → ok:false + message', e3.data?.ok === false && (e3.data?.output || '').includes('boom-perl'), JSON.stringify(e3.data).slice(0, 150));

  console.log('\n[3] failure paths: compile errors are labelled');
  const c1 = await runFile('err_compile_c.c');
  ok('c compile error labelled', c1.data?.ok === false && (c1.data?.output || '').startsWith('compile error:'), JSON.stringify(c1.data).slice(0, 120));
  const c2 = await runFile('err_compile_cpp.cpp');
  ok('c++ compile error labelled', c2.data?.ok === false && (c2.data?.output || '').startsWith('compile error:'), JSON.stringify(c2.data).slice(0, 120));
  const c3 = await runFile('err_compile_rs.rs');
  ok('rust compile error labelled', c3.data?.ok === false && (c3.data?.output || '').startsWith('compile error:'), JSON.stringify(c3.data).slice(0, 120));

  console.log('\n[4] timeouts: every language kills its process at 10s');
  for (const [f, lang] of [['loop_py.py', 'python'], ['loop_js.js', 'javascript'], ['loop_c.c', 'c']]) {
    const t0 = Date.now();
    const r = await runFile(f);
    const dt = Date.now() - t0;
    ok(`${lang} infinite loop → timedOut flag, ~10s wall (${dt}ms)`,
      r.data?.timedOut === true && r.data?.ok === false && dt > 9000 && dt < 20000,
      JSON.stringify(r.data).slice(0, 100));
  }

  console.log('\n[5] output cap: 200k lines of spam stays under 256KiB');
  const f1 = await runFile('flood_py.py');
  const outLen = (f1.data?.output || '').length;
  ok(`flood output capped (${outLen} bytes)`, f1.data?.ok === true && outLen > 0 && outLen <= 256 * 1024, `len=${outLen}`);

  console.log('\n[6] syntax checker (Problems)');
  const s1 = await api('/api/check', { room: ROOM, path: 'check_bad_js.js' });
  ok('bad js → 1 problem with a line number', (s1.data?.problems || []).length === 1 && s1.data.problems[0].line >= 1, JSON.stringify(s1.data).slice(0, 150));
  const s2 = await api('/api/check', { room: ROOM, path: 'check_ok_js.js' });
  ok('good js → no problems', (s2.data?.problems || []).length === 0);
  const s3 = await api('/api/check', { room: ROOM, path: 'check_bad_py.py' });
  ok('bad py → 1 problem', (s3.data?.problems || []).length === 1, JSON.stringify(s3.data).slice(0, 150));
  const s4 = await api('/api/check', { room: ROOM, path: 'check_bad_rs.rs' });
  ok('bad rs → 1 problem (rustc metadata check)', (s4.data?.problems || []).length >= 1, JSON.stringify(s4.data).slice(0, 150));
  const s5 = await api('/api/check', { room: ROOM, path: 'check_ok_rs.rs' });
  ok('good rs → no problems', (s5.data?.problems || []).length === 0, JSON.stringify(s5.data).slice(0, 150));
  const s6 = await api('/api/check-all', { room: ROOM });
  ok('check-all aggregates across the workspace', s6.data?.checked >= 8 && (s6.data?.problems || []).length >= 3, JSON.stringify(s6.data).slice(0, 150));

  console.log('\n[7] concurrency: 8 mixed-language runs at once');
  const burst = ['ok_js.js', 'ok_py.py', 'ok_c.c', 'ok_cpp.cpp', 'ok_pl.pl', 'ok_rs.rs', 'err_runtime_py.py', 'check_ok_js.js'];
  const t0 = Date.now();
  const results = await Promise.all(burst.map(runFile));
  const dt = Date.now() - t0;
  const goodCount = results.filter((r) => r.data?.ok === true).length;
  ok(`all 8 finished, ${goodCount} successes, ${dt}ms wall`, results.length === 8 && goodCount === 7 && dt < 30000,
    results.map((r) => r.data?.ok).join(','));

  console.log('\n[8] invalid input hardening');
  const bad1 = await runFile('does-not-exist.js');
  ok('missing file → 400 file not found', bad1.status === 400, JSON.stringify(bad1.data));
  const bad2 = await runFile('index.html');
  ok('html → 400 (preview only, not runnable)', bad2.status === 400, JSON.stringify(bad2.data));
  const bad3 = await api('/api/run', { room: ROOM, path: '../etc/passwd' });
  ok('path traversal rejected', bad3.status === 400, JSON.stringify(bad3.data));

  ws.close();
  console.log(`\n=== stress: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('stress crashed:', e); process.exit(1); });
