'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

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
  return useMemo(() => ({ menu, open, close }), [menu, open, close]);
}

export default function ContextMenu({ menu, onClose }) {
  const ref = useRef(null);

  useEffect(() => {
    if (!menu) return undefined;
    const onDoc = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const el = ref.current;
        if (!el) return;
        const buttons = [...el.querySelectorAll('button[role="menuitem"]:not(:disabled)')];
        if (!buttons.length) return;
        e.preventDefault();
        const idx = buttons.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown'
          ? (idx === -1 ? 0 : (idx + 1) % buttons.length)
          : (idx === -1 ? buttons.length - 1 : (idx - 1 + buttons.length) % buttons.length);
        buttons[next].focus();
      }
    };
    const onHide = () => onClose();
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onHide);
    window.addEventListener('blur', onHide);
    window.addEventListener('scroll', onHide, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onHide);
      window.removeEventListener('blur', onHide);
      window.removeEventListener('scroll', onHide, true);
    };
  }, [menu, onClose]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !menu) return;
    el.style.left = `${Math.max(4, menu.x)}px`;
    el.style.top = `${Math.max(4, menu.y)}px`;
    const r = el.getBoundingClientRect();
    const x = Math.min(menu.x, window.innerWidth - r.width - 8);
    const y = Math.min(menu.y, window.innerHeight - r.height - 8);
    el.style.left = `${Math.max(4, x)}px`;
    el.style.top = `${Math.max(4, y)}px`;
    const first = el.querySelector('button[role="menuitem"]:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, [menu]);

  if (!menu) return null;
  return (
    <div className="ctx-menu" ref={ref} role="menu">
      {menu.items.map((item, i) => (item.sep ? (
        <div key={i} className="ctx-sep" role="separator" />
      ) : (
        <button
          key={i}
          className={`ctx-item ${item.danger ? 'danger' : ''}`}
          role="menuitem"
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
