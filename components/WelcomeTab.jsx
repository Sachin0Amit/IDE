'use client';

import { useEffect, useState } from 'react';
import { IconRocket, IconSparkle, IconFile, IconPlay, IconSearch, IconGear, IconTerminal, IconBell, IconUsers, IconLayers } from './Icons.jsx';
import PeerAvatar from './PeerAvatar';

// Welcome page (VS Code Start style) shown in the first editor group when
// no regular file is open. Includes the project-template gallery backed by
// GET /api/templates (both backends serve it; the room itself is seeded
// server-side from the template's files).
export default function WelcomeTab({ onNewFile, onOpenPalette, onRun, onAgent, onSettings, roomName, files, onOpenFile, peers = [], demoActive, onToggleDemo, onOpenTemplate }) {
  const [templates, setTemplates] = useState([]);
  const recent = (files || []).slice(0, 6);

  // Template metadata only — file contents arrive with the room itself.
  useEffect(() => {
    let alive = true;
    fetch('/api/templates')
      .then((r) => (r.ok ? r.json() : { templates: [] }))
      .then((d) => { if (alive && Array.isArray(d.templates)) setTemplates(d.templates); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  return (
    <div className="welcome">
      <div style={{ flex: '1 1 300px' }}>
        <h1><span className="grad">CloudStudio</span></h1>
        <div className="sub">Real-time collaborative IDE — CRDT multi-cursor, sandboxed execution, agentic AI peer.</div>
        <h2>Start</h2>
        <ul className="welcome-list">
          <li className="welcome-link" onClick={onNewFile}><IconFile width={14} height={14} /> New file… <span className="kbd-note">Ctrl+N</span></li>
          <li className="welcome-link" onClick={() => onOpenPalette('files')}><IconSearch width={14} height={14} /> Go to file… <span className="kbd-note">Ctrl+P</span></li>
          <li className="welcome-link" onClick={() => onOpenPalette('commands')}><IconRocket width={14} height={14} /> Command palette <span className="kbd-note">Ctrl+Shift+P</span></li>
          <li className="welcome-link" onClick={onRun}><IconPlay width={14} height={14} /> Run the active file <span className="kbd-note">F5</span></li>
          <li className="welcome-link" onClick={onAgent}><IconSparkle width={14} height={14} /> Open the Agent panel <span className="kbd-note">Ctrl+Shift+A</span></li>
          <li className="welcome-link" onClick={onSettings}><IconGear width={14} height={14} /> Settings</li>
        </ul>
        {templates.length ? (
          <>
            <h2 style={{ marginTop: 22 }}>Start from a template</h2>
            <div className="tpl-grid">
              {templates.map((t) => (
                <button key={t.id} className="tpl-card" onClick={() => onOpenTemplate?.(t.id)} title={`${t.label} — ${t.files.length} files`}>
                  <span className="tpl-card-title"><IconLayers width={13} height={13} /> {t.label}</span>
                  <span className="tpl-card-desc">{t.description}</span>
                  <span className="tpl-card-meta">{t.files.length} file{t.files.length === 1 ? '' : 's'} · new room</span>
                </button>
              ))}
            </div>
            <div className="tpl-note">Template rooms are fresh collaborative workspaces — everyone with the link edits together.</div>
          </>
        ) : null}
        {recent.length ? (
          <>
            <h2>Workspace files</h2>
            <ul className="welcome-list">
              {recent.map((f) => (
                <li key={f} className="welcome-link" onClick={() => onOpenFile(f)}><IconFile width={14} height={14} /> {f}</li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      <div style={{ flex: '0 0 320px' }}>
        <h2>Live collaboration</h2>
        <div className="welcome-live">
          <div className="welcome-live-row">
            <div className="presence-avatars">
              {peers.length ? peers.slice(0, 6).map((p) => (
                <PeerAvatar key={p.clientId} name={p.name} color={p.color} ai={p.ai} live={demoActive} dot title={p.name} />
              )) : <PeerAvatar name="You" color="#7c6bff" dot />}
            </div>
            <span className="welcome-live-label">
              {peers.length ? `${peers.length} peer${peers.length === 1 ? '' : 's'} in this room` : 'You are the only one here'}
            </span>
          </div>
          <div className="welcome-live-hint">
            Open this URL in a second tab and every cursor, selection and edit shows up here in real time —
            attributed to its author.
          </div>
          <button className={`demo-toggle ${demoActive ? 'on' : ''}`} onClick={() => onToggleDemo?.(!demoActive)}>
            <IconUsers width={13} height={13} />
            {demoActive ? 'Simulate peers: on' : 'Simulate peers'}
          </button>
        </div>
        <h2 style={{ marginTop: 22 }}>Keyboard shortcuts</h2>
        <div className="welcome-kbd">
          <b>Ctrl+P / Ctrl+Shift+P</b><span>quick open / commands</span>
          <b>Ctrl+B / Ctrl+J</b><span>toggle sidebar / panel</span>
          <b>Ctrl+Shift+E/F/G/D/X</b><span>explorer / search / scm / run / extensions</span>
          <b>Ctrl+`</b><span>terminal</span>
          <b>Ctrl+S</b><span>save checkpoint</span>
          <b>F5</b><span>run active file</span>
          <b>Ctrl+Shift+O</b><span>go to symbol</span>
          <b>Ctrl+G</b><span>go to line</span>
          <b>Ctrl+\</b><span>split editor</span>
          <b>Ctrl+W</b><span>close editor</span>
          <b>Ctrl+F</b><span>find & replace (in editor)</span>
          <b>Ctrl+K Z</b><span>zen mode</span>
        </div>
        <h2 style={{ marginTop: 24 }}>Agent commands</h2>
        <div className="welcome-kbd">
          <b><IconTerminal width={12} height={12} /> terminal</b><span>ls · cat · run · git status</span>
          <b><IconSparkle width={12} height={12} /> agent</b><span>“add sieve.py and run it”</span>
        </div>
        <div className="dim" style={{ marginTop: 20, fontSize: 12, lineHeight: 1.7 }}>
          Everything you type syncs through Yjs CRDT to every peer in room <b style={{ color: 'var(--text)' }}>{roomName}</b>.
          <IconBell width={12} height={12} style={{ marginLeft: 4, verticalAlign: -2 }} /> Checkpoints, diffs and replay never leave the server.
        </div>
      </div>
    </div>
  );
}
