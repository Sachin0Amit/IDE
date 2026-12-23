'use client';

// Approval gate: a consequential agent action (delete, shell, local bridge)
// pauses here until a human approves or denies it.
const LABELS = {
  delete_file: 'Delete file',
  run_command: 'Run command',
  local_exec: 'Run on your machine',
  terminal: 'Run in terminal',
};

export default function Approval({ approvals, onResolve }) {
  if (!approvals?.length) return null;
  return (
    <div className="approval-stack">
      {approvals.map((a) => (
        <div className="approval" key={a.id}>
          <span className="peer-avatar sm" style={{ '--peer-color': a.color || '#d99a4e' }}>
            {(a.name || 'A').slice(0, 2).toUpperCase()}
          </span>
          <div className="ap-body">
            <div className="ap-title">
              <b>{a.name}</b> wants to {LABELS[a.action?.kind] || a.action?.kind || 'act'}
            </div>
            <div className="ap-detail">
              {a.action?.path || a.action?.cmd || a.action?.label || ''}
            </div>
            <div className="ap-actions">
              <button className="btn" onClick={() => onResolve?.(a.id, true)}>Approve</button>
              <button className="btn danger" onClick={() => onResolve?.(a.id, false)}>Deny</button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
