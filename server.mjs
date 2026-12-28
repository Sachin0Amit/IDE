// Custom server: Next.js pages + HTTP API + WebSocket collaboration, all on
// a single port (the only port the preview gateway forwards).
import { createServer } from 'node:http';
import next from 'next';
import { attachWs } from './server/ws.mjs';
import { handleApi } from './server/api.mjs';
import { serveStatic, prewarmStatic } from './server/static.mjs';

const dev = process.env.NODE_ENV !== 'production';
// Loopback only by default; set CS_BIND=0.0.0.0 explicitly for LAN access.
const bind = process.env.CS_BIND || '127.0.0.1';
const port = Number(process.env.PORT) || 3000;
const app = next({ dev, hostname: bind, port });
const handle = app.getRequestHandler();

await app.prepare();

const server = createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://sandbox');
  } catch {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
    }
    return;
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (!res.headersSent) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    }
    // Production: immutable /_next/static assets come from the in-memory
    // precompressed store (brotli/gzip variants, built once at startup);
    // anything else falls through to Next. Dev mode is untouched.
    if (await serveStatic(req, res, url)) return;
    await handle(req, res);
  } catch (err) {
    console.error('[cloudstudio] request error:', err?.message || err);
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  }
});

attachWs(server);

// Compress the static variants once, before accepting connections (no-op in
// dev and when CS_STATIC_PRECOMPRESS=0).
await prewarmStatic();

server.on('close', () => {
  try { Promise.resolve(app.close?.()).catch(() => {}); } catch { /* ignore */ }
});

server.listen(port, bind, () => {
  console.log(`[cloudstudio] ready on http://${bind}:${port} (${dev ? 'dev' : 'prod'})`);
});
