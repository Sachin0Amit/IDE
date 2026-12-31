// Doc-snapshot cold-load suite for the CloudStudio room log:
//
//   node scripts/doc-snapshot.mjs   # assumes the server on :3000 (CS_DATA_DIR set)
//
// Rooms keep an append-only JSONL event log; a <room>.snap sidecar stores the
// doc state (a portable yjs/yrs v1 state update) plus the log length it
// covers. A cold load applies that ONE update and replays only the tail after
// the snapshot point, instead of replaying the whole history. Snapshots are
// written at checkpoints and at graceful shutdown; the load trusts a snapshot
// only when its covered prefix is really a prefix of this log (logs are
// append-only, ids are assigned by position, so logLen <= len pins the
// history) — anything longer, foreign or corrupt falls back to the full
// replay, which stays the source of truth.
//
// Verifies, on BOTH backends:
//   1. a checkpoint writes a parsable <room>.snap whose logLen/lastId match
//      the live log (replay count + tail id);
//   2. the server-written snapshot decodes (client-side, via yjs) to the
//      exact workspace state;
//   3. eviction + re-open reloads the room from disk through the snapshot
//      and serves the exact same files and full replay count;
//   4. a snapshot covering only a PREFIX of the log restores the snapshot
//      state and replays the tail — final files match the full replay;
//   5. a foreign (too-long) snapshot is ignored — full replay, correct files;
//   6. a corrupt snapshot is ignored — full replay, correct files;
//   7. a yjs-produced full-log snapshot loads on BOTH backends (portability).
import * as fs from 'node:fs';
import * as path from 'node:path';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const FETCH_TIMEOUT_MS = 60_000;
const SUFFIX = Math.random().toString(36).slice(2, 8);
const Y_EVENTS = Number(process.env.SNAP_EVENTS) || 3000;
const EVICT_FILLERS = 205;

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(urlPath, body) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let data = null;
  try { data = await res.json(); } catch { /* leave null */ }
  return { status: res.status, data };
}

// Seed a room log: real yjs CRDT deltas + chat traffic; the server assigns
// ids by position at load (line k -> id k). deltas[0] is the files-map
// update (no text), so the final text is Y_EVENTS-1 chars. Returns the
// per-line delta/isY alignment so the suite can build snapshot fixtures
// client-side without trusting the server.
async function seedLog(dir, room, yEvents) {
  const Y = await import('yjs');
  const doc = new Y.Doc();
  const deltas = [];
  doc.on('update', (u) => deltas.push(Buffer.from(u).toString('base64')));
  doc.getMap('files').set('bench.rs', 1);
  const text = doc.getText('file:bench.rs');
  for (let i = 0; i < yEvents; i++) text.insert(text.length, 'x');
  const ts = Date.now();
  const lines = [];
  const isY = [];
  const chatEvery = Math.max(1, Math.floor(yEvents / 10));
  for (let i = 0; i < yEvents; i++) {
    lines.push(JSON.stringify({ type: 'y', actor: 'Seed', u: deltas[i], ts }));
    isY.push(true);
    if (i % chatEvery === 0) {
      lines.push(JSON.stringify({ type: 'chat', actor: 'SeedUser', text: `seed ${i}`, ts }));
      isY.push(false);
    }
  }
  const file = path.join(dir, 'rooms', `${room}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { Y, doc, deltas, isY, lines: lines.length, textChars: yEvents - 1 };
}

// Snapshot fixture: yjs state after replaying exactly the y-deltas written in
// the first `cover` log lines (the k-th y line carries deltas[yIdx], the same
// alignment seedLog wrote into the JSONL). Producer is yjs, so loading it on
// either backend proves cross-producer portability.
function writeSnapFixture(dir, room, seed, cover) {
  const Y = seed.Y;
  const d = new Y.Doc();
  let yIdx = 0;
  for (let k = 0; k < Math.min(cover, seed.isY.length); k++) {
    if (seed.isY[k]) {
      Y.applyUpdate(d, Buffer.from(seed.deltas[yIdx], 'base64'));
      yIdx++;
    }
  }
  const u = Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64');
  fs.writeFileSync(path.join(dir, 'rooms', `${room}.snap`),
    JSON.stringify({ v: 1, logLen: cover, lastId: cover, ts: Date.now(), u }));
}

const yCharsIn = (seed, cover) => {
  let n = 0;
  for (let k = 0; k < Math.min(cover, seed.isY.length); k++) if (seed.isY[k]) n++;
  return Math.max(0, n - 1); // deltas[0] (files map) carries no text
};

async function stateAt(room, index) {
  const { status, data } = await api(`/api/replay/state?room=${encodeURIComponent(room)}&index=${index}`);
  return { status, files: data?.files || null };
}

async function main() {
  const health = await (await fetch(`${HTTP}/api/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).json();
  ok('server healthy', Boolean(health?.ok ?? health?.rooms >= 0), JSON.stringify(health).slice(0, 120));

  const dir = process.env.CS_DATA_DIR;
  ok('CS_DATA_DIR available', Boolean(dir), String(dir));
  if (!dir) { console.error('doc-snapshot: CS_DATA_DIR is required (set by run-suites.sh)'); process.exit(1); }

  // 1-2. checkpoint writes a parsable snapshot matching the live log
  const S1 = `snap-ck-${SUFFIX}`;
  const seed1 = await seedLog(dir, S1, Y_EVENTS);
  const ck = await api('/api/checkpoint', { room: S1, label: 'doc-snapshot suite' });
  ok('checkpoint accepted', ck.status === 200 && Boolean(ck.data?.ok), JSON.stringify(ck.data).slice(0, 120));
  await sleep(50);
  const snapFile = path.join(dir, 'rooms', `${S1}.snap`);
  ok('checkpoint wrote a .snap sidecar', fs.existsSync(snapFile), snapFile);
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  const replay = await api(`/api/replay?room=${encodeURIComponent(S1)}`);
  const count = replay.data?.count ?? 0;
  const tailId = replay.data?.events?.at(-1)?.id ?? 0;
  ok('snapshot logLen/lastId match the live log',
    snap.logLen === count && snap.lastId === tailId && count === seed1.lines + 1,
    JSON.stringify({ snapLen: snap.logLen, snapLast: snap.lastId, count, tailId, seeded: seed1.lines + 1 }));
  const decoded = await import('yjs').then((Y) => {
    const d = new Y.Doc();
    Y.applyUpdate(d, Buffer.from(snap.u, 'base64'));
    return d.getText('file:bench.rs').toString();
  });
  ok('server-written snapshot decodes to the exact workspace state',
    decoded.length === seed1.textChars && /^x+$/.test(decoded),
    JSON.stringify({ len: decoded.length, want: seed1.textChars }));

  // 3. eviction + re-open: the room reloads from disk through the snapshot
  const lastId1 = count; // ids are positional: the tail id == the event count
  const before = await stateAt(S1, lastId1);
  ok('pre-eviction state is the seeded workspace', before.status === 200
    && before.files?.['bench.rs']?.length === seed1.textChars,
  JSON.stringify({ len: before.files?.['bench.rs']?.length }));
  for (let i = 0; i < EVICT_FILLERS; i++) {
    await api(`/api/checkpoints?room=snapfill-${SUFFIX}-${i}`);
    await sleep(50); // pace under the backend rate limit (240 req / 10 s / IP)
  }
  await sleep(300); // let the eviction pass settle
  const afterEvict = await stateAt(S1, lastId1);
  ok('room survives eviction and reloads through the snapshot with identical files',
    afterEvict.status === 200 && afterEvict.files?.['bench.rs'] === before.files?.['bench.rs'],
    JSON.stringify({ status: afterEvict.status, len: afterEvict.files?.['bench.rs']?.length }));
  const replay2 = await api(`/api/replay?room=${encodeURIComponent(S1)}`);
  ok('full log preserved across the snapshot reload (replay count unchanged)',
    replay2.data?.count === count, JSON.stringify({ before: count, after: replay2.data?.count }));

  // 4. prefix snapshot + tail replay
  const S2 = `snap-tail-${SUFFIX}`;
  const seed2 = await seedLog(dir, S2, Y_EVENTS);
  const cover = Math.floor(seed2.lines / 2);
  writeSnapFixture(dir, S2, seed2, cover);
  const tail = await stateAt(S2, seed2.lines);
  ok('prefix snapshot + tail replay restore the full document',
    tail.status === 200 && tail.files?.['bench.rs']?.length === seed2.textChars,
    JSON.stringify({ status: tail.status, len: tail.files?.['bench.rs']?.length, want: seed2.textChars }));
  const midState = await stateAt(S2, cover);
  ok('replay-state at the snapshot boundary matches the covered prefix',
    midState.status === 200 && midState.files?.['bench.rs']?.length === yCharsIn(seed2, cover),
    JSON.stringify({ len: midState.files?.['bench.rs']?.length, want: yCharsIn(seed2, cover) }));

  // 5. foreign (too-long) snapshot is ignored
  const S3 = `snap-foreign-${SUFFIX}`;
  await seedLog(dir, S3, Y_EVENTS);
  fs.writeFileSync(path.join(dir, 'rooms', `${S3}.snap`),
    JSON.stringify({ v: 1, logLen: Y_EVENTS + 500, lastId: Y_EVENTS + 500, ts: Date.now(), u: snap.u }));
  const s3 = await stateAt(S3, Y_EVENTS + 10);
  ok('foreign (too-long) snapshot ignored — full replay is correct',
    s3.status === 200 && s3.files?.['bench.rs']?.length === Y_EVENTS - 1,
    JSON.stringify({ status: s3.status, len: s3.files?.['bench.rs']?.length }));

  // 6. corrupt snapshot is ignored
  const S4 = `snap-bad-${SUFFIX}`;
  await seedLog(dir, S4, Y_EVENTS);
  fs.writeFileSync(path.join(dir, 'rooms', `${S4}.snap`), 'this is not json {{{');
  const s4 = await stateAt(S4, Y_EVENTS + 10);
  ok('corrupt snapshot ignored — full replay is correct',
    s4.status === 200 && s4.files?.['bench.rs']?.length === Y_EVENTS - 1,
    JSON.stringify({ status: s4.status, len: s4.files?.['bench.rs']?.length }));

  // 7. yjs-produced full-log snapshot (portability fixture)
  const S5 = `snap-yjs-${SUFFIX}`;
  const seed5 = await seedLog(dir, S5, Y_EVENTS);
  writeSnapFixture(dir, S5, seed5, seed5.lines);
  const s5 = await stateAt(S5, seed5.lines);
  ok('yjs-produced snapshot loads on this backend (portability)',
    s5.status === 200 && s5.files?.['bench.rs']?.length === seed5.textChars,
    JSON.stringify({ status: s5.status, len: s5.files?.['bench.rs']?.length }));

  console.log(`\ndoc-snapshot: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('doc-snapshot crashed:', e); process.exit(1); });
