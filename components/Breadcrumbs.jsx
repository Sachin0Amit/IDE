'use client';

import { FileChip, IconChevronRight, IconSymbolMethod, IconSymbolClass, IconSymbolVariable } from './Icons.jsx';

const SYM_ICON = {
  function: <IconSymbolMethod width={13} height={13} />,
  method: <IconSymbolMethod width={13} height={13} />,
  class: <IconSymbolClass width={13} height={13} />,
  variable: <IconSymbolVariable width={13} height={13} />,
};

// Breadcrumbs: room › path segments › enclosing symbols. Click to navigate.
export default function Breadcrumbs({ roomName, path, symbols, cursorLine, onJump, onPickFile, files, presence }) {
  if (!path || path.startsWith('~')) return <div className="breadcrumbs" />;
  const segs = path.split('/');
  const inScope = symbols.filter((s) => s.line <= cursorLine);
  const current = inScope[inScope.length - 1];
  const parents = inScope.slice(0, -1).slice(-2);

  return (
    <div className="breadcrumbs">
      <span className="crumb dim" onClick={() => onPickFile?.(path, files)}>◆ {roomName}</span>
      {segs.map((seg, i) => (
        <span key={i} style={{ display: 'contents' }}>
          <span className="crumb-sep"><IconChevronRight width={11} height={11} /></span>
          <span className={`crumb ${i === segs.length - 1 ? '' : 'dim'}`} onClick={() => i === segs.length - 1 && onPickFile?.(path, files)}>
            {i === segs.length - 1 ? <FileChip path={path} size={14} /> : null}
            {seg}
          </span>
        </span>
      ))}
      {parents.map((s) => (
        <span key={`p-${s.name}-${s.line}`} style={{ display: 'contents' }}>
          <span className="crumb-sep"><IconChevronRight width={11} height={11} /></span>
          <span className="crumb dim" onClick={() => onJump(path, s.line)} title={`line ${s.line}`}>
            {SYM_ICON[s.kind] || SYM_ICON.variable} {s.name}
          </span>
        </span>
      ))}
      {current ? (
        <>
          <span className="crumb-sep"><IconChevronRight width={11} height={11} /></span>
          <span className="crumb" onClick={() => onJump(path, current.line)} title={`line ${current.line}`}>
            {SYM_ICON[current.kind] || SYM_ICON.variable} {current.name}
          </span>
        </>
      ) : null}
      {presence}
    </div>
  );
}
