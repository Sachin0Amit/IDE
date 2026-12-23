'use client';

import {
  IconCloud, IconGitBranch, IconErrorCircle, IconWarn, IconBell, IconSync, IconSparkle,
} from './Icons.jsx';

// Full VS Code status bar: remote, branch, problems, cursor, selection,
// indentation, encoding, EOL, language, peers, agent, notifications.
export default function StatusBar({
  roomName, status, dirtyCount, problems, cursor, selection, language, tabSize,
  peers, aiPeer, agentBusy, agentStatus, autoReply, notifCount,
  onCopyLink, onOpenScm, onOpenProblems, onCycleTabSize, onToggleAutoReply, onToggleAgent, onBell, onOpenPalette,
}) {
  const errors = problems.filter((p) => p.severity !== 'warning').length;
  const warnings = problems.filter((p) => p.severity === 'warning').length;
  const humanPeers = peers.filter((p) => !p.ai);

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
        <button className="sb-item" title="Save checkpoint (Ctrl+S)" onClick={onOpenScm}>
          <IconSync width={13} height={13} />
        </button>
        <button className="sb-item" title="No problems" onClick={onOpenProblems}>
          <IconErrorCircle width={13} height={13} /> {errors}
          <IconWarn width={13} height={13} /> {warnings}
        </button>
        <button className={`sb-item ${agentBusy ? 'busy' : ''}`} title="AI agent" onClick={onToggleAgent}>
          <IconSparkle width={13} height={13} />
          {agentBusy ? (agentStatus || 'working…') : `agent ${autoReply ? 'auto' : 'manual'}`}
        </button>
      </div>

      <div className="sb-right">
        <span className="sb-item sb-avatars" title={`${humanPeers.length + (aiPeer ? 1 : 0)} peers in this room`}>
          {aiPeer ? <span className="sb-avatar ai" title="AI Agent">AI</span> : null}
          {humanPeers.slice(0, 5).map((p) => (
            <span key={p.clientId} className="sb-avatar" style={{ background: p.color }} title={p.name}>
              {(p.name || '?').slice(0, 2).toUpperCase()}
            </span>
          ))}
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
