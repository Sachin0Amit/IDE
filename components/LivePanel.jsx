'use client';

import { useEffect, useMemo, useState } from 'react';
import PeerAvatar from './PeerAvatar';

function when(ts, now) {
  if (!Number.isFinite(ts)) return '';
  const d = now - ts;
  if (d < 8000) return 'now';
  if (d < 60_000) return `${Math.floor(d / 1000)}s`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const TOOL_LABEL = {
  write_file: 'wrote',
  create_file: 'created',
  edit_file: 'edited',
  delete_file: 'deleted',
  run_file: 'ran',
  run_command: 'ran command',
  local_exec: 'ran locally',
  read_file: 'read',
  open_file: 'opened',
  set_cursor: 'moved to',
  open_panel: 'opened panel',
  annotate: 'annotated',
  checkpoint: 'checkpointed',
  search_replace: 'replaced in',
  notify: 'notified',
  'turn-start': 'started a turn in',
  'turn-end': 'finished a turn in',
  'turn-error': 'hit an error',
};

// Real-time activity feed: every edit, by every peer (human or AI),
// attributed and timestamped. Click a row to jump to the change.
export default function LivePanel({ events = [], agentActions = [], onOpen }) {
  const [filter, setFilter] = useState('all');
  const [now, setNow] = useState(() => Date.now());

  const rows = useMemo(() => {
    const merged = [
      ...events.map((e) => ({ ...e, kind: e.peer?.ai ? 'ai' : 'human' })),
      ...agentActions.map((a) => ({ ...a, kind: 'ai', isAction: true })),
    ];
    merged.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return merged.filter((r) => filter === 'all' || r.kind === filter).slice(0, 80);
  }, [events, agentActions, filter]);

  useEffect(() => {
    if (!rows.length) return undefined;
    const iv = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(iv);
  }, [rows.length > 0]);

  return (
    <div className="live-panel">
      <div className="live-toolbar">
        <span className="live-pill"><span className="pulse" />LIVE</span>
        <span>{rows.length} event{rows.length === 1 ? '' : 's'}</span>
        <div className="spacer" />
        {['all', 'human', 'ai'].map((f) => (
          <button
            key={f}
            type="button"
            className={`follow-btn ${filter === f ? 'on' : ''}`}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? 'Everyone' : f === 'human' ? 'People' : 'AI agent'}
          </button>
        ))}
      </div>
      <div className="live-list">
        {rows.length === 0 ? (
          <div className="live-empty">
            No activity yet.
            <br />
            Open this room in a second tab — or switch on <b>Simulate peers</b> in the status bar —
            and every edit appears here, attributed to its author.
          </div>
        ) : null}
        {rows.map((r, idx) => {
          const name = r.peer?.name || r.name || (r.kind === 'ai' ? 'AI Agent' : 'Guest');
          const color = r.peer?.color || r.color || '#d99a4e';
          const ai = r.kind === 'ai';
          const canOpen = !!(r.path && r.tool !== 'turn-start');
          const targetLine = r.ranges?.[0]?.from ?? r.line ?? 1;
          const displayTarget = r.path || r.label || '';
          const hasDiffStat = !!(r.added || r.removed);
          return (
            <div
              key={`${r.isAction ? 'a' : 'e'}:${r.id ?? `${r.ts}-${idx}`}`}
              className={`live-row ${ai ? 'agent' : ''}`}
              onClick={canOpen ? () => onOpen?.(r.path, targetLine) : undefined}
              role={canOpen ? 'button' : undefined}
              tabIndex={canOpen ? 0 : undefined}
              onKeyDown={canOpen ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpen?.(r.path, targetLine);
                }
              } : undefined}
              title={displayTarget || undefined}
            >
              {ai ? (
                <PeerAvatar name="AI" color={color} ai size="sm" />
              ) : (
                <PeerAvatar name={name} color={color} size="sm" />
              )}
              <span className="live-text">
                <b>{name}</b>{' '}
                {r.isAction ? (TOOL_LABEL[r.tool] || r.tool || 'touched') : 'changed'}{' '}
                {displayTarget ? <span className="live-file">{displayTarget}</span> : null}
                {r.ranges?.length ? <span className="dim"> · line {r.ranges[0].from}</span> : null}
              </span>
              {hasDiffStat ? (
                <span className="live-stat">
                  {r.added ? <span className="add">+{r.added}</span> : null}
                  {r.removed ? <span className="del">−{r.removed}</span> : null}
                </span>
              ) : r.bytes != null ? (
                <span className="live-stat">{r.bytes} ch</span>
              ) : null}
              <span className="live-time">{when(r.ts, now)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
