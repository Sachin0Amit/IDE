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
  const [file, setFile] = useState('');
  const [playing, setPlaying] = useState(false);
  const timerRef = useRef(null);

  const load = async () => {
    try {
      const res = await fetch(`/api/replay?room=${encodeURIComponent(room)}`);
      const data = await res.json();
      setEvents(data.events || []);
      setIndex((i) => Math.min(i, (data.events || []).length));
    } catch { /* ignore */ }
  };

  useEffect(() => { load(); }, [room, tick]);

  useEffect(() => {
    if (index <= 0) { setState(null); return undefined; }
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/replay/state?room=${encodeURIComponent(room)}&index=${index}`);
        const data = await res.json();
        setState(data.files || {});
        setFile((f) => (f && data.files && data.files[f] ? f : Object.keys(data.files || {})[0] || ''));
      } catch { /* ignore */ }
    }, 150);
    return () => clearTimeout(t);
  }, [room, index]);

  useEffect(() => {
    if (!playing) return undefined;
    timerRef.current = setInterval(() => {
      setIndex((i) => {
        if (i >= events.length) { setPlaying(false); return i; }
        return i + 1;
      });
    }, 220);
    return () => clearInterval(timerRef.current);
  }, [playing, events.length]);

  const current = events[index - 1];
  const content = state && file ? state[file] : null;

  return (
    <div className="replay">
      <div className="replay-slider">
        <button onClick={() => { setPlaying((p) => !p); if (index >= events.length) setIndex(0); }}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range" min={0} max={events.length} value={index}
          onChange={(e) => { setPlaying(false); setIndex(Number(e.target.value)); }}
        />
        <span style={{ fontFamily: 'var(--sans)', fontSize: 11, color: 'var(--muted)' }}>{index}/{events.length}</span>
      </div>
      <div className="replay-meta">
        {current ? (
          <>
            <span>event #{current.id}</span>
            <span>{TYPE_LABEL[current.type] || current.type}</span>
            <span>actor: {current.actor || '—'}</span>
            <span>{new Date(current.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            {current.path ? <span>{current.path}</span> : null}
            {current.text ? <span style={{ color: 'var(--muted-2)' }}>“{String(current.text).slice(0, 60)}”</span> : null}
          </>
        ) : (
          <span>Drag the slider to travel through the session. Every edit, chat, run and AI action is in the log.</span>
        )}
      </div>
      <div className="replay-content">{content == null ? '— move the slider to reconstruct the workspace at that moment —' : content}</div>
      {state ? (
        <select value={file} onChange={(e) => setFile(e.target.value)} style={{ width: 220 }}>
          {Object.keys(state).map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      ) : null}
      <div className="replay-events">
        {events.slice(Math.max(0, index - 6), index + 5).map((e) => (
          <div
            key={e.id}
            className={e.id === index ? `ev-${e.actor === 'ai' ? 'ai' : 'user'}` : ''}
            style={{ opacity: e.id === index ? 1 : 0.6 }}
          >
            #{e.id} {TYPE_LABEL[e.type] || e.type}{e.path ? ` · ${e.path}` : ''}{e.actor ? ` · ${e.actor}` : ''}
          </div>
        ))}
      </div>
    </div>
  );
}
