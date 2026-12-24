'use client';

import { useMemo, useRef, useState } from 'react';
import { THEMES } from '../lib/themes';
import { IconPlay } from './Icons.jsx';

// Settings UI rendered as an editor tab (VS Code style): search filter,
// sections, live-apply + localStorage persistence.
const SECTIONS = [
  { id: 'common', label: 'Commonly Used', keys: ['theme', 'fontSize', 'wordWrap', 'autoSave', 'minimap', 'autoReply'] },
  { id: 'editor', label: 'Editor', keys: ['fontSize', 'tabSize', 'lineNumbers', 'wordWrap', 'minimap', 'cursorLabels'] },
  { id: 'agent', label: 'Agents', keys: ['agentMode', 'autoReply', 'maxAgents', 'approvalPolicy', 'actionSpeed', 'autoFollow'] },
  { id: 'access', label: 'Accessibility', keys: ['reduceMotion', 'highContrast', 'uiScale', 'focusRing'] },
];

const META = {
  theme: { name: 'workbench.colorTheme', note: 'Specifies the color theme used in the workbench.', type: 'theme' },
  fontSize: { name: 'editor.fontSize', note: 'Controls the font size in pixels.', type: 'number', min: 10, max: 24 },
  tabSize: { name: 'editor.tabSize', note: 'The number of spaces a tab is equal to.', type: 'tabs' },
  lineNumbers: { name: 'editor.lineNumbers', note: 'Controls the display of line numbers.', type: 'bool' },
  wordWrap: { name: 'editor.wordWrap', note: 'Controls how lines should wrap.', type: 'bool' },
  minimap: { name: 'editor.minimap.enabled', note: 'Controls whether the minimap is shown.', type: 'bool' },
  autoSave: { name: 'files.autoSave', note: 'Auto-checkpoint the workspace on a timer.', type: 'bool' },
  autoReply: { name: 'agent.autoReply', note: 'AI answers every room chat message automatically.', type: 'bool' },
  agentMode: { name: 'agent.defaultMode', note: 'Default agent mode: Agent (edits files, runs code) or Ask (read-only).', type: 'mode' },
  maxAgents: { name: 'agent.maxConcurrent', note: 'How many agents may work in this room at the same time.', type: 'maxAgents' },
  approvalPolicy: { name: 'agent.approvalPolicy', note: 'Ask before destructive actions (delete, shell, local bridge) or allow them automatically.', type: 'approval' },
  actionSpeed: { name: 'agent.actionSpeed', note: 'How fast agents type and act: deliberate, balanced or fast.', type: 'speed' },
  autoFollow: { name: 'agent.autoFollow', note: 'Jump the editor to an agent when it opens a file.', type: 'bool' },
  cursorLabels: { name: 'editor.cursorLabels', note: 'Always show remote cursor name labels (not only on hover).', type: 'bool' },
  reduceMotion: { name: 'accessibility.reduceMotion', note: 'Disable animations and transitions across the workbench.', type: 'bool' },
  highContrast: { name: 'accessibility.highContrast', note: 'Stronger borders and text contrast.', type: 'bool' },
  uiScale: { name: 'accessibility.uiScale', note: 'Interface text size.', type: 'scale' },
  focusRing: { name: 'accessibility.focusRing', note: 'Always show a visible keyboard focus ring.', type: 'bool' },
};

function AIProviders({ aiConfig, onRefresh }) {
  const [state, setState] = useState({});
  const providers = aiConfig?.providers || [];
  const [drafts, setDrafts] = useState({});
  const [urlDrafts, setUrlDrafts] = useState({});
  const inflightRef = useRef(new Map());

  const save = async (id, patch) => {
    const cleanPatch = { ...patch };
    if (cleanPatch.apiKey !== undefined) {
      cleanPatch.apiKey = String(cleanPatch.apiKey).trim();
      if (!cleanPatch.apiKey) return true;
    }
    if (cleanPatch.baseUrl !== undefined) {
      cleanPatch.baseUrl = String(cleanPatch.baseUrl).trim();
    }
    const key = `${id}:${JSON.stringify(cleanPatch)}`;
    if (inflightRef.current.has(key)) return inflightRef.current.get(key);

    const promise = (async () => {
      try {
        const res = await fetch('/api/ai/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: id, patch: cleanPatch }),
        });
        let data = null;
        try { data = await res.json(); } catch { /* ignore */ }
        if (!res.ok || data?.ok === false || data?.error) {
          const msg = (data?.error || `save failed (${res.status})`).slice(0, 60);
          setState((s) => ({ ...s, [id]: msg }));
          return false;
        }
        if (cleanPatch.apiKey !== undefined) {
          setDrafts((d) => {
            const next = { ...d };
            delete next[id];
            return next;
          });
        }
        if (cleanPatch.baseUrl !== undefined) {
          setUrlDrafts((d) => {
            const next = { ...d };
            delete next[id];
            return next;
          });
        }
        setState((s) => {
          const next = { ...s };
          if (next[id] && !String(next[id]).startsWith('ok') && next[id] !== 'testing') delete next[id];
          return next;
        });
        onRefresh?.();
        return true;
      } catch (e) {
        setState((s) => ({ ...s, [id]: (e.message || 'save failed').slice(0, 60) }));
        return false;
      } finally {
        inflightRef.current.delete(key);
      }
    })();

    inflightRef.current.set(key, promise);
    return promise;
  };

  const test = async (id) => {
    setState((s) => ({ ...s, [id]: 'testing' }));
    try {
      const pending = {};
      const keyDraft = (drafts[id] ?? '').trim();
      if (keyDraft) pending.apiKey = keyDraft;
      if (urlDrafts[id] !== undefined) pending.baseUrl = urlDrafts[id].trim();
      if (Object.keys(pending).length) {
        const saved = await save(id, pending);
        if (!saved) return;
      }
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: id }),
      });
      let data = null;
      try { data = await res.json(); } catch { /* ignore */ }
      if (!res.ok) {
        setState((s) => ({ ...s, [id]: (data?.error || `failed (${res.status})`).slice(0, 60) }));
        return;
      }
      setState((s) => ({ ...s, [id]: data?.ok ? `ok ${data.ms}ms` : (data?.error || 'failed').slice(0, 60) }));
    } catch (e) {
      setState((s) => ({ ...s, [id]: (e.message || 'failed').slice(0, 60) }));
    }
  };

  const onSwitchKey = (fn) => (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  };

  return (
    <div className="settings-section" style={{ maxWidth: 920 }}>
      <h3>AI Providers</h3>
      <div className="set-note" style={{ marginBottom: 10, lineHeight: 1.6 }}>
        Keys are stored on the server in <code>data/ai-config.json</code> and never sent to other peers.
        Enable a provider, paste its key, pick a model, then set it as the room default from the agent panel.
      </div>
      <div className="ai-provider-list">
        {providers.map((p) => {
          const statusText = state[p.id] || (p.enabled ? 'enabled' : 'off');
          const testing = state[p.id] === 'testing';
          return (
            <div className="ai-provider-row" key={p.id} style={{ flexWrap: 'wrap' }}>
              <span
                className={`switch ${p.enabled ? 'on' : ''}`}
                role="switch"
                tabIndex={0}
                aria-checked={!!p.enabled}
                aria-label={`Enable ${p.label}`}
                onClick={() => save(p.id, { enabled: !p.enabled })}
                onKeyDown={onSwitchKey(() => save(p.id, { enabled: !p.enabled }))}
              />
              <span className="ap-name">{p.label}</span>
              <input
                type="password"
                placeholder={p.hasKey ? `key ${p.keyPreview}` : `paste ${p.keyHint}`}
                value={drafts[p.id] ?? ''}
                onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                onBlur={() => { if ((drafts[p.id] ?? '').trim()) save(p.id, { apiKey: drafts[p.id].trim() }); }}
                onKeyDown={(e) => { if (e.key === 'Enter' && (drafts[p.id] ?? '').trim()) save(p.id, { apiKey: drafts[p.id].trim() }); }}
                spellCheck={false}
              />
              {p.kind === 'openai' ? (
                <input
                  type="url"
                  placeholder={p.baseUrl || 'base URL (e.g. http://localhost:1234/v1)'}
                  value={urlDrafts[p.id] ?? p.baseUrl ?? ''}
                  onChange={(e) => setUrlDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  onBlur={() => {
                    const next = urlDrafts[p.id];
                    if (next !== undefined && next.trim() !== (p.baseUrl || '')) {
                      save(p.id, { baseUrl: next.trim() });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && urlDrafts[p.id] !== undefined) {
                      save(p.id, { baseUrl: urlDrafts[p.id].trim() });
                    }
                  }}
                  title="OpenAI-compatible API base URL"
                  spellCheck={false}
                  style={{ minWidth: 200 }}
                />
              ) : null}
              <select
                value={p.model || ''}
                onChange={(e) => save(p.id, { model: e.target.value })}
                title="Default model"
              >
                {(p.models || []).map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              <button className="btn" onClick={() => test(p.id)} disabled={testing} title="Send a test prompt">
                <IconPlay width={10} height={10} /> Test
              </button>
              <span
                className={`ap-state ${String(state[p.id] || '').startsWith('ok') ? 'on' : ''}`}
                title={statusText}
                style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {statusText}
              </span>
            </div>
          );
        })}
      </div>
      <div className="set-note" style={{ marginTop: 10, lineHeight: 1.6 }}>
        OpenAI-compatible endpoints (DeepSeek, Groq, OpenRouter, Ollama, LM Studio, vLLM) work out of the box —
        set the base URL when saving the provider if yours is self-hosted.
      </div>
    </div>
  );
}

export default function SettingsEditor({ settings, onSet, aiConfig, onRefreshAI }) {
  const [q, setQ] = useState('');

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const out = [];
    for (const s of SECTIONS) {
      const keys = s.keys.filter((k) => {
        const m = META[k];
        return !needle || `${m.name} ${m.note}`.toLowerCase().includes(needle);
      });
      if (keys.length) out.push({ ...s, keys });
    }
    return out;
  }, [q]);

  const control = (key) => {
    const m = META[key];
    const val = settings[key];
    if (m.type === 'theme') {
      return (
        <select value={val} onChange={(e) => onSet(key, e.target.value)}>
          {Object.values(THEMES).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
      );
    }
    if (m.type === 'mode') {
      return (
        <select value={val} onChange={(e) => onSet(key, e.target.value)}>
          <option value="agent">agent</option>
          <option value="ask">ask</option>
        </select>
      );
    }
    if (m.type === 'bool') {
      return (
        <span
          className={`switch ${val ? 'on' : ''}`}
          onClick={() => onSet(key, !val)}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSet(key, !val); } }}
          role="switch"
          tabIndex={0}
          aria-checked={!!val}
          aria-label={m.name}
        />
      );
    }
    if (m.type === 'maxAgents') {
      return (
        <select value={val} onChange={(e) => onSet(key, Number(e.target.value))}>
          {[1, 2, 3, 4, 6, 8].map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      );
    }
    if (m.type === 'approval') {
      return (
        <select value={val} onChange={(e) => onSet(key, e.target.value)}>
          <option value="ask">Ask before destructive actions</option>
          <option value="auto">Allow automatically</option>
        </select>
      );
    }
    if (m.type === 'speed') {
      return (
        <select value={val} onChange={(e) => onSet(key, e.target.value)}>
          <option value="deliberate">Deliberate</option>
          <option value="balanced">Balanced</option>
          <option value="fast">Fast</option>
        </select>
      );
    }
    if (m.type === 'scale') {
      return (
        <select value={val} onChange={(e) => onSet(key, e.target.value)}>
          <option value="normal">Normal</option>
          <option value="large">Large</option>
        </select>
      );
    }
    if (m.type === 'tabs') {
      return (
        <select value={val} onChange={(e) => onSet(key, Number(e.target.value))}>
          {[2, 4, 8].map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      );
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, width: '100%' }}>
        <input type="range" min={m.min} max={m.max} value={val} onChange={(e) => onSet(key, Number(e.target.value))} />
        <span className="set-val">{val}px</span>
      </div>
    );
  };

  return (
    <div className="settings-editor">
      <input className="settings-search" placeholder="Search settings" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
      <AIProviders aiConfig={aiConfig} onRefresh={onRefreshAI} />
      {rows.map((s) => (
        <div key={s.id} className="settings-section">
          <h3>{s.label}</h3>
          {s.keys.map((k) => (
            <div key={k} className="setting-row">
              <div className="set-desc">
                <div className="set-name">{META[k].name}</div>
                <div className="set-note">{META[k].note}</div>
              </div>
              <div className="set-control">{control(k)}</div>
            </div>
          ))}
        </div>
      ))}
      <div className="dim" style={{ fontSize: 12, marginTop: 12 }}>
        Settings persist per browser in localStorage. They apply instantly to every editor group.
      </div>
    </div>
  );
}
