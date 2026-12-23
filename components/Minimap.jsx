'use client';

import { useCallback, useEffect, useRef } from 'react';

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
    if (!canvas || !wrap || !view) return;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w === 0 || h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const doc = view.state.doc;
    const lines = doc.lines;
    const rowH = Math.max(2, Math.min(4, Math.floor((h - 8) / Math.max(lines, 1))));
    const topPad = 4;

    const getLine = (i) => {
      try { return doc.line(i).text; } catch { return ''; }
    };

    for (let i = 1; i <= lines; i++) {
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
      ctx.fillRect(x, y, Math.max(len, 2), Math.max(rowH - 1, 1));
    }
    ctx.globalAlpha = 1;

    // viewport slider
    const sd = view.scrollDOM;
    const first = view.state.doc.lineAt(
      Math.min(Math.max(view.posAtCoords({ x: 0, y: sd.scrollTop + 2 }) ?? 0, 0), view.state.doc.length)
    );
    const visibleLines = Math.max(1, Math.round(sd.clientHeight / view.defaultLineHeight));
    const slider = sliderRef.current;
    if (slider) {
      const sy = topPad + (first.number - 1) * rowH;
      const sh = Math.max(14, visibleLines * rowH);
      slider.style.top = `${Math.min(Math.max(sy, 0), h - sh)}px`;
      slider.style.height = `${Math.min(sh, h)}px`;
    }
  }, [view, theme]);

  useEffect(() => { draw(); }, [draw, tick]);

  // ---------- interactions ----------
  const lineAtY = (clientY) => {
    const wrap = wrapRef.current;
    if (!wrap || !view) return 1;
    const y = clientY - wrap.getBoundingClientRect().top - 4;
    const rowH = Math.max(2, Math.min(4, Math.floor((wrap.clientHeight - 8) / Math.max(view.state.doc.lines, 1))));
    return Math.max(1, Math.round(y / rowH) + 1);
  };

  const scrollToLine = (line) => {
    if (!view) return;
    const l = view.state.doc.line(Math.min(line, view.state.doc.lines));
    view.dispatch({
      selection: { anchor: l.from },
      effects: view.state.field
        ? []
        : [],
      scrollIntoView: true,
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
      role="scrollbar"
      aria-label="Minimap"
    >
      <canvas ref={canvasRef} />
      <div className="minimap-slider" ref={sliderRef} />
    </div>
  );
}
