'use client';

// Client-side room connection: Yjs CRDT sync + awareness presence over a
// single WebSocket, plus chat / execution / checkpoint state.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, modifyAwarenessUpdate } from 'y-protocols/awareness.js';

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
  const [agentActions, setAgentActions] = useState([]);
  const [aiAgents, setAiAgents] = useState([]);
  const [aiConfig, setAiConfig] = useState(null);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [approvals, setApprovals] = useState([]);
  const [ideActions, setIdeActions] = useState([]);
  const [voice, setVoice] = useState({ joined: false, muted: false, peers: [] });
  const voiceRef = useRef(null);
  const [annotations, setAnnotations] = useState([]);
  const [agentNotices, setAgentNotices] = useState([]);
  const [terminalEvents, setTerminalEvents] = useState([]);
  const [demoActive, setDemoActive] = useState(false);
  const [replayTick, setReplayTick] = useState(0);

  const docRef = useRef(null);
  const awarenessRef = useRef(null);
  const [docState, setDocState] = useState(null);
  const [awarenessState, setAwarenessState] = useState(null);
  const wsRef = useRef(null);
  const timers = useRef([]);
  const safetyTimerRef = useRef(null);
  const busyRef = useRef(false);
  const approvalsRef = useRef([]);
  approvalsRef.current = approvals;

  const clearSafetyTimer = useCallback(() => {
    if (safetyTimerRef.current) {
      clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
  }, []);

  const cleanup = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current.forEach(clearInterval);
    timers.current = [];
    clearSafetyTimer();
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
  }, [clearSafetyTimer]);

  useEffect(() => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    docRef.current = doc;
    awarenessRef.current = awareness;
    setStatus('connecting');
    setFiles([]);
    setChat([]);
    setExecs([]);
    setCheckpoints([]);
    setPeers([]);
    setAgentStatus(null);
    setAgentBusy(false);
    busyRef.current = false;
    setAgentActions([]);
    setAiAgents([]);
    setBridgeConnected(false);
    setApprovals([]);
    setIdeActions([]);
    setVoice({ joined: false, muted: false, peers: [] });
    setAnnotations([]);
    setAgentNotices([]);
    setTerminalEvents([]);
    setDemoActive(false);
    setReplayTick(0);
    setDocState(doc);
    setAwarenessState(awareness);
    awareness.setLocalStateField('user', { name: userName, color: userColor });

    const filesMap = doc.getMap('files');
    const refreshFiles = () => setFiles([...filesMap.keys()].sort());
    filesMap.observe(refreshFiles);
    refreshFiles();

    let retry = 0;
    let closedByUs = false;
    let unloading = false;
    let epochOk = false;

    const connect = () => {
      if (closedByUs) return;
      epochOk = false;
      let serverVector = null;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}/ws?room=${encodeURIComponent(roomName)}&name=${encodeURIComponent(userName)}&color=${encodeURIComponent(userColor)}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      // Sync step 1 is deferred until the server confirms the room epoch:
      // a page left open across a server restart must not push its old
      // document back into a freshly created room.
      const startSync = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          const sv = Y.encodeStateVector(doc);
          const msg = new Uint8Array(sv.length + 1);
          msg[0] = PREFIX_SYNC_VECTOR;
          msg.set(sv, 1);
          ws.send(msg);
        } catch { /* ignore */ }
      };

      ws.onopen = () => {
        if (closedByUs) return;
        retry = 0;
        setStatus('connected');
      };

      ws.onmessage = (ev) => {
        if (closedByUs) return;
        if (typeof ev.data !== 'string') {
          const arr = new Uint8Array(ev.data);
          if (arr.length < 1) return;
          const payload = arr.slice(1);
          if (arr[0] === PREFIX_Y) {
            try { Y.applyUpdate(doc, payload, 'server'); } catch { /* malformed update */ }
          } else if (arr[0] === PREFIX_AWARENESS) {
            // A cursor at the very start of an empty file serialises without
            // an `item`, which y-codemirror's remote-selections plugin cannot
            // resolve. Strip those before applying so no peer can crash us.
            try {
              const safe = modifyAwarenessUpdate(payload, (state) => {
                if (state && state.cursor) {
                  const { anchor, head } = state.cursor;
                  if (
                    anchor?.item?.client == null || anchor?.item?.clock == null
                    || head?.item?.client == null || head?.item?.clock == null
                  ) state.cursor = null;
                }
                return state;
              });
              applyAwarenessUpdate(awareness, safe, 'server');
            } catch { /* malformed awareness payload */ }
          } else if (arr[0] === PREFIX_SYNC_VECTOR) {
            serverVector = payload;
          } else if (arr[0] === PREFIX_SYNC_DIFF) {
            try { Y.applyUpdate(doc, payload, 'server'); } catch { /* malformed sync diff */ }
            // sync step 2: send back only what the server is missing
            if (serverVector) {
              const sv = serverVector;
              serverVector = null;
              if (ws.readyState === WebSocket.OPEN) {
                try {
                  const diff = Y.encodeStateAsUpdate(doc, sv);
                  const out = new Uint8Array(diff.length + 1);
                  out[0] = PREFIX_Y;
                  out.set(diff, 1);
                  ws.send(out);
                } catch { /* ignore */ }
              }
            }
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.t === 'hello') {
          setAnnotations(msg.annotations || []);
          setApprovals(msg.approvals || []);
          // Room epoch check — see the comment above startSync().
          try {
            const key = `cs-epoch:${roomName}`;
            const prev = sessionStorage.getItem(key);
            if (msg.epoch) {
              const stale = prev && msg.epoch && prev !== msg.epoch && doc.getMap('files').size > 0;
              sessionStorage.setItem(key, msg.epoch);
              if (stale) {
                closedByUs = true;
                try { ws.close(); } catch { /* ignore */ }
                location.reload();
                return;
              }
            }
          } catch { /* storage unavailable */ }
          epochOk = true;
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ t: 'register', clientId: doc.clientID })); } catch { /* ignore */ }
            sendAwareness(ws, awareness);
          }
          startSync();
          if (voiceState.joined) {
            for (const id of [...pcs.keys()]) dropPeer(id);
            voiceState.members = [];
            syncVoiceState();
            sendVoice({ kind: 'join' });
          }
          setChat((msg.chat || []).filter((m) => m.type === 'chat'));
          setExecs((msg.chat || []).filter((m) => m.type === 'exec'));
          setTerminalEvents(msg.terminal || []);
          setCheckpoints(msg.checkpoints || []);
        } else if (msg.t === 'chat') {
          if (msg.msg) {
            setChat((prev) => (prev.some((m) => m.id === msg.msg.id) ? prev : [...prev, msg.msg]));
            setReplayTick((n) => n + 1);
          }
        } else if (msg.t === 'agent-done') {
          clearSafetyTimer();
          setAgentBusy(false);
          busyRef.current = false;
          setAgentStatus(null);
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'agent-status') {
          setAgentStatus(msg.text);
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'agent-action') {
          const a = msg.action || {};
          setAgentActions((prev) => [...prev, { ...a, id: a.id || Math.random().toString(36).slice(2) }].slice(-80));
          setReplayTick((n) => n + 1);
        } else if (msg.t === 'exec') {
          if (msg.msg) {
            setExecs((prev) => (prev.some((m) => m.id === msg.msg.id) ? prev : [...prev, msg.msg]));
            setReplayTick((n) => n + 1);
          }
        } else if (msg.t === 'terminal') {
          const entry = msg.entry;
          if (entry) {
            setTerminalEvents((prev) => {
              if (entry.clear) return [];
              if (prev.some((e) => e.id === entry.id)) return prev;
              return [...prev, entry].slice(-120);
            });
            setReplayTick((n) => n + 1);
          }
        } else if (msg.t === 'checkpoints') {
          setCheckpoints(msg.checkpoints || []);
        } else if (msg.t === 'presence') {
          setPeers(msg.peers || []);
        } else if (msg.t === 'agents') {
          setAiAgents(msg.agents || []);
        } else if (msg.t === 'ide-action') {
          setIdeActions((prev) => [...prev, { ...msg, id: Math.random().toString(36).slice(2) }].slice(-40));
        } else if (msg.t === 'approval') {
          setApprovals((prev) => (prev.some((a) => a.id === msg.id) ? prev : [...prev, msg]));
        } else if (msg.t === 'approval-resolved') {
          setApprovals((prev) => prev.filter((a) => a.id !== msg.id));
        } else if (msg.t === 'annotation') {
          setAnnotations((prev) => [...prev.filter((a) => a.id !== msg.id), msg].slice(-40));
        } else if (msg.t === 'voice') {
          handleVoiceMessage(msg);
        } else if (msg.t === 'notify') {
          setAgentNotices((prev) => [...prev, { ...msg, id: Math.random().toString(36).slice(2) }].slice(-10));
        } else if (msg.t === 'bridge') {
          setBridgeConnected(!!msg.connected);
        }
      };

      ws.onclose = () => {
        if (closedByUs || wsRef.current !== ws) return;
        epochOk = false;
        setStatus('reconnecting');
        retry += 1;
        timers.current.push(setTimeout(connect, Math.min(8000, 1000 * retry)));
      };
      ws.onerror = () => {
        if (closedByUs) return;
        try { ws.close(); } catch { /* ignore */ }
      };
    };

    const onDocUpdate = (update, origin) => {
      if (origin === 'server' || !epochOk || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      try {
        const msg = new Uint8Array(update.length + 1);
        msg[0] = PREFIX_Y;
        msg.set(update, 1);
        wsRef.current.send(msg);
      } catch { /* ignore */ }
      setReplayTick((n) => n + 1);
    };
    doc.on('update', onDocUpdate);

    // throttle awareness updates (cursor moves fire rapidly)
    let awTimer = null;
    const onAwareness = ({ added, updated, removed }, origin) => {
      if (origin === 'server') return;
      const self = awareness.clientID;
      if (!added?.includes(self) && !updated?.includes(self) && !removed?.includes(self)) return;
      if (awTimer) return;
      awTimer = setTimeout(() => {
        awTimer = null;
        if (epochOk && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          sendAwareness(wsRef.current, awareness);
        }
      }, 60);
    };
    awareness.on('update', onAwareness);
    timers.current.push(setInterval(() => {
      if (epochOk && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        sendAwareness(wsRef.current, awareness);
      }
    }, 10000));

    // ---------- voice conference engine (WebRTC mesh) ----------
    const pcs = new Map(); // clientId -> RTCPeerConnection
    const remoteAudio = new Map(); // clientId -> HTMLAudioElement
    const pendingIce = new Map(); // clientId -> RTCIceCandidateInit[]
    let localStream = null;

    const sendVoice = (obj) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ t: 'voice', ...obj }));
        } catch { /* ignore */ }
      }
    };

    const queueIce = (clientId, candidate) => {
      let list = pendingIce.get(clientId);
      if (!list) {
        list = [];
        pendingIce.set(clientId, list);
      }
      if (list.length < 100) list.push(candidate);
    };

    const flushIce = (clientId, pc) => {
      const queued = pendingIce.get(clientId);
      if (!queued?.length) return;
      pendingIce.delete(clientId);
      for (const cand of queued) {
        pc.addIceCandidate(cand).catch(() => { /* ignore */ });
      }
    };

    const attachTrack = (clientId, stream) => {
      if (!stream) return;
      let el = remoteAudio.get(clientId);
      if (!el) {
        el = document.createElement('audio');
        el.autoplay = true;
        el.style.display = 'none';
        document.body.appendChild(el);
        remoteAudio.set(clientId, el);
      }
      el.srcObject = stream;
      el.play?.().catch(() => { /* autoplay guard */ });
    };

    const dropPeer = (clientId) => {
      pendingIce.delete(clientId);
      const pc = pcs.get(clientId);
      if (pc) {
        try { pc.close(); } catch { /* ignore */ }
        pcs.delete(clientId);
      }
      const el = remoteAudio.get(clientId);
      if (el) {
        try { el.pause(); el.srcObject = null; el.remove(); } catch { /* ignore */ }
        remoteAudio.delete(clientId);
      }
    };

    const makePC = (clientId, initiator) => {
      if (pcs.has(clientId)) return pcs.get(clientId);
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      pcs.set(clientId, pc);
      if (localStream) localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
      pc.onicecandidate = (e) => {
        if (e.candidate) sendVoice({ kind: 'ice', to: clientId, payload: e.candidate });
      };
      pc.ontrack = (e) => {
        if (pcs.get(clientId) !== pc) return;
        attachTrack(clientId, e.streams[0] || new MediaStream([e.track]));
      };
      pc.onconnectionstatechange = () => {
        if ((pc.connectionState === 'failed' || pc.connectionState === 'closed') && pcs.get(clientId) === pc) {
          dropPeer(clientId);
        }
      };
      if (initiator) {
        pc.onnegotiationneeded = async () => {
          if (closedByUs || !voiceState.joined || pcs.get(clientId) !== pc || pc.signalingState !== 'stable') return;
          try {
            const offer = await pc.createOffer();
            if (closedByUs || !voiceState.joined || pcs.get(clientId) !== pc) return;
            await pc.setLocalDescription(offer);
            if (closedByUs || !voiceState.joined || pcs.get(clientId) !== pc) return;
            sendVoice({ kind: 'offer', to: clientId, payload: pc.localDescription });
          } catch { /* ignore */ }
        };
      }
      return pc;
    };

    const voiceState = { joined: false, muted: false, joining: false, members: [] };

    const syncVoiceState = () => {
      setVoice({
        joined: voiceState.joined,
        muted: voiceState.muted,
        peers: voiceState.members,
      });
    };

    const onBeforeUnload = () => {
      unloading = true;
      try { voiceState.leave(); } catch { /* ignore */ }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    const handleVoiceMessage = (msg) => {
      if (msg.kind === 'members') {
        if (!voiceState.joined) return;
        // I just joined: everyone listed is an existing participant, so I
        // initiate the offer (this rule avoids negotiation glare).
        const others = (msg.members || []).filter((m) => m && m.clientId != null && m.clientId !== doc.clientID);
        voiceState.members = others;
        syncVoiceState();
        for (const m of others) makePC(m.clientId, true);
      } else if (msg.kind === 'join') {
        if (!voiceState.joined || msg.clientId == null || msg.clientId === doc.clientID) return;
        voiceState.members = [...voiceState.members.filter((m) => m.clientId !== msg.clientId), {
          clientId: msg.clientId, name: msg.name, color: msg.color,
        }];
        syncVoiceState();
        // recreate PC so a reconnecting newcomer negotiates cleanly
        dropPeer(msg.clientId);
        makePC(msg.clientId, false);
      } else if (msg.kind === 'offer' && voiceState.joined) {
        if (msg.from == null || msg.from === doc.clientID || !msg.payload || typeof msg.payload !== 'object') return;
        (async () => {
          const pc = makePC(msg.from, false);
          try {
            await pc.setRemoteDescription(msg.payload);
            if (closedByUs || !voiceState.joined || pcs.get(msg.from) !== pc) return;
            flushIce(msg.from, pc);
            const answer = await pc.createAnswer();
            if (closedByUs || !voiceState.joined || pcs.get(msg.from) !== pc) return;
            await pc.setLocalDescription(answer);
            if (closedByUs || !voiceState.joined || pcs.get(msg.from) !== pc) return;
            sendVoice({ kind: 'answer', to: msg.from, payload: pc.localDescription });
          } catch { /* ignore */ }
        })();
      } else if (msg.kind === 'answer' && voiceState.joined) {
        if (msg.from == null || !msg.payload || typeof msg.payload !== 'object') return;
        const pc = pcs.get(msg.from);
        if (pc) {
          pc.setRemoteDescription(msg.payload)
            .then(() => {
              if (closedByUs || !voiceState.joined || pcs.get(msg.from) !== pc) return;
              flushIce(msg.from, pc);
            })
            .catch(() => { /* ignore */ });
        }
      } else if (msg.kind === 'ice' && voiceState.joined) {
        if (msg.from == null || !msg.payload || typeof msg.payload !== 'object') return;
        const pc = pcs.get(msg.from);
        if (!pc || !pc.remoteDescription) queueIce(msg.from, msg.payload);
        else pc.addIceCandidate(msg.payload).catch(() => { /* ignore */ });
      } else if (msg.kind === 'leave') {
        if (!voiceState.joined) return;
        voiceState.members = voiceState.members.filter((m) => m.clientId !== msg.clientId);
        dropPeer(msg.clientId);
        syncVoiceState();
      }
    };

    voiceState.join = async () => {
      if (voiceState.joined || voiceState.joining) return voiceState.joined;
      voiceState.joining = true;
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        voiceState.joining = false;
        return false; // mic denied or unavailable
      }
      if (closedByUs || !voiceState.joining) {
        stream.getTracks().forEach((t) => t.stop());
        voiceState.joining = false;
        return false;
      }
      localStream = stream;
      voiceState.joining = false;
      voiceState.joined = true;
      voiceState.muted = false;
      sendVoice({ kind: 'join' });
      syncVoiceState();
      return true;
    };

    voiceState.leave = (silent = false) => {
      voiceState.joining = false;
      const wasJoined = voiceState.joined;
      for (const id of [...pcs.keys()]) dropPeer(id);
      pendingIce.clear();
      if (localStream) {
        localStream.getTracks().forEach((t) => t.stop());
        localStream = null;
      }
      if (wasJoined && !silent) sendVoice({ kind: 'leave' });
      voiceState.joined = false;
      voiceState.muted = false;
      voiceState.members = [];
      if (!silent && !closedByUs && !unloading && wasJoined) syncVoiceState();
    };

    voiceState.toggleMute = () => {
      if (!localStream) return false;
      const next = !voiceState.muted;
      localStream.getAudioTracks().forEach((t) => { t.enabled = !next; });
      voiceState.muted = next;
      syncVoiceState();
      return next;
    };

    voiceRef.current = voiceState;

    connect();

    return () => {
      closedByUs = true;
      if (awTimer) clearTimeout(awTimer);
      window.removeEventListener('beforeunload', onBeforeUnload);
      try { voiceRef.current?.leave(true); } catch { /* ignore */ }
      doc.off('update', onDocUpdate);
      awareness.off('update', onAwareness);
      filesMap.unobserve(refreshFiles);
      setDocState(null);
      setAwarenessState(null);
      cleanup();
    };
  }, [roomName, userName, userColor, cleanup, clearSafetyTimer]);

  const sendChat = useCallback((text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed || !wsRef.current || wsRef.current.readyState !== 1) return false;
    wsRef.current.send(JSON.stringify({ t: 'chat', text: trimmed }));
    return true;
  }, []);

  const sendAgent = useCallback(async (message, activeFile, mode = 'agent') => {
    if (busyRef.current) return false;
    clearSafetyTimer();
    busyRef.current = true;
    setAgentBusy(true);
    setAgentStatus('thinking…');
    safetyTimerRef.current = setTimeout(() => {
      safetyTimerRef.current = null;
      busyRef.current = false;
      setAgentBusy(false);
      setAgentStatus(null);
    }, 180_000);
    try {
      const res = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, message, activeFile, mode }),
      });
      if (!res.ok) {
        clearSafetyTimer();
        busyRef.current = false;
        setAgentBusy(false);
        setAgentStatus(null);
        return false;
      }
      return true;
    } catch {
      clearSafetyTimer();
      busyRef.current = false;
      setAgentBusy(false);
      setAgentStatus(null);
      return false;
    }
  }, [roomName, clearSafetyTimer]);

  const runFile = useCallback(async (path) => {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, path, name: userName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}`, output: data.output || data.error || '' };
    return data;
  }, [roomName, userName]);

  const saveCheckpoint = useCallback(async (label) => {
    const res = await fetch('/api/checkpoint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, label }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
    return data;
  }, [roomName]);

  const isValidPath = (clean) => (
    !!clean
    && clean.length <= 120
    && !clean.includes('\\')
    && !clean.includes('\0')
    && clean.split('/').every((seg) => !!seg && seg !== '.' && seg !== '..')
  );

  const createFile = useCallback((p) => {
    const doc = docRef.current;
    if (!doc) return false;
    const clean = String(p || '').trim().replace(/^\/+/, '');
    if (!isValidPath(clean)) return false;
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
    const filesMap = doc.getMap('files');
    if (!filesMap.has(p)) return;
    doc.transact(() => {
      filesMap.delete(p);
      const t = doc.getText(`file:${p}`);
      if (t.length > 0) t.delete(0, t.length);
    });
  }, []);

  const renameFile = useCallback((from, to) => {
    const doc = docRef.current;
    if (!doc) return false;
    const filesMap = doc.getMap('files');
    if (!filesMap.has(from)) return false;
    const clean = String(to || '').trim().replace(/^\/+/, '');
    if (!isValidPath(clean)) return false;
    if (filesMap.has(clean)) return false;
    const oldText = doc.getText(`file:${from}`).toString();
    doc.transact(() => {
      filesMap.delete(from);
      const t = doc.getText(`file:${from}`);
      if (t.length > 0) t.delete(0, t.length);
      filesMap.set(clean, 1);
      if (oldText) doc.getText(`file:${clean}`).insert(0, oldText);
    });
    return true;
  }, []);

  // Create (if missing) and write a file in a single CRDT transaction — used
  // when reverting/discarding deleted files or importing from disk.
  const restoreFile = useCallback((p, content) => {
    const doc = docRef.current;
    if (!doc) return false;
    const clean = String(p || '').trim().replace(/^\/+/, '');
    if (!isValidPath(clean)) return false;
    doc.transact(() => {
      const filesMap = doc.getMap('files');
      if (!filesMap.has(clean)) filesMap.set(clean, 1);
      applyMinimalDiff(doc.getText(`file:${clean}`), content);
    });
    return true;
  }, []);

  // Minimal-diff write: replaces only the changed middle region so CRDT
  // history stays fine-grained for live peers.
  const writeFile = useCallback((p, content) => {
    const doc = docRef.current;
    if (!doc || !doc.getMap('files').has(p)) return;
    doc.transact(() => {
      applyMinimalDiff(doc.getText(`file:${p}`), content);
    });
  }, []);

  // Restore the whole workspace to a checkpoint snapshot (SCM "Restore").
  const restoreCheckpoint = useCallback((cp) => {
    const doc = docRef.current;
    if (!doc || !cp || !cp.files || typeof cp.files !== 'object') return;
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
        if (!isValidPath(p)) continue;
        const want = String(content ?? '');
        if (!filesMap.has(p)) {
          filesMap.set(p, 1);
          if (want) doc.getText(`file:${p}`).insert(0, want);
        } else {
          applyMinimalDiff(doc.getText(`file:${p}`), want);
        }
      }
    });
  }, []);

  const setFilePresence = useCallback((p) => {
    const aw = awarenessRef.current;
    if (aw) aw.setLocalStateField('file', p);
  }, []);

  // Simulated peers live on the server (real Y.Docs with their own client
  // ids), so they behave exactly like extra browser tabs.
  const refreshAI = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/providers');
      if (!res.ok) return null;
      const data = await res.json();
      setAiConfig(data);
      return data;
    } catch { return null; }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    let cancelled = false;
    fetch('/api/ai/providers', { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (!cancelled && data) setAiConfig(data); })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; ac.abort(); };
  }, []);

  // Restore the agent roster on load (it only streams while the page is open).
  useEffect(() => {
    const ac = new AbortController();
    let cancelled = false;
    fetch(`/api/ai/agents?room=${encodeURIComponent(roomName)}`, { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setAiAgents(d.agents || []);
        setBridgeConnected(!!d.bridge);
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; ac.abort(); };
  }, [roomName]);

  const spawnAgent = useCallback(async (task, opts = {}) => {
    try {
      const res = await fetch('/api/ai/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: roomName, task,
          provider: opts.provider, model: opts.model, mode: opts.mode,
          speed: opts.speed,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
      if (data?.agent) {
        setAiAgents((prev) => (prev.some((a) => a.id === data.agent.id)
          ? prev.map((a) => (a.id === data.agent.id ? { ...a, ...data.agent, state: 'working', task } : a))
          : [...prev, { ...data.agent, state: 'working', task }]));
      }
      return data;
    } catch { return null; }
  }, [roomName]);

  const resolveApproval = useCallback(async (id, ok) => {
    const removed = approvalsRef.current.find((a) => a.id === id) || null;
    setApprovals((prev) => prev.filter((a) => a.id !== id));
    try {
      const res = await fetch('/api/ai/approval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, id, ok }),
      });
      if (!res.ok && removed) {
        setApprovals((prev) => (prev.some((a) => a.id === id) ? prev : [...prev, removed]));
      }
    } catch {
      if (removed) {
        setApprovals((prev) => (prev.some((a) => a.id === id) ? prev : [...prev, removed]));
      }
    }
  }, [roomName]);

  const stopAgent = useCallback(async (id) => {
    try {
      const res = await fetch('/api/ai/agents/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, id }),
      });
      if (!res.ok) return false;
      setAiAgents((prev) => prev.filter((a) => a.id !== id));
      return true;
    } catch { return false; }
  }, [roomName]);

  const toggleDemo = useCallback(async (on) => {
    try {
      const res = await fetch('/api/demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, on }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
      setDemoActive(!!data.active);
      return data;
    } catch {
      return null;
    }
  }, [roomName]);

  useEffect(() => {
    const ac = new AbortController();
    let cancelled = false;
    fetch(`/api/demo?room=${encodeURIComponent(roomName)}`, { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d) setDemoActive(!!d.active); })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; ac.abort(); };
  }, [roomName]);

  const joinVoice = useCallback(() => voiceRef.current?.join?.() ?? Promise.resolve(false), []);
  const leaveVoice = useCallback(() => voiceRef.current?.leave?.(), []);
  const toggleMute = useCallback(() => voiceRef.current?.toggleMute?.() ?? false, []);

  return useMemo(() => ({
    status, files, chat, execs, checkpoints, peers, agentStatus, agentBusy,
    agentActions, demoActive, aiAgents, aiConfig, bridgeConnected,
    approvals, ideActions, agentNotices, annotations, terminalEvents,
    voice, joinVoice, leaveVoice, toggleMute,
    spawnAgent, stopAgent, refreshAI, resolveApproval,
    doc: docRef, awareness: awarenessRef, docState, awarenessState, replayTick,
    sendChat, sendAgent, runFile, saveCheckpoint, createFile, deleteFile,
    renameFile, writeFile, restoreFile, restoreCheckpoint, setFilePresence, toggleDemo,
  }), [
    status, files, chat, execs, checkpoints, peers, agentStatus, agentBusy,
    agentActions, demoActive, aiAgents, aiConfig, bridgeConnected,
    approvals, ideActions, agentNotices, annotations, terminalEvents,
    voice, joinVoice, leaveVoice, toggleMute,
    spawnAgent, stopAgent, refreshAI, resolveApproval,
    docState, awarenessState, replayTick,
    sendChat, sendAgent, runFile, saveCheckpoint, createFile, deleteFile,
    renameFile, writeFile, restoreFile, restoreCheckpoint, setFilePresence, toggleDemo,
  ]);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function applyMinimalDiff(ytext, content) {
  const old = ytext.toString();
  const next = String(content ?? '');
  if (old === next) return;
  let start = 0;
  const minLen = Math.min(old.length, next.length);
  while (start < minLen && old.charCodeAt(start) === next.charCodeAt(start)) start += 1;
  if (
    start > 0
    && ((start < old.length && isLowSurrogate(old.charCodeAt(start)))
      || (start < next.length && isLowSurrogate(next.charCodeAt(start))))
    && (isHighSurrogate(old.charCodeAt(start - 1)) || isHighSurrogate(next.charCodeAt(start - 1)))
  ) {
    start -= 1;
  }
  let endOld = old.length;
  let endNew = next.length;
  while (endOld > start && endNew > start && old.charCodeAt(endOld - 1) === next.charCodeAt(endNew - 1)) {
    endOld -= 1;
    endNew -= 1;
  }
  if (
    endOld < old.length && endNew < next.length
    && ((endOld > start && isHighSurrogate(old.charCodeAt(endOld - 1)) && isLowSurrogate(old.charCodeAt(endOld)))
      || (endNew > start && isHighSurrogate(next.charCodeAt(endNew - 1)) && isLowSurrogate(next.charCodeAt(endNew))))
  ) {
    endOld += 1;
    endNew += 1;
  }
  if (endOld > start) ytext.delete(start, endOld - start);
  if (endNew > start) ytext.insert(start, next.slice(start, endNew));
}

function sendAwareness(ws, awareness) {
  try {
    const update = encodeAwarenessUpdate(awareness, [awareness.clientID]);
    const msg = new Uint8Array(update.length + 1);
    msg[0] = PREFIX_AWARENESS;
    msg.set(update, 1);
    ws.send(msg);
  } catch { /* ignore */ }
}
