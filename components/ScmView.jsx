'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileChip, IconGitBranch, IconSync, IconCheck, IconUndo, IconHistory, IconSplit,
} from './Icons.jsx';
import { diffLines } from './DiffPanel.jsx';

// Source Control view: working changes vs the last checkpoint (M/A/D),
// commit = save checkpoint, history with diff / restore. The room's
// checkpoints play the role of the local git history.
export default function ScmView({ files, content, baseline, checkpoints, onCommit, onDiff, onDiscard, onRestore, onOpen }) {
  const [message, setMessage] = useState('');
  const [confirmRestoreId, setConfirmRestoreId] = useState(null);
  const confirmTimerRef = useRef(null);

  useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
  }, []);

  const askOrRestore = (c) => {
    if (confirmRestoreId === c.id) {
      if (confirmTimerRef.current) { clearTimeout(confirmTimerRef.current); confirmTimerRef.current = null; }
      setConfirmRestoreId(null);
      onRestore(c);
      return;
    }
    setConfirmRestoreId(c.id);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmRestoreId(null);
    }, 4000);
  };

  const changes = useMemo(() => {
    const out = [];
    const paths = new Set([...Object.keys(baseline || {}), ...files]);
    for (const p of paths) {
      const now = content[p] ?? null;
      const before = baseline?.[p] ?? null;
      if (now === before) continue;
      let status = 'M';
      if (before === null) status = 'A';
      else if (now === null) status = 'D';
      let added = 0;
      let removed = 0;
      if (now !== null && before !== null) {
        const lines = diffLines(before, now);
        added = lines.filter((l) => l.kind === 'add').length;
        removed = lines.filter((l) => l.kind === 'del').length;
      } else if (now !== null) added = now === '' ? 0 : String(now).split('\n').length;
      else removed = before === '' ? 0 : String(before).split('\n').length;
      out.push({ path: p, status, added, removed, exists: now !== null });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }, [files, content, baseline]);

  const history = [...(checkpoints || [])].reverse().slice(0, 30);

  const commit = () => {
    onCommit(message.trim() || `checkpoint ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    setMessage('');
  };

  return (
    <div className="view">
      <div className="view-head">
        <span>Source Control</span>
        <div className="view-actions">
          <button className="icon-btn sm" title="Save checkpoint" onClick={commit}><IconCheck width={14} height={14} /></button>
        </div>
      </div>
      <div className="scm-commit">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-dim)', fontSize: 12 }}>
          <IconGitBranch width={13} height={13} />
          <span>main</span>
          <IconSync width={13} height={13} title="synced via CRDT" />
          <span className="dim">· {files.length} files</span>
        </div>
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } }}
          placeholder={`Message (Ctrl+Enter to commit)\n“checkpoint ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}”`}
        />
        <button className="btn primary" onClick={commit} style={{ justifyContent: 'center' }}>
          <IconCheck width={13} height={13} /> Commit
        </button>
      </div>

      <div className="view-body">
        <div className="view-section open">
          <span>Changes</span>
          <span className="count">{changes.length || ''}</span>
        </div>
        {changes.length === 0 ? (
          <div className="view-empty">No changes since the last checkpoint.<br /><span className="dim">Edits made by you, peers or the AI agent appear here.</span></div>
        ) : null}
        {changes.map((c) => (
          <div key={c.path} className="scm-row" onClick={() => c.exists && onOpen(c.path)} title={c.path}>
            <FileChip path={c.path} size={16} />
            <span className="scm-name">{c.path}</span>
            <span className="scm-stats">
              <span className="add">+{c.added}</span>{' '}
              <span className="del">−{c.removed}</span>
            </span>
            <span className="scm-status">{c.status}</span>
            <button
              className="icon-btn sm"
              title={c.status === 'D' ? `Restore deleted file ${c.path}` : `Discard changes in ${c.path}`}
              onClick={(e) => { e.stopPropagation(); onDiscard(c.path); }}
            >
              <IconUndo width={13} height={13} />
            </button>
          </div>
        ))}

        <div className="view-section open" style={{ marginTop: 10 }}>
          <span>History</span>
          <span className="count">{history.length || ''}</span>
        </div>
        {history.map((c) => (
          <div key={c.id} className="commit-item" onClick={() => onDiff(c.id)}>
            <div className="commit-head">
              <span className="commit-hash">#{String(c.id).slice(-6)}</span>
              <span className="commit-msg">{c.label}</span>
            </div>
            <div className="commit-meta">
              <span>{new Date(c.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              <span>{Object.keys(c.files || {}).length} files</span>
            </div>
            <div className="commit-actions">
              <button className="btn" style={{ height: 22, fontSize: 11 }} onClick={(e) => { e.stopPropagation(); onDiff(c.id); }}>
                <IconSplit width={12} height={12} /> Compare
              </button>
              <button
                className="btn danger"
                style={{ height: 22, fontSize: 11 }}
                onClick={(e) => { e.stopPropagation(); askOrRestore(c); }}
                title={confirmRestoreId === c.id ? 'Click again to confirm restoring workspace' : 'Restore the workspace to this checkpoint'}
              >
                <IconHistory width={12} height={12} /> {confirmRestoreId === c.id ? 'Confirm?' : 'Restore'}
              </button>
            </div>
          </div>
        ))}
        {history.length === 0 ? <div className="view-empty">No commits yet — Ctrl+S creates one.</div> : null}
      </div>
    </div>
  );
}
