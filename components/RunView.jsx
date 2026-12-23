'use client';

import { useMemo, useState } from 'react';
import { FileChip, IconPlay, IconPlayCircle, IconStop, IconRestart, IconBraces } from './Icons.jsx';

const RUNNABLE = /\.(js|mjs|cjs|py|rs|c|cpp|cc|cxx|pl)$/i;

// Run & Debug view: launch the active file (F5), runnable file list with
// per-file run buttons, and the shared run history.
export default function RunView({ files, activeFile, onRun, execs, onOpenOutput }) {
  const [selected, setSelected] = useState(activeFile || '');

  const runnable = useMemo(() => files.filter((f) => RUNNABLE.test(f)), [files]);
  const launch = selected && RUNNABLE.test(selected) ? selected : runnable.find((f) => f === activeFile) || runnable[0] || '';
  const history = [...(execs || [])].reverse().slice(0, 25);

  return (
    <div className="view">
      <div className="view-head">
        <span>Run and Debug</span>
        <div className="view-actions">
          <button className="icon-btn sm" title="Show output" onClick={onOpenOutput}><IconBraces width={14} height={14} /></button>
        </div>
      </div>

      <div className="run-config">
        <div className="run-launch">
          <select value={launch} onChange={(e) => setSelected(e.target.value)}>
            {runnable.length === 0 ? <option value="">no runnable files</option> : null}
            {runnable.map((f) => <option key={f} value={f}>Run active file — {f}</option>)}
          </select>
          <button className="btn primary" disabled={!launch} onClick={() => onRun(launch)} title="Run (F5)">
            <IconPlay width={12} height={12} /> Run
          </button>
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--text-faint)', lineHeight: 1.6 }}>
          Files execute in an isolated sandbox with a 10s timeout (per stage for
          compiled languages). Output streams to every peer in the room in real time.
        </div>
      </div>

      <div className="view-body">
        <div className="view-section open"><span>Workspace files</span></div>
        <div className="run-list">
          {runnable.map((f) => (
            <div key={f} className="run-item" onClick={() => onRun(f)} title={`Run ${f}`}>
              <FileChip path={f} size={16} />
              <span className="run-path">{f}</span>
              <button className="icon-btn sm" title={`Run ${f}`} onClick={(e) => { e.stopPropagation(); onRun(f); }}>
                <IconPlayCircle width={15} height={15} />
              </button>
            </div>
          ))}
          {runnable.length === 0 ? <div className="view-empty">Create a .js, .py or .rs file to run it.</div> : null}
        </div>

        <div className="view-section open" style={{ marginTop: 10 }}>
          <span>Run history</span>
          <span className="count">{history.length || ''}</span>
        </div>
        <div className="run-list">
          {history.map((e) => (
            <div key={e.id} className="run-item" onClick={onOpenOutput} title={(e.output || '').slice(0, 200)}>
              <span className={`run-state ${e.ok ? '' : 'fail'}`} />
              <span className="run-path">{e.path}</span>
              <span style={{ fontSize: 11, color: 'var(--text-faint)', flex: 'none' }}>
                {e.durationMs}ms · {new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · {e.actor}
              </span>
            </div>
          ))}
          {history.length === 0 ? <div className="view-empty">No runs yet. Press F5.</div> : null}
        </div>
      </div>
    </div>
  );
}
