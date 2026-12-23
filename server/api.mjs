// HTTP API for the studio. Everything runs in the custom server process so it
// shares room state with the WebSocket hub.
import { getRoom } from './rooms.mjs';
import { runCode, languageFor, checkSyntax } from './runner.mjs';
import { runTerminalCommand } from './terminal.mjs';
import { agentTurn } from './agent.mjs';
import { startDemo, stopDemo } from './demo.mjs';
import {
  register, login, createSession, userForToken, destroySession,
  cookieFromReq, SESSION_COOKIE,
} from './auth.mjs';
import { publicConfig, setProvider, setActive, testProvider, chatCompletion, PROVIDERS } from './ai-hub.mjs';
import { spawnAgent, agentRoster, stopAgent, stopAllAgents } from './agents.mjs';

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
    // ---------- auth ----------
    const sendSession = (res, username, user) => {
      const token = createSession(username);
      res.setHeader('Set-Cookie',
        `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`);
      return json(res, 200, { ok: true, user });
    };

    if (route === 'GET /api/auth/me') {
      const user = userForToken(cookieFromReq(req, SESSION_COOKIE));
      return json(res, 200, { user });
    }
    if (route === 'POST /api/auth/register') {
      const body = await readBody(req);
      const r = register(body.username, body.password);
      if (r.error) return json(res, 200, { ok: false, error: r.error });
      return sendSession(res, r.user.username, r.user);
    }
    if (route === 'POST /api/auth/login') {
      const body = await readBody(req);
      const r = login(body.username, body.password);
      if (r.error) return json(res, 200, { ok: false, error: r.error });
      return sendSession(res, r.user.username, r.user);
    }
    if (route === 'POST /api/auth/logout') {
      destroySession(cookieFromReq(req, SESSION_COOKIE));
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
      return json(res, 200, { ok: true });
    }

    // ---------- AI hub ----------
    if (route === 'GET /api/ai/providers') {
      return json(res, 200, { ...publicConfig(), known: Object.values(PROVIDERS).map((p) => p.id) });
    }
    if (route === 'POST /api/ai/providers') {
      const body = await readBody(req);
      if (body.active) setActive(body.active.provider, body.active.model);
      if (body.provider && body.patch) setProvider(body.provider, body.patch);
      return json(res, 200, { ok: true, ...publicConfig() });
    }
    if (route === 'POST /api/ai/test') {
      const body = await readBody(req);
      try {
        const r = await testProvider(body.provider);
        return json(res, 200, r);
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message });
      }
    }
    if (route === 'POST /api/ai/chat') {
      const body = await readBody(req);
      try {
        const text = await chatCompletion({
          provider: body.provider, model: body.model,
          messages: body.messages || [],
        });
        return json(res, 200, { ok: true, text });
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message });
      }
    }
    if (route === 'GET /api/ai/agents') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { agents: agentRoster(room), bridge: !!room.bridge });
    }
    if (route === 'POST /api/ai/agents') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const task = String(body.task || '').trim();
      if (!task) return json(res, 400, { error: 'task required' });
      const agent = spawnAgent(room, {
        task: task.slice(0, 4000),
        provider: body.provider, model: body.model,
        name: body.name, mode: body.mode === 'ask' ? 'ask' : 'agent',
        speed: body.speed,
      });
      return json(res, 200, { ok: true, agent: { id: agent.id, name: agent.name, color: agent.color } });
    }
    if (route === 'POST /api/ai/agents/stop') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      if (body.all) stopAllAgents(room);
      else stopAgent(room, body.id);
      return json(res, 200, { ok: true, agents: agentRoster(room) });
    }
    if (route === 'POST /api/ai/policy') {
      const body = await readBody(req);
      const room = getRoom(body.room || 'studio');
      room.approvalPolicy = body.policy === 'auto' ? 'auto' : 'ask';
      return json(res, 200, { ok: true, policy: room.approvalPolicy });
    }
    if (route === 'POST /api/ai/approval') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const ok = room.resolveApproval(String(body.id || ''), body.ok !== false);
      return json(res, 200, { ok });
    }
    if (route === 'GET /api/ai/bridge') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { connected: !!room.bridge });
    }

    if (route === 'POST /api/demo') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const on = body.on !== false;
      if (on) {
        const bots = startDemo(room, body.count);
        return json(res, 200, { ok: true, active: true, bots });
      }
      stopDemo(room);
      return json(res, 200, { ok: true, active: false, bots: [] });
    }
    if (route === 'GET /api/demo') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { active: room.bots.size > 0, bots: [...room.bots.keys()] });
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
