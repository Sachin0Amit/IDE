'use client';

import { useMemo, useState } from 'react';
import {
  FileChip, IconSearch, IconCaseSensitive, IconWholeWord, IconRegex,
  IconChevronRight, IconClose, IconPencil,
} from './Icons.jsx';

// VS Code global search across the live CRDT workspace:
// case / whole-word / regex toggles, live results, replace-all per file.
function buildMatcher(query, opts) {
  const q = query.trim();
  if (!q) return null;
  if (opts.regex) {
    try {
      const flags = opts.caseSensitive ? 'g' : 'gi';
      return { re: new RegExp(q, flags), error: null };
    } catch (e) {
      return { re: null, error: e.message };
    }
  }
  const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = opts.wholeWord ? `\\b${esc}\\b` : esc;
  return { re: new RegExp(body, opts.caseSensitive ? 'g' : 'gi'), error: null };
}

export default function SearchView({ query, setQuery, content, onOpen, onJump, onReplaceAll }) {
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWhole] = useState(false);
  const [useRegex, setRegex] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [replaceText, setReplaceText] = useState('');
  const [collapsed, setCollapsed] = useState(() => new Set());

  const opts = { caseSensitive, wholeWord, regex: useRegex };
  const matcher = useMemo(() => buildMatcher(query, opts), [query, caseSensitive, wholeWord, useRegex]);

  const results = useMemo(() => {
    if (!matcher?.re || !matcher.error) {
      if (!query.trim() || !matcher?.re) return [];
    }
    if (!matcher?.re) return [];
    const out = [];
    for (const [path, text] of Object.entries(content || {})) {
      const lines = String(text).split('\n');
      const hits = [];
      for (let i = 0; i < lines.length && hits.length < 60; i++) {
        matcher.re.lastIndex = 0;
        if (matcher.re.test(lines[i])) hits.push({ line: i + 1, text: lines[i] });
      }
      if (hits.length) out.push({ path, hits, count: hits.length });
      if (out.length > 40) break;
    }
    return out;
  }, [matcher, query, content]);

  const total = results.reduce((a, r) => a + r.count, 0);
  const fileCount = results.length;

  const renderHighlighted = (text) => {
    if (!matcher?.re) return text;
    matcher.re.lastIndex = 0;
    const parts = [];
    let last = 0;
    let m;
    while ((m = matcher.re.exec(text))) {
      if (m[0].length === 0) break;
      if (m.index > last) parts.push(text.slice(last, m.index));
      parts.push(<mark key={m.index}>{m[0]}</mark>);
      last = m.index + m[0].length;
    }
    parts.push(text.slice(last));
    return parts;
  };

  const replaceInText = (text) => {
    if (!matcher?.re) return text;
    matcher.re.lastIndex = 0;
    try { return String(text).replace(matcher.re, () => replaceText); } catch { return text; }
  };

  return (
    <div className="view">
      <div className="view-head">
        <span>Search</span>
        <div className="view-actions">
          <button className="icon-btn sm" title="Refresh" onClick={() => setQuery(query + '')}><IconSearch width={14} height={14} /></button>
        </div>
      </div>
      <div className="search-controls">
        <div className="search-row">
          <div className="search-box">
            <IconSearch className="search-icon" width={13} height={13} />
            <input
              autoFocus
              value={query}
              placeholder="Search"
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
            />
            {query ? <button className="icon-btn sm" title="Clear" onClick={() => setQuery('')}><IconClose width={12} height={12} /></button> : null}
          </div>
          <button className="stoggle" title="Preserve Case" onClick={() => setShowReplace((v) => !v)} style={{ color: showReplace ? 'var(--accent)' : undefined }}>
            <IconChevronRight width={14} height={14} style={{ transform: showReplace ? 'rotate(90deg)' : undefined, transition: 'transform .1s' }} />
          </button>
        </div>
        {showReplace ? (
          <div className="search-row">
            <div className="search-box">
              <IconPencil className="search-icon" width={13} height={13} />
              <input
                value={replaceText}
                placeholder="Replace"
                onChange={(e) => setReplaceText(e.target.value)}
                spellCheck={false}
              />
            </div>
          </div>
        ) : null}
        <div className="search-toggles">
          <button className={`stoggle ${caseSensitive ? 'on' : ''}`} title="Match Case (Alt+C)" onClick={() => setCase((v) => !v)}><IconCaseSensitive width={15} height={15} /></button>
          <button className={`stoggle ${wholeWord ? 'on' : ''}`} title="Match Whole Word (Alt+W)" onClick={() => setWhole((v) => !v)}><IconWholeWord width={15} height={15} /></button>
          <button className={`stoggle ${useRegex ? 'on' : ''}`} title="Use Regular Expression (Alt+R)" onClick={() => setRegex((v) => !v)}><IconRegex width={15} height={15} /></button>
        </div>
      </div>

      {matcher?.error ? <div className="search-summary" style={{ color: 'var(--err)' }}>Invalid pattern: {matcher.error}</div> : null}
      {query.trim() && !matcher?.error ? (
        <div className="search-summary">
          {total === 0 ? 'No results found' : `${total} result${total > 1 ? 's' : ''} in ${fileCount} file${fileCount > 1 ? 's' : ''}`}
        </div>
      ) : null}

      <div className="search-results">
        {query.trim().length === 0 ? <div className="view-empty">Type to search across all workspace files.</div> : null}
        {results.map((r) => {
          const isCollapsed = collapsed.has(r.path);
          return (
            <div key={r.path} className="search-file">
              <div
                className="search-file-head"
                onClick={() => setCollapsed((s) => {
                  const next = new Set(s);
                  if (next.has(r.path)) next.delete(r.path); else next.add(r.path);
                  return next;
                })}
              >
                <IconChevronRight width={12} height={12} style={{ transform: isCollapsed ? undefined : 'rotate(90deg)', transition: 'transform .1s', flex: 'none' }} />
                <FileChip path={r.path} size={16} />
                <span className="file-name">{r.path}</span>
                <span className="search-count">{r.count}</span>
              </div>
              {!isCollapsed ? r.hits.map((h) => (
                <div
                  key={h.line}
                  className="search-hit"
                  onClick={() => { onOpen(r.path); onJump(r.path, h.line); }}
                >
                  <span className="search-line">Ln {h.line}</span>
                  <span className="search-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{renderHighlighted(h.text.trim().slice(0, 120))}</span>
                </div>
              )) : null}
              {showReplace && !isCollapsed ? (
                <div className="search-replace-bar">
                  <button
                    className="btn"
                    style={{ height: 22, fontSize: 11 }}
                    title="Replace all matches in this file"
                    onClick={() => onWriteFile?.(r.path, replaceInText(content[r.path] ?? ''))}
                  >
                    Replace All in File
                  </button>
                  <button className="btn" style={{ height: 22, fontSize: 11 }} onClick={() => onOpen(r.path)}>Open</button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
