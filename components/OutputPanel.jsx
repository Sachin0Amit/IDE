'use client';

export default function OutputPanel({ execs, onRun, activeFile }) {
  return (
    <div>
      {execs.length === 0 ? (
        <div className="diff-empty">
          No runs yet. Press <strong>Run</strong> in the toolbar{activeFile ? ` to execute ${activeFile}` : ''}.
        </div>
      ) : null}
      {[...execs].reverse().map((e) => (
        <div className="exec-item" key={e.id}>
          <div className="exec-head">
            <span className={`tag ${e.ok ? 'ok' : 'fail'}`}>{e.ok ? 'OK' : e.timedOut ? 'TIMEOUT' : 'FAIL'}</span>
            <span>{e.path}</span>
            <span>{new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            <span>{e.durationMs}ms</span>
            <span style={{ color: 'var(--muted-2)' }}>by {e.actor}</span>
          </div>
          <div className="exec-out">{e.output || '(no output)'}</div>
        </div>
      ))}
    </div>
  );
}
