'use client';

import { useEffect, useRef, useState } from 'react';
import { IconSparkle, IconSend, IconChevronDown } from './Icons.jsx';
import { FileChip } from './Icons.jsx';

const SUGGESTIONS = [
  'Explain this file',
  'Add tests',
  'Refactor for clarity',
  'Fix the problems',
];

// Agent Manager dock (Antigravity style): shared room chat + AI agent with
// two modes (Agent / Ask), live status, suggestion chips, context chip.
export default function ChatPanel({
  chat, agentStatus, agentBusy, activeFile, onSend, autoReply, setAutoReply, mode, setMode, onGoPalette,
}) {
  const [text, setText] = useState('');
  const [showSuggest, setShowSuggest] = useState(true);
  const logRef = useRef(null);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat, agentStatus]);

  const submit = (t) => {
    const body = String(t ?? text).trim();
    if (!body) return;
    setText('');
    setShowSuggest(false);
    onSend(body, true);
  };

  return (
    <div className="chat">
      <div className="chat-modes">
        <button className={`mode ${mode === 'agent' ? 'on' : ''}`} onClick={() => setMode('agent')} title="Agent: can edit files and run code">
          <IconSparkle width={13} height={13} /> Agent
        </button>
        <button className={`mode ${mode === 'ask' ? 'on' : ''}`} onClick={() => setMode('ask')} title="Ask: answers questions without editing">
          Ask
        </button>
        <div className="spacer" />
        <label className="auto-toggle" title="AI replies to every room message" style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-dim)', cursor: 'pointer' }}>
          <input type="checkbox" checked={autoReply} onChange={(e) => setAutoReply(e.target.checked)} style={{ accentColor: 'var(--ai)' }} />
          auto-reply
        </label>
      </div>
      <div className="chat-log" ref={logRef}>
        {chat.length === 0 ? (
          <div className="msg sys"><div className="bubble">
            No messages yet. Command the agent — it joins the room with its own visible cursor,
            edits files live and runs the result. Try <b>“add a sieve.py and run it”</b>.
          </div></div>
        ) : null}
        {chat.map((m) => (
          <div key={m.id} className={`msg ${m.role === 'ai' ? 'ai' : 'mine'}`}>
            <div className="who">
              {m.role === 'ai' ? '✦ AI Agent' : m.author}
              <span className="when" style={{ color: 'var(--text-faint)', fontSize: 10 }}>
                {new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
            <div className="bubble">{m.text}</div>
          </div>
        ))}
        {agentStatus && agentBusy ? (
          <div className="agent-status">
            <span className="pulse" />{agentStatus}
          </div>
        ) : null}
      </div>
      {showSuggest && chat.length === 0 ? (
        <div className="chat-suggestions">
          {SUGGESTIONS.map((s) => (
            <button key={s} className="chip" onClick={() => submit(`${s}${activeFile ? ` (${activeFile})` : ''}`)}>{s}</button>
          ))}
        </div>
      ) : null}
      <div className="chat-input">
        <div className="input-col">
          {activeFile ? (
            <div className="ctx-chip" title="Active file sent as agent context">
              context: <FileChip path={activeFile} size={13} /> {activeFile}
            </div>
          ) : null}
          <textarea
            value={text}
            placeholder={mode === 'ask' ? 'Ask about the codebase…' : 'Command the agent — e.g. “add a sieve.py and run it”'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
            }}
          />
        </div>
        <button className="send" onClick={() => submit()} disabled={!text.trim()} title="Send (Enter)">
          <IconSend width={15} height={15} />
        </button>
      </div>
    </div>
  );
}
