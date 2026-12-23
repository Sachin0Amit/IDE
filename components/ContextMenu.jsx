'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

// Reusable VS Code style context menu.
// items: [{ label, icon, kbd, danger, disabled, checked, onClick }, { sep: true }]
// Usage: const ctx = useContextMenu(); ctx.open(event, items); <ContextMenu {...ctx}/>
export function useContextMenu() {
  const [menu, setMenu] = useState(null);
  const open = useCallback((e, items) => {
    if (e.preventDefault) e.preventDefault();
    e.stopPropagation?.();
    setMenu({ x: e.clientX ?? 0, y: e.clientY ?? 0, items });
  }, []);
  const close = useCallback(() => setMenu(null), []);
  return { menu, open, close };
}

export default function ContextMenu({ menu, onClose }) {
  const ref = useRef(null);

  useEffect(() => {
    if (!menu) return undefined;
    const onDoc = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    const onHide = () => onClose();
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onHide);
    window.addEventListener('blur', onHide);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onHide);
      window.removeEventListener('blur', onHide);
    };
  }, [menu, onClose]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !menu) return;
    const r = el.getBoundingClientRect();
    const x = Math.min(menu.x, window.innerWidth - r.width - 8);
    const y = Math.min(menu.y, window.innerHeight - r.height - 8);
    el.style.left = `${Math.max(4, x)}px`;
    el.style.top = `${Math.max(4, y)}px`;
  }, [menu]);

  if (!menu) return null;
  return (
    <div className="ctx-menu" ref={ref}>
      {menu.items.map((item, i) => (item.sep ? (
        <div key={i} className="ctx-sep" />
      ) : (
        <button
          key={i}
          className={`ctx-item ${item.danger ? 'danger' : ''}`}
          disabled={item.disabled}
          onClick={() => { onClose(); item.onClick?.(); }}
          title={item.title}
        >
          {item.checked != null ? (
            <span style={{ width: 14, display: 'inline-flex', justifyContent: 'center' }}>{item.checked ? '✓' : ''}</span>
          ) : item.icon || null}
          <span>{item.label}</span>
          {item.kbd ? <span className="ctx-kbd">{item.kbd}</span> : null}
        </button>
      )))}
    </div>
  );
}
