'use client';

import { useEffect, useRef, useState } from 'react';
import { IconInfo, IconWarn, IconErrorCircle, IconClose, IconSparkle } from './Icons.jsx';

// VS Code notification system: toast stack + optional actions + center list.
export function useNotifications() {
  const [toasts, setToasts] = useState([]);
  const [center, setCenter] = useState([]);
  const idRef = useRef(1);

  const notify = (message, opts = {}) => {
    const id = idRef.current++;
    const n = { id, message, severity: opts.severity || 'info', actions: opts.actions || [], source: opts.source };
    setToasts((t) => [...t.slice(-3), n]);
    setCenter((c) => [n, ...c].slice(0, 50));
    if (!opts.sticky) setTimeout(() => dismiss(id), opts.timeout || 4200);
    return id;
  };

  const dismiss = (id) => setToasts((t) => t.filter((n) => n.id !== id));
  const clearCenter = () => setCenter([]);

  return { toasts, center, notify, dismiss, clearCenter };
}

const ICONS = {
  info: <IconInfo width={16} height={16} className="info" />,
  warn: <IconWarn width={16} height={16} className="warn" />,
  error: <IconErrorCircle width={16} height={16} className="error" />,
  ai: <IconSparkle width={16} height={16} className="ai" />,
};

export default function Notifications({ toasts, onDismiss, center, centerOpen, onToggleCenter, onClearCenter }) {
  useEffect(() => { if (!centerOpen) return undefined; }, [centerOpen]);

  return (
    <>
      <div className="notif-stack">
        {toasts.map((n) => (
          <div key={n.id} className="notif">
            <span className={`notif-icon ${n.severity}`}>{ICONS[n.severity] || ICONS.info}</span>
            <div className="notif-body">
              <div className="notif-msg">{n.message}</div>
              {n.actions?.length ? (
                <div className="notif-actions">
                  {n.actions.map((a) => (
                    <button key={a.label} onClick={() => { a.onClick?.(); onDismiss(n.id); }}>{a.label}</button>
                  ))}
                </div>
              ) : null}
            </div>
            <button className="notif-close" title="Dismiss" onClick={() => onDismiss(n.id)}><IconClose width={13} height={13} /></button>
          </div>
        ))}
      </div>
      {centerOpen ? (
        <div className="notif-stack" style={{ bottom: 34, right: 14, maxHeight: '50vh', overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', padding: '4px 2px 8px' }}>
            <b style={{ fontSize: 12, color: 'var(--text-dim)', letterSpacing: 0.5, textTransform: 'uppercase' }}>Notifications</b>
            <button className="icon-btn sm" style={{ marginLeft: 'auto' }} title="Clear all" onClick={onClearCenter}><IconClose width={12} height={12} /></button>
            <button className="icon-btn sm" title="Hide" onClick={onToggleCenter}><IconClose width={12} height={12} /></button>
          </div>
          {center.length === 0 ? <div className="view-empty">No new notifications.</div> : null}
          {center.map((n) => (
            <div key={n.id} className="notif" style={{ animation: 'none' }}>
              <span className={`notif-icon ${n.severity}`}>{ICONS[n.severity] || ICONS.info}</span>
              <div className="notif-body">
                <div className="notif-msg" style={{ fontSize: 12 }}>{n.message}</div>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
