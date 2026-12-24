'use client';

import { useEffect, useRef, useState } from 'react';
import { IconTrash } from './Icons.jsx';

const MAX_LINES = 500;
const BANNER = { kind: 'sys', text: 'CloudStudio shared terminal — type "help" for commands (ls, cat, mv, cp, grep, head, tail, wc, run, git status/log). Synced live with everyone in the room.' };

// Shared virtual terminal for the room, with command history (↑/↓),
// live room-synced execution log, clear action and welcome banner.
export default function Terminal({ room, actor = 'user', events = [], injected = [] }) {
  const [lines, setLines] = useState([BANNER]);
  const [cmd, setCmd] = useState('');
  const [history, setHistory] = useState([]);
  const [histIdx, setHistIdx] = useState(-1);
  const logRef = useRef(null);
  const inputRef = useRef(null);
  const lastInjectedIdRef = useRef(0);
  const lastEventIdRef = useRef(0);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  useEffect(() => { inputRef.current?.focus(); }, []);

  useEffect(() => {
    lastEventIdRef.current = 0;
    lastInjectedIdRef.current = 0;
    setLines([BANNER]);
  }, [room]);

  // Room-synced terminal history from hello + live WebSocket broadcasts.
  useEffect(() => {
    if (!events.length) {
      if (lastEventIdRef.current > 0) {
        lastEventIdRef.current = 0;
        setLines([{ kind: 'sys', text: 'cleared' }]);
      }
      return;
    }
    const maxEventId = Math.max(...events.map((e) => e.id ?? 0));
    const rolledBack = maxEventId < lastEventIdRef.current;
    if (rolledBack) lastEventIdRef.current = 0;
    const fresh = events
      .filter((e) => (e.id ?? 0) > lastEventIdRef.current)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    if (!fresh.length) return;
    lastEventIdRef.current = Math.max(lastEventIdRef.current, ...fresh.map((e) => e.id ?? 0));
    const nextLines = [];
    for (const e of fresh) {
      const prefix = e.actor && e.actor !== actor ? `[${e.actor}] ` : '';
      nextLines.push({ kind: 'cmd', text: `${prefix}${e.cmd}` });
      if (e.output) nextLines.push({ kind: 'out', text: e.output });
    }
    setLines((l) => (rolledBack ? nextLines : [...l, ...nextLines]).slice(-MAX_LINES));
  }, [events, actor]);

  // Lines pushed by an agent (the `terminal` IDE action).
  useEffect(() => {
    if (!injected.length) return;
    const fresh = injected.filter((i, idx) => (i.id ?? idx + 1) > lastInjectedIdRef.current);
    if (!fresh.length) return;
    const last = fresh[fresh.length - 1];
    lastInjectedIdRef.current = last.id ?? injected.length;
    setLines((l) => [...l, ...fresh.map((i) => ({ kind: i.kind || 'out', text: i.text }))].slice(-MAX_LINES));
  }, [injected]);

  const sendCmd = async (raw) => {
    const c = raw.trim();
    if (!c) return;
    setHistory((h) => [...h, c]);
    setHistIdx(-1);
    try {
      const res = await fetch('/api/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, cmd: c, name: actor }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLines((l) => [...l, { kind: 'cmd', text: c }, { kind: 'out', text: `error: ${data.error || `HTTP ${res.status}`}` }].slice(-MAX_LINES));
        return;
      }
      if (data.clear && !data.entry) setLines([{ kind: 'sys', text: 'cleared' }]);
      else if (!data.entry) {
        setLines((l) => [...l, { kind: 'cmd', text: c }, { kind: 'out', text: data.output || '(no output)' }].slice(-MAX_LINES));
      }
    } catch (e) {
      setLines((l) => [...l, { kind: 'cmd', text: c }, { kind: 'out', text: `error: ${e.message}` }].slice(-MAX_LINES));
    }
  };

  const run = async () => {
    const c = cmd.trim();
    if (!c) return;
    setCmd('');
    await sendCmd(c);
  };

  const onKey = (e) => {
    if (e.nativeEvent?.isComposing) return;
    if (e.key === 'Enter') run();
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!history.length) return;
      const next = histIdx === -1 ? history.length - 1 : Math.max(0, histIdx - 1);
      setHistIdx(next);
      setCmd(history[next]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histIdx === -1) return;
      const next = histIdx + 1;
      if (next >= history.length) { setHistIdx(-1); setCmd(''); }
      else { setHistIdx(next); setCmd(history[next]); }
    } else if (e.key === 'l' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      setLines([]);
    }
  };

  return (
    <div
      className="term"
      onClick={() => {
        if (window.getSelection?.()?.toString()) return;
        inputRef.current?.focus();
      }}
    >
      <div className="term-log" ref={logRef}>
        {lines.map((l, i) => (
          <div key={i} className={`term-line ${l.kind}`}>{l.text}</div>
        ))}
      </div>
      <div className="term-input-row">
        <span className="prompt">workspace $</span>
        <input
          ref={inputRef}
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
          autoComplete="off"
          aria-label="Shared terminal command"
        />
        <button
          type="button"
          className="icon-btn sm"
          title="Clear shared terminal"
          aria-label="Clear shared terminal"
          onClick={(e) => { e.stopPropagation(); sendCmd('clear'); }}
        >
          <IconTrash width={12} height={12} />
        </button>
      </div>
    </div>
  );
}
