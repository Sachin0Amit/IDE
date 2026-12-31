// Replay-response cache suite for the CloudStudio room log:
//
//   node scripts/replay-cache.mjs   # assumes the server on :3000 (CS_DATA_DIR set)
//
// The /api/replay projection plus its JSON serialization is roughly half of
// a big-room replay request (~60-90 ms of server work at 15k events), and
// repeat opens of the Replay panel on an unchanged room used to pay it
// every time. The response body is now memoised per room, keyed on the log
// length: every append_log drops the entry, so a stale body can never be
// served. Both backends announce the outcome via the X-Replay-Cache header
// (miss = built now, hit = memoised), which makes the cache behaviour
// assertable without leaning on wall-clock timing alone.
//
// Verifies, on BOTH backends:
//   1. the first replay builds (X-Replay-Cache: miss) with the seeded count;
//   2. events and count are one consistent snapshot (count == events.length);
//   3. the projection shape is intact (id/ts/type on every event, chat text
//      preserved);
//   4. repeat replays are hits (X-Replay-Cache: hit) and byte-identical;
//   5. a burst of parallel replays is consistent (no torn body);
//   6. an append (checkpoint) invalidates: next replay is a miss with
//      count+1 and a different body, and the checkpoint event is the tail;
//   7. the new body re-memoises (miss then hit, identical);
//   8. cached repeats are measurably faster than the first build;
//   9. /api/replay/state cursor: first request is a miss with the files
//      snapshot matching a client-side replay of the same log;
//   10. same index again is a hit (X-Replay-State-Cache) and byte-identical;
//   11. forward steps are incremental misses with the correct per-index text;
//   12. an append invalidates the cursor: the same index rebuilds and the
//       rebuilt body is byte-identical to the incremental one (equivalence);
//   13. a backward request rebuilds to the correct earlier state;
//   14. an 8-way parallel state burst is consistent.
import * as fs from 'node:fs';
import * as path from 'node:path';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const FETCH_TIMEOUT_MS = 60_000;
const SUFFIX = Math.random().toString(36).slice(2, 8);
const ROOM = `replaybench-${SUFFIX}`;
const Y_EVENTS = Number(process.env.REPLAY_EVENTS) || 15000;
const CHAT_EVENTS = 40;

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getReplay() {
  const t0 = Date.now();
  const res = await fetch(`${HTTP}/api/replay?room=${encodeURIComponent(ROOM)}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  const ms = Date.now() - t0;
  let data = null;
  try { data = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, ms, text, data, ctype: res.headers.get('content-type') || '', cache: (res.headers.get('x-replay-cache') || '').toLowerCase() };
}

async function postCheckpoint(label) {
  const res = await fetch(`${HTTP}/api/checkpoint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: ROOM, label }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}

async function getState(index) {
  const t0 = Date.now();
  const res = await fetch(`${HTTP}/api/replay/state?room=${encodeURIComponent(ROOM)}&index=${index}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  const ms = Date.now() - t0;
  let data = null;
  try { data = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, ms, text, data, cache: (res.headers.get('x-replay-state-cache') || '').toLowerCase() };
}

// Build a realistic 15k-event room log on disk: real yjs CRDT deltas (so
// the cold load actually replays them) plus chat/system traffic. The room
// is created lazily by the server on the first request, so writing the
// JSONL before touching /api/replay seeds it deterministically.
function seedLog(dir) {
  return import('yjs').then((Y) => {
    const doc = new Y.Doc();
    const deltas = [];
    doc.on('update', (u) => deltas.push(Buffer.from(u).toString('base64')));
    // register the file in the workspace map exactly like a real session
    // would — otherwise the room looks empty and the server seeds demo
    // files on creation (extra log events, off-by-two counts)
    doc.getMap('files').set('bench.rs', 1);
    const text = doc.getText('file:bench.rs');
    for (let i = 0; i < Y_EVENTS; i++) text.insert(text.length, 'x');
    const ts = Date.now();
    const lines = [];
    const lineIsY = [];
    let chatEvery = Math.max(1, Math.floor(Y_EVENTS / CHAT_EVENTS));
    for (let i = 0; i < Y_EVENTS; i++) {
      lines.push(JSON.stringify({ type: 'y', actor: 'Seed', u: deltas[i], ts }));
      lineIsY.push(true);
      if (i % chatEvery === 0) {
        lines.push(JSON.stringify({ type: 'chat', actor: 'SeedUser', text: `seed message ${i}`, ts }));
        lineIsY.push(false);
      }
    }
    lines.push(JSON.stringify({ type: 'file', path: 'bench.rs', actor: 'SeedUser', ts }));
    lineIsY.push(false);
    const file = path.join(dir, 'rooms', `${ROOM}.jsonl`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    // y-event prefix counts by event id (ids are assigned 1..N in load
    // order), so the suite can compute the expected bench.rs text at any
    // replay index without trusting the server
    const yCountAt = new Array(lines.length + 1).fill(0);
    for (let j = 1; j <= lines.length; j++) yCountAt[j] = yCountAt[j - 1] + (lineIsY[j - 1] ? 1 : 0);
    return { expected: lines.length, bytes: fs.statSync(file).size, yCountAt };
  });
}

async function main() {
  const health = await (await fetch(`${HTTP}/api/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).json();
  ok('server healthy', Boolean(health?.ok ?? health?.rooms >= 0), JSON.stringify(health).slice(0, 120));

  const dir = process.env.CS_DATA_DIR;
  ok('CS_DATA_DIR available for seeding', Boolean(dir), String(dir));
  if (!dir) { console.error('replay-cache: CS_DATA_DIR is required (set by run-suites.sh)'); process.exit(1); }

  const seed = await seedLog(dir);
  ok('seed log written', seed.expected === Y_EVENTS + CHAT_EVENTS + 1 && seed.bytes > 100_000,
    JSON.stringify({ expected: seed.expected, bytes: seed.bytes }));

  // 1. first build
  const first = await getReplay();
  ok('first replay is a miss (built now)', first.status === 200 && first.cache === 'miss',
    JSON.stringify({ status: first.status, cache: first.cache }).slice(0, 120));
  ok('first replay carries the seeded count', first.data?.count === seed.expected,
    JSON.stringify({ count: first.data?.count, expected: seed.expected }));
  const firstMs = first.ms;
  console.log(`  measure  first replay (cold load + build + ${Math.round(first.text.length / 1024)} KB body): ${firstMs} ms`);

  // 2. one consistent snapshot
  ok('count matches events.length', first.data?.count === first.data?.events?.length,
    JSON.stringify({ count: first.data?.count, len: first.data?.events?.length }));

  // 3. projection shape
  const evs = first.data?.events || [];
  const badShape = evs.filter((e) => !(typeof e.id === 'number' && e.id > 0 && typeof e.ts === 'number' && typeof e.type === 'string'));
  ok('every event has id/ts/type', evs.length > 0 && badShape.length === 0, `bad: ${badShape.length}`);
  ok('chat projection keeps the text', evs.some((e) => e.type === 'chat' && typeof e.text === 'string' && e.text.includes('seed message')),
    JSON.stringify(evs.filter((e) => e.type === 'chat').slice(0, 1)));
  ok('y projection carries no payload', evs.every((e) => e.type !== 'y' || (e.u === undefined && e.path === null)),
    'u/path leaked into a y event');

  // 4. repeats are hits and byte-identical
  const repeats = [await getReplay(), await getReplay(), await getReplay()];
  ok('repeat replays are cache hits', repeats.every((r) => r.status === 200 && r.cache === 'hit'),
    JSON.stringify(repeats.map((r) => r.cache)));
  ok('repeat bodies byte-identical to the built body', repeats.every((r) => r.text === first.text),
    'body drifted on a hit');
  const repMedian = repeats.map((r) => r.ms).sort((a, b) => a - b)[1];
  console.log(`  measure  cached repeats: ${repeats.map((r) => r.ms).join('/')} ms (median ${repMedian} ms)`);
  ok('cached repeat is measurably faster than the first build', repMedian < firstMs * 0.6,
    JSON.stringify({ firstMs, repMedian }));

  // 5. parallel burst consistency
  const burst = await Promise.all(Array.from({ length: 8 }, () => getReplay()));
  ok('8-way parallel burst: all hits, all identical', burst.every((r) => r.status === 200 && r.cache === 'hit' && r.text === first.text),
    JSON.stringify(burst.map((r) => [r.status, r.cache, r.ms])));

  // 9-11, 13-14. /api/replay/state cursor. The expected text at any index
  // is computed from the seed's own y-event prefix counts, so every check
  // is an independent replay-equivalence assertion, not a self-comparison.
  // (deltas[0] is the files-map update, which adds no text — hence the -1.)
  const mid = Math.floor(seed.expected / 2);
  const expectText = (id) => 'x'.repeat(Math.max(0, seed.yCountAt[Math.max(0, Math.min(id, seed.yCountAt.length - 1))] - 1));
  const s1 = await getState(mid);
  ok('first state request is a miss (built now)', s1.status === 200 && s1.cache === 'miss',
    JSON.stringify({ status: s1.status, cache: s1.cache }).slice(0, 120));
  ok('state files match a client-side replay of the log',
    s1.data?.files?.['bench.rs'] === expectText(mid) && Object.keys(s1.data?.files || {}).join() === 'bench.rs',
    JSON.stringify({ keys: Object.keys(s1.data?.files || {}), len: s1.data?.files?.['bench.rs']?.length, want: expectText(mid).length }));
  const s2 = await getState(mid);
  ok('same index again is a hit, byte-identical', s2.cache === 'hit' && s2.text === s1.text,
    JSON.stringify({ cache: s2.cache, same: s2.text === s1.text }));
  console.log(`  measure  state miss ${s1.ms} ms vs hit ${s2.ms} ms`);
  ok('state hit is measurably faster than the miss', s2.ms < s1.ms * 0.6,
    JSON.stringify({ miss: s1.ms, hit: s2.ms }));
  const f1 = await getState(mid + 1);
  const f2 = await getState(mid + 2);
  ok('forward steps are incremental misses with the correct per-index text',
    f1.cache === 'miss' && f2.cache === 'miss'
      && f1.data?.files?.['bench.rs'] === expectText(mid + 1)
      && f2.data?.files?.['bench.rs'] === expectText(mid + 2),
    JSON.stringify([f1.cache, f2.cache, f1.data?.files?.['bench.rs']?.length, f2.data?.files?.['bench.rs']?.length]));
  const forwardText = f2.text;
  const backState = await getState(mid - 500);
  ok('backward request rebuilds to the correct earlier state',
    backState.cache === 'miss' && backState.data?.files?.['bench.rs'] === expectText(mid - 500),
    JSON.stringify({ cache: backState.cache, len: backState.data?.files?.['bench.rs']?.length }));
  const sBurst = await Promise.all(Array.from({ length: 8 }, () => getState(mid - 500)));
  ok('8-way parallel state burst: all 200, identical bodies',
    sBurst.every((r) => r.status === 200 && r.text === backState.text),
    JSON.stringify(sBurst.map((r) => [r.status, r.cache, r.ms])));

  // 6. append invalidates
  const cp = await postCheckpoint('replay-cache suite');
  ok('checkpoint appended', cp.status === 200 && Boolean(cp.data?.ok), JSON.stringify(cp.data).slice(0, 120));
  const after = await getReplay();
  ok('post-append replay is a miss with count+1', after.status === 200 && after.cache === 'miss' && after.data?.count === seed.expected + 1,
    JSON.stringify({ cache: after.cache, count: after.data?.count, expected: seed.expected + 1 }));
  ok('post-append body differs and checkpoint is the tail event',
    after.text !== first.text && after.data?.events?.at(-1)?.type === 'checkpoint',
    JSON.stringify(after.data?.events?.at(-1)).slice(0, 140));

  // 12. the same append invalidates the state cursor: the same index now
  // rebuilds from scratch, and the rebuilt body must be byte-identical to
  // the incremental pre-append body (incremental == full replay)
  const sAfter = await getState(mid + 2);
  ok('append invalidates the state cursor (rebuild equals the incremental body)',
    sAfter.cache === 'miss' && sAfter.text === forwardText,
    JSON.stringify({ cache: sAfter.cache, same: sAfter.text === forwardText }));

  // 7. re-memoise
  const again1 = await getReplay();
  const again2 = await getReplay();
  ok('new body re-memoises (miss then hit, identical)', again1.cache === 'hit' && again2.cache === 'hit' && again1.text === after.text && again2.text === again1.text,
    JSON.stringify([again1.cache, again2.cache]));

  // 8. content-type parity
  ok('content-type is application/json (both backends)', first.ctype.startsWith('application/json') && repeats.every((r) => r.ctype.startsWith('application/json')),
    JSON.stringify([first.ctype, repeats.map((r) => r.ctype)]));

  console.log(`\nreplay-cache: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('replay-cache crashed:', e); process.exit(1); });
