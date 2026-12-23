// HTTP API for the studio. Everything runs in the custom server process so it
// shares room state with the WebSocket hub.
import { getRoom } from './rooms.mjs';
import { runCode, languageFor, checkSyntax } from './runner.mjs';
import { runTerminalCommand } from './terminal.mjs';
import { agentTurn } from './agent.mjs';

export async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /api/health') return json(res, 200, { ok: true });
    if (route === 'GET /api/room') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, {
        room: room.name,
        files: room.filePaths().map((p) => ({ path: p, language: languageFor(p) })),
        checkpoints: room.checkpoints(),
        chat: room.chatHistory(80),
        eventCount: room.log.length,
      });
    }
    if (route === 'POST /api/run') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const p = String(body.path || '');
      if (!room.filePaths().includes(p)) return json(res, 400, { error: 'file not found' });
      const language = languageFor(p);
      if (!language || language === 'html') return json(res, 400, { error: 'only javascript/python files can run' });
      const r = await runCode({ language, path: p, files: room.filesSnapshot() });
      broadcastExec(room, p, r, body.name || 'user');
      return json(res, 200, r);
    }
    if (route === 'POST /api/agent') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const message = String(body.message || '').slice(0, 4000);
      if (!message.trim()) return json(res, 400, { error: 'message required' });
      if (body.activeFile) room.lastActiveFile = String(body.activeFile);
      // fire and forget: progress arrives over the websocket
      agentTurn(room, message, { mode: body.mode === 'ask' ? 'ask' : 'agent' }).catch((e) => {
        console.error('agent error:', e.message);
        const err = room.appendLog({ type: 'chat', role: 'ai', author: 'AI Agent', text: `Agent error: ${e.message}` });
        room.broadcastJson({ t: 'chat', msg: { id: err.id, ts: err.ts, type: 'chat', role: 'ai', author: 'AI Agent', text: err.text } });
        room.broadcastJson({ t: 'agent-done' });
      });
      return json(res, 202, { ok: true });
    }
    if (route === 'POST /api/terminal') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const r = await runTerminalCommand(room, body.cmd);
      return json(res, 200, r);
    }
    if (route === 'POST /api/check') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const p = String(body.path || '');
      if (!room.filePaths().includes(p)) return json(res, 404, { error: 'file not found' });
      const r = await checkSyntax({ path: p, files: room.filesSnapshot() });
      return json(res, 200, r);
    }
    if (route === 'POST /api/check-all') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const files = room.filePaths().filter((p) => /\.(js|mjs|cjs|py)$/i.test(p)).slice(0, 30);
      const snapshot = room.filesSnapshot();
      const problems = [];
      for (const p of files) {
        const r = await checkSyntax({ path: p, files: snapshot });
        problems.push(...(r.problems || []));
      }
      return json(res, 200, { problems, checked: files.length });
    }
    if (route === 'POST /api/checkpoint') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const e = room.saveCheckpoint(String(body.label || 'checkpoint').slice(0, 60));
      return json(res, 200, { ok: true, id: e.id, checkpoints: room.checkpoints() });
    }
    if (route === 'GET /api/checkpoints') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { checkpoints: room.checkpoints() });
    }
    if (route === 'GET /api/replay') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { events: room.replayEvents(), count: room.log.length });
    }
    if (route === 'GET /api/replay/state') {
      const room = getRoom(url.searchParams.get('room'));
      const index = Number(url.searchParams.get('index'));
      return json(res, 200, { files: room.stateAtIndex(Number.isFinite(index) ? index : 0) });
    }
    if (route === 'GET /api/preview') {
      const room = getRoom(url.searchParams.get('room'));
      const p = String(url.searchParams.get('path') || 'index.html');
      const html = room.filePaths().includes(p) ? room.fileText(p) : '<h1>no preview</h1>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('api error:', route, e.message);
    return json(res, 500, { error: e.message });
  }
}

function broadcastExec(room, p, r, actor) {
  const e = room.appendLog({
    type: 'exec', actor, path: p, ok: r.ok,
    output: (r.output || '').slice(0, 8000), durationMs: r.durationMs,
  });
  room.broadcastJson({ t: 'exec', msg: { id: e.id, ts: e.ts, type: 'exec', actor, path: p, ok: r.ok, output: e.output, durationMs: r.durationMs } });
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
