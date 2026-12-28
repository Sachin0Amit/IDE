// Production static interceptor for the Node backend: serves /_next/static
// assets straight from memory with precompressed brotli/gzip variants,
// mirroring the Rust backend's ServeDir(precompressed_br/precompressed_gzip).
//
// Why: Next's production server compresses every static response on the fly
// (gzip only — no brotli), every time, for bytes that never change between
// builds. The same 330 KB chunk cost ~1.3-1.5 ms of server CPU per request
// and br-preferring clients fell back to 330 KB identity responses. This
// module compresses once at startup (brotli q9 + gzip level 9, the same
// levels scripts/export-build.mjs uses for the Rust server's static export),
// keeps the variants in a bounded in-memory map, and serves negotiated
// variants with immutable caching — the nginx gzip_static layout, in-memory.
//
// Discipline (same as every cache in this repo): a stale variant can never
// be served — each request stats the file and any size/mtime change rebuilds
// the entry; CS_STATIC_PRECOMPRESS=0 disables the module entirely (Next's
// own handler takes over, the pre-change behaviour); dev mode is untouched
// (HMR assets are not real files). Not-found paths fall through to Next so
// 404 behaviour stays identical.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import util from 'node:util';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_DIR = path.join(ROOT, '.next', 'static');
const PREFIX = '/_next/static/';
const CACHE_BYTES_MAX = 128 * 1024 * 1024; // hard cap on cached identity bytes
const BROTLI_QUALITY = 9; // matches scripts/export-build.mjs
const GZIP_LEVEL = 9;

const MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};
const COMPRESSIBLE = new Set(['.js', '.css', '.map', '.json', '.txt', '.html', '.svg']);

// Callback API wrapped with util.promisify: this Node build has no
// zlib.promises namespace and the bare zlib.* calls require a callback.
const brotliAsync = util.promisify(zlib.brotliCompress);
const gzipAsync = util.promisify(zlib.gzip);

export function staticEnabled() {
  return process.env.NODE_ENV === 'production' && process.env.CS_STATIC_PRECOMPRESS !== '0';
}

// Entries: absPath -> { statKey, identity, br, gz, etag, type }
const cache = new Map();
const pending = new Map(); // absPath -> Promise<entry> (dedupes concurrent loads)
let cacheBytes = 0;

const statKeyOf = (st) => `${st.size}:${st.mtimeMs}`;

async function buildEntry(abs, st) {
  const identity = fs.readFileSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const entry = {
    statKey: statKeyOf(st),
    identity,
    br: null,
    gz: null,
    etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs * 1e3).toString(16)}"`,
    type: MIME[ext] || 'application/octet-stream',
  };
  if (COMPRESSIBLE.has(ext) && identity.length > 0) {
    const params = { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY };
    [entry.br, entry.gz] = await Promise.all([
      brotliAsync(identity, { params }),
      gzipAsync(identity, { level: GZIP_LEVEL }),
    ]);
  }
  return entry;
}

// Load + cache one file. Concurrent requests for the same cold file share
// one in-flight build instead of compressing it twice.
async function loadEntry(abs, st) {
  const key = statKeyOf(st);
  const existing = cache.get(abs);
  if (existing && existing.statKey === key) return existing;
  let pr = pending.get(abs);
  if (!pr) {
    pr = buildEntry(abs, st)
      .then((entry) => {
        pending.delete(abs);
        if (cacheBytes + entry.identity.length <= CACHE_BYTES_MAX) {
          cache.set(abs, entry);
          cacheBytes += entry.identity.length;
        }
        return entry;
      })
      .catch((err) => {
        pending.delete(abs);
        throw err;
      });
    pending.set(abs, pr);
  }
  return pr;
}

function listFiles(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}

// Compress every static asset once, before the server starts accepting
// connections — the runtime serving path is then a pure memory hit, exactly
// like the Rust backend that reads build-time .br/.gz siblings. One file per
// await keeps individual awaits small; total startup cost is ~1-3 s.
export async function prewarmStatic() {
  if (!staticEnabled() || !fs.existsSync(STATIC_DIR)) return;
  const files = listFiles(STATIC_DIR, []);
  for (const abs of files) {
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      await loadEntry(abs, st);
    } catch { /* unreadable file: served lazily or by Next as before */ }
  }
}

// Returns true when the request was served (or answered 304); false = fall
// through to the Next.js handler.
export async function serveStatic(req, res, url) {
  if (!staticEnabled()) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const pathname = url.pathname;
  if (!pathname.startsWith(PREFIX) || pathname.length <= PREFIX.length) return false;

  // Containment: the resolved path must stay inside .next/static.
  const rel = pathname.slice(PREFIX.length);
  const abs = path.resolve(STATIC_DIR, rel);
  if (abs !== STATIC_DIR && !abs.startsWith(STATIC_DIR + path.sep)) return false;

  let st;
  try { st = fs.statSync(abs); } catch { return false; } // Next answers 404
  if (!st.isFile()) return false;

  let entry;
  try {
    entry = await loadEntry(abs, st);
  } catch { return false; }

  const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
  const enc = entry.br && ae.includes('br') ? 'br' : entry.gz && ae.includes('gzip') ? 'gzip' : null;
  const body = enc === 'br' ? entry.br : enc === 'gzip' ? entry.gz : entry.identity;

  // Immutable, content-addressed build assets: ETag + If-None-Match 304.
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, {
      ETag: entry.etag,
      'Cache-Control': 'public, max-age=31536000, immutable',
      Vary: 'Accept-Encoding',
    });
    res.end();
    return true;
  }

  const headers = {
    'Content-Type': entry.type,
    'Content-Length': body.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
    Vary: 'Accept-Encoding',
    ETag: entry.etag,
  };
  if (enc) headers['Content-Encoding'] = enc;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}
