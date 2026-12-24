'use client';

import { useState } from 'react';
import { IconHistory, IconSave } from './Icons.jsx';

// IntelliJ-style local history: checkpoints you can save and diff against.
export default function TimelineView({ checkpoints, onSave, onDiff }) {
  const [label, setLabel] = useState('');
  const list = [...(checkpoints || [])].reverse();

  const submit = () => {
    onSave(label.trim() || 'checkpoint');
    setLabel('');
  };

  return (
    <div className="view">
      <div className="view-head">
        <span>Timeline</span>
        <span className="view-sub">local history</span>
      </div>
      <div className="tl-save">
        <input
          placeholder="checkpoint label…"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        />
        <button className="primary" onClick={submit}>
          <IconSave /> Save
        </button>
      </div>
      <div className="tl-list">
        {list.length === 0 ? (
          <div className="view-empty">
            <IconHistory /><br />No checkpoints yet.<br />
            <span className="dim">Ctrl+S saves one anytime.</span>
          </div>
        ) : null}
        {list.map((c) => (
          <div key={c.id} className="tl-item" onClick={() => onDiff(c.id)}>
            <span className="tl-dot" />
            <span className="tl-label">{c.label}</span>
            <span className="tl-time">{new Date(c.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            <span className="tl-files">{Object.keys(c.files || {}).length} files</span>
          </div>
        ))}
      </div>
    </div>
  );
}
