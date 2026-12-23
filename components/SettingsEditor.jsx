'use client';

import { useMemo, useState } from 'react';
import { THEMES } from '../lib/themes';

// Settings UI rendered as an editor tab (VS Code style): search filter,
// sections, live-apply + localStorage persistence.
const SECTIONS = [
  { id: 'common', label: 'Commonly Used', keys: ['theme', 'fontSize', 'wordWrap', 'autoSave', 'minimap', 'autoReply'] },
  { id: 'editor', label: 'Editor', keys: ['fontSize', 'tabSize', 'lineNumbers', 'wordWrap', 'minimap'] },
  { id: 'agent', label: 'AI Agent', keys: ['agentMode', 'autoReply'] },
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
};

export default function SettingsEditor({ settings, onSet }) {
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
      return <span className={`switch ${val ? 'on' : ''}`} onClick={() => onSet(key, !val)} role="switch" aria-checked={!!val} />;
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
