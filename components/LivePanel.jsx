'use client';

import { useMemo, useState } from 'react';
import PeerAvatar from './PeerAvatar';
import { IconSparkle } from './Icons.jsx';

function when(ts) {
  const d = Date.now() - ts;
  if (d < 8000) return 'now';
  if (d < 60_000) return `${Math.floor(d / 1000)}s`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const TOOL_LABEL = {
  write_file: 'wrote',
  create_file: 'created',
  edit_file: 'edited',
  run_file: 'ran',
  read_file: 'read',
  'turn-start': 'started a turn in',
  'turn-end': 'finished a turn in',
};

// Real-time activity feed: every edit, by every peer (human or AI),
// attributed and timestamped. Click a row to jump to the change.
export default function LivePanel({ events = [], agentActions = [], onOpen }) {
  const [filter, setFilter] = useState('all');

  const rows = useMemo(() => {
    const merged = [
      ...events.map((e) => ({ ...e, kind: e.peer?.ai ? 'ai' : 'human' })),
      ...agentActions.map((a) => ({ ...a, kind: 'ai', isAction: true })),
    ];
    merged.sort((a, b) => b.ts - a.ts);
    return merged.filter((r) => filter === 'all' || r.kind === filter).slice(0, 80);
  }, [events, agentActions, filter]);

  return (
    <div className="live-panel">
      <div className="live-toolbar">
        <span className="live-pill"><span className="pulse" />LIVE</span>
        <span>{rows.length} event{rows.length === 1 ? '' : 's'}</span>
        <div className="spacer" />
        {['all', 'human', 'ai'].map((f) => (
          <button
            key={f}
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
        {rows.map((r) => {
          const name = r.peer?.name || r.name || (r.kind === 'ai' ? 'AI Agent' : 'Guest');
          const color = r.peer?.color || r.color || '#d99a4e';
          const ai = r.kind === 'ai';
          return (
            <div
              key={r.id || `${r.ts}-${r.path}`}
              className={`live-row ${ai ? 'agent' : ''}`}
              onClick={() => onOpen?.(r.path, r.ranges?.[0]?.from)}
              title={r.path}
            >
              {ai ? (
                <PeerAvatar name="AI" color={color} ai size="sm" />
              ) : (
                <PeerAvatar name={name} color={color} size="sm" />
              )}
              <span className="live-text">
                <b>{name}</b>{' '}
                {r.isAction ? (TOOL_LABEL[r.tool] || r.tool || 'touched') : 'changed'}{' '}
                <span className="live-file">{r.path}</span>
                {r.ranges?.length ? <span className="dim"> · line {r.ranges[0].from}</span> : null}
              </span>
              {r.added != null || r.removed != null ? (
                <span className="live-stat">
                  {r.added ? <span className="add">+{r.added}</span> : null}
                  {r.removed ? <span className="del">−{r.removed}</span> : null}
                </span>
              ) : r.bytes != null ? (
                <span className="live-stat">{r.bytes} ch</span>
              ) : null}
              <span className="live-time">{when(r.ts)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
