'use client';

import { useEffect, useRef, useState } from 'react';

const TYPE_LABEL = {
  y: 'edit', chat: 'chat', exec: 'run', checkpoint: 'checkpoint',
  'ai-action': 'ai action', system: 'system',
};

export default function ReplayPanel({ room, tick }) {
  const [events, setEvents] = useState([]);
  const [index, setIndex] = useState(0);
  const [state, setState] = useState(null);
  const [loadedKey, setLoadedKey] = useState('');
  const [file, setFile] = useState('');
  const [playing, setPlaying] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    setEvents([]);
    setIndex(0);
    setState(null);
    setLoadedKey('');
    setFile('');
    setPlaying(false);
  }, [room]);

  useEffect(() => {
    const ac = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/replay?room=${encodeURIComponent(room)}`, { signal: ac.signal });
        if (!res.ok) return;
        const data = await res.json();
        const nextEvents = data.events || [];
        setEvents(nextEvents);
        setIndex((i) => Math.min(i, nextEvents.length));
      } catch { /* ignore */ }
    }, 150);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [room, tick]);

  const current = index > 0 ? events[index - 1] : null;
  const targetEventId = current?.id;
  const stateKey = targetEventId != null ? `${room}:${targetEventId}` : '';

  useEffect(() => {
    if (index <= 0 || targetEventId == null) {
      setState(null);
      setLoadedKey('');
      return undefined;
    }
    const ac = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/replay/state?room=${encodeURIComponent(room)}&index=${encodeURIComponent(targetEventId)}`, { signal: ac.signal });
        if (!res.ok) {
          if (!ac.signal.aborted) setLoadedKey(stateKey);
          return;
        }
        const data = await res.json();
        if (ac.signal.aborted) return;
        const files = data.files || {};
        setState(files);
        setFile((f) => (f && Object.prototype.hasOwnProperty.call(files, f) ? f : Object.keys(files)[0] || ''));
        setLoadedKey(stateKey);
      } catch {
        if (!ac.signal.aborted) setLoadedKey(stateKey);
      }
    }, 150);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [room, index, targetEventId, stateKey]);

  const isReady = index <= 0 || targetEventId == null || loadedKey === stateKey;

  useEffect(() => {
    if (!playing) return undefined;
    if (!events.length || index >= events.length) {
      setPlaying(false);
      return undefined;
    }
    if (!isReady) return undefined;
    timerRef.current = setTimeout(() => {
      setIndex((i) => Math.min(events.length, i + 1));
    }, 220);
    return () => clearTimeout(timerRef.current);
  }, [playing, index, events.length, isReady]);

  const content = state && file ? state[file] : null;
  const sliceStart = Math.max(0, index - 6);

  return (
    <div className="replay">
      <div className="replay-slider">
        <button
          type="button"
          disabled={!events.length}
          onClick={() => {
            if (!events.length) return;
            if (!playing && index >= events.length) {
              setIndex(0);
              setPlaying(true);
            } else {
              setPlaying((p) => !p);
            }
          }}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          min={0}
          max={events.length}
          value={index}
          disabled={!events.length}
          aria-label="Replay timeline position"
          onChange={(e) => { setPlaying(false); setIndex(Number(e.target.value)); }}
        />
        <span style={{ fontFamily: 'var(--ui)', fontSize: 11, color: 'var(--text-dim)' }}>{index}/{events.length}</span>
      </div>
      <div className="replay-meta">
        {current ? (
          <>
            <span>event #{current.id}</span>
            <span>{TYPE_LABEL[current.type] || current.type}</span>
            <span>actor: {current.actor || '—'}</span>
            <span>{Number.isFinite(current.ts) ? new Date(current.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}</span>
            {current.path ? <span>{current.path}</span> : null}
            {current.text ? <span style={{ color: 'var(--text-faint)' }}>“{String(current.text).slice(0, 60)}”</span> : null}
          </>
        ) : (
          <span>Drag the slider to travel through the session. Every edit, chat, run and AI action is in the log.</span>
        )}
      </div>
      <div className="replay-content">
        {content == null ? '— move the slider to reconstruct the workspace at that moment —' : (
          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{content}</pre>
        )}
      </div>
      {state ? (
        <select value={file} onChange={(e) => setFile(e.target.value)} style={{ width: 220 }} aria-label="Replay file">
          {Object.keys(state).map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      ) : null}
      <div className="replay-events">
        {events.slice(sliceStart, index + 5).map((e, offset) => {
          const pos = sliceStart + offset + 1;
          const isCurrent = current?.id === e.id;
          return (
            <div
              key={e.id}
              className={isCurrent ? `ev-${e.actor === 'ai' ? 'ai' : 'user'}` : ''}
              style={{ opacity: isCurrent ? 1 : 0.6, cursor: 'pointer' }}
              title={`Jump to event #${e.id}`}
              onClick={() => { setPlaying(false); setIndex(pos); }}
            >
              #{e.id} {TYPE_LABEL[e.type] || e.type}{e.path ? ` · ${e.path}` : ''}{e.actor ? ` · ${e.actor}` : ''}
            </div>
          );
        })}
      </div>
    </div>
  );
}
