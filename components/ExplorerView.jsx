'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import PeerAvatar from './PeerAvatar';
import {
  FileChip, IconChevronRight, IconNewFile, IconNewFolder, IconRefresh,
  IconCollapseAll, IconClose, IconFolder, IconChevronDown, IconSave,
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

function ancestorDirs(prefix) {
  const clean = String(prefix || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return [];
  const parts = clean.split('/').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(0, i + 1).join('/'));
  return out;
}

// Explorer: OPEN EDITORS / WORKSPACE tree / OUTLINE.
export default function ExplorerView({
  files, openEditors, dirtySet, active, symbols, roomName, filePeers = {},
  onOpen, onCloseTab, onActivateGroup, onCreate, onRename, onImportFiles,
  onJump, onFileCtx, createSignal = null, renameRequest = null,
}) {
  const [showOpen, setShowOpen] = useState(true);
  const [showTree, setShowTree] = useState(true);
  const [showOutline, setShowOutline] = useState(true);
  const [expanded, setExpanded] = useState(() => new Set());
  const [creating, setCreating] = useState(null); // {prefix, folder?}
  const [draft, setDraft] = useState('');
  const [createError, setCreateError] = useState('');
  const [renaming, setRenaming] = useState(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef(null);
  const createGuardRef = useRef(false);
  const renameGuardRef = useRef(false);

  const expandPath = (dir) => {
    const dirs = ancestorDirs(dir);
    if (!dirs.length) return;
    setExpanded((s) => {
      const next = new Set(s);
      for (const d of dirs) next.add(d);
      return next;
    });
  };

  useEffect(() => {
    if (!createSignal) return;
    createGuardRef.current = false;
    setCreateError('');
    if (typeof createSignal === 'object' && createSignal.n) {
      const prefix = createSignal.prefix || '';
      if (prefix) expandPath(prefix);
      setCreating({ prefix });
      setDraft('');
    } else if (typeof createSignal === 'number' && createSignal > 0) {
      setCreating({ prefix: '' });
      setDraft('');
    }
  }, [createSignal]);

  useEffect(() => {
    if (renameRequest?.path) {
      renameGuardRef.current = false;
      const slash = renameRequest.path.lastIndexOf('/');
      if (slash > 0) expandPath(renameRequest.path.slice(0, slash));
      setRenaming(renameRequest.path);
      setRenameDraft(renameRequest.path.split('/').pop());
    }
  }, [renameRequest?.n, renameRequest?.path]);

  const tree = useMemo(() => buildTree(files), [files]);

  const toggleDir = (p) => setExpanded((s) => {
    const next = new Set(s);
    if (next.has(p)) next.delete(p); else next.add(p);
    return next;
  });

  const submitNew = (fromBlur = false) => {
    if (!creating || createGuardRef.current) return;
    if (creating.folder) {
      const folder = draft.trim().replace(/^\/+|\/+$/g, '');
      if (fromBlur || !folder) { setCreating(null); setDraft(''); setCreateError(''); return; }
      expandPath(folder);
      createGuardRef.current = false;
      setCreating({ prefix: folder });
      setDraft('');
      setCreateError('');
      return;
    }
    const name = draft.trim().replace(/^\/+/, '');
    if (!name) { setCreating(null); setCreateError(''); return; }
    const full = creating.prefix ? `${creating.prefix}/${name}` : name;
    if (onCreate(full)) {
      createGuardRef.current = true;
      setDraft('');
      setCreateError('');
      setCreating(null);
    } else {
      setCreateError('File already exists or name is invalid.');
    }
  };

  const submitRename = () => {
    if (!renaming || renameGuardRef.current) return;
    renameGuardRef.current = true;
    const name = renameDraft.trim();
    const curName = renaming.split('/').pop();
    if (name && name !== curName) onRename(renaming, name);
    setRenaming(null);
  };

  const fileCtx = (e, p, isFolder = false) => {
    e.preventDefault();
    onFileCtx?.(e, p, isFolder);
  };

  const renderDir = (node, depth) => {
    const isOpen = expanded.has(node.path);
    return (
      <div key={node.path}>
        <div
          className="tree-row tree-folder"
          style={{ paddingLeft: 6 + depth * 12 }}
          onClick={() => toggleDir(node.path)}
          onContextMenu={(e) => fileCtx(e, node.path, true)}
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

  const renderFile = (p, depth) => {
    if (renaming === p) {
      return (
        <div key={p} className={`tree-row ${p === active ? 'active' : ''}`} style={{ paddingLeft: 10 + depth * 12 }} onClick={(e) => e.stopPropagation()}>
          <FileChip path={p} size={16} />
          <input
            autoFocus
            className="newfile-input"
            style={{ flex: 1, minWidth: 0, margin: 0, width: 'auto' }}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); submitRename(); }
              if (e.key === 'Escape') { e.preventDefault(); renameGuardRef.current = true; setRenaming(null); }
            }}
            onBlur={submitRename}
            spellCheck={false}
          />
        </div>
      );
    }
    return (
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
  };

  return (
    <div className="view">
      <div className="view-head">
        <span>Explorer</span>
        <div className="view-actions">
          <button className="icon-btn sm" title="New File…" aria-label="New File" onClick={() => { createGuardRef.current = false; setCreateError(''); setDraft(''); setCreating({ prefix: '' }); }}><IconNewFile width={14} height={14} /></button>
          <button className="icon-btn sm" title="New Folder…" aria-label="New Folder" onClick={() => { createGuardRef.current = false; setCreateError(''); setDraft(''); setCreating({ prefix: '', folder: true }); }}><IconNewFolder width={14} height={14} /></button>
          {onImportFiles ? (
            <>
              <button className="icon-btn sm" title="Import files from your computer" aria-label="Import files" onClick={() => fileInputRef.current?.click()}><IconSave width={13} height={13} /></button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  onImportFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </>
          ) : null}
          <button className="icon-btn sm" title="Refresh" aria-label="Refresh" onClick={() => { setCreating(null); setRenaming(null); setDraft(''); setCreateError(''); }}><IconRefresh width={14} height={14} /></button>
          <button className="icon-btn sm" title="Collapse All" aria-label="Collapse All" onClick={() => setExpanded(new Set())}><IconCollapseAll width={14} height={14} /></button>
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
          <div
            className={`tree ${dragOver ? 'drag-over' : ''}`}
            style={dragOver ? { outline: '1px dashed var(--accent)', outlineOffset: -2 } : undefined}
            onDragOver={(e) => { if (onImportFiles && e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false); }}
            onDrop={(e) => {
              if (!onImportFiles || !e.dataTransfer?.files?.length) return;
              e.preventDefault();
              setDragOver(false);
              onImportFiles(e.dataTransfer.files);
            }}
          >
            {creating ? (
              <>
                <input
                  autoFocus
                  className="newfile-input"
                  placeholder={creating.folder ? 'folder name' : (creating.prefix ? `${creating.prefix}/file.js` : 'file name e.g. utils.js')}
                  value={draft}
                  onChange={(e) => { setDraft(e.target.value); if (createError) setCreateError(''); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); submitNew(false); }
                    if (e.key === 'Escape') { e.preventDefault(); createGuardRef.current = true; setCreating(null); setDraft(''); setCreateError(''); }
                  }}
                  onBlur={() => submitNew(true)}
                  spellCheck={false}
                />
                {createError ? <div style={{ color: 'var(--err)', fontSize: 11, padding: '2px 8px 4px' }}>{createError}</div> : null}
              </>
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
    </div>
  );
}
