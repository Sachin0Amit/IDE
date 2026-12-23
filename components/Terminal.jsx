'use client';

import { useEffect, useRef, useState } from 'react';
import { IconTrash, IconPlus, IconChevronDown } from './Icons.jsx';

// Shared virtual terminal for the room, with command history (↑/↓),
// clear action and welcome banner. Server executes against the CRDT
// workspace (ls, cat, run, node, python, git status/log, touch, rm…).
export default function Terminal({ room, tick, injected = [] }) {
  const [lines, setLines] = useState([
    { kind: 'sys', text: 'CloudStudio shared terminal — type "help" for commands. Everyone in the room sees the same history.' },
  ]);
  const [cmd, setCmd] = useState('');
  const [history, setHistory] = useState([]);
  const [histIdx, setHistIdx] = useState(-1);
  const logRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  useEffect(() => { inputRef.current?.focus(); }, []);

  // Lines pushed by an agent (the `terminal` IDE action).
  useEffect(() => {
    if (!injected.length) return;
    setLines((l) => [...l, ...injected.map((i) => ({ kind: i.kind || 'out', text: i.text }))]);
  }, [injected.length]);

  const run = async () => {
    const c = cmd.trim();
    if (!c) return;
    setCmd('');
    setHistory((h) => [...h, c]);
    setHistIdx(-1);
    setLines((l) => [...l, { kind: 'cmd', text: c }]);
    try {
      const res = await fetch('/api/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, cmd: c }),
      });
      const data = await res.json();
      if (data.clear) setLines([{ kind: 'sys', text: 'cleared' }]);
      else setLines((l) => [...l, { kind: 'out', text: data.output || '(no output)' }]);
    } catch (e) {
      setLines((l) => [...l, { kind: 'out', text: `error: ${e.message}` }]);
    }
  };

  const onKey = (e) => {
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
    <div className="term" onClick={() => inputRef.current?.focus()}>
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
        />
      </div>
    </div>
  );
}
