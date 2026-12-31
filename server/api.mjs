// HTTP API for the studio. Everything runs in the custom server process so it
// shares room state with the WebSocket hub.
//
// Security model (mirrors the Rust server):
// - Sign-in is an optional identity, not a gate: every route — GET and
//   POST, including run, terminal, agents, checkpoints and AI — works for
//   guests. A signed session cookie only attributes exec/terminal events
//   to the account; guests fall back to their client-declared name.
// - Origin/Host consistency is enforced on POSTs (isAllowedOrigin).
// - /api/preview only serves .html/.htm files under a sandbox CSP.
import { getRoom, roomCount, templateList } from './rooms.mjs';
import { runCode, languageFor, checkSyntax } from './runner.mjs';
import { runTerminalCommand } from './terminal.mjs';
import { agentTurn } from './agent.mjs';
import { startDemo, stopDemo } from './demo.mjs';
import {
  register, login, sessionCookie, clearCookie, userForCookie, revokeCookie,
  cookieFromReq, SESSION_COOKIE,
} from './auth.mjs';
import { publicConfig, setProvider, setActive, testProvider, chatCompletion, PROVIDERS } from './ai-hub.mjs';
import { composeContext } from './rag.mjs';
import { spawnAgent, agentRoster, stopAgent, stopAllAgents } from './agents.mjs';

const MAX_BODY_BYTES = 1_000_000;

class PayloadTooLargeError extends Error {
  constructor() {
    super('body too large');
    this.status = 413;
  }
}

export function isAllowedOrigin(req) {
  const hostHeader = req.headers?.host;
  if (typeof hostHeader !== 'string') return false;
  const host = hostHeader.trim().toLowerCase();
  if (!host || /[\s\x00-\x1f]/.test(host)) return false;
  const origin = req.headers?.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string') return false;
    const o = origin.trim();
    if (!o || o.toLowerCase() === 'null') return false;
    const allowed = String(process.env.CS_ALLOWED_ORIGINS || '')
      .split(',')
      .map((x) => x.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const trimmed = o.replace(/\/+$/, '');
    if (allowed.some((a) => a.toLowerCase() === trimmed.toLowerCase())) return true;
    try {
      const u = new URL(o);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.username || u.password) return false;
      if (u.host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  const site = req.headers?.['sec-fetch-site'];
  if (typeof site === 'string') {
    const s = site.trim().toLowerCase();
    if (s && s !== 'same-origin' && s !== 'none') return false;
  }
  return true;
}

function currentUser(req) {
  return userForCookie(cookieFromReq(req, SESSION_COOKIE));
}

function clientIp(req) {
  const addr = req.socket?.remoteAddress || '';
  return String(addr).replace(/^::ffff:/, '');
}

// Attribution for an action performed over HTTP: a signed-in session pins
// it to the account; guests fall back to the client-declared name.
// Sign-in is an optional identity, not a feature gate.
function guestName(name) {
  return String(name || '').trim().slice(0, 24) || 'guest';
}

export async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  try {
    if (req.method === 'POST' && !isAllowedOrigin(req)) {
      return json(res, 403, { error: 'forbidden origin' });
    }
    setApiSecurityHeaders(res);
    // Sign-in is an optional identity, not a gate: every route (run,
    // terminal, agents, checkpoints, AI, …) works for guests too. A session
    // cookie only attributes the action to the account in exec/terminal logs.
    const actor = req.method === 'POST' ? currentUser(req) : null;
    if (route === 'GET /api/health') {
      return json(res, 200, {
        ok: true,
        server: 'node',
        version: '1.0.0',
        uptimeMs: Math.floor(process.uptime() * 1000),
        rooms: roomCount(),
      });
    }
    if (route === 'GET /api/templates') {
      // public read: id/label/description/file list only (no file contents)
      return json(res, 200, { templates: templateList() });
    }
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
      if (!language || language === 'html') {
        return json(res, 400, { error: 'only javascript/python/c/c++/perl/rust files can run' });
      }
      const execActor = actor?.username || guestName(body.name);
      const r = await runCode({ language, path: p, files: room.filesSnapshot() });
      broadcastExec(room, p, r, execActor);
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
      const cmd = String(body.cmd || '');
      const termActor = actor?.username || guestName(body.name);
      const r = await runTerminalCommand(room, cmd);
      if (cmd.trim()) {
        r.entry = room.recordTerminal(termActor, cmd.trim(), r.output || '', !!r.clear);
      }
      return json(res, 200, r);
    }
    if (route === 'POST /api/check') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const p = String(body.path || '');
      if (!room.filePaths().includes(p)) return json(res, 404, { error: 'file not found' });
      const r = await checkSyntax({ path: p, files: room.filesSnapshot(), fresh: body.fresh === true });
      return json(res, 200, r);
    }
    if (route === 'POST /api/check-all') {
      const body = await readBody(req);
      const room = getRoom(body.room);
      const files = room.filePaths().filter((p) => /\.(js|mjs|cjs|py|rs)$/i.test(p)).slice(0, 30);
      const snapshot = room.filesSnapshot();
      const problems = [];
      let cachedCount = 0;
      for (const p of files) {
        const r = await checkSyntax({ path: p, files: snapshot, fresh: body.fresh === true });
        if (r.cached) cachedCount++;
        problems.push(...(r.problems || []));
      }
      return json(res, 200, { problems, checked: files.length, cachedCount });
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
      const { body, hit } = room.replayResponse();
      return rawJson(res, 200, body, { 'X-Replay-Cache': hit ? 'hit' : 'miss' });
    }
    if (route === 'GET /api/replay/state') {
      const room = getRoom(url.searchParams.get('room'));
      const index = Number(url.searchParams.get('index'));
      const { files, hit } = room.stateAtIndex(Number.isFinite(index) ? index : 0);
      return json(res, 200, { files }, { 'X-Replay-State-Cache': hit ? 'hit' : 'miss' });
    }
    if (route === 'GET /api/preview') {
      const room = getRoom(url.searchParams.get('room'));
      const p = String(url.searchParams.get('path') || 'index.html');
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': 'sandbox allow-scripts',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
      };
      if (!/\.html?$/i.test(p)) {
        res.writeHead(400, headers);
        return res.end('<h1>only html files can be previewed</h1>');
      }
      const exists = room.filePaths().includes(p);
      res.writeHead(exists ? 200 : 404, headers);
      return res.end(exists ? room.fileText(p) : '<h1>no preview</h1>');
    }

    // ---------- auth ----------
    if (route === 'GET /api/auth/me') {
      const user = currentUser(req);
      return json(res, 200, { user });
    }
    if (route === 'POST /api/auth/register') {
      const body = await readBody(req);
      const r = await register(body.username, body.password);
      if (r.error) return json(res, 200, { ok: false, error: r.error });
      res.setHeader('Set-Cookie', sessionCookie(r.user.username));
      return json(res, 200, { ok: true, user: r.user });
    }
    if (route === 'POST /api/auth/login') {
      const body = await readBody(req);
      const r = await login(body.username, body.password, clientIp(req));
      if (r.error) return json(res, 200, { ok: false, error: r.error });
      res.setHeader('Set-Cookie', sessionCookie(r.user.username));
      return json(res, 200, { ok: true, user: r.user });
    }
    if (route === 'POST /api/auth/logout') {
      revokeCookie(cookieFromReq(req, SESSION_COOKIE));
      res.setHeader('Set-Cookie', clearCookie());
      return json(res, 200, { ok: true });
    }

    // ---------- AI hub ----------
    if (route === 'GET /api/ai/providers') {
      return json(res, 200, { ...publicConfig(), known: Object.values(PROVIDERS).map((p) => p.id) });
    }
    if (route === 'POST /api/ai/providers') {
      const body = await readBody(req);
      try {
        if (body.active && typeof body.active === 'object') setActive(body.active.provider, body.active.model);
        if (body.provider && body.patch) setProvider(body.provider, body.patch);
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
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
      try {
        const agent = spawnAgent(room, {
          task: task.slice(0, 4000),
          provider: body.provider, model: body.model,
          name: body.name, color: body.color,
          mode: body.mode === 'ask' ? 'ask' : 'agent',
          speed: body.speed,
        });
        return json(res, 200, { ok: true, agent: { id: agent.id, name: agent.name, color: agent.color } });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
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
      const ok = room.resolveApproval(String(body.id || ''), body.ok === true);
      return json(res, 200, { ok });
    }
    if (route === 'GET /api/ai/bridge') {
      const room = getRoom(url.searchParams.get('room'));
      return json(res, 200, { connected: !!room.bridge });
    }
    if (route === 'GET /api/ai/rag') {
      // BM25 retrieval over the room workspace (RAG context) — same shape on
      // both backends so retrieval quality is observable and parity-checkable
      // without an LLM. Guests can call it (sign-in is identity, not a gate).
      const room = getRoom(url.searchParams.get('room'));
      const q = String(url.searchParams.get('q') || '').slice(0, 2000);
      const activeFile = String(url.searchParams.get('activeFile') || '');
      const tk = Number(url.searchParams.get('topK'));
      const pipeline = String(url.searchParams.get('pipeline') || 'hyper');
      const fresh = url.searchParams.get('fresh') === '1' || url.searchParams.get('fresh') === 'true';
      const rag = composeContext(room.filesSnapshot(), q, {
        activeFile,
        topK: Number.isInteger(tk) && tk >= 1 ? tk : undefined,
        pipeline,
        fresh,
      });
      return json(res, 200, {
        ok: true,
        room: room.name,
        query: q,
        small: rag.small,
        stats: rag.stats,
        chunks: rag.chunks,
        contextPreview: rag.context,
      });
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
    if (e instanceof PayloadTooLargeError || e?.status === 413) {
      return json(res, 413, { error: 'body too large' });
    }
    console.error('api error:', route, e?.message || e);
    return json(res, 500, { error: 'internal server error' });
  }
}

function setApiSecurityHeaders(res) {
  if (res.headersSent) return;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
}

function broadcastExec(room, p, r, actor) {
  const timedOut = !!r.timedOut;
  const e = room.appendLog({
    type: 'exec', actor, path: p, ok: r.ok, timedOut,
    output: (r.output || '').slice(0, 8000), durationMs: r.durationMs,
  });
  room.broadcastJson({
    t: 'exec',
    msg: { id: e.id, ts: e.ts, type: 'exec', actor, path: p, ok: r.ok, timedOut, output: e.output, durationMs: r.durationMs },
  });
}

function json(res, status, obj, extraHeaders) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

// A pre-serialized JSON body (used when the body is already cached as a
// string — serialization is exactly what we want to skip).
function rawJson(res, status, body, extraHeaders) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    req.on('data', (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        done(new PayloadTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) done(null, parsed);
        else done(null, {});
      } catch {
        done(null, {});
      }
    });
    req.on('error', (err) => done(err));
  });
}
