// Static-asset serving bench: measures what the static layer of the running
// backend costs per request, so precompressed (.br/.gz) variants can be
// compared against on-the-fly compression (the nginx gzip_static argument).
//
//   node scripts/bench-static.mjs            # server must be on :3000
//   BENCH_CPU_N=200 node scripts/bench-static.mjs
//
// Three measurements per asset:
//   SIZE   — raw wire bytes + Content-Encoding for identity / gzip / brotli
//            (node:http, NOT fetch — undici transparently decompresses and
//            would hide the wire size)
//   CPU    — server-side utime+stime delta (/proc/<pid>/stat) across N
//            sequential requests of the largest JS chunk, brotli vs identity
//   BURST  — wall time for BENCH_BURST requests at BENCH_CONC concurrency
// Plus a correctness guard: the decompressed brotli response must be
// byte-identical to the identity response.
//
// The backend rate-limits 240 requests / 10 s / IP, so the bench spaces its
// phases 10.5 s apart and keeps each phase under the cap.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'out');
const CPU_N = Number(process.env.BENCH_CPU_N) || 60;
const BURST = Number(process.env.BENCH_BURST) || 64;
const CONC = Number(process.env.BENCH_CONC) || 16;
const SAFE_GAP_MS = Number(process.env.BENCH_GAP_MS) || 10500;

function fail(msg) { console.error('bench-static: ' + msg); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Raw HTTP GET — returns exactly the bytes on the wire.
function getRaw(urlPath, acceptEnc) {
  return new Promise((resolve, reject) => {
    const req = http.request(HTTP + urlPath, {
      headers: acceptEnc ? { 'Accept-Encoding': acceptEnc } : {},
    }, (res) => {
      if (res.statusCode === 429) { reject(new Error('rate limited (429) — raise BENCH_GAP_MS')); return; }
      if (res.statusCode !== 200) { reject(new Error(`${urlPath} -> HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        buf: Buffer.concat(chunks),
        enc: res.headers['content-encoding'] || null,
        cl: res.headers['content-length'] || null,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function serverPid() {
  try {
    const out = execSync(
      "pgrep -f cloudstudio-server || pgrep -f 'node server.mjs'",
      { encoding: 'utf8' },
    ).trim().split('\n')[0];
    return Number(out) || null;
  } catch { return null; }
}

function cpuMs(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  // fields 14 (utime) + 15 (stime), clock ticks; take everything after the
  // comm field, which can contain spaces.
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return ((Number(rest[11]) + Number(rest[12])) / 100) * 1000; // assume 100 Hz
}

const kb = (n) => (n / 1024).toFixed(1) + ' KB';

async function main() {
  if (!fs.existsSync(OUT)) fail('out/ missing — run npm run build first');
  const staticDir = path.join(OUT, '_next', 'static');
  if (!fs.existsSync(staticDir)) fail('out/_next/static missing');

  const all = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else all.push(p);
    }
  };
  walk(staticDir);
  const plain = all.filter((p) => !p.endsWith('.br') && !p.endsWith('.gz'));
  const js = plain.filter((p) => p.endsWith('.js'));
  const css = plain.filter((p) => p.endsWith('.css'));
  js.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  const urlOf = (p) => '/_next/static' + p.slice(staticDir.length);
  const targets = js.slice(0, 3).map(urlOf);
  if (css.length) {
    css.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    targets.push(urlOf(css[0]));
  }
  if (!targets.length) fail('no static assets found');

  const bigPath = path.join(OUT, targets[0]);
  const variants = ['.br', '.gz'].filter((v) => fs.existsSync(bigPath + v));
  console.log(`static bench against ${HTTP}`);
  console.log(`  assets: ${plain.length} files, ${variants.length ? 'precompressed variants PRESENT (' + variants.join(',') + ')' : 'no precompressed variants (on-the-fly compression)'}`);
  console.log(`  largest JS: ${targets[0]} (plain ${kb(fs.statSync(bigPath).size)})`);

  console.log('=== SIZE (raw wire bytes) ===');
  for (const t of targets.slice(0, 2)) {
    const id = await getRaw(t, null);
    const gz = await getRaw(t, 'gzip');
    const br = await getRaw(t, 'br');
    console.log(`  ${path.basename(t)}: identity ${kb(id.buf.length)} / gzip ${kb(gz.buf.length)} (enc=${gz.enc}) / brotli ${kb(br.buf.length)} (enc=${br.enc})`);
    if (br.enc === 'br' && !zlib.brotliDecompressSync(br.buf).equals(id.buf)) {
      fail(`brotli response for ${t} does not decompress to the identity bytes`);
    }
    if (gz.enc === 'gzip' && !zlib.gunzipSync(gz.buf).equals(id.buf)) {
      fail(`gzip response for ${t} does not decompress to the identity bytes`);
    }
  }

  const pid = serverPid();
  if (!pid) { console.log('server pid not found — skipping CPU/burst measurements'); return; }

  await sleep(SAFE_GAP_MS);
  console.log(`=== CPU over ${CPU_N} sequential requests of the largest chunk ===`);
  const t = targets[0];
  for (let i = 0; i < 3; i++) await getRaw(t, 'br'); // warm connection + OS page cache
  for (const enc of ['br', null]) {
    const c0 = cpuMs(pid);
    for (let i = 0; i < CPU_N; i++) await getRaw(t, enc);
    const c1 = cpuMs(pid);
    console.log(`  accept-encoding=${enc || 'identity'}: ${((c1 - c0) / CPU_N).toFixed(2)} ms CPU/request (${(c1 - c0).toFixed(0)} ms total)`);
    await sleep(SAFE_GAP_MS);
  }

  console.log(`=== BURST (${BURST} requests, concurrency ${CONC}, brotli) ===`);
  let done = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (done < BURST) { done++; await getRaw(t, 'br'); }
  }));
  const wall = performance.now() - t0;
  console.log(`  ${wall.toFixed(0)} ms total, ${(BURST / (wall / 1000)).toFixed(0)} req/s`);
}

main().catch((e) => { console.error('bench crashed:', e); process.exit(1); });
