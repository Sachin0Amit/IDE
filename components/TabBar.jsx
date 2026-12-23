'use client';

import { useRef, useState } from 'react';
import { FileChip, IconClose, IconSplit, IconPlay, IconGear, IconRocket, IconRefresh } from './Icons.jsx';
import PeerAvatar from './PeerAvatar';

function SpecialChip({ path, size = 16 }) {
  const style = {
    width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: 3, flex: 'none', background: 'var(--accent-soft)', color: 'var(--accent)',
  };
  if (path === '~settings') return <span style={style} className="fchip"><IconGear width={11} height={11} /></span>;
  return <span style={style} className="fchip"><IconRocket width={11} height={11} /></span>;
}

// Editor group tab strip: drag-to-reorder, middle-click close, dirty dot,
// context menu, split / run / preview actions.
export default function TabBar({
  tabs, active, dirtySet, onActivate, onClose, onMove, onSplit, onRun, onPreview, onTabCtx, isHtml,
  filePeers = {},
}) {
  const [dragIdx, setDragIdx] = useState(-1);
  const [dropIdx, setDropIdx] = useState(-1);
  const pressTimer = useRef(null);

  const close = (p) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClose(p);
  };

  return (
    <div className="tabbar">
      <div className="tabs-scroll">
        {tabs.map((p, i) => {
          const special = p.startsWith('~');
          return (
            <div
              key={p}
              className={`tab ${p === active ? 'active' : ''} ${dragIdx === i ? 'dragging' : ''} ${dropIdx === i && dragIdx !== i ? 'drop-target' : ''}`}
              draggable
              onDragStart={(e) => { setDragIdx(i); e.dataTransfer.effectAllowed = 'move'; }}
              onDragEnd={() => { setDragIdx(-1); setDropIdx(-1); }}
              onDragOver={(e) => { e.preventDefault(); setDropIdx(i); }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragIdx !== -1 && dragIdx !== i) onMove(dragIdx, i);
                setDragIdx(-1);
                setDropIdx(-1);
              }}
              onClick={() => onActivate(p)}
              onAuxClick={close(p)}
              onContextMenu={(e) => onTabCtx?.(e, p)}
              title={p}
            >
              {special ? <SpecialChip path={p} /> : <FileChip path={p} size={16} />}
              <span className="tab-name">{p === '~settings' ? 'Settings' : p === '~welcome' ? 'Welcome' : p.split('/').pop()}</span>
              {dirtySet?.has(p) ? <span className="tab-dirty" /> : null}
              {filePeers?.[p]?.length ? (
                <span className="tab-peers" title={filePeers[p].map((pe) => pe.name).join(', ')}>
                  <PeerAvatar
                    name={filePeers[p][0].name}
                    color={filePeers[p][0].color}
                    ai={filePeers[p][0].ai}
                    size="sm"
                  />
                  {filePeers[p].length > 1 ? <span className="tab-peer-more">+{filePeers[p].length - 1}</span> : null}
                </span>
              ) : null}
              <button className="tab-close" title="Close (Ctrl+W)" onClick={close(p)}>
                <IconClose width={11} height={11} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="tab-actions">
        {isHtml ? (
          <button className="icon-btn" title="Preview in browser" onClick={onPreview}><IconRefresh width={14} height={14} /></button>
        ) : null}
        <button className="icon-btn" title="Run active file (F5)" onClick={onRun} disabled={!active || active.startsWith('~')}>
          <IconPlay width={14} height={14} />
        </button>
        <button className="icon-btn" title="Split editor (Ctrl+\\)" onClick={onSplit}><IconSplit width={14} height={14} /></button>
      </div>
    </div>
  );
}
