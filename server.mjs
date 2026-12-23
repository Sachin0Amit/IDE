// Custom server: Next.js pages + HTTP API + WebSocket collaboration, all on
// port 3000 (the only port the preview gateway forwards).
import { createServer } from 'node:http';
import next from 'next';
import { attachWs } from './server/ws.mjs';
import { handleApi } from './server/api.mjs';

const dev = process.env.NODE_ENV !== 'production';
const app = next({ dev, hostname: '0.0.0.0', port: 3000 });
const handle = app.getRequestHandler();

await app.prepare();

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://sandbox');
  if (url.pathname.startsWith('/api/')) {
    await handleApi(req, res, url);
    return;
  }
  handle(req, res);
});

attachWs(server);

server.listen(3000, '0.0.0.0', () => {
  console.log(`[cloudstudio] ready on http://0.0.0.0:3000 (${dev ? 'dev' : 'prod'})`);
});
