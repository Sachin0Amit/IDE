'use client';

// Client-side room connection: Yjs CRDT sync + awareness presence over a
// single WebSocket, plus chat / execution / checkpoint state.
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness.js';

const PREFIX_Y = 0;
const PREFIX_AWARENESS = 1;
const PREFIX_SYNC_VECTOR = 2; // server -> client: "here is my state vector"
const PREFIX_SYNC_DIFF = 3; // server -> client: "here is what you are missing"

export function useRoom(roomName, userName, userColor) {
  const [status, setStatus] = useState('connecting');
  const [files, setFiles] = useState([]);
  const [chat, setChat] = useState([]);
  const [execs, setExecs] = useState([]);
  const [checkpoints, setCheckpoints] = useState([]);
  const [peers, setPeers] = useState([]);
  const [agentStatus, setAgentStatus] = useState(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [replayTick, setReplayTick] = useState(0);

  const docRef = useRef(null);
  const awarenessRef = useRef(null);
  const wsRef = useRef(null);
  const timers = useRef([]);
  const safetyTimers = useRef([]);
  const busyRef = useRef(false);

  const cleanup = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current.forEach(clearInterval);
    timers.current = [];
    safetyTimers.current.forEach(clearTimeout);
    safetyTimers.current = [];
    if (wsRef.current) {
      try {
        wsRef.current.send(JSON.stringify({ t: 'leave', clientId: docRef.current?.clientID }));
        wsRef.current.close();
      } catch { /* ignore */ }
      wsRef.current = null;
    }
    if (docRef.current) {
      try { docRef.current.destroy(); } catch { /* ignore */ }
      docRef.current = null;
    }
    awarenessRef.current = null;
  }, []);

  useEffect(() => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    docRef.current = doc;
    awarenessRef.current = awareness;
    awareness.setLocalStateField('user', { name: userName, color: userColor });

    const filesMap = doc.getMap('files');
    const refreshFiles = () => setFiles([...filesMap.keys()].sort());
    filesMap.observe(refreshFiles);
    refreshFiles();

    let retry = 0;
    let closedByUs = false;
    let serverVector = null;

    const connect = () => {
      if (closedByUs) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}/ws?room=${encodeURIComponent(roomName)}&name=${encodeURIComponent(userName)}&color=${encodeURIComponent(userColor)}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        retry = 0;
        setStatus('connected');
        ws.send(JSON.stringify({ t: 'register', clientId: doc.clientID }));
        sendAwareness(ws, awareness, true);
        // CRDT sync step 1: tell the server what we already have
        const sv = Y.encodeStateVector(doc);
        const msg = new Uint8Array(sv.length + 1);
        msg[0] = PREFIX_SYNC_VECTOR;
        msg.set(sv, 1);
        ws.send(msg);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          const arr = new Uint8Array(ev.data);
          if (arr.length < 1) return;
          const payload = arr.slice(1);
          if (arr[0] === PREFIX_Y) {
            Y.applyUpdate(doc, payload, 'server');
          } else if (arr[0] === PREFIX_AWARENESS) {
            applyAwarenessUpdate(awareness, payload, 'server');
          } else if (arr[0] === PREFIX_SYNC_VECTOR) {
            serverVector = payload;
          } else if (arr[0] === PREFIX_SYNC_DIFF) {
            Y.applyUpdate(doc, payload, 'server');
            // sync step 2: send back only what the server is missing
            if (serverVector) {
              const diff = Y.encodeStateAsUpdate(doc, serverVector);
              const out = new Uint8Array(diff.length + 1);
              out[0] = PREFIX_Y;
              out.set(diff, 1);
              ws.send(out);
            }
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.t === 'hello') {
          setChat((msg.chat || []).filter((m) => m.type === 'chat'));
          setExecs((msg.chat || []).filter((m) => m.type === 'exec'));
          setCheckpoints(msg.checkpoints || []);
        } else if (msg.t === 'chat') {
          setChat((prev) => (prev.some((m) => m.id === msg.msg.id) ? prev : [...prev, msg.msg]));
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'agent-done') {
          setAgentBusy(false);
          busyRef.current = false;
          setAgentStatus(null);
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'agent-status') {
          setAgentStatus(msg.text);
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'exec') {
          setExecs((prev) => (prev.some((m) => m.id === msg.msg.id) ? prev : [...prev, msg.msg]));
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'checkpoints') {
          setCheckpoints(msg.checkpoints || []);
        } else if (msg.t === 'presence') {
          setPeers(msg.peers || []);
        }
      };

      ws.onclose = () => {
        if (closedByUs) return;
        setStatus('reconnecting');
        retry += 1;
        timers.current.push(setTimeout(connect, Math.min(8000, 1000 * retry)));
      };
      ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
    };

    const onDocUpdate = (update, origin) => {
      if (origin === 'server' || !wsRef.current || wsRef.current.readyState !== 1) return;
      const msg = new Uint8Array(update.length + 1);
      msg[0] = PREFIX_Y;
      msg.set(update, 1);
      wsRef.current.send(msg);
      setReplayTick((n) => n + 1);
    };
    doc.on('update', onDocUpdate);

    // throttle awareness updates (cursor moves fire rapidly)
    let awTimer = null;
    const onAwareness = () => {
      if (awTimer) return;
      awTimer = setTimeout(() => {
        awTimer = null;
        if (wsRef.current && wsRef.current.readyState === 1) sendAwareness(wsRef.current, awareness, false);
      }, 60);
    };
    awareness.on('update', onAwareness);
    timers.current.push(setInterval(() => {
      if (wsRef.current && wsRef.current.readyState === 1) sendAwareness(wsRef.current, awareness, true);
    }, 10000));

    connect();

    return () => {
      closedByUs = true;
      if (awTimer) clearTimeout(awTimer);
      doc.off('update', onDocUpdate);
      awareness.off('update', onAwareness);
      filesMap.unobserve(refreshFiles);
      cleanup();
    };
  }, [roomName, userName, userColor, cleanup]);

  const sendChat = useCallback((text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed || !wsRef.current || wsRef.current.readyState !== 1) return false;
    wsRef.current.send(JSON.stringify({ t: 'chat', text: trimmed }));
    return true;
  }, []);

  const sendAgent = useCallback(async (message, activeFile, mode = 'agent') => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setAgentBusy(true);
    setAgentStatus('thinking…');
    const safety = setTimeout(() => {
      busyRef.current = false;
      setAgentBusy(false);
      setAgentStatus(null);
    }, 180_000);
    safetyTimers.current.push(safety);
    try {
      await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, message, activeFile, mode }),
      });
      return true;
    } catch {
      busyRef.current = false;
      setAgentBusy(false);
      setAgentStatus(null);
      return false;
    }
  }, [roomName]);

  const runFile = useCallback(async (path) => {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, path, name: userName }),
    });
    return res.json();
  }, [roomName, userName]);

  const saveCheckpoint = useCallback(async (label) => {
    const res = await fetch('/api/checkpoint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, label }),
    });
    return res.json();
  }, [roomName]);

  const createFile = useCallback((p) => {
    const doc = docRef.current;
    if (!doc) return false;
    const clean = String(p || '').trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..')) return false;
    if (doc.getMap('files').has(clean)) return false;
    doc.transact(() => {
      doc.getMap('files').set(clean, 1);
      doc.getText(`file:${clean}`).insert(0, '');
    });
    return true;
  }, []);

  const deleteFile = useCallback((p) => {
    const doc = docRef.current;
    if (!doc) return;
    doc.transact(() => {
      doc.getMap('files').delete(p);
      const t = doc.getText(`file:${p}`);
      if (t.length > 0) t.delete(0, t.length);
    });
  }, []);

  const renameFile = useCallback((from, to) => {
    const doc = docRef.current;
    if (!doc) return false;
    const clean = String(to || '').trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.length > 120) return false;
    if (doc.getMap('files').has(clean)) return false;
    const oldText = doc.getText(`file:${from}`).toString();
    doc.transact(() => {
      doc.getMap('files').delete(from);
      const t = doc.getText(`file:${from}`);
      if (t.length > 0) t.delete(0, t.length);
      doc.getMap('files').set(clean, 1);
      if (oldText) doc.getText(`file:${clean}`).insert(0, oldText);
    });
    return true;
  }, []);

  // Minimal-diff write: replaces only the changed middle region so CRDT
  // history stays fine-grained for live peers.
  const writeFile = useCallback((p, content) => {
    const doc = docRef.current;
    if (!doc || !doc.getMap('files').has(p)) return;
    const ytext = doc.getText(`file:${p}`);
    const old = ytext.toString();
    const next = String(content ?? '');
    if (old === next) return;
    let start = 0;
    const minLen = Math.min(old.length, next.length);
    while (start < minLen && old[start] === next[start]) start += 1;
    let endOld = old.length;
    let endNew = next.length;
    while (endOld > start && endNew > start && old[endOld - 1] === next[endNew - 1]) { endOld -= 1; endNew -= 1; }
    doc.transact(() => {
      if (endOld > start) ytext.delete(start, endOld - start);
      if (endNew > start) ytext.insert(start, next.slice(start, endNew));
    });
  }, []);

  // Restore the whole workspace to a checkpoint snapshot (SCM "Restore").
  const restoreCheckpoint = useCallback((cp) => {
    const doc = docRef.current;
    if (!doc || !cp || !cp.files) return;
    doc.transact(() => {
      const filesMap = doc.getMap('files');
      for (const p of [...filesMap.keys()]) {
        if (!(p in cp.files)) {
          filesMap.delete(p);
          const t = doc.getText(`file:${p}`);
          if (t.length > 0) t.delete(0, t.length);
        }
      }
      for (const [p, content] of Object.entries(cp.files)) {
        if (!filesMap.has(p)) {
          filesMap.set(p, 1);
          if (content) doc.getText(`file:${p}`).insert(0, content);
        } else {
          const t = doc.getText(`file:${p}`);
          const cur = t.toString();
          const want = String(content ?? '');
          if (cur !== want) {
            if (t.length > 0) t.delete(0, t.length);
            if (want) t.insert(0, want);
          }
        }
      }
    });
  }, []);

  const setFilePresence = useCallback((p) => {
    const aw = awarenessRef.current;
    if (aw) aw.setLocalStateField('file', p);
  }, []);

  return {
    status, files, chat, execs, checkpoints, peers, agentStatus, agentBusy,
    doc: docRef, awareness: awarenessRef, replayTick,
    sendChat, sendAgent, runFile, saveCheckpoint, createFile, deleteFile,
    renameFile, writeFile, restoreCheckpoint, setFilePresence,
  };
}

function sendAwareness(ws, awareness, full) {
  try {
    const clients = full ? [awareness.clientID] : [awareness.clientID];
    const update = encodeAwarenessUpdate(awareness, clients);
    const msg = new Uint8Array(update.length + 1);
    msg[0] = PREFIX_AWARENESS;
    msg.set(update, 1);
    ws.send(msg);
  } catch { /* ignore */ }
}
