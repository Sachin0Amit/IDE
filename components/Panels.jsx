'use client';

import { IconWarn, FileChip, IconPlay, IconUndo } from './Icons.jsx';

// Problems panel (IntelliJ / VS Code): syntax problems detected by the
// sandboxed checker, click to jump to the offending line.
export function ProblemsPanel({ problems, checking, cached, onRefresh, onOpen, onJump }) {
  const verdict = checking
    ? 'Checking…'
    : problems.length === 0
      ? 'No problems detected'
      : `${problems.length} problem${problems.length > 1 ? 's' : ''}`;
  return (
    <div className="problems">
      <div className="problems-bar">
        <button className="icon-btn" title="Check active file for syntax problems" onClick={onRefresh} disabled={checking}>
          <IconPlay />
        </button>
        <span className="problems-count">
          {verdict}
          {!checking && cached ? ' · cached' : ''}
        </span>
      </div>
      {problems.map((p, i) => (
        <div
          key={i}
          className="problem"
          onClick={() => { onOpen(p.path); onJump(p.path, p.line); }}
        >
          <IconWarn className="problem-icon" />
          <FileChip path={p.path} size={18} />
          <span className="problem-loc">{p.path}:{p.line}</span>
          <span className="problem-msg">{p.message}</span>
        </div>
      ))}
    </div>
  );
}

// Agent Review (Antigravity-style artifacts): files changed by the last agent
// turn, with per-file revert back to the pre-turn snapshot.
export function AgentReview({ review, onRevert, onOpen }) {
  if (!review || review.files.length === 0) {
    return (
      <div className="review-empty">
        {review
          ? 'The last agent turn made no file changes.'
          : 'After the AI edits files, its changes appear here for review — accept them or revert per file.'}
      </div>
    );
  }
  return (
    <div className="review">
      <div className="review-bar">
        <span className="review-title">✦ Agent turn — {review.files.length} file{review.files.length > 1 ? 's' : ''} changed</span>
        <button className="icon-btn danger" title="Revert all agent changes" onClick={() => review.files.forEach((f) => onRevert(f))}>
          <IconUndo /> Revert all
        </button>
      </div>
      {review.files.map((f) => (
        <div key={f} className="review-file">
          <FileChip path={f} />
          <span className="file-name">{f}</span>
          <span className="review-stat">
            <span className="add">+{review.stats[f].added}</span>
            <span className="del">−{review.stats[f].removed}</span>
          </span>
          <button className="icon-btn" title="Open file" onClick={() => onOpen(f)}>View</button>
          <button className="icon-btn danger" title={`Revert ${f}`} onClick={() => onRevert(f)}>
            <IconUndo /> Revert
          </button>
        </div>
      ))}
    </div>
  );
}
