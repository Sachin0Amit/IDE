'use client';

import { useCallback, useEffect, useRef } from 'react';
import { EditorView } from '@codemirror/view';

function computeRowH(height, lines) {
  const avail = Math.max(1, height - 8);
  return Math.min(4, avail / Math.max(lines, 1));
}

// Canvas minimap (VS Code style): one tiny bar per line, viewport slider,
// click / drag to scroll. Redraws on `tick` (doc or scroll changed).
export default function Minimap({ view, tick, theme }) {
  const canvasRef = useRef(null);
  const wrapRef = useRef(null);
  const sliderRef = useRef(null);
  const dragRef = useRef(false);

  // ---------- draw ----------
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !view || view.isDestroyed) return;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w === 0 || h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const doc = view.state.doc;
    const lines = Math.max(doc.lines, 1);
    const topPad = 4;
    const rowH = computeRowH(h, lines);
    const step = Math.max(1, Math.floor(1 / Math.max(rowH, 0.001)));
    const barH = Math.max(1, rowH > 2 ? rowH - 1 : rowH);

    const getLine = (i) => {
      try { return doc.line(i).text; } catch { return ''; }
    };

    for (let i = 1; i <= lines; i += step) {
      const text = getLine(i);
      if (!text.trim()) continue;
      const y = topPad + (i - 1) * rowH;
      if (y > h) break;
      // classify: comment / string / code
      const t = text.trim();
      let color = theme.miniCode;
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('<!--')) color = theme.miniComment;
      else if (/^\s*(?:export\s+|const\s|let\s|var\s|class\s|function\s|def\s|import\s|from\s)/.test(text)) color = theme.miniKeyword;
      else if (/['"`]/.test(text) && (text.match(/['"`]/g) || []).length >= 2) color = theme.miniString;
      const indent = text.match(/^[\t ]*/)[0].replace(/\t/g, '  ').length;
      const x = 4 + Math.min(indent * 1.4, w * 0.4);
      const len = Math.min(text.trim().length * 1.05, w - x - 3);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x, y, Math.max(len, 2), barH);
    }
    ctx.globalAlpha = 1;

    // viewport slider
    const sd = view.scrollDOM;
    const block = view.lineBlockAtHeight(Math.max(0, sd.scrollTop));
    const first = doc.lineAt(Math.min(Math.max(block.from, 0), doc.length));
    const lineHeight = view.defaultLineHeight || 18;
    const visibleLines = Math.max(1, Math.round(sd.clientHeight / lineHeight));
    const clampedH = Math.min(Math.max(14, visibleLines * rowH), h);
    const maxTop = Math.max(0, h - clampedH);
    const sy = topPad + (first.number - 1) * rowH;
    const top = Math.min(Math.max(sy, 0), maxTop);
    const slider = sliderRef.current;
    if (slider) {
      slider.style.top = `${top}px`;
      slider.style.height = `${clampedH}px`;
    }
    const pct = maxTop > 0 ? Math.round((top / maxTop) * 100) : 0;
    wrap.setAttribute('aria-valuenow', String(pct));
  }, [view, theme]);

  useEffect(() => { draw(); }, [draw, tick]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => { draw(); });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [draw]);

  // ---------- interactions ----------
  const lineAtY = (clientY) => {
    const wrap = wrapRef.current;
    if (!wrap || !view || view.isDestroyed) return 1;
    const lines = Math.max(view.state.doc.lines, 1);
    const y = clientY - wrap.getBoundingClientRect().top - 4;
    const rowH = computeRowH(wrap.clientHeight, lines);
    return Math.min(lines, Math.max(1, Math.round(y / rowH) + 1));
  };

  const scrollToLine = (line) => {
    if (!view || view.isDestroyed) return;
    const doc = view.state.doc;
    const l = doc.line(Math.min(Math.max(1, line), doc.lines));
    view.dispatch({
      effects: EditorView.scrollIntoView(l.from, { y: 'start' }),
    });
  };

  const onPointerDown = (e) => {
    e.preventDefault();
    dragRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    scrollToLine(lineAtY(e.clientY));
  };
  const onPointerMove = (e) => {
    if (dragRef.current) scrollToLine(lineAtY(e.clientY));
  };
  const onPointerUp = () => { dragRef.current = false; };

  if (!view) return null;
  return (
    <div
      className="minimap"
      ref={wrapRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      role="scrollbar"
      aria-label="Minimap"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
    >
      <canvas ref={canvasRef} />
      <div className="minimap-slider" ref={sliderRef} />
    </div>
  );
}
