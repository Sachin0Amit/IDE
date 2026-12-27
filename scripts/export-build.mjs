// Static export build for the Rust backend: emits out/ which the single
// server binary serves. (Kept as a script so the env var works everywhere.)
//
// After `next build` succeeds, every compressible asset gets precompressed
// siblings written next to it (asset.js -> asset.js.gz + asset.js.br, the
// nginx gzip_static / brotli_static layout). The Rust backend's ServeDir is
// configured with precompressed_gzip()/precompressed_brotli(), so a client
// that accepts the encoding is served the stored bytes directly — no
// per-request compression CPU — and build-time brotli q9 is also smaller on
// the wire than the on-the-fly q5 default. Next.js's own production server
// (the legacy Node fallback) keeps its built-in on-the-fly gzip; only the
// Rust static service consumes these variants.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');

if (!fs.existsSync(nextBin)) {
  console.error(`error: Next.js CLI not found at ${nextBin} — run npm install first`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [nextBin, 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CS_EXPORT: '1' },
});
if (result.error) {
  console.error(`error: failed to run next build: ${result.error.message}`);
  process.exit(1);
}
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);

// ---- precompress the export ------------------------------------------------
// Text formats where compression always pays. Binary formats that are
// already compressed (woff2/images/media) are skipped: recompressing them
// wastes build time and can even grow the file.
const COMPRESSIBLE = new Set([
  '.html', '.js', '.css', '.json', '.map', '.svg', '.txt', '.xml', '.md',
  '.webmanifest', '.csv',
]);
const MIN_BYTES = 1024; // below this the encoded sibling would be near-noise
const brotliOpts = {
  params: {
    // Build-time, so a strong setting is affordable (nginx brotli_static
    // convention: quality 9 for static files; 11 is marginal extra ratio
    // for seconds of extra build time on this asset set).
    [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
  },
};

function collect(dir, files) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collect(p, files);
    else files.push(p);
  }
  return files;
}

const outDir = path.join(root, 'out');
const files = collect(outDir, []);
let nBr = 0, nGz = 0;
let plainBytes = 0, brBytes = 0, gzBytes = 0;
for (const file of files) {
  const stat = fs.statSync(file);
  if (stat.size < MIN_BYTES) continue;
  if (!COMPRESSIBLE.has(path.extname(file).toLowerCase())) continue;
  const plain = fs.readFileSync(file);
  fs.writeFileSync(file + '.br', zlib.brotliCompressSync(plain, brotliOpts));
  fs.writeFileSync(file + '.gz', zlib.gzipSync(plain, { level: 9 }));
  nBr++; nGz++;
  plainBytes += plain.length;
  brBytes += fs.statSync(file + '.br').size;
  gzBytes += fs.statSync(file + '.gz').size;
}
const kb = (n) => (n / 1024).toFixed(0) + ' KB';
if (nBr) {
  console.log(`precompressed ${nBr} assets under out/: brotli ${kb(plainBytes)} -> ${kb(brBytes)} (-${(100 - (brBytes / plainBytes) * 100).toFixed(0)}%), gzip -> ${kb(gzBytes)}`);
} else {
  console.log('precompress: no compressible assets found under out/ (nothing written)');
}
