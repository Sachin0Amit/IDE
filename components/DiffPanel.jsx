'use client';

import { useMemo, useState } from 'react';

// Minimal LCS line diff — no dependency needed for files of demo size.
export function diffLines(a, b) {
  const A = String(a ?? '').split('\n');
  const B = String(b ?? '').split('\n');
  const n = A.length, m = B.length;
  if (n * m > 4_000_000) return [{ kind: 'note', text: 'File too large for inline diff' }];
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ kind: 'same', text: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ kind: 'del', text: A[i] }); i++; }
    else { out.push({ kind: 'add', text: B[j] }); j++; }
  }
  while (i < n) out.push({ kind: 'del', text: A[i++] });
  while (j < m) out.push({ kind: 'add', text: B[j++] });
  return out;
}

export default function DiffPanel({ checkpoints = [], current = {}, selectedId, onSelectId }) {
  const [selected, setSelected] = useState('');
  const requested = selectedId || selected;
  const found = requested ? checkpoints.find((c) => String(c.id) === String(requested)) : null;
  const missingSelection = !!(requested && !found && checkpoints.length > 0);
  const cp = found || checkpoints[checkpoints.length - 1];

  const diffs = useMemo(() => {
    const before = cp ? cp.files || {} : {};
    const paths = [...new Set([...Object.keys(before), ...Object.keys(current)])].sort();
    return paths.map((p) => ({ path: p, lines: diffLines(before[p] ?? '', current[p] ?? '') }));
  }, [cp, current]);

  return (
    <div>
      <div className="diff-toolbar">
        <select
          value={cp ? cp.id : ''}
          aria-label="Compare against checkpoint"
          onChange={(e) => {
            if (selectedId === undefined) setSelected(e.target.value);
            onSelectId?.(e.target.value);
          }}
        >
          {checkpoints.length === 0 ? <option value="">no checkpoints yet</option> : null}
          {checkpoints.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label} — {Number.isFinite(c.ts) ? new Date(c.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
            </option>
          ))}
        </select>
        {missingSelection ? (
          <span style={{ fontSize: 11, color: 'var(--text-dim)', marginLeft: 8 }}>
            Selected checkpoint not found — showing latest.
          </span>
        ) : null}
      </div>
      {checkpoints.length === 0 ? (
        <div className="diff-empty">Save a checkpoint (Ctrl+S or the Timeline view) — this panel diffs the live workspace against it in real time.</div>
      ) : null}
      {diffs.map(({ path, lines }) => (
        <div key={path} className="diff-file">
          <div className="diff-file-head">
            {path} {lines.some((l) => l.kind !== 'same') ? '' : <span className="ok-tag">(no changes)</span>}
          </div>
          {lines.filter((l) => l.kind !== 'same').length === 0 ? null : (
            lines.map((l, i) => (
              <div key={i} className={`diff-line ${l.kind}`}>
                <span className="sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}</span>
                <span>{l.text}</span>
              </div>
            ))
          )}
        </div>
      ))}
    </div>
  );
}
