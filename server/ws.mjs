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
    const meta = { id: Math.random().toString(36).slice(2), name, color, clientId: null };
    room.addConn(ws, meta);

    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          const arr = new Uint8Array(data);
          if (arr.length < 1) return;
          const payload = arr.slice(1);
          if (arr[0] === PREFIX_Y) {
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
        if (msg.t === 'register' && Number.isInteger(msg.clientId)) {
          meta.clientId = msg.clientId;
          room.sendPresence();
        } else if (msg.t === 'chat') {
          const text = String(msg.text || '').slice(0, 4000);
          if (!text.trim()) return;
          const e = room.appendLog({ type: 'chat', role: 'user', author: name, text });
          room.broadcastJson({ t: 'chat', msg: { id: e.id, ts: e.ts, type: 'chat', role: 'user', author: name, text } });
        } else if (msg.t === 'leave') {
          try { ws.close(); } catch { /* ignore */ }
        }
      } catch (err) {
        console.error('ws message error:', err.message);
      }
    });

    ws.on('close', () => room.removeConn(ws));
    ws.on('error', () => room.removeConn(ws));
  });

  // keep stale sockets from lingering
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState === ws.OPEN) { try { ws.ping(); } catch { /* ignore */ } }
    }
  }, 30000);
  sweep.unref?.();
}
