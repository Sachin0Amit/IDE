'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { THEMES } from '../lib/themes';
import {
  IconChevronRight, IconSymbolMethod, IconFile, IconSparkle, IconChevronDown, IconCheck,
} from './Icons.jsx';

// Unified quick input (VS Code style):
//   >  commands  (Ctrl+Shift+P)
//      files     (Ctrl+P) — type "file:42" to jump to a line
//   @  symbols   (Ctrl+Shift+O)
//   :  line      (Ctrl+G)
//   =  themes    color theme picker
//   +  templates create a fresh room from a project template
// Prefixes typed live in the input switch modes.
export default function CommandPalette({
  initialMode, commands, files, symbols, activeFile, currentTheme, onSetTheme,
  onOpenFile, onClose, onJumpLine, templates = [], onOpenTemplate,
}) {
  const prefixFor = { commands: '>', files: '', symbols: '@', lines: ':', themes: '=', templates: '+' };
  const [query, setQuery] = useState(prefixFor[initialMode] ?? '');
  const [index, setIndex] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  // parse mode
  let mode = 'files';
  let q = query;
  if (q.startsWith('>')) { mode = 'commands'; q = q.slice(1); }
  else if (q.startsWith('@')) { mode = 'symbols'; q = q.slice(1); }
  else if (q.startsWith(':')) { mode = 'lines'; q = q.slice(1); }
  else if (q.startsWith('=')) { mode = 'themes'; q = q.slice(1); }
  else if (q.startsWith('+')) { mode = 'templates'; q = q.slice(1); }

  let filePart = '';
  let linePart = '';
  if (mode === 'files' && q.includes(':')) {
    const idx = q.indexOf(':');
    filePart = q.slice(0, idx);
    linePart = q.slice(idx + 1).trim();
    q = filePart;
  }

  const items = useMemo(() => {
    if (mode === 'commands') {
      const needle = q.trim().toLowerCase();
      const list = needle
        ? commands.filter((c) => fuzzy(c.title, needle) !== null).sort((a, b) => fuzzy(b.title, needle).score - fuzzy(a.title, needle).score)
        : commands;
      return list.map((c) => ({
        key: c.id, icon: c.icon || <IconSparkle width={13} height={13} />, title: c.title,
        hint: c.kbd || '', category: c.category || '', action: () => c.action?.(),
      }));
    }
    if (mode === 'symbols') {
      if (!activeFile) {
        return [{ key: 'no-file', icon: <IconChevronRight width={13} height={13} />, title: 'Open a file to browse symbols', hint: '', action: () => {} }];
      }
      const needle = q.trim().toLowerCase();
      const list = needle ? symbols.filter((s) => s.name.toLowerCase().includes(needle)) : symbols;
      return list.slice(0, 50).map((s) => ({
        key: `${s.kind}-${s.name}-${s.line}`,
        icon: <IconSymbolMethod width={13} height={13} />,
        title: `${s.name}`,
        hint: `Ln ${s.line}`,
        action: () => onJumpLine(activeFile, s.line),
      }));
    }
    if (mode === 'lines') {
      if (!activeFile) {
        return [{ key: 'no-file', icon: <IconChevronRight width={13} height={13} />, title: 'Open a file to go to a line', hint: '', action: () => {} }];
      }
      const n = parseInt(q, 10);
      if (!Number.isFinite(n) || n <= 0) {
        return [{ key: 'hint', icon: <IconChevronRight width={13} height={13} />, title: `Type a line number to go to in ${activeFile}`, hint: '', action: () => {} }];
      }
      return [{ key: `line-${n}`, icon: <IconChevronDown width={13} height={13} />, title: `Go to line ${n} in ${activeFile}`, hint: 'Enter', action: () => onJumpLine(activeFile, n) }];
    }
    if (mode === 'themes') {
      const needle = q.trim().toLowerCase();
      const list = needle
        ? Object.values(THEMES).filter((t) => t.label.toLowerCase().includes(needle))
        : Object.values(THEMES);
      return list.map((t) => ({
        key: t.id,
        icon: currentTheme === t.id ? <IconCheck width={13} height={13} /> : <IconSparkle width={13} height={13} />,
        title: t.label,
        hint: t.kind,
        action: () => onSetTheme?.(t.id),
      }));
    }
    if (mode === 'templates') {
      const needle = q.trim().toLowerCase();
      const list = needle
        ? templates.filter((t) => t.label.toLowerCase().includes(needle) || t.id.includes(needle))
        : templates;
      return list.map((t) => ({
        key: t.id,
        icon: <IconFile width={13} height={13} />,
        title: `New room: ${t.label}`,
        hint: `${t.files.length} file${t.files.length === 1 ? '' : 's'}`,
        action: () => onOpenTemplate?.(t.id),
      }));
    }
    // files
    const needle = q.trim().toLowerCase();
    const list = needle
      ? files.map((f) => ({ f, m: fuzzy(f, needle) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score).map((x) => x.f)
      : files;
    return list.map((f) => ({
      key: f, icon: <IconFile width={13} height={13} />, title: f,
      hint: linePart ? `:Ln ${linePart}` : '',
      action: () => {
        const n = parseInt(linePart, 10);
        if (Number.isFinite(n) && n > 0) onJumpLine(f, n);
        else onOpenFile(f);
      },
    }));
  }, [mode, q, linePart, commands, files, symbols, activeFile, currentTheme, onSetTheme, onOpenFile, onJumpLine, templates, onOpenTemplate]);

  useEffect(() => { setIndex(0); }, [query, mode]);

  useEffect(() => {
    const el = listRef.current?.children[index];
    el?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const run = (item) => {
    if (!item) return;
    onClose();
    item.action?.();
  };

  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => (items.length ? Math.min(i + 1, items.length - 1) : 0)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); run(items[index]); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
  };

  const modeLabel = { commands: 'Commands', files: 'Go to File', symbols: 'Go to Symbol', lines: 'Go to Line', themes: 'Color Theme' }[mode];

  return (
    <div className="palette-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette">
        <div className="palette-head">
          <span className="palette-mode">{modeLabel}</span>
          <input
            ref={inputRef}
            value={query}
            placeholder="Prefixes: > commands, @ symbols, : line, = theme, or a file name"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            spellCheck={false}
          />
        </div>
        <div className="palette-list" ref={listRef}>
          {items.length === 0 ? <div className="palette-empty">No matches</div> : null}
          {items.map((item, i) => (
            <div
              key={item.key}
              className={`palette-item ${i === index ? 'active' : ''}`}
              onMouseEnter={() => setIndex(i)}
              onMouseDown={(e) => { e.preventDefault(); run(item); }}
            >
              <span className="pi-icon">{item.icon}</span>
              <span className="pi-title">{item.title}</span>
              {item.category && i === 0 ? <span className="pi-hint">{item.category}</span> : null}
              {item.hint ? <span className="pi-hint">{typeof item.hint === 'string' ? item.hint : ''}</span> : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// subsequence fuzzy match with position scoring
function fuzzy(text, query) {
  if (!query) return { score: 0 };
  const t = String(text).toLowerCase();
  const q = query.toLowerCase();
  let ti = 0;
  let score = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const found = t.indexOf(q[qi], ti);
    if (found === -1) return null;
    score += found === ti ? 10 : 2;
    ti = found + 1;
  }
  return { score: score - t.length * 0.01 };
}
