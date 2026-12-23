'use client';

import { useEffect, useMemo, useState } from 'react';
import PeerAvatar from './PeerAvatar';
import {
  FileChip, IconChevronRight, IconNewFile, IconNewFolder, IconRefresh,
  IconCollapseAll, IconClose, IconFolder, IconChevronDown,
  IconSymbolMethod, IconSymbolClass, IconSymbolVariable,
} from './Icons.jsx';

const SYM_ICONS = {
  function: <IconSymbolMethod width={14} height={14} />,
  method: <IconSymbolMethod width={14} height={14} />,
  class: <IconSymbolClass width={14} height={14} />,
  variable: <IconSymbolVariable width={14} height={14} />,
};

function buildTree(paths) {
  const root = { dirs: new Map(), files: [], path: '' };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const d = parts[i];
      if (!node.dirs.has(d)) node.dirs.set(d, { name: d, path: parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [] });
      node = node.dirs.get(d);
    }
    node.files.push(p);
  }
  return root;
}

// Explorer: OPEN EDITORS / WORKSPACE tree / OUTLINE.
export default function ExplorerView({
  files, openEditors, dirtySet, active, symbols, roomName, filePeers = {},
  onOpen, onOpenToSide, onCloseTab, onActivateGroup, onCreate, onDelete, onRename,
  onJump, onFileCtx, createSignal = 0, renameRequest = null,
}) {
  const [showOpen, setShowOpen] = useState(true);
  const [showTree, setShowTree] = useState(true);
  const [showOutline, setShowOutline] = useState(true);
  const [expanded, setExpanded] = useState(() => new Set());
  const [creating, setCreating] = useState(null); // {prefix}
  const [draft, setDraft] = useState('');
  const [renaming, setRenaming] = useState(null);
  const [renameDraft, setRenameDraft] = useState('');

  useEffect(() => {
    if (createSignal > 0) setCreating({ prefix: '' });
  }, [createSignal]);

  useEffect(() => {
    if (renameRequest?.path) {
      setRenaming(renameRequest.path);
      setRenameDraft(renameRequest.path.split('/').pop());
    }
  }, [renameRequest?.n]);

  const tree = useMemo(() => buildTree(files), [files]);

  const toggleDir = (p) => setExpanded((s) => {
    const next = new Set(s);
    if (next.has(p)) next.delete(p); else next.add(p);
    return next;
  });

  const submitNew = () => {
    if (!creating) return;
    const name = draft.trim().replace(/^\/+/, '');
    if (!name) { setCreating(null); return; }
    const full = creating.prefix ? `${creating.prefix}/${name}` : name;
    if (onCreate(full)) { setDraft(''); setCreating(null); }
  };

  const submitRename = () => {
    if (!renaming) return;
    const name = renameDraft.trim();
    if (name && name !== renaming) onRename(renaming, name);
    setRenaming(null);
  };

  const fileCtx = (e, p) => {
    e.preventDefault();
    onFileCtx?.(e, p);
  };

  const renderDir = (node, depth) => {
    const isOpen = expanded.has(node.path);
    return (
      <div key={node.path}>
        <div
          className="tree-row tree-folder"
          style={{ paddingLeft: 6 + depth * 12 }}
          onClick={() => toggleDir(node.path)}
          onContextMenu={(e) => fileCtx(e, node.path)}
        >
          {isOpen ? <IconChevronDown width={12} height={12} /> : <IconChevronRight width={12} height={12} />}
          <IconFolder width={15} height={15} />
          <span className="tree-label">{node.name}</span>
        </div>
        {isOpen ? (
          <div className="tree-kids">
            {[...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).map((d) => renderDir(d, depth + 1))}
            {node.files.map((p) => renderFile(p, depth + 1))}
          </div>
        ) : null}
      </div>
    );
  };

  const renderFile = (p, depth) => (
    <div
      key={p}
      className={`tree-row ${p === active ? 'active' : ''}`}
      style={{ paddingLeft: 10 + depth * 12 }}
      onClick={() => onOpen(p)}
      onContextMenu={(e) => fileCtx(e, p)}
      title={p}
    >
      <FileChip path={p} size={16} />
      <span className="tree-label">{p.split('/').pop()}</span>
      {filePeers?.[p]?.length ? (
        <span className="file-presence">
          {filePeers[p].slice(0, 2).map((pe) => (
            <PeerAvatar key={pe.clientId} name={pe.name} color={pe.color} ai={pe.ai} size="sm" title={`${pe.name} is in ${p}`} />
          ))}
        </span>
      ) : null}
      {dirtySet.has(p) ? <span className="dirty-dot" /> : null}
    </div>
  );

  return (
    <div className="view">
      <div className="view-head">
        <span>Explorer</span>
        <div className="view-actions">
          <button className="icon-btn sm" title="New File…" onClick={() => setCreating({ prefix: '' })}><IconNewFile width={14} height={14} /></button>
          <button className="icon-btn sm" title="New Folder…" onClick={() => { setDraft(''); setCreating({ prefix: '', folder: true }); }}><IconNewFolder width={14} height={14} /></button>
          <button className="icon-btn sm" title="Refresh" onClick={() => setExpanded(new Set())}><IconRefresh width={14} height={14} /></button>
          <button className="icon-btn sm" title="Collapse All" onClick={() => setExpanded(new Set())}><IconCollapseAll width={14} height={14} /></button>
        </div>
      </div>

      <div className="view-body">
        {/* ---------- open editors ---------- */}
        <div className={`view-section ${showOpen ? 'open' : ''}`} onClick={() => setShowOpen((v) => !v)}>
          <IconChevronRight className="chev" width={12} height={12} />
          <span>Open Editors</span>
          <span className="count">{openEditors.length || ''}</span>
        </div>
        {showOpen ? openEditors.map((t) => (
          <div
            key={`${t.group}-${t.path}`}
            className={`opened-row ${t.path === active && t.group === t.activeGroup ? 'active' : ''}`}
            onClick={() => onActivateGroup(t.group, t.path)}
            onContextMenu={(e) => fileCtx(e, t.path)}
            title={t.path}
          >
            <button className="icon-btn sm" title="Close" onClick={(e) => { e.stopPropagation(); onCloseTab(t.path, t.group); }}>
              <IconClose width={11} height={11} />
            </button>
            {t.group > 0 ? <span className="group-tag">G{t.group + 1}</span> : null}
            <FileChip path={t.path} size={16} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.path.split('/').pop()}</span>
            {dirtySet.has(t.path) ? <span className="dirty-dot" /> : null}
          </div>
        )) : null}

        {/* ---------- workspace tree ---------- */}
        <div className={`view-section ${showTree ? 'open' : ''}`} onClick={() => setShowTree((v) => !v)}>
          <IconChevronRight className="chev" width={12} height={12} />
          <span>{roomName}</span>
          <span className="count">{files.length || ''}</span>
        </div>
        {showTree ? (
          <div className="tree">
            {creating ? (
              <input
                autoFocus
                className="newfile-input"
                placeholder={creating.folder ? 'folder name' : 'file name e.g. utils.js'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { if (creating.folder) { setExpanded((s) => new Set([...s, draft.trim()])); setCreating({ prefix: draft.trim() }); setDraft(''); } else submitNew(); }
                  if (e.key === 'Escape') { setCreating(null); setDraft(''); }
                }}
                onBlur={submitNew}
                spellCheck={false}
              />
            ) : null}
            {[...tree.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).map((d) => renderDir(d, 0))}
            {tree.files.map((p) => renderFile(p, 0))}
            {files.length === 0 && !creating ? <div className="view-empty">No files — create one with the New File button.</div> : null}
          </div>
        ) : null}

        {/* ---------- outline ---------- */}
        <div className={`view-section ${showOutline ? 'open' : ''}`} onClick={() => setShowOutline((v) => !v)}>
          <IconChevronRight className="chev" width={12} height={12} />
          <span>Outline</span>
          <span className="count">{symbols.length || ''}</span>
        </div>
        {showOutline ? (symbols.length === 0 ? (
          <div className="view-empty">No symbols found in this file.</div>
        ) : symbols.map((s) => (
          <div key={`${s.kind}-${s.name}-${s.line}`} className="outline-row" onClick={() => onJump(active, s.line)} title={`${s.kind} ${s.name} — line ${s.line}`}>
            <span className={`sym-kind ${s.kind}`}>{SYM_ICONS[s.kind] || SYM_ICONS.variable}</span>
            <span className="sym-name">{s.name}</span>
            <span className="sym-line">{s.line}</span>
          </div>
        ))) : null}
      </div>
      {renaming ? (
        <input
          autoFocus
          className="newfile-input"
          style={{ margin: '0 8px 8px', width: 'calc(100% - 16px)' }}
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submitRename(); if (e.key === 'Escape') setRenaming(null); }}
          onBlur={submitRename}
          spellCheck={false}
        />
      ) : null}
    </div>
  );
}
