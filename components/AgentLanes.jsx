'use client';

import { useEffect, useState } from 'react';
import PeerAvatar from './PeerAvatar';

// A live strip of every agent in the room: where its cursor is, what it is
// doing, and a one-click jump. This is the "cloud cursor" affordance — you
// always know which agent is where.
export default function AgentLanes({ agents = [], peers = [], onJump, onStop, activePath }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(iv);
  }, []);

  const aiPeers = peers.filter((p) => p.ai);
  if (!agents.length && !aiPeers.length) return null;

  const byId = new Map();
  for (const a of agents) byId.set(a.id, a);
  for (const p of aiPeers) {
    const key = p.agentId || p.clientId;
    if (!byId.has(key)) byId.set(key, { id: key, name: p.name, color: p.color, state: 'working', peer: p });
    else byId.get(key).peer = p;
  }
  const rows = [...byId.values()];

  return (
    <div className="agent-lanes">
      {rows.map((a) => {
        const file = a.peer?.file || a.file || '';
        const working = a.state === 'working';
        return (
          <button
            key={a.id}
            className={`agent-lane ${working ? 'working' : ''}`}
            onClick={() => file && onJump?.(file, a.peer?.line || 1)}
            title={`${a.name}${file ? ` — ${file}` : ''}${working ? ' (working)' : ''}`}
          >
            <PeerAvatar name={a.name} color={a.color} ai size="sm" />
            <span className="al-name">{a.name}</span>
            <span className="al-file">{file.split('/').pop() || 'idle'}</span>
            {working ? <span className="al-pulse" /> : null}
          </button>
        );
      })}
    </div>
  );
}
