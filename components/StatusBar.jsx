'use client';

import {
  IconCloud, IconGitBranch, IconErrorCircle, IconWarn, IconBell, IconSync, IconSparkle, IconUsers, IconMic,
} from './Icons.jsx';
import PeerAvatar from './PeerAvatar';

// Status bar: room, branch, problems, agent state, live collaboration
// presence, cursor position, language and the simulated-peers switch.
export default function StatusBar({
  roomName, dirtyCount, problems, cursor, selection, language, tabSize,
  peers, aiPeer, agentBusy, agentStatus, autoReply, notifCount,
  liveCount = 0, demoActive = false, onToggleDemo, selfId, agentCount = 0,
  voice, onJoinVoice, accountName = null, onOpenLogin, onAccount,
  onCopyLink, onOpenScm, onSaveCheckpoint, onOpenProblems, onCycleTabSize, onToggleAutoReply, onToggleAgent, onBell, onOpenPalette,
}) {
  const errors = problems.filter((p) => p.severity !== 'warning').length;
  const warnings = problems.filter((p) => p.severity === 'warning').length;
  const humanPeers = peers.filter((p) => !p.ai);
  const others = humanPeers.filter((p) => p.clientId !== selfId);
  const total = others.length + (aiPeer ? 1 : 0);

  return (
    <footer className="statusbar">
      <div className="sb-left">
        <button className="sb-item remote" title="Room — click to copy share link" onClick={onCopyLink}>
          <IconCloud width={13} height={13} />
          {roomName}
        </button>
        <button className="sb-item" title="Source Control — working changes" onClick={onOpenScm}>
          <IconGitBranch width={13} height={13} /> main
          {dirtyCount > 0 ? <span>↑{dirtyCount}</span> : null}
        </button>
        <button className="sb-item" title="Save checkpoint (Ctrl+S)" onClick={onSaveCheckpoint || onOpenScm}>
          <IconSync width={13} height={13} />
        </button>
        <button className="sb-item" title={errors || warnings ? `${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}` : 'No problems'} onClick={onOpenProblems}>
          <IconErrorCircle width={13} height={13} /> {errors}
          <IconWarn width={13} height={13} /> {warnings}
        </button>
        <button className={`sb-item ${agentBusy ? 'busy' : ''}`} title="AI agent" onClick={onToggleAgent}>
          <IconSparkle width={13} height={13} />
          {agentBusy ? (agentStatus || 'working…') : `${agentCount || 0} agent${agentCount === 1 ? '' : 's'}`}
        </button>
        <span className="live-pill" title={`${liveCount} attributed change${liveCount === 1 ? '' : 's'} this session`}>
          <span className="pulse" />LIVE{liveCount > 0 ? ` ${liveCount}` : ''}
        </span>
        {voice?.joined ? (
          <span className="sb-item" style={{ color: 'var(--ok)' }} title={`${(voice.peers?.length || 0) + 1} on call`}>
            <IconMic width={13} height={13} /> on call
          </span>
        ) : (
          <button className="sb-item" title="Join the room voice call" onClick={onJoinVoice}>
            <IconMic width={13} height={13} /> {voice?.peers?.length ? `join voice (${voice.peers.length})` : 'join voice'}
          </button>
        )}
        <button
          className="sb-item"
          title={accountName ? `Signed in as ${accountName} — click to sign out` : 'Sign in to keep your identity across rooms'}
          onClick={accountName ? onAccount : onOpenLogin}
          style={accountName ? { color: 'var(--accent)' } : undefined}
        >
          {accountName ? `${accountName}` : 'sign in'}
        </button>
        <button
          className={`demo-toggle ${demoActive ? 'on' : ''}`}
          title="Simulated peers: real Yjs peers that type into the workspace so you can watch live collaboration in one tab"
          onClick={() => onToggleDemo?.(!demoActive)}
        >
          <IconUsers width={12} height={12} />
          {demoActive ? 'Simulate peers: on' : 'Simulate peers'}
        </button>
      </div>

      <div className="sb-right">
        <span className="sb-item sb-avatars" title={`${total} peer${total === 1 ? '' : 's'} in this room`}>
          {aiPeer ? <PeerAvatar name="AI" color="#f5a524" ai size="sm" title="AI Agent — live peer" /> : null}
          {others.slice(0, 5).map((p) => (
            <PeerAvatar key={p.clientId} name={p.name} color={p.color} size="sm" title={p.name} />
          ))}
          {others.length === 0 && !aiPeer ? <PeerAvatar name={peers.find((p) => p.clientId === selfId)?.name || 'You'} color={peers.find((p) => p.clientId === selfId)?.color || '#7c6bff'} size="sm" title="You" /> : null}
        </span>
        {selection ? <span className="sb-item">{selection.lines} selected ({selection.chars} chars)</span> : null}
        <span className="sb-item" title="Go to line (Ctrl+G)">Ln {cursor.line}, Col {cursor.col}</span>
        <button className="sb-item" title="Select indentation" onClick={onCycleTabSize}>Spaces: {tabSize}</button>
        <span className="sb-item">UTF-8</span>
        <span className="sb-item">LF</span>
        <button className="sb-item" onClick={onOpenPalette} title="Select language mode">{language || 'Plain Text'}</button>
        <button className={`sb-item ${autoReply ? '' : 'muted'}`} style={autoReply ? undefined : { opacity: 0.7 }} title="Toggle AI auto-reply" onClick={onToggleAutoReply}>
          auto-reply
        </button>
        <button className="sb-item" title="Notifications" onClick={onBell}>
          <IconBell width={13} height={13} />
          {notifCount > 0 ? <span>{notifCount}</span> : null}
        </button>
      </div>
    </footer>
  );
}
