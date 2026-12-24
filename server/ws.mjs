// WebSocket hub: CRDT relay + awareness relay + chat + live execution events.
import { WebSocketServer } from 'ws';
import crypto from 'node:crypto';
import * as Y from 'yjs';
import { applyAwarenessUpdate } from 'y-protocols/awareness.js';
import { getRoom } from './rooms.mjs';
import { isAllowedOrigin } from './api.mjs';
import { cookieFromReq, userForCookie, SESSION_COOKIE } from './auth.mjs';

const WS_SLOTS_PER_IP = 24;
const wsSlots = new Map();

function clientIp(req) {
  const addr = req.socket?.remoteAddress || '';
  return String(addr).replace(/^::ffff:/, '');
}

function rejectUpgrade(socket, status, body) {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

const PREFIX_Y = 0;
const PREFIX_AWARENESS = 1;
const PREFIX_SYNC_VECTOR = 2;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function extractBridgeToken(req, url) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  return url.searchParams.get('token') || '';
}

function validBridgeToken(got) {
  const expected = process.env.BRIDGE_TOKEN || '';
  if (!expected) return process.env.CS_ALLOW_OPEN_BRIDGE === '1';
  const a = Buffer.from(String(got || ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Parse a y-protocols awareness update frame (len, [clientId, clock, jsonStr]*)
// and return the referenced client IDs, or null if malformed.
function readVarUint(buf, state) {
  let num = 0;
  let mult = 1;
  while (state.pos < buf.length) {
    const b = buf[state.pos++];
    num += (b & 0x7f) * mult;
    if (b < 0x80) return num;
    mult *= 128;
    if (!Number.isSafeInteger(num) || mult > Number.MAX_SAFE_INTEGER) return null;
  }
  return null;
}

function parseAwarenessClients(payload) {
  const state = { pos: 0 };
  const len = readVarUint(payload, state);
  if (len === null || len > 1024) return null;
  const clients = [];
  for (let i = 0; i < len; i++) {
    const clientId = readVarUint(payload, state);
    const clock = readVarUint(payload, state);
    const strLen = readVarUint(payload, state);
    if (clientId === null || clock === null || strLen === null) return null;
    if (state.pos + strLen > payload.length) return null;
    const raw = Buffer.from(payload.buffer, payload.byteOffset + state.pos, strLen).toString('utf8');
    state.pos += strLen;
    try { JSON.parse(raw); } catch { return null; }
    clients.push(clientId);
  }
  if (state.pos !== payload.length) return null;
  return clients;
}

export function attachWs(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://sandbox'); } catch { return; }
    if (url.pathname !== '/ws') return; // let anything else (e.g. dev HMR) pass through
    if (!isAllowedOrigin(req)) {
      rejectUpgrade(socket, '403 Forbidden', 'forbidden origin');
      return;
    }
    if (url.searchParams.get('bridge') === '1' && !validBridgeToken(extractBridgeToken(req, url))) {
      rejectUpgrade(socket, '403 Forbidden', 'invalid bridge token');
      return;
    }
    const ip = clientIp(req);
    const slots = wsSlots.get(ip) || 0;
    if (slots >= WS_SLOTS_PER_IP) {
      rejectUpgrade(socket, '429 Too Many Requests', 'too many sockets from this address');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._csIp = ip;
      wsSlots.set(ip, slots + 1);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    let url;
    try { url = new URL(req.url, 'http://sandbox'); } catch {
      try { ws.close(1008, 'bad request'); } catch { /* ignore */ }
      return;
    }
    const roomName = url.searchParams.get('room') || 'studio';
    const name = String(url.searchParams.get('name') || 'Guest').trim().slice(0, 24) || 'Guest';
    const rawColor = String(url.searchParams.get('color') || '');
    const color = HEX_COLOR_RE.test(rawColor) ? rawColor : '#4f8cff';
    const room = getRoom(roomName);
    const isBridge = url.searchParams.get('bridge') === '1';
    const user = userForCookie(cookieFromReq(req, SESSION_COOKIE));
    const canWrite = !!user || isBridge;
    const meta = { id: crypto.randomBytes(6).toString('hex'), name, color, clientId: null };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    room.addConn(ws, meta);
    if (isBridge) {
      room.attachBridge(ws);
      if (ws.readyState === ws.OPEN) {
        try { ws.send(JSON.stringify({ t: 'bridge-ack', room: room.name })); } catch { /* ignore */ }
      }
    }

    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          // Bridge sockets are RPC-only and guests are read-only: neither may
          // push CRDT document updates.
          if (isBridge) return;
          const arr = data instanceof Uint8Array ? data : new Uint8Array(data);
          if (arr.length < 1) return;
          const payload = arr.subarray(1);
          if (arr[0] === PREFIX_Y) {
            if (!canWrite) return;
            // Only accept structs and delete-set entries owned by clients this
            // room already knows. A stale tab from before a server restart
            // would otherwise push old state back into a fresh room.
            try {
              const dec = Y.decodeUpdate(payload);
              for (const st of dec.structs) {
                if (!room.knownClients.has(st.id.client)) return;
              }
              if (dec.ds && dec.ds.clients) {
                for (const client of dec.ds.clients.keys()) {
                  if (!room.knownClients.has(client)) return;
                }
              }
            } catch { return; }
            Y.applyUpdate(room.doc, payload, { sock: ws, name }); // broadcast happens in the doc update handler
          } else if (arr[0] === PREFIX_AWARENESS) {
            const clients = parseAwarenessClients(payload);
            if (!clients || clients.length === 0) return;
            for (const cid of clients) {
              if (cid === room.awareness.clientID) return;
              for (const bot of room.bots.values()) {
                if (cid === bot.awareness.clientID) return;
              }
              for (const agent of room.agents.values()) {
                if (cid === agent.awareness.clientID) return;
              }
            }
            try {
              applyAwarenessUpdate(room.awareness, payload, 'client');
            } catch { return; }
            room.broadcastRaw(PREFIX_AWARENESS, payload, ws);
            room.sendPresence();
          } else if (arr[0] === PREFIX_SYNC_VECTOR) {
            room.handleSyncVector(ws, payload);
          }
          return;
        }
        const msg = JSON.parse(data.toString());
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
        if (isBridge) {
          room.handleBridgeMessage(ws, msg);
          return;
        }
        if (msg.t === 'register' && Number.isInteger(msg.clientId)) {
          const cid = msg.clientId;
          if (cid < 0 || cid > Number.MAX_SAFE_INTEGER) return;
          if (cid === room.doc.clientID || cid === room.awareness.clientID) return;
          if (meta.clientId !== null && meta.clientId !== cid) return;
          for (const [otherSock, otherMeta] of room.conns) {
            if (otherSock !== ws && otherMeta.clientId === cid) return;
          }
          meta.clientId = cid;
          room.knownClients.add(cid);
          room.sendPresence();
        } else if (msg.t === 'chat') {
          if (!canWrite) return;
          const text = String(msg.text || '').slice(0, 4000);
          if (!text.trim()) return;
          const e = room.appendLog({ type: 'chat', role: 'user', author: name, text });
          room.broadcastJson({ t: 'chat', msg: { id: e.id, ts: e.ts, type: 'chat', role: 'user', author: name, text } });
        } else if (msg.t === 'voice' && meta.clientId != null) {
          if (!canWrite) return;
          const from = meta.clientId;
          if (msg.kind === 'join') {
            // tell the joiner who is already in the call (excluding self); tell everyone else
            const members = room.voiceMembers().filter((m) => m.clientId !== from);
            room.sendToClient(from, { t: 'voice', kind: 'members', members });
            room.voiceJoin(from, meta.name, meta.color);
            room.broadcastJson({ t: 'voice', kind: 'join', clientId: from, name: meta.name, color: meta.color }, ws);
          } else if (msg.kind === 'leave') {
            room.voiceLeave(from);
          } else if (['offer', 'answer', 'ice'].includes(msg.kind) && msg.to != null) {
            const to = Number(msg.to);
            if (!Number.isInteger(to) || to < 0) return;
            room.sendToClient(to, { t: 'voice', kind: msg.kind, from, payload: msg.payload || null });
          }
        } else if (msg.t === 'leave') {
          try { ws.close(); } catch { /* ignore */ }
        }
      } catch (err) {
        console.error('ws message error:', err.message);
      }
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (isBridge) room.detachBridge(ws);
      if (meta.clientId != null) {
        let ownedByOther = false;
        for (const [otherSock, otherMeta] of room.conns) {
          if (otherSock !== ws && otherMeta.clientId === meta.clientId) {
            ownedByOther = true;
            break;
          }
        }
        if (!ownedByOther) room.voiceLeave(meta.clientId);
      }
      room.removeConn(ws);
      const ipKey = ws._csIp;
      if (ipKey) {
        const n = (wsSlots.get(ipKey) || 1) - 1;
        if (n <= 0) wsSlots.delete(ipKey);
        else wsSlots.set(ipKey, n);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  // keep stale sockets from lingering
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      ws.isAlive = false;
      if (ws.readyState === ws.OPEN) {
        try { ws.ping(); } catch { /* ignore */ }
      }
    }
  }, 30000);
  sweep.unref?.();

  httpServer.on('close', () => {
    clearInterval(sweep);
    try { wss.close(); } catch { /* ignore */ }
  });
}
