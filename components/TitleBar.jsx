'use client';

import { useEffect, useRef, useState } from 'react';
import {
  IconSidebar, IconPanel, IconSidebarRight, IconKebab, IconChevronDown, IconCloud, IconRocket,
} from './Icons.jsx';

// VS Code style title bar: logo, menu bar, room quick-switcher (center),
// connection pill + layout toggles (right).
export default function TitleBar({
  roomName, onRoomNavigate, status, menus, layout, onToggle, onKebab, zen, onZen,
}) {
  const [open, setOpen] = useState(-1);
  const barRef = useRef(null);
  const [roomDraft, setRoomDraft] = useState(roomName);
  const [editingRoom, setEditingRoom] = useState(false);

  useEffect(() => { setRoomDraft(roomName); }, [roomName]);

  useEffect(() => {
    if (open === -1) return undefined;
    const onDoc = (e) => {
      if (barRef.current && !barRef.current.contains(e.target)) setOpen(-1);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(-1); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const submitRoom = () => {
    setEditingRoom(false);
    const clean = roomDraft.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (clean && clean !== roomName) onRoomNavigate(clean);
    else setRoomDraft(roomName);
  };

  return (
    <header className="titlebar" ref={barRef}>
      <div className="tb-logo" title="CloudStudio"><IconRocket width={18} height={18} /></div>
      <nav className="menubar" role="menubar">
        {menus.map((m, i) => (
          <div key={m.label} className={`menu-root ${open === i ? 'open' : ''}`}>
            <button
              role="menuitem"
              onMouseDown={(e) => { e.preventDefault(); setOpen(open === i ? -1 : i); }}
              onMouseEnter={() => { if (open !== -1 && open !== i) setOpen(i); }}
            >
              {m.label}
              {open === i ? <IconChevronDown width={10} height={10} style={{ marginLeft: 4, opacity: 0.6 }} /> : null}
            </button>
            {open === i ? (
              <div className="menu-dropdown" role="menu">
                {m.items.map((item, j) => (item.sep ? (
                  <div key={j} className="dd-sep" />
                ) : (
                  <button
                    key={j}
                    className="dd-item"
                    disabled={item.disabled}
                    role="menuitem"
                    onClick={() => { setOpen(-1); item.action?.(); }}
                  >
                    {item.checked != null ? (
                      <span className="dd-check">{item.checked ? '✓' : ''}</span>
                    ) : item.icon || <span style={{ width: 1 }} />}
                    <span>{item.label}</span>
                    {item.kbd ? <span className="dd-kbd">{item.kbd}</span> : null}
                  </button>
                )))}
              </div>
            ) : null}
          </div>
        ))}
      </nav>

      <div className="tb-center">
        <div className="tb-room" title="Switch room (share the URL with peers)">
          <IconCloud width={13} height={13} />
          {editingRoom ? (
            <input
              autoFocus
              value={roomDraft}
              onChange={(e) => setRoomDraft(e.target.value)}
              onBlur={submitRoom}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitRoom();
                if (e.key === 'Escape') { setEditingRoom(false); setRoomDraft(roomName); }
              }}
              spellCheck={false}
            />
          ) : (
            <span onClick={() => setEditingRoom(true)} style={{ cursor: 'text', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              room: {roomName}
            </span>
          )}
          <span className={`conn ${status === 'connected' ? 'on' : 'off'}`} title={`WebSocket: ${status}`}>
            <span className="dot" />
            {status}
          </span>
        </div>
      </div>

      <div className="tb-right">
        <button className={`icon-btn ${layout.agent ? 'on' : ''}`} title="Toggle Agent panel (Ctrl+Shift+A)" aria-label="Toggle Agent panel" onClick={() => onToggle('agent')}><IconSidebarRight /></button>
        <button className={`icon-btn ${layout.sidebar ? 'on' : ''}`} title="Toggle Primary Side Bar (Ctrl+B)" aria-label="Toggle Primary Side Bar" onClick={() => onToggle('sidebar')}><IconSidebar /></button>
        <button className={`icon-btn ${layout.panel ? 'on' : ''}`} title="Toggle Panel (Ctrl+J)" aria-label="Toggle Panel" onClick={() => onToggle('panel')}><IconPanel /></button>
        <button className={`icon-btn ${zen ? 'on' : ''}`} title="Zen mode (Ctrl+K Z)" aria-label="Toggle Zen mode" onClick={onZen}><span style={{ fontSize: 13 }}>⌘</span></button>
        <button className="icon-btn" title="More actions…" aria-label="More actions" onClick={onKebab}><IconKebab /></button>
      </div>
    </header>
  );
}
