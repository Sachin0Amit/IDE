// Codicon-inspired stroke icon set for the CloudStudio workbench.
const base = {
  width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
};

function icon(paths, extra = {}) {
  return function Icon(p) {
    return (
      <svg {...base} {...extra} {...p}>{paths}</svg>
    );
  };
}

// ---------- activity bar / workbench ----------
export const IconFiles = icon(<><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h4" /></>);
export const IconLayers = icon(<><path d="M12 2 2 7l10 5 10-5-10-5z" /><path d="m2 12 10 5 10-5" /><path d="m2 17 10 5 10-5" /></>);
export const IconSearch = icon(<><circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5 21 21" /></>);
export const IconGitBranch = icon(<><circle cx="6" cy="6" r="2.6" /><circle cx="6" cy="18" r="2.6" /><circle cx="18" cy="9" r="2.6" /><path d="M6 8.6v6.8M18 11.6a6 6 0 0 1-6 6H8.6" /><path d="M18 6.4V4" /></>);
export const IconDebug = icon(<><circle cx="12" cy="13" r="5" /><path d="M12 8V5M8.5 6.5 10 8M15.5 6.5 14 8" /><path d="M7 13H4M20 13h-3M8.4 17 6 19M15.6 17 18 19" /><path d="M10 12.2v1.6M14 12.2v1.6" /></>);
export const IconExtensions = icon(<><rect x="3.5" y="3.5" width="7.5" height="7.5" rx="1" /><rect x="13" y="3.5" width="7.5" height="7.5" rx="1" /><rect x="3.5" y="13" width="7.5" height="7.5" rx="1" /><path d="M16.75 13v7.5M13.75 17.5 16.75 20.5l3-3" /></>);
export const IconHistory = icon(<><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" /></>);
export const IconAccount = icon(<><circle cx="12" cy="8.5" r="4" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" /></>);
export const IconMicOff = icon(<><path d="M9 6a3 3 0 0 1 6 0v5M12 15.5a3.5 3.5 0 0 1-3.2-2.1" /><path d="M5.5 11.5a6.5 6.5 0 0 0 9.9 5.6M18.5 11.5c0 .9-.2 1.8-.5 2.6" /><path d="M12 18.5V21M9 21h6M4 4l16 16" /></>);
export const IconMic = icon(<><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" /><path d="M12 18v3" /><path d="M9 21h6" /></>);
export const IconUsers = icon(<><circle cx="9" cy="8" r="3.4" /><path d="M2.8 19.2a6.2 6.2 0 0 1 12.4 0" /><path d="M16.2 5.2a3.2 3.2 0 0 1 0 6.1" /><path d="M17.6 13.6a5.6 5.6 0 0 1 3.6 5.2" /></>);
export const IconGear = icon(<><circle cx="12" cy="12" r="3" /><path d="M12 2.8 13 5a7.2 7.2 0 0 1 2.2 1l2.5-.6 1.4 2.4-1.7 1.9a7.3 7.3 0 0 1 0 2.4l1.7 1.9-1.4 2.4-2.5-.6a7.2 7.2 0 0 1-2.2 1l-1 2.2h-2l-1-2.2a7.2 7.2 0 0 1-2.2-1l-2.5.6-1.4-2.4 1.7-1.9a7.3 7.3 0 0 1 0-2.4L3.4 7.8l1.4-2.4 2.5.6A7.2 7.2 0 0 1 9.5 5l1-2.2z" /></>);

// ---------- generic actions ----------
export const IconClose = icon(<path d="M6 6l12 12M18 6 6 18" />);
export const IconPlus = icon(<path d="M12 5v14M5 12h14" />);
export const IconNewFile = icon(<><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" /><path d="M14 3v5h5" /><path d="M12 11v6M9 14h6" /></>);
export const IconNewFolder = icon(<><path d="M3 6a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="M12 10.5v5M9.5 13h5" /></>);
export const IconRefresh = icon(<><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4h-4" /></>);
export const IconCollapseAll = icon(<><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M8 10h8M8 14h5" /></>);
export const IconChevronRight = icon(<path d="M9 6l6 6-6 6" />);
export const IconChevronDown = icon(<path d="M6 9l6 6 6-6" />);
export const IconChevronUp = icon(<path d="M6 15l6-6 6 6" />);
export const IconChevronLeft = icon(<path d="M15 6l-6 6 6 6" />);
export const IconKebab = icon(<><circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" /></>);

// ---------- layout ----------
export const IconSidebar = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>);
export const IconSidebarRight = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>);
export const IconPanel = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 15h18" /></>);
export const IconSplit = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></>);
export const IconZen = icon(<><path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4" /></>);
export const IconLayout = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M3 14h6" /></>);

// ---------- run / debug ----------
export const IconPlay = icon(<path d="M7 5v14l12-7z" fill="currentColor" stroke="none" />);
export const IconPlayCircle = icon(<><circle cx="12" cy="12" r="9" /><path d="M10 8.5v7l6-3.5z" fill="currentColor" stroke="none" /></>);
export const IconStop = icon(<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none" />);
export const IconRestart = icon(<><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4h-4" /><path d="M10 9.5v5M13 9.5v5" /></>);
export const IconStepOver = icon(<><path d="M4 15a8 8 0 1 0 3-6.2" /><path d="M4 12h5M9 12V7" /><path d="M9 9.5h6a2 2 0 0 1 2 2V14" /></>);

// ---------- panels ----------
export const IconTerminal = icon(<><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" /><path d="m7 9 3 3-3 3M12 15h5" /></>);
export const IconOutput = icon(<><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" /><path d="M7 9h6M7 12.5h9M7 16h4" /></>);
export const IconErrorCircle = icon(<><circle cx="12" cy="12" r="9" /><path d="M9 9l6 6M15 9l-6 6" /></>);
export const IconWarn = icon(<><path d="M12 3 2 20h20z" /><path d="M12 9v5M12 17.2v.3" /></>);
export const IconInfo = icon(<><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.3" /></>);
export const IconBraces = icon(<path d="M8 4c-2 0-2 4-4 4 2 0 2 4 0 4 2 0 2 4 4 4M16 4c2 0 2 4 4 4-2 0-2 4 0 4-2 0-2 4-4 4" />);

// ---------- agent / AI ----------
export const IconSparkle = icon(<><path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7z" /><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z" /></>);
export const IconSend = icon(<><path d="M3 11.5 21 3l-8.5 18-2.5-7z" /><path d="M10 14 21 3" /></>);
export const IconLightbulb = icon(<><path d="M9 18h6M10 21h4" /><path d="M12 3a6 6 0 0 1 3.5 10.9c-.6.5-.9 1.1-.9 1.8v.3h-5.2v-.3c0-.7-.3-1.3-.9-1.8A6 6 0 0 1 12 3z" /></>);

// ---------- files ----------
export const IconTrash = icon(<><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /><path d="M6.5 7l.8 13a1 1 0 0 0 1 .9h7.4a1 1 0 0 0 1-.9l.8-13" /><path d="M10 11v6M14 11v6" /></>);
export const IconPencil = icon(<><path d="M4 20h4l11-11a2.1 2.1 0 0 0-3-3L5 17z" /><path d="M13.5 6.5l3 3" /></>);
export const IconSave = icon(<><path d="M5 3h11l3 3v15H5z" /><path d="M8 3v5h7V3M8 21v-7h8v7" /></>);
export const IconDownload = icon(<><path d="M12 3v11M8 10.5l4 4 4-4" /><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" /></>);
export const IconLink = icon(<><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5" /><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.5-1.5" /></>);
export const IconCopy = icon(<><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>);
export const IconCheck = icon(<path d="M4 12.5l5 5L20 6.5" />);
export const IconUndo = icon(<><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></>);
export const IconBell = icon(<><path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 6H4s2-1 2-6" /><path d="M10 19a2 2 0 0 0 4 0" /></>);
export const IconCloud = icon(<><path d="M7 18a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18 8.3 4.2 4.2 0 0 1 17.5 18z" /></>);
export const IconSync = icon(<><path d="M4 12a8 8 0 0 1 13.7-5.7" /><path d="M20 12a8 8 0 0 1-13.7 5.7" /><path d="M18 3.5V7h-3.5M6 20.5V17h3.5" /></>);
export const IconFile = icon(<><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" /><path d="M14 3v5h5" /></>);
export const IconFolder = icon(<path d="M3 6a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />);
export const IconFolderOpen = icon(<><path d="M3 6a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1V10" /><path d="M3.5 10h17.2a1 1 0 0 1 1 1.2l-1.2 6.9a1.5 1.5 0 0 1-1.5 1.2H4.6a1.5 1.5 0 0 1-1.5-1.2L1.9 11a1 1 0 0 1 1-1z" /><path d="M3 8.5V6" /></>);

// ---------- search options ----------
export const IconCaseSensitive = icon(<><path d="M9 11.5 5.5 20M4 20h4" transform="translate(0 -4)" /><path d="M13 16.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0" /><path d="M15.2 14.6c1.8-2.5 4.8-2.9 4.8-1.1 0 1.5-2 .9-4.8 1.1z" /><path d="M13 16.5h7" /></>);
export const IconWholeWord = icon(<><path d="M4 12h4M6 10v4" /><path d="M11 12h4M13 10v4" /><rect x="2.5" y="7" width="14" height="10" rx="1.5" /></>);
export const IconRegex = icon(<><circle cx="7" cy="14" r="1.6" fill="currentColor" stroke="none" /><path d="M13 5.5v7M10 8.2 13 5.5l3 2.7" /><path d="M17 14.5h4M19 12.5v4" /></>);

// ---------- symbols (outline) ----------
export const IconSymbolMethod = icon(<><rect x="3.5" y="8" width="7" height="8" rx="1.5" /><rect x="13.5" y="8" width="7" height="8" rx="1.5" /><path d="M10.5 12h3" /></>);
export const IconSymbolVariable = icon(<><ellipse cx="12" cy="12" rx="8.5" ry="5" /><path d="M12 7v10" /></>);
export const IconSymbolClass = icon(<><circle cx="12" cy="12" r="8.5" /><path d="M8 12a4 4 0 0 1 8 0 4 4 0 0 1-8 0z" /></>);
export const IconSymbolConstant = icon(<><path d="M12 4v16M7 7l10 10M17 7 7 17" /><circle cx="12" cy="12" r="8.5" /></>);

// ---------- misc ----------
export const IconRocket = icon(<><path d="M12 15c-1.5-1.5-2-3.5-1.5-5.5C11 7.5 13 5.5 16 4c-.5 3-1 5-2.5 6.5 1.5-1.5 3.5-2 6.5-2.5-1.5 3-3.5 5-6 5.5" /><path d="M9.5 13.5 5 15l1-3.5" /><path d="M8 16c-1 1-1.5 3-1.5 5 2 0 4-.5 5-1.5" /><circle cx="15.5" cy="8.5" r="1" /></>);
export const IconBook = icon(<><path d="M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2z" /><path d="M8 3v18" /></>);
export const IconStar = icon(<path d="M12 3.5 14.6 9l5.9.6-4.4 4 1.2 5.9L12 16.5l-5.3 3 1.2-5.9-4.4-4L9.4 9z" />);
export const IconKey = icon(<><circle cx="8" cy="14" r="4.5" /><path d="M11 11 20 2M16 6l3 3M13 9l2 2" /></>);
export const IconWindow = icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 8h18" /><circle cx="6" cy="6" r=".6" fill="currentColor" stroke="none" /><circle cx="8.4" cy="6" r=".6" fill="currentColor" stroke="none" /></>);

// File-type monogram chips (explorer + tabs), VS Code file-icon flavor.
const FILE_STYLES = {
  js: { label: 'JS', c: '#f0db4f' }, mjs: { label: 'JS', c: '#f0db4f' }, cjs: { label: 'JS', c: '#f0db4f' },
  ts: { label: 'TS', c: '#4f9cff' }, tsx: { label: 'TSX', c: '#4f9cff' }, jsx: { label: 'JSX', c: '#61dafb' },
  py: { label: 'PY', c: '#43c17a' }, html: { label: '<>', c: '#ff7847' }, htm: { label: '<>', c: '#ff7847' },
  css: { label: 'CSS', c: '#9a7bff' }, scss: { label: 'SC', c: '#ff6b9d' }, json: { label: '{ }', c: '#f5c524' },
  md: { label: 'MD', c: '#8ba0ff' }, txt: { label: 'TXT', c: '#9aa5bd' }, sh: { label: 'SH', c: '#8fa3b8' },
  yml: { label: 'YML', c: '#ff6b9d' }, yaml: { label: 'YML', c: '#ff6b9d' }, env: { label: 'ENV', c: '#f5c524' },
  svg: { label: 'SVG', c: '#ffb13b' }, xml: { label: 'XML', c: '#8ba0ff' },
  rs: { label: 'RS', c: '#dea584' }, c: { label: 'C', c: '#7c9cff' }, cpp: { label: 'C+', c: '#7c9cff' }, cc: { label: 'C+', c: '#7c9cff' }, cxx: { label: 'C+', c: '#7c9cff' }, pl: { label: 'PL', c: '#61dafb' },
};

export function FileChip({ path, size = 22 }) {
  const ext = String(path).split('.').pop().toLowerCase();
  const s = FILE_STYLES[ext] || { label: '·', c: '#9aa5bd' };
  return (
    <span className="fchip" style={{ color: s.c, borderColor: `${s.c}44`, background: `${s.c}14`, width: size, height: size, fontSize: size > 20 ? 8 : 7 }}>
      {s.label}
    </span>
  );
}
