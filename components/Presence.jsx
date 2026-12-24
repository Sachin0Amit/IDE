'use client';

import { useEffect, useState } from 'react';
import PeerAvatar from './PeerAvatar';

// ---------- helpers ----------
export function summarizeCursors(cursors) {
  if (!cursors?.length) return '';
  if (cursors.length === 1) {
    const c = cursors[0];
    return c.line ? `${c.name} · line ${c.line}` : `${c.name} is here`;
  }
  if (cursors.length === 2) return `${cursors[0].name} & ${cursors[1].name}`;
  return `${cursors.length} peers here`;
}

// ---------- presence rail (breadcrumbs) ----------
export function PresenceBar({ cursors = [], followingId, onFollow, onUnfollow }) {
  if (!cursors.length) return null;
  const unique = [];
  const seen = new Set();
  for (const c of cursors) {
    if (seen.has(c.clientId)) continue;
    seen.add(c.clientId);
    unique.push(c);
  }
  return (
    <div className="presence-bar">
      <div className="presence-avatars">
        {unique.slice(0, 4).map((c) => (
          <PeerAvatar
            key={c.clientId}
            name={c.name}
            color={c.color}
            ai={c.ai}
            size="sm"
            live={followingId === c.clientId}
            dot
            onClick={followingId === c.clientId ? onUnfollow : () => onFollow?.(c)}
            title={`${c.name}${c.line ? ` — line ${c.line}` : ''} · click to follow`}
          />
        ))}
      </div>
      <span className="presence-label">
        {followingId ? (
          <>following <b>{unique.find((c) => c.clientId === followingId)?.name || 'peer'}</b></>
        ) : (
          summarizeCursors(unique)
        )}
      </span>
      <span className="presence-divider" />
      <button
        className={`follow-btn ${followingId ? 'on' : ''}`}
        onClick={followingId ? onUnfollow : () => onFollow?.(unique[0])}
        title={followingId ? 'Stop following' : 'Follow this peer — jump to their cursor'}
      >
        {followingId ? 'Following' : 'Follow'}
      </button>
    </div>
  );
}

// ---------- floating "who is editing" chip ----------
export function EditingChip({ typing, cursors = [], agentBusy, aiPeer, activePath }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!typing?.until) return undefined;
    const current = Date.now();
    setNow(current);
    const remaining = typing.until - current;
    if (remaining <= 0) return undefined;
    const t = setTimeout(() => setNow(Date.now()), remaining + 16);
    return () => clearTimeout(t);
  }, [typing?.until]);

  if (!activePath) return null;

  let peer = null;
  let mode = null;
  if (typing && typing.until > now) {
    peer = typing.peer;
    mode = peer?.ai ? 'agent' : 'editing';
  } else if (agentBusy && aiPeer?.file === activePath) {
    peer = aiPeer;
    mode = 'agent';
  }
  if (!peer) return null;

  const line = cursors.find((c) => c.clientId === peer.clientId)?.line;
  return (
    <div className={`editing-chip ${mode === 'agent' || peer.ai ? 'ai' : ''}`}>
      <PeerAvatar name={peer.name} color={peer.color} ai={peer.ai} size="sm" />
      <span className="editing-name">
        {mode === 'agent' ? `${peer.name || 'AI Agent'} is working` : `${peer.name} is editing`}
      </span>
      {line ? <span className="editing-file">line {line}</span> : <span className="editing-file">{activePath.split('/').pop()}</span>}
      {mode === 'editing' || mode === 'agent' ? (
        <span className="typing" aria-hidden="true"><i /><i /><i /></span>
      ) : null}
    </div>
  );
}
