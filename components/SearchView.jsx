'use client';

import { useMemo, useState } from 'react';
import {
  FileChip, IconSearch, IconCaseSensitive, IconWholeWord, IconRegex,
  IconChevronRight, IconClose, IconPencil, IconCollapseAll,
} from './Icons.jsx';

const MAX_FILES = 40;
const MAX_HITS_PER_FILE = 60;

// VS Code global search across the live CRDT workspace:
// case / whole-word / regex toggles, live results, replace-all per file.
function buildMatcher(query, opts) {
  if (!query) return null;
  if (opts.regex) {
    try {
      const flags = opts.caseSensitive ? 'gm' : 'gim';
      return { re: new RegExp(query, flags), error: null };
    } catch (e) {
      return { re: null, error: e.message };
    }
  }
  const esc = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = opts.wholeWord ? `\\b${esc}\\b` : esc;
  return { re: new RegExp(body, opts.caseSensitive ? 'g' : 'gi'), error: null };
}

export default function SearchView({ query, setQuery, content, onOpen, onJump, onWriteFile }) {
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWhole] = useState(false);
  const [useRegex, setRegex] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [replaceText, setReplaceText] = useState('');
  const [collapsed, setCollapsed] = useState(() => new Set());

  const matcher = useMemo(
    () => buildMatcher(query, { caseSensitive, wholeWord, regex: useRegex }),
    [query, caseSensitive, wholeWord, useRegex]
  );

  const { results, filesTruncated, hitsTruncated } = useMemo(() => {
    if (!query || !matcher?.re) return { results: [], filesTruncated: false, hitsTruncated: false };
    const out = [];
    let fTrunc = false;
    let hTrunc = false;
    for (const [path, text] of Object.entries(content || {})) {
      const lines = String(text).split('\n');
      const hits = [];
      for (let i = 0; i < lines.length; i++) {
        matcher.re.lastIndex = 0;
        if (matcher.re.test(lines[i])) {
          if (hits.length >= MAX_HITS_PER_FILE) {
            hTrunc = true;
            break;
          }
          hits.push({ line: i + 1, text: lines[i] });
        }
      }
      if (hits.length) {
        if (out.length >= MAX_FILES) {
          fTrunc = true;
          break;
        }
        out.push({ path, hits, count: hits.length });
      }
    }
    return { results: out, filesTruncated: fTrunc, hitsTruncated: hTrunc };
  }, [matcher, query, content]);

  const total = results.reduce((a, r) => a + r.count, 0);
  const fileCount = results.length;
  const allCollapsed = results.length > 0 && results.every((r) => collapsed.has(r.path));

  const renderHighlighted = (text) => {
    const raw = String(text);
    const leadTrim = raw.length - raw.trimStart().length;
    if (!matcher?.re) {
      const trimmed = raw.slice(leadTrim);
      return trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
    }
    const re = new RegExp(matcher.re.source, matcher.re.flags);
    const spans = [];
    let m;
    while ((m = re.exec(raw)) && spans.length < 200) {
      if (m[0].length === 0) {
        re.lastIndex = m.index + 1;
        if (re.lastIndex > raw.length) break;
        continue;
      }
      spans.push([m.index, m.index + m[0].length]);
    }
    if (!spans.length) {
      const trimmed = raw.slice(leadTrim);
      return trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
    }
    const firstStart = spans[0][0];
    let winStart = leadTrim;
    if (firstStart > leadTrim + 90) winStart = Math.max(0, firstStart - 30);
    const winEnd = Math.min(raw.length, winStart + 120);
    const parts = [];
    if (winStart > leadTrim) parts.push('…');
    let last = winStart;
    for (const [s, e] of spans) {
      if (e <= winStart) continue;
      if (s >= winEnd) break;
      const cs = Math.max(s, winStart);
      const ce = Math.min(e, winEnd);
      if (cs > last) parts.push(raw.slice(last, cs));
      parts.push(<mark key={cs}>{raw.slice(cs, ce)}</mark>);
      last = ce;
    }
    if (last < winEnd) parts.push(raw.slice(last, winEnd));
    if (winEnd < raw.length) parts.push('…');
    return parts;
  };

  const replaceInText = (text) => {
    if (!matcher?.re) return text;
    try {
      const re = new RegExp(matcher.re.source, matcher.re.flags);
      return String(text).replace(re, (match) => (match.length === 0 ? match : replaceText));
    } catch { return text; }
  };

  const toggleAllCollapsed = () => {
    if (allCollapsed) setCollapsed(new Set());
    else setCollapsed(new Set(results.map((r) => r.path)));
  };

  const onSearchKeyDown = (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === 'c') { e.preventDefault(); e.stopPropagation(); setCase((v) => !v); }
    else if (k === 'w') { e.preventDefault(); e.stopPropagation(); setWhole((v) => !v); }
    else if (k === 'r') { e.preventDefault(); e.stopPropagation(); setRegex((v) => !v); }
  };

  return (
    <div className="view search-view" onKeyDown={onSearchKeyDown}>
      <div className="view-head">
        <span>Search</span>
        <div className="view-actions">
          <button
            className="icon-btn sm"
            title={allCollapsed ? 'Expand All' : 'Collapse All'}
            aria-label={allCollapsed ? 'Expand All' : 'Collapse All'}
            disabled={results.length === 0}
            onClick={toggleAllCollapsed}
          >
            <IconCollapseAll width={14} height={14} />
          </button>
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
            {query ? <button className="icon-btn sm" title="Clear" aria-label="Clear search" onClick={() => setQuery('')}><IconClose width={12} height={12} /></button> : null}
          </div>
          <button className="stoggle" title="Toggle Replace" aria-label="Toggle Replace" onClick={() => setShowReplace((v) => !v)} style={{ color: showReplace ? 'var(--accent)' : undefined }}>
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
          <button className={`stoggle ${caseSensitive ? 'on' : ''}`} title="Match Case (Alt+C)" aria-label="Match Case" aria-pressed={caseSensitive} onClick={() => setCase((v) => !v)}><IconCaseSensitive width={15} height={15} /></button>
          <button className={`stoggle ${wholeWord ? 'on' : ''}`} title="Match Whole Word (Alt+W)" aria-label="Match Whole Word" aria-pressed={wholeWord} onClick={() => setWhole((v) => !v)}><IconWholeWord width={15} height={15} /></button>
          <button className={`stoggle ${useRegex ? 'on' : ''}`} title="Use Regular Expression (Alt+R)" aria-label="Use Regular Expression" aria-pressed={useRegex} onClick={() => setRegex((v) => !v)}><IconRegex width={15} height={15} /></button>
        </div>
      </div>

      {matcher?.error ? <div className="search-summary" style={{ color: 'var(--err)' }}>Invalid pattern: {matcher.error}</div> : null}
      {query && !matcher?.error ? (
        <div className="search-summary">
          {total === 0 ? 'No results found' : `${total} result${total > 1 ? 's' : ''} in ${fileCount} file${fileCount > 1 ? 's' : ''}`}
          {filesTruncated ? ` (showing first ${MAX_FILES} files)` : ''}
          {hitsTruncated ? ` (capped at ${MAX_HITS_PER_FILE} lines/file)` : ''}
        </div>
      ) : null}

      <div className="search-results">
        {!query ? <div className="view-empty">Type to search across all workspace files.</div> : null}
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
                  <span className="search-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{renderHighlighted(h.text)}</span>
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
