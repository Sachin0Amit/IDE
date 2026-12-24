'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorView, basicSetup } from 'codemirror';
import { lineNumbers, highlightActiveLineGutter } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import { yCollab } from 'y-codemirror.next';
import { cmTheme, THEMES } from '../lib/themes';
import { applyLiveRanges, clearLiveRanges, liveRanges } from '../lib/liveRanges';
import { applyAnnotations, annotationsExtension } from '../lib/annotations';
import Minimap from './Minimap';

const fontSizeComp = new Compartment();
const wrapComp = new Compartment();
const tabComp = new Compartment();
const lineNumComp = new Compartment();
const themeComp = new Compartment();
const langComp = new Compartment();

function safeTabSize(n) {
  const v = Math.trunc(Number(n));
  return Number.isFinite(v) && v >= 1 ? Math.min(16, v) : 2;
}

// Language support is loaded on demand: the @codemirror/lang-* packages
// (plus their Lezer grammars) are the largest group of modules in the
// initial bundle, and a session typically opens only a couple of file
// types. Splitting them out of the main chunk keeps the first paint light
// without changing editor behaviour — the highlighter simply kicks in a
// few milliseconds after the view mounts (per CodeMirror's own bundling
// guidance to dynamically load language support packages).
const langCache = new Map();

function langKey(path) {
  const ext = String(path).split('.').pop().toLowerCase();
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return 'js';
  if (ext === 'jsx') return 'jsx';
  if (ext === 'ts') return 'ts';
  if (ext === 'tsx') return 'tsx';
  if (ext === 'py') return 'py';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'css') return 'css';
  if (ext === 'json') return 'json';
  if (ext === 'md' || ext === 'markdown') return 'md';
  return null;
}

function langFactory(key) {
  switch (key) {
    case 'js': return import('@codemirror/lang-javascript').then((m) => m.javascript());
    case 'jsx': return import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true }));
    case 'ts': return import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true }));
    case 'tsx': return import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true, jsx: true }));
    case 'py': return import('@codemirror/lang-python').then((m) => m.python());
    case 'html': return import('@codemirror/lang-html').then((m) => m.html());
    case 'css': return import('@codemirror/lang-css').then((m) => m.css());
    case 'json': return import('@codemirror/lang-json').then((m) => m.json());
    case 'md': return import('@codemirror/lang-markdown').then((m) => m.markdown());
    default: return Promise.resolve([]);
  }
}

function langFor(path) {
  const key = langKey(path);
  if (!key) return Promise.resolve([]);
  let p = langCache.get(key);
  if (!p) {
    p = langFactory(key);
    langCache.set(key, p);
  }
  return p;
}

// Language-agnostic outline extraction (functions / classes / variables).
export function extractSymbols(text) {
  const out = [];
  const lines = String(text || '').split('\n');
  const RE = [
    { re: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/, kind: 'function' },
    { re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function' },
    { re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'variable' },
    { re: /^\s{2,}(?:async\s+)?(?:static\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/, kind: 'method' },
    { re: /^\s{2,}([A-Za-z_][\w]*)\s*\([^)]*\)\s*(?:->\s*\w+\s*)?:$/, kind: 'method' },
  ];
  for (let i = 0; i < lines.length; i++) {
    for (const { re, kind } of RE) {
      const m = lines[i].match(re);
      if (m && m[1] && !['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'try', 'elif', 'with'].includes(m[1])) {
        out.push({ name: m[1], kind, line: i + 1 });
        break;
      }
    }
  }
  return out;
}

export default function Editor({
  doc, awareness, path, settings = {}, onReady, onDispose, onCursor, onSelection, onSymbols, liveMark, annotations,
}) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const [view, setView] = useState(null);
  const [tick, setTick] = useState(0);
  const symTimerRef = useRef(null);
  const lastAnnKeyRef = useRef('');
  const lastLiveKeyRef = useRef('');
  const readyRef = useRef(onReady);
  const disposeRef = useRef(onDispose);
  const cursorRef = useRef(onCursor);
  const selectionRef = useRef(onSelection);
  const symbolsRef = useRef(onSymbols);
  readyRef.current = onReady;
  disposeRef.current = onDispose;
  cursorRef.current = onCursor;
  selectionRef.current = onSelection;
  symbolsRef.current = onSymbols;

  const th = THEMES[settings.theme] || THEMES['dark-plus'];
  const minimapTheme = useMemo(() => ({
    miniCode: th.kind === 'dark' ? '#7d8590' : '#a0a0a0',
    miniComment: th.tokens.comment,
    miniString: th.tokens.string,
    miniKeyword: th.tokens.control,
  }), [th]);

  // ---------- create / destroy ----------
  useEffect(() => {
    if (!doc || !awareness || !path) return undefined;
    const ytext = doc.getText(`file:${path}`);
    const tabWidth = safeTabSize(settings.tabSize);

    let tickTimer = null;
    const bump = { last: 0 };
    const requestTick = () => {
      const now = Date.now();
      const wait = 90 - (now - bump.last);
      if (wait <= 0) {
        if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
        bump.last = now;
        setTick((n) => n + 1);
      } else if (!tickTimer) {
        tickTimer = setTimeout(() => {
          tickTimer = null;
          bump.last = Date.now();
          setTick((n) => n + 1);
        }, wait);
      }
    };

    const state = EditorState.create({
      doc: ytext.toString(),
      extensions: [
        basicSetup,
        langComp.of([]),
        fontSizeComp.of(EditorView.theme({ '&': { fontSize: `${settings.fontSize || 13}px` } })),
        wrapComp.of(settings.wordWrap ? EditorView.lineWrapping : []),
        tabComp.of([EditorState.tabSize.of(tabWidth), indentUnit.of(' '.repeat(tabWidth))]),
        lineNumComp.of(settings.lineNumbers === false ? [] : [lineNumbers(), highlightActiveLineGutter()]),
        themeComp.of(cmTheme(settings.theme || 'dark-plus')),
        yCollab(ytext, awareness),
        liveRanges(),
        annotationsExtension(),
        EditorView.updateListener.of((u) => {
          if (u.selectionSet || u.docChanged) {
            const sel = u.state.selection.main;
            const line = u.state.doc.lineAt(sel.head);
            cursorRef.current?.({ line: line.number, col: sel.head - line.from + 1 });
            const selected = Math.abs(sel.to - sel.from);
            const linesSel = selected ? u.state.doc.lineAt(sel.to).number - u.state.doc.lineAt(sel.from).number + 1 : 0;
            selectionRef.current?.(selected ? { chars: selected, lines: linesSel } : null);
            if (u.docChanged) {
              requestTick();
              scheduleSymbols(u.state.doc.toString());
            }
          }
          if (u.viewportChanged || u.geometryChanged) requestTick();
        }),
      ],
    });
    const v = new EditorView({ state, parent: hostRef.current });
    viewRef.current = v;
    lastAnnKeyRef.current = '';
    lastLiveKeyRef.current = '';
    setView(v);
    readyRef.current?.(path, v);
    symbolsRef.current?.(extractSymbols(v.state.doc.toString()));
    // Bring in the matching language package and enable highlighting once
    // it arrives. If the file is closed (or switched) before the chunk
    // lands, the guard below drops the stale reconfiguration.
    let langLive = true;
    langFor(path).then((ext) => {
      if (!langLive) return;
      const cur = viewRef.current;
      if (!cur || cur.isDestroyed || cur !== v) return;
      cur.dispatch({ effects: langComp.reconfigure(ext) });
    }).catch(() => { /* offline / load failure: keep plain editing */ });
    return () => {
      langLive = false;
      if (symTimerRef.current) { clearTimeout(symTimerRef.current); symTimerRef.current = null; }
      if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
      disposeRef.current?.(path, v);
      try { v.destroy(); } catch { /* ignore */ }
      viewRef.current = null;
      lastAnnKeyRef.current = '';
      lastLiveKeyRef.current = '';
      setView(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, awareness, path]);

  function scheduleSymbols(text) {
    if (symTimerRef.current) clearTimeout(symTimerRef.current);
    symTimerRef.current = setTimeout(() => symbolsRef.current?.(extractSymbols(text)), 250);
  }

  // ---------- live settings reconfiguration ----------
  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    v.dispatch({
      effects: fontSizeComp.reconfigure(EditorView.theme({ '&': { fontSize: `${settings.fontSize || 13}px` } })),
    });
  }, [settings.fontSize]);

  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    v.dispatch({ effects: wrapComp.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []) });
  }, [settings.wordWrap]);

  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    const tabWidth = safeTabSize(settings.tabSize);
    v.dispatch({
      effects: tabComp.reconfigure([
        EditorState.tabSize.of(tabWidth),
        indentUnit.of(' '.repeat(tabWidth)),
      ]),
    });
  }, [settings.tabSize]);

  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    v.dispatch({ effects: lineNumComp.reconfigure(settings.lineNumbers === false ? [] : [lineNumbers(), highlightActiveLineGutter()]) });
  }, [settings.lineNumbers]);

  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    v.dispatch({ effects: themeComp.reconfigure(cmTheme(settings.theme || 'dark-plus')) });
  }, [settings.theme]);

  // Pin agent callouts on their lines.
  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    const list = annotations || [];
    const key = list.map((a) => `${a.id ?? ''}:${a.line ?? ''}:${a.text ?? ''}:${a.color ?? ''}`).join('|');
    if (key === lastAnnKeyRef.current) return;
    lastAnnKeyRef.current = key;
    applyAnnotations(v, list);
  }, [annotations, view]);

  // Paint the latest remote edit for this file with its author's colour.
  useEffect(() => {
    const v = viewRef.current;
    if (!v || v.isDestroyed) return;
    const hasRanges = !!liveMark?.ranges?.length;
    const key = hasRanges
      ? `${liveMark.id ?? ''}:${liveMark.peer?.clientId ?? ''}:${liveMark.peer?.color ?? ''}:${liveMark.peer?.name ?? ''}:${liveMark.ranges.map((r) => `${r.from}-${r.to}`).join(',')}`
      : '';
    if (key === lastLiveKeyRef.current) return;
    lastLiveKeyRef.current = key;
    if (hasRanges) applyLiveRanges(v, liveMark);
    else clearLiveRanges(v);
  }, [liveMark, view]);

  return (
    <div className="editor-wrap">
      <div className="editor-host" ref={hostRef} />
      {settings.minimap !== false && view ? (
        <Minimap view={view} tick={tick} theme={minimapTheme} />
      ) : null}
    </div>
  );
}
