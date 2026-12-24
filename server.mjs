// Custom server: Next.js pages + HTTP API + WebSocket collaboration, all on
// a single port (the only port the preview gateway forwards).
import { createServer } from 'node:http';
import next from 'next';
import { attachWs } from './server/ws.mjs';
import { handleApi } from './server/api.mjs';

const dev = process.env.NODE_ENV !== 'production';
const bind = process.env.CS_BIND || '0.0.0.0';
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

server.on('close', () => {
  try { Promise.resolve(app.close?.()).catch(() => {}); } catch { /* ignore */ }
});

server.listen(port, bind, () => {
  console.log(`[cloudstudio] ready on http://${bind}:${port} (${dev ? 'dev' : 'prod'})`);
});
