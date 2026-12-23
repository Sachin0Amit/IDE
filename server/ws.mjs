// WebSocket hub: CRDT relay + awareness relay + chat + live execution events.
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness.js';
import { getRoom } from './rooms.mjs';

const PREFIX_Y = 0;
const PREFIX_AWARENESS = 1;
const PREFIX_SYNC_VECTOR = 2;

export function attachWs(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://sandbox'); } catch { return; }
    if (url.pathname !== '/ws') return; // let anything else (e.g. dev HMR) pass through
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://sandbox');
    const roomName = url.searchParams.get('room') || 'studio';
    const name = (url.searchParams.get('name') || 'Guest').slice(0, 24);
    const color = url.searchParams.get('color') || '#4f8cff';
    const room = getRoom(roomName);
    const isBridge = url.searchParams.get('bridge') === '1';
    const meta = { id: Math.random().toString(36).slice(2), name, color, clientId: null };
    room.addConn(ws, meta);
    if (isBridge) {
      room.attachBridge(ws);
      ws.send(JSON.stringify({ t: 'bridge-ack', room: room.name }));
    }

    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          const arr = new Uint8Array(data);
          if (arr.length < 1) return;
          const payload = arr.slice(1);
          if (arr[0] === PREFIX_Y) {
            // Only accept structs owned by clients this room already knows.
            // A page left open across a server restart would otherwise push
            // its whole stale document back into the fresh room.
            try {
              const dec = Y.decodeUpdate(payload);
              for (const st of dec.structs) {
                if (!room.knownClients.has(st.id.client)) return;
              }
            } catch { return; }
            Y.applyUpdate(room.doc, payload, { sock: ws, name }); // broadcast happens in the doc update handler
          } else if (arr[0] === PREFIX_AWARENESS) {
            applyAwarenessUpdate(room.awareness, payload, 'client');
            room.broadcastRaw(PREFIX_AWARENESS, payload, ws);
            room.sendPresence();
          } else if (arr[0] === PREFIX_SYNC_VECTOR) {
            room.handleSyncVector(ws, payload);
          }
          return;
        }
        const msg = JSON.parse(data.toString());
        if (isBridge && room.handleBridgeMessage(msg)) return;
        if (msg.t === 'register' && Number.isInteger(msg.clientId)) {
          meta.clientId = msg.clientId;
          room.knownClients.add(msg.clientId);
          room.sendPresence();
        } else if (msg.t === 'chat') {
          const text = String(msg.text || '').slice(0, 4000);
          if (!text.trim()) return;
          const e = room.appendLog({ type: 'chat', role: 'user', author: name, text });
          room.broadcastJson({ t: 'chat', msg: { id: e.id, ts: e.ts, type: 'chat', role: 'user', author: name, text } });
        } else if (msg.t === 'voice' && meta.clientId != null) {
          const from = meta.clientId;
          if (msg.kind === 'join') {
            // tell the joiner who is already in the call; tell everyone else
            room.sendToClient(from, { t: 'voice', kind: 'members', members: room.voiceMembers() });
            room.voiceJoin(from, meta.name, meta.color);
            room.broadcastJson({ t: 'voice', kind: 'join', clientId: from, name: meta.name, color: meta.color }, ws);
          } else if (msg.kind === 'leave') {
            room.voiceLeave(from);
          } else if (['offer', 'answer', 'ice'].includes(msg.kind) && msg.to != null) {
            // relay peer-to-peer signalling between two room clients
            room.sendToClient(Number(msg.to), { t: 'voice', kind: msg.kind, from, payload: msg.payload || null });
          }
        } else if (msg.t === 'leave') {
          try { ws.close(); } catch { /* ignore */ }
        }
      } catch (err) {
        console.error('ws message error:', err.message);
      }
    });

    ws.on('close', () => {
      if (isBridge) room.detachBridge(ws);
      if (meta.clientId != null) room.voiceLeave(meta.clientId);
      room.removeConn(ws);
    });
    ws.on('error', () => { if (isBridge) room.detachBridge(ws); room.removeConn(ws); });
  });

  // keep stale sockets from lingering
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState === ws.OPEN) { try { ws.ping(); } catch { /* ignore */ } }
    }
  }, 30000);
  sweep.unref?.();
}
