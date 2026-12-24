'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconInfo, IconWarn, IconErrorCircle, IconClose, IconSparkle, IconTrash } from './Icons.jsx';

// VS Code notification system: toast stack + optional actions + center list.
export function useNotifications() {
  const [toasts, setToasts] = useState([]);
  const [center, setCenter] = useState([]);
  const idRef = useRef(1);
  const timersRef = useRef(new Map());

  const dismiss = useCallback((id) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((n) => n.id !== id));
  }, []);

  useEffect(() => () => {
    for (const t of timersRef.current.values()) clearTimeout(t);
    timersRef.current.clear();
  }, []);

  const notify = useCallback((message, opts = {}) => {
    const id = idRef.current++;
    const n = { id, message, severity: opts.severity || 'info', actions: opts.actions || [], source: opts.source };
    setToasts((t) => [...t.slice(-3), n]);
    setCenter((c) => [n, ...c].slice(0, 50));
    if (!opts.sticky) {
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, opts.timeout || 4200);
      timersRef.current.set(id, timer);
    }
    return id;
  }, []);

  const clearCenter = useCallback(() => setCenter([]), []);

  return useMemo(
    () => ({ toasts, center, notify, dismiss, clearCenter }),
    [toasts, center, notify, dismiss, clearCenter]
  );
}

const ICONS = {
  info: <IconInfo width={16} height={16} className="info" />,
  warn: <IconWarn width={16} height={16} className="warn" />,
  error: <IconErrorCircle width={16} height={16} className="error" />,
  ai: <IconSparkle width={16} height={16} className="ai" />,
};

export default function Notifications({ toasts, onDismiss, center, centerOpen, onToggleCenter, onClearCenter }) {
  const centerBottom = toasts.length ? 38 + Math.min(toasts.length, 4) * 76 : 38;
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
            <button className="notif-close" title="Dismiss" aria-label="Dismiss notification" onClick={() => onDismiss(n.id)}><IconClose width={13} height={13} /></button>
          </div>
        ))}
      </div>
      {centerOpen ? (
        <div
          className="notif-center"
          style={{
            position: 'fixed',
            right: 14,
            bottom: centerBottom,
            zIndex: 410,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            width: 330,
            maxWidth: 'calc(100vw - 28px)',
            maxHeight: '50vh',
            overflowY: 'auto',
            padding: 8,
            background: 'var(--bg-elev, var(--bg-panel, #252526))',
            border: '1px solid var(--border)',
            borderRadius: 6,
            boxShadow: '0 8px 28px rgba(0,0,0,0.4)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 2px 6px' }}>
            <b style={{ fontSize: 12, color: 'var(--text-dim)', letterSpacing: 0.5, textTransform: 'uppercase' }}>Notifications</b>
            <button className="icon-btn sm" style={{ marginLeft: 'auto' }} title="Clear all" aria-label="Clear all notifications" onClick={onClearCenter}><IconTrash width={12} height={12} /></button>
            <button className="icon-btn sm" title="Hide" aria-label="Hide notification center" onClick={onToggleCenter}><IconClose width={12} height={12} /></button>
          </div>
          {center.length === 0 ? <div className="view-empty">No new notifications.</div> : null}
          {center.map((n) => (
            <div key={n.id} className="notif" style={{ animation: 'none' }}>
              <span className={`notif-icon ${n.severity}`}>{ICONS[n.severity] || ICONS.info}</span>
              <div className="notif-body">
                <div className="notif-msg" style={{ fontSize: 12 }}>{n.message}</div>
                {n.actions?.length ? (
                  <div className="notif-actions">
                    {n.actions.map((a) => (
                      <button key={a.label} onClick={() => { a.onClick?.(); onDismiss(n.id); }}>{a.label}</button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
