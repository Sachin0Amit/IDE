'use client';

import { useEffect, useRef, useState } from 'react';
import { IconSparkle, IconSend, IconMic, FileChip } from './Icons.jsx';

const SUGGESTIONS = [
  'Explain this file',
  'Add tests',
  'Refactor for clarity',
  'Fix the problems',
];

// Agent Manager dock (Antigravity style): shared room chat + AI agent with
// two modes (Agent / Ask), live status, suggestion chips, context chip.
export default function ChatPanel({
  chat, agentStatus, agentBusy, activeFile, onSend, autoReply, setAutoReply, mode, setMode, hub, onNotify,
}) {
  const [text, setText] = useState('');
  const [showSuggest, setShowSuggest] = useState(true);
  const [listening, setListening] = useState(false);
  const recRef = useRef(null);
  const logRef = useRef(null);

  // Voice input (Web Speech API) — dictate a task instead of typing it.
  const toggleVoice = () => {
    if (recRef.current) {
      try { recRef.current.stop(); } catch { /* ignore */ }
      recRef.current = null;
      setListening(false);
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { onNotify?.('Speech recognition is not available in this browser.'); return; }
    const rec = new SR();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (e) => {
      const t = [...e.results].map((r) => r[0].transcript).join('');
      setText(t);
    };
    rec.onend = () => { setListening(false); recRef.current = null; };
    rec.onerror = () => { setListening(false); recRef.current = null; };
    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      recRef.current = null;
      setListening(false);
    }
  };

  useEffect(() => () => {
    if (recRef.current) {
      try { recRef.current.abort?.(); } catch { /* ignore */ }
      recRef.current = null;
    }
  }, []);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat, agentStatus]);

  const submit = (t, forceReply) => {
    const body = String(t ?? text).trim();
    if (!body) return;
    if (onSend(body, forceReply ?? autoReply) !== false) {
      setText('');
      setShowSuggest(false);
    }
  };

  return (
    <div className="chat">
      {hub}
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
            Pick a provider and model above, then delegate a task. Agents join the room with their own
            cursors, edit files live and run the result. The AI reads your workspace through retrieval:
            it gets the active file in full plus the most relevant chunks of every other file.
            Try <b>“add a sieve.py and run it”</b>.
          </div></div>
        ) : null}
        {chat.map((m) => (
          <div key={m.id} className={`msg ${m.role === 'ai' ? 'ai' : 'mine'}`}>
            <div className="who">
              {m.role === 'ai' ? `✦ ${m.author || 'AI Agent'}` : m.author}
              <span className="when" style={{ color: 'var(--text-faint)', fontSize: 10 }}>
                {Number.isFinite(m.ts) ? new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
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
            <button key={s} className="chip" onClick={() => submit(`${s}${activeFile ? ` (${activeFile})` : ''}`, true)}>{s}</button>
          ))}
        </div>
      ) : null}
      <div className="chat-input">
        <div className="input-col">
          {activeFile ? (
            <div className="ctx-chip" title="HyperRAG: the active file is sent in full; the rest of the workspace goes through hybrid BM25 + dense n-gram retrieval, symbol-graph expansion, diversity re-ranking and line-level compression">
              context: <FileChip path={activeFile} size={13} /> {activeFile} + HyperRAG over workspace
            </div>
          ) : null}
          <textarea
            value={text}
            aria-label={mode === 'ask' ? 'Ask about the codebase' : 'Command the agent'}
            placeholder={mode === 'ask' ? 'Ask about the codebase…' : 'Command the agent — e.g. “add a sieve.py and run it”'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <button
          type="button"
          className={`voice-btn ${listening ? 'on' : ''}`}
          onClick={toggleVoice}
          aria-label={listening ? 'Stop listening' : 'Dictate with your microphone'}
          aria-pressed={listening}
          title={listening ? 'Stop listening' : 'Dictate with your microphone'}
        >
          <IconMic width={15} height={15} />
        </button>
        <button type="button" className="send" onClick={() => submit()} disabled={!text.trim()} aria-label="Send message" title="Send (Enter)">
          <IconSend width={15} height={15} />
        </button>
      </div>
    </div>
  );
}
