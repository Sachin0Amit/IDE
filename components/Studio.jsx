'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRoom } from '../lib/useRoom';
import { useLiveEdits, usePeerCursors, peersByFile } from '../lib/collab';
import { undo, redo } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import Editor from './Editor';
import ExplorerView from './ExplorerView';
import SearchView from './SearchView';
import ScmView from './ScmView';
import RunView from './RunView';
import ExtensionsView from './ExtensionsView';
import TimelineView from './TimelineView';
import ChatPanel from './ChatPanel';
import OutputPanel from './OutputPanel';
import Terminal from './Terminal';
import DiffPanel, { diffLines } from './DiffPanel';
import ReplayPanel from './ReplayPanel';
import LivePanel from './LivePanel';
import { PresenceBar, EditingChip } from './Presence';
import AIHub from './AIHub';
import Approval from './Approval';
import AgentLanes from './AgentLanes';
import LoginDialog from './LoginDialog';
import VoicePanel, { VoiceJoinButton } from './VoicePanel';
import CommandPalette from './CommandPalette';
import StatusBar from './StatusBar';
import TitleBar from './TitleBar';
import ActivityBar from './ActivityBar';
import TabBar from './TabBar';
import Breadcrumbs from './Breadcrumbs';
import SettingsEditor from './SettingsEditor';
import WelcomeTab from './WelcomeTab';
import Notifications, { useNotifications } from './Notifications';
import ContextMenu, { useContextMenu } from './ContextMenu';
import { ProblemsPanel, AgentReview } from './Panels.jsx';
import {
  IconFiles, IconDebug, IconHistory,
  IconTerminal, IconOutput, IconBraces, IconSparkle, IconErrorCircle, IconSplit,
} from './Icons.jsx';

const NAMES = ['Ada', 'Linus', 'Grace', 'Alan', 'Margaret', 'Edsger', 'Barbara', 'Donald'];
const COLORS = ['#5b9dff', '#2dd4a7', '#ff6b9d', '#8b7bff', '#f5a524', '#38bdf8', '#34d399'];

const DEFAULT_SETTINGS = {
  theme: 'dark-plus',
  fontSize: 13,
  tabSize: 2,
  wordWrap: false,
  minimap: true,
  lineNumbers: true,
  autoSave: true,
  autoReply: true,
  agentMode: 'agent',
  maxAgents: 4,
  approvalPolicy: 'ask',
  actionSpeed: 'balanced',
  autoFollow: true,
  cursorLabels: false,
  reduceMotion: false,
  highContrast: false,
  uiScale: 'normal',
  focusRing: false,
};

function getUser() {
  if (typeof window === 'undefined') return { name: 'Ada', color: COLORS[0] };
  let name = sessionStorage.getItem('cs-name');
  if (!name) {
    name = NAMES[Math.floor(Math.random() * NAMES.length)];
    sessionStorage.setItem('cs-name', name);
  }
  const color = COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
  return { name, color };
}

function getRoomName() {
  if (typeof window === 'undefined') return 'studio';
  const p = new URLSearchParams(location.search).get('room');
  return p ? p.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : 'studio';
}

function loadSettings() {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  try {
    const raw = localStorage.getItem('cloudstudio.settings');
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch { return DEFAULT_SETTINGS; }
}

export default function Studio() {
  // The workbench depends on browser state (session user, localStorage
  // settings, viewport width, ?room param). Render a shell during SSR and
  // hydrate after mount to avoid text mismatches.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const [guest] = useState(() => (typeof window === 'undefined' ? { name: 'Ada', color: COLORS[0] } : getUser()));
  const [account, setAccount] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const user = account ? { name: account.username, color: account.color } : guest;
  const [roomName] = useState(() => getRoomName());
  const room = useRoom(roomName, user.name, user.color);
  const notif = useNotifications();

  // Session check on load — a signed-in user keeps their identity and colour
  // across rooms and reloads; everyone else stays a guest.
  useEffect(() => {
    fetch('/api/auth/me')
      .then((r) => r.json())
      .then((d) => { if (d.user) setAccount(d.user); setAuthChecked(true); })
      .catch(() => setAuthChecked(true));
  }, []);

  // ---------- settings ----------
  const [settings, setSettings] = useState(loadSettings);
  useEffect(() => {
    try { localStorage.setItem('cloudstudio.settings', JSON.stringify(settings)); } catch { /* ignore */ }
    const root = document.documentElement;
    root.dataset.theme = settings.theme;
    root.dataset.motion = settings.reduceMotion ? 'reduced' : 'full';
    root.dataset.contrast = settings.highContrast ? 'high' : 'normal';
    root.dataset.scale = settings.uiScale || 'normal';
    root.dataset.focus = settings.focusRing ? 'visible' : 'default';
    root.dataset.cursors = settings.cursorLabels ? 'always' : 'hover';
    // keep the server in sync with the room's agent policy
    fetch('/api/ai/policy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: settings.approvalPolicy }),
    }).catch(() => { /* ignore */ });
  }, [settings.theme, settings.reduceMotion, settings.highContrast, settings.uiScale, settings.focusRing, settings.cursorLabels, settings.approvalPolicy]);
  const setSetting = useCallback((key, value) => {
    setSettings((s) => ({ ...s, [key]: value }));
  }, []);

  // ---------- layout ----------
  const [activityView, setActivityView] = useState('explorer');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [panelOpen, setPanelOpen] = useState(true);
  const [panelTab, setPanelTab] = useState('live');
  const [agentOpen, setAgentOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth > 1100));
  const [zen, setZen] = useState(false);
  const [sidebarW, setSidebarW] = useState(() => Math.min(Math.max(typeof window !== 'undefined' ? window.innerWidth * 0.18 : 260, 200), 320));
  const [panelH, setPanelH] = useState(280);
  const [panelMax, setPanelMax] = useState(false);
  const [palette, setPalette] = useState(null);
  const [notifCenterOpen, setNotifCenterOpen] = useState(false);
  const ctx = useContextMenu();

  // ---------- editor groups ----------
  const [groups, setGroups] = useState([{ tabs: [], active: '' }]);
  const [activeGroup, setActiveGroup] = useState(0);
  const activeGroupRef = useRef(0);
  activeGroupRef.current = activeGroup;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  // ---------- editor state ----------
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [selection, setSelection] = useState(null);
  const [symbols, setSymbols] = useState([]);
  const symbolsRef = useRef([]);
  symbolsRef.current = symbols;
  const [currentContent, setCurrentContent] = useState({});
  const currentRef = useRef({});
  currentRef.current = currentContent;

  // ---------- features ----------
  const [searchQuery, setSearchQuery] = useState('');
  const [problems, setProblems] = useState([]);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState(null);
  const [selectedDiffId, setSelectedDiffId] = useState('');
  const [createSignal, setCreateSignal] = useState(0);
  const [renameRequest, setRenameRequest] = useState(null);
  const [baselineVersion, setBaselineVersion] = useState(0);

  const baselineRef = useRef({});
  const baselineInitRef = useRef(false);
  const preTurnRef = useRef(null);
  const viewsRef = useRef(new Map());

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activePath = groups[activeGroup]?.active || '';
  const activePathRef = useRef('');
  activePathRef.current = activePath;

  // ---------- live collaboration ----------
  const live = useLiveEdits({
    doc: room.doc.current,
    files: room.files,
    peers: room.peers,
  });
  const activeFilePath = activePath && !activePath.startsWith('~') ? activePath : '';
  const peerCursors = usePeerCursors(room.awareness.current, room.doc.current, activeFilePath);
  const filePeers = useMemo(
    () => peersByFile(room.peers, room.awareness.current?.clientID),
    [room.peers, room.awareness.current]
  );
  const [followingId, setFollowingId] = useState(null);
  const [terminalFeed, setTerminalFeed] = useState([]);
  const agentBusy = room.aiAgents.some((a) => a.state === 'working');

  const activeLang = useMemo(() => {
    if (!activePath || activePath.startsWith('~')) return '';
    const ext = activePath.split('.').pop().toLowerCase();
    return { js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript', jsx: 'JavaScript React', py: 'Python', html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', json: 'JSON', md: 'Markdown', yml: 'YAML', yaml: 'YAML' }[ext] || (ext ? ext.toUpperCase() : '');
  }, [activePath]);

  // ---------- content tracking ----------
  useEffect(() => {
    const doc = room.doc.current;
    if (!doc) return undefined;
    const update = () => {
      const out = {};
      for (const p of room.files) out[p] = doc.getText(`file:${p}`).toString();
      setCurrentContent(out);
    };
    update();
    const filesMap = doc.getMap('files');
    const ytexts = new Map();
    const attach = () => {
      for (const p of room.files) {
        if (!ytexts.has(p)) {
          const t = doc.getText(`file:${p}`);
          ytexts.set(p, t);
          t.observe(update);
        }
      }
    };
    const onFilesChanged = () => { attach(); update(); };
    filesMap.observe(onFilesChanged);
    attach();
    return () => {
      filesMap.unobserve(onFilesChanged);
      for (const t of ytexts.values()) t.unobserve(update);
    };
  }, [room.doc, room.files]);

  // baseline = last checkpoint (or first-seen contents when no checkpoint yet)
  useEffect(() => {
    if (baselineInitRef.current || room.files.length === 0 || Object.keys(currentContent).length === 0) return;
    const cps = room.checkpoints;
    if (cps && cps.length) {
      baselineRef.current = { ...(cps[cps.length - 1].files || {}) };
    } else {
      baselineRef.current = { ...currentContent };
    }
    baselineInitRef.current = true;
    setBaselineVersion((v) => v + 1);
  }, [room.files, room.checkpoints, currentContent]);

  const dirtySet = useMemo(
    () => new Set(room.files.filter((p) => (baselineRef.current[p] ?? null) !== (currentContent[p] ?? null))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room.files, currentContent, baselineVersion]
  );
  const dirtyCount = dirtySet.size;

  // ---------- tabs ----------
  const openFile = useCallback((p, groupIdx) => {
    if (!p) return;
    const g = groupIdx ?? activeGroupRef.current;
    setGroups((gs) => {
      const next = gs.map((grp) => ({ ...grp, tabs: [...grp.tabs], active: grp.active }));
      while (next.length <= g) next.push({ tabs: [], active: '' });
      const grp = next[g];
      if (!grp.tabs.includes(p)) grp.tabs.push(p);
      grp.active = p;
      return next;
    });
    if (g !== activeGroupRef.current) setActiveGroup(g);
    if (!p.startsWith('~')) room.setFilePresence(p);
  }, [room]);

  const closeTab = useCallback((p, groupIdx) => {
    const g = groupIdx ?? activeGroupRef.current;
    let next = groupsRef.current.map((grp) => {
      const tabs = grp.tabs.filter((t) => t !== p);
      let active = grp.active;
      if (active === p) {
        const idx = grp.tabs.indexOf(p);
        active = tabs[Math.min(idx, tabs.length - 1)] || '';
      }
      return { ...grp, tabs, active };
    });
    if (g > 0 && next[g] && next[g].tabs.length === 0) next = next.filter((_, i) => i !== g);
    setGroups(next);
    if (activeGroupRef.current >= next.length) setActiveGroup(next.length - 1);
  }, []);

  const moveTab = useCallback((from, to, groupIdx) => {
    const g = groupIdx ?? activeGroupRef.current;
    setGroups((gs) => gs.map((grp, i) => {
      if (i !== g) return grp;
      const tabs = [...grp.tabs];
      const [moved] = tabs.splice(from, 1);
      tabs.splice(to, 0, moved);
      return { ...grp, tabs };
    }));
  }, []);

  const splitEditor = useCallback(() => {
    setGroups((gs) => {
      if (gs.length >= 2) {
        const next = gs.map((g) => ({ ...g }));
        if (!next[1].tabs.includes(activePathRef.current) && activePathRef.current) {
          next[1].tabs.push(activePathRef.current);
        }
        next[1].active = activePathRef.current || next[1].active;
        return next;
      }
      return [...gs, { tabs: activePathRef.current ? [activePathRef.current] : [], active: activePathRef.current }];
    });
    setActiveGroup(1);
  }, []);

  const activateGroup = useCallback((g, p) => {
    setActiveGroup(g);
    if (p) openFile(p, g);
  }, [openFile]);

  const activeViewFor = useCallback((g, p) => viewsRef.current.get(`${g}:${p}`) || viewsRef.current.get(`0:${p}`) || viewsRef.current.get(p), []);

  // auto-open the first file
  useEffect(() => {
    if (room.files.length === 0) return;
    const g0 = groupsRef.current[0];
    if (g0 && g0.tabs.length === 0) openFile(room.files[0], 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.files]);

  // ---------- agent review (Antigravity artifacts) ----------
  useEffect(() => {
    if (agentBusy || !preTurnRef.current) return undefined;
    const t = setTimeout(() => {
      const before = preTurnRef.current;
      if (!before) return;
      preTurnRef.current = null;
      const changed = room.files.filter((p) => (before[p] ?? '') !== (currentRef.current[p] ?? ''));
      const stats = {};
      for (const p of changed) {
        const lines = diffLines(before[p] ?? '', currentRef.current[p] ?? '');
        stats[p] = {
          added: lines.filter((l) => l.kind === 'add').length,
          removed: lines.filter((l) => l.kind === 'del').length,
        };
      }
      setReview({ files: changed, stats, before });
      if (changed.length) {
        setPanelOpen(true);
        setPanelTab('review');
      }
    }, 1500);
    return () => clearTimeout(t);
  }, [agentBusy, room.files]);

  const prevBusyRef = useRef(false);
  useEffect(() => {
    if (prevBusyRef.current && !agentBusy) {
      notif.notify('Agent finished — its edits await review in the panel.', { severity: 'ai' });
    }
    prevBusyRef.current = agentBusy;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentBusy]);

  const revertFile = useCallback((p) => {
    const doc = room.doc.current;
    if (!doc || !review) return;
    const old = review.before[p];
    if (old === undefined) {
      room.deleteFile(p);
      closeTab(p);
    } else {
      room.writeFile(p, old);
    }
    setReview((r) => (r ? { ...r, files: r.files.filter((f) => f !== p) } : null));
  }, [review, room, closeTab]);

  // ---------- run / check / save ----------
  const checkProblems = useCallback(async (p) => {
    if (!p || p.startsWith('~')) return;
    setChecking(true);
    try {
      const res = await fetch('/api/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, path: p }),
      });
      const data = await res.json();
      setProblems(data.problems || []);
    } catch { /* ignore */ }
    setChecking(false);
  }, [roomName]);

  const checkAll = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch('/api/check-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName }),
      });
      const data = await res.json();
      setProblems(data.problems || []);
      if ((data.problems || []).length) {
        setPanelOpen(true);
        setPanelTab('problems');
      } else {
        notif.notify(`No problems found in ${data.checked} files.`);
      }
    } catch { /* ignore */ }
    setChecking(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomName]);

  const run = useCallback(async (p) => {
    const path = p || activePathRef.current;
    if (!path || path.startsWith('~')) return;
    setPanelOpen(true);
    setPanelTab('output');
    const r = await room.runFile(path);
    const ok = r && r.ok;
    notif.notify(ok ? `Ran ${path} (${r.durationMs}ms)` : `Run failed: ${path}`, {
      severity: ok ? 'info' : 'error',
      actions: [{ label: 'Show Output', onClick: () => { setPanelOpen(true); setPanelTab('output'); } }],
    });
    if (path === activePathRef.current) checkProblems(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, checkProblems]);

  const saveCheckpointNow = useCallback(async (label, silent = false) => {
    const name = label || `checkpoint ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    await room.saveCheckpoint(name);
    baselineRef.current = { ...currentRef.current };
    setBaselineVersion((v) => v + 1);
    if (!silent) notif.notify(`Checkpoint saved — “${name}”. Restore it from Source Control or Timeline.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  // auto-save
  useEffect(() => {
    if (!settings.autoSave) return undefined;
    const iv = setInterval(() => {
      if (dirtySet.size > 0) saveCheckpointNow('auto-save', true);
    }, 120_000);
    return () => clearInterval(iv);
  }, [settings.autoSave, dirtySet.size, saveCheckpointNow]);

  const copyLink = useCallback(async () => {
    const url = `${location.origin}/?room=${encodeURIComponent(roomName)}`;
    try {
      await navigator.clipboard.writeText(url);
      notif.notify('Share link copied — open it on your phone to co-edit.');
    } catch {
      notif.notify(`Share link: ${url}`);
    }
  }, [roomName, notif]);

  const downloadFile = useCallback((p) => {
    const blob = new Blob([currentRef.current[p] ?? ''], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = p.split('/').pop();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }, []);

  const runTerminalCmd = useCallback(async (cmd) => {
    try {
      const res = await fetch('/api/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, cmd }),
      });
      const data = await res.json();
      notif.notify(`${data.output || '(no output)'}`.slice(0, 300));
    } catch (e) {
      notif.notify(`terminal error: ${e.message}`, { severity: 'error' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomName]);

  // ---------- editor actions ----------
  const focusEditor = useCallback((g = activeGroupRef.current, p = activePathRef.current) => {
    const v = activeViewFor(g, p);
    v?.focus();
    return v;
  }, [activeViewFor]);

  const jumpToLine = useCallback((p, line) => {
    if (!p || p.startsWith('~')) return;
    openFile(p);
    setTimeout(() => {
      const view = activeViewFor(activeGroupRef.current, p) || viewsRef.current.get(`0:${p}`);
      if (view) {
        const l = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
        view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
        view.focus();
      }
    }, 280);
  }, [openFile, activeViewFor]);

  // Agents can drive the IDE itself: open files, focus lines, push terminal
  // output, switch panels and pin callouts — exactly like a user action.
  useEffect(() => {
    const last = room.ideActions[room.ideActions.length - 1];
    if (!last) return;
    const { tool, args = {}, color, name } = last;
    if (tool === 'open_file') {
      openFile(args.path);
      if (settingsRef.current?.autoFollow && args.line) {
        setTimeout(() => jumpToLine(args.path, args.line), 120);
      }
    } else if (tool === 'focus') {
      jumpToLine(args.path, args.line || 1);
    } else if (tool === 'open_panel') {
      setPanelOpen(true);
      setPanelTab(['live', 'terminal', 'output', 'problems', 'diff', 'replay'].includes(args.tab) ? args.tab : 'live');
    } else if (tool === 'terminal') {
      setPanelOpen(true);
      setPanelTab('terminal');
      setTerminalFeed((f) => [...f, { kind: 'cmd', text: args.cmd }, { kind: 'out', text: args.output || '(no output)' }].slice(-40));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.ideActions]);

  const onEditorReady = useCallback((p, view, g) => {
    viewsRef.current.set(`${g}:${p}`, view);
    viewsRef.current.set(p, view);
  }, []);

  // Follow a peer: open their file and put our cursor on their line.
  const followPeer = useCallback((peer) => {
    if (!peer) { setFollowingId(null); return; }
    setFollowingId(peer.clientId);
    if (peer.file) {
      openFile(peer.file);
      const target = peer.line || 1;
      setTimeout(() => {
        const view = activeViewFor(activeGroupRef.current, peer.file) || viewsRef.current.get(`0:${peer.file}`);
        if (view) {
          const l = view.state.doc.line(Math.min(Math.max(1, target), view.state.doc.lines));
          view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
          view.focus();
        }
      }, 300);
    }
  }, [openFile, activeViewFor]);

  const onEditorCursor = useCallback((info, g, p) => {
    if (g === activeGroupRef.current && p === activePathRef.current) setCursor(info);
  }, []);

  const onEditorSelection = useCallback((sel, g, p) => {
    if (g === activeGroupRef.current && p === activePathRef.current) setSelection(sel);
  }, []);

  const onEditorSymbols = useCallback((syms, p) => {
    if (p === activePathRef.current) setSymbols(syms);
  }, []);

  const formatDocument = useCallback((p) => {
    const path = p || activePathRef.current;
    if (!path || path.startsWith('~')) return;
    const src = currentRef.current[path];
    if (src == null) return;
    const indent = settings.tabSize;
    const out = [];
    let depth = 0;
    for (const rawLine of String(src).split('\n')) {
      let line = rawLine.replace(/\s+$/, '');
      const opens = (line.match(/[{[(]/g) || []).length;
      const closes = (line.match(/[}\])]/g) || []).length;
      const closesFirst = /^[\s]*[}\])]/.test(line);
      const effDepth = closesFirst ? Math.max(0, depth - closes) : depth;
      out.push(' '.repeat(effDepth * indent) + line.trim());
      depth = Math.max(0, depth + opens - closes);
    }
    room.writeFile(path, out.join('\n'));
    notif.notify(`Formatted ${path} (re-indented, ${settings.tabSize} spaces).`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, settings.tabSize, notif]);

  // ---------- chat / agent ----------
  const onSend = useCallback((text, reply) => {
    room.sendChat(text);
    if (reply) {
      if (settings.agentMode === 'agent') preTurnRef.current = { ...currentRef.current };
      const active = room.aiConfig?.active || {};
      room.spawnAgent(text, {
        provider: active.provider,
        model: active.model,
        mode: settings.agentMode,
        speed: settings.actionSpeed,
      });
    }
  }, [room, settings.agentMode]);

  // ---------- replace all (search view) ----------
  const writeFullFile = useCallback((p, content) => {
    room.writeFile(p, content);
    notif.notify(`Replaced matches in ${p}.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, notif]);

  // ---------- SCM helpers ----------
  const discardFile = useCallback((p) => {
    const base = baselineRef.current[p];
    if (base === undefined) {
      room.deleteFile(p);
      closeTab(p);
      notif.notify(`Removed untracked file ${p}.`);
    } else {
      room.writeFile(p, base);
      notif.notify(`Discarded changes in ${p}.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, closeTab]);

  const restoreCp = useCallback((cp) => {
    room.restoreCheckpoint(cp);
    baselineRef.current = { ...(cp.files || {}) };
    setBaselineVersion((v) => v + 1);
    notif.notify(`Workspace restored to “${cp.label}”.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, notif]);

  // ---------- file ops ----------
  const createFile = useCallback((p) => {
    const ok = room.createFile(p);
    if (ok) openFile(p);
    return ok;
  }, [room, openFile]);

  const deleteFile = useCallback((p) => {
    room.deleteFile(p);
    setGroups((gs) => gs.map((g) => {
      const tabs = g.tabs.filter((t) => t !== p);
      let active = g.active;
      if (active === p) active = tabs[Math.min(g.tabs.indexOf(p), tabs.length - 1)] || '';
      return { ...g, tabs, active };
    }));
    notif.notify(`Deleted ${p}.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, notif]);

  const renameFile = useCallback((from, newName) => {
    const dir = from.includes('/') ? `${from.split('/').slice(0, -1).join('/')}/` : '';
    const to = dir + newName;
    const ok = room.renameFile(from, to);
    if (ok) {
      setGroups((gs) => gs.map((g) => {
        const tabs = g.tabs.map((t) => (t === from ? to : t));
        const active = g.active === from ? to : g.active;
        return { ...g, tabs, active };
      }));
      const base = baselineRef.current[from];
      if (base !== undefined) {
        delete baselineRef.current[from];
        baselineRef.current[to] = base;
        setBaselineVersion((v) => v + 1);
      }
      notif.notify(`Renamed ${from} → ${to}.`);
    } else {
      notif.notify(`Rename failed — “${to}” already exists or is invalid.`, { severity: 'error' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, notif]);

  // ---------- context menus ----------
  const fileCtxMenu = useCallback((e, p) => {
    if (!p || p.startsWith('~')) return;
    ctx.open(e, [
      { label: 'Open', onClick: () => openFile(p) },
      { label: 'Open to the Side', icon: <IconSplit width={13} height={13} />, onClick: () => { if (groupsRef.current.length < 2) splitEditor(); openFile(p, 1); } },
      { sep: true },
      { label: 'Rename…', kbd: 'F2', onClick: () => { setActivityView('explorer'); setSidebarOpen(true); setRenameRequest({ path: p, n: Date.now() }); } },
      { label: 'Download', onClick: () => downloadFile(p) },
      { label: 'Copy Path', onClick: () => { navigator.clipboard?.writeText(p); notif.notify(`Copied ${p}`); } },
      { sep: true },
      { label: 'Delete', danger: true, kbd: 'Del', onClick: () => deleteFile(p) },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, openFile, splitEditor, downloadFile, deleteFile]);

  const tabCtxMenu = useCallback((e, p, g) => {
    const grp = groupsRef.current[g] || { tabs: [] };
    const others = grp.tabs.filter((t) => t !== p);
    ctx.open(e, [
      { label: 'Close', kbd: 'Alt+W', onClick: () => closeTab(p, g) },
      { label: 'Close Others', disabled: others.length === 0, onClick: () => setGroups((gs) => gs.map((x, i) => (i === g ? { ...x, tabs: [p], active: p } : x))) },
      { label: 'Close All', onClick: () => setGroups((gs) => gs.map((x, i) => (i === g ? { ...x, tabs: [], active: '' } : x))) },
      { sep: true },
      ...(p.startsWith('~') ? [] : [
        { label: 'Download', onClick: () => downloadFile(p) },
        { label: 'Copy Path', onClick: () => navigator.clipboard?.writeText(p) },
      ]),
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, closeTab, downloadFile]);

  const editorCtxMenu = useCallback((e) => {
    const p = activePathRef.current;
    ctx.open(e, [
      { label: 'Go to Symbol…', kbd: 'Ctrl+Shift+O', onClick: () => setPalette('symbols') },
      { label: 'Go to Line…', kbd: 'Ctrl+G', onClick: () => setPalette('lines') },
      { sep: true },
      { label: 'Find', kbd: 'Ctrl+F', onClick: () => { const v = focusEditor(); if (v) openSearchPanel(v); } },
      { label: 'Format Document', disabled: !p || p.startsWith('~'), onClick: () => formatDocument(p) },
      { sep: true },
      { label: 'Run File', kbd: 'F5', disabled: !p || p.startsWith('~'), onClick: () => run(p) },
      { label: 'Check for Problems', kbd: 'F8', disabled: !p || p.startsWith('~'), onClick: () => checkProblems(p) },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, focusEditor, formatDocument, run, checkProblems]);

  const kebabMenu = useCallback((e) => {
    ctx.open({ clientX: window.innerWidth - 240, clientY: 40 }, [
      { label: 'Command Palette…', kbd: 'Ctrl+Shift+P', onClick: () => setPalette('commands') },
      { label: 'Settings', kbd: 'Ctrl+,', onClick: () => openFile('~settings') },
      { label: 'Keyboard Shortcuts', onClick: () => openFile('~welcome') },
      { sep: true },
      { label: 'Toggle Zen Mode', kbd: 'Ctrl+K Z', onClick: () => setZen((v) => !v) },
      { label: 'Check All Files for Problems', onClick: checkAll },
      { sep: true },
      { label: 'Copy Share Link', onClick: copyLink },
      { label: 'About CloudStudio', onClick: () => notif.notify('CloudStudio — real-time collaborative IDE. CRDT editing · sandboxed runs · agentic AI peer · replayable sessions.') },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, openFile, checkAll, copyLink]);

  // ---------- commands ----------
  const commands = useMemo(() => {
    const list = [
      { id: 'file.new', category: 'File', title: 'File: New File…', kbd: 'Ctrl+N', icon: <IconFiles width={13} height={13} />, action: () => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal((n) => n + 1); } },
      { id: 'file.save', category: 'File', title: 'File: Save Checkpoint (Local History)', kbd: 'Ctrl+S', action: () => saveCheckpointNow() },
      { id: 'file.download', category: 'File', title: 'File: Download Active File', action: () => downloadFile(activePath) },
      { id: 'file.close', category: 'File', title: 'View: Close Editor', kbd: 'Alt+W', action: () => closeTab(activePath) },
      { id: 'file.closeAll', category: 'File', title: 'View: Close All Editors', action: () => setGroups((gs) => gs.map((g) => ({ ...g, tabs: [], active: '' }))) },
      { id: 'prefs.settings', category: 'Preferences', title: 'Preferences: Open Settings', kbd: 'Ctrl+,', action: () => openFile('~settings') },
      { id: 'prefs.theme', category: 'Preferences', title: 'Preferences: Color Theme', action: () => setPalette('themes') },

      { id: 'edit.undo', category: 'Edit', title: 'Edit: Undo', kbd: 'Ctrl+Z', action: () => { const v = focusEditor(); if (v) undo(v); } },
      { id: 'edit.redo', category: 'Edit', title: 'Edit: Redo', kbd: 'Ctrl+Y', action: () => { const v = focusEditor(); if (v) redo(v); } },
      { id: 'edit.find', category: 'Edit', title: 'Edit: Find (in Editor)', kbd: 'Ctrl+F', action: () => { const v = focusEditor(); if (v) openSearchPanel(v); } },
      { id: 'edit.findFiles', category: 'Edit', title: 'Edit: Find in Files', kbd: 'Ctrl+Shift+F', action: () => { setActivityView('search'); setSidebarOpen(true); } },
      { id: 'edit.format', category: 'Edit', title: 'Edit: Format Document', action: () => formatDocument(activePath) },

      { id: 'sel.all', category: 'Selection', title: 'Selection: Select All', kbd: 'Ctrl+A', action: () => { const v = focusEditor(); if (v) v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } }); } },

      { id: 'view.explorer', category: 'View', title: 'View: Show Explorer', kbd: 'Ctrl+Shift+E', action: () => { setActivityView('explorer'); setSidebarOpen(true); } },
      { id: 'view.search', category: 'View', title: 'View: Show Search', kbd: 'Ctrl+Shift+F', action: () => { setActivityView('search'); setSidebarOpen(true); } },
      { id: 'view.scm', category: 'View', title: 'View: Show Source Control', kbd: 'Ctrl+Shift+G', action: () => { setActivityView('scm'); setSidebarOpen(true); } },
      { id: 'view.run', category: 'View', title: 'View: Show Run and Debug', kbd: 'Ctrl+Shift+D', action: () => { setActivityView('run'); setSidebarOpen(true); } },
      { id: 'view.extensions', category: 'View', title: 'View: Show Extensions', kbd: 'Ctrl+Shift+X', action: () => { setActivityView('extensions'); setSidebarOpen(true); } },
      { id: 'view.timeline', category: 'View', title: 'View: Show Timeline', action: () => { setActivityView('timeline'); setSidebarOpen(true); } },
      { id: 'view.terminal', category: 'View', title: 'View: Toggle Terminal', kbd: 'Ctrl+`', action: () => { setPanelOpen(true); setPanelTab('terminal'); } },
      { id: 'view.output', category: 'View', title: 'View: Show Output', action: () => { setPanelOpen(true); setPanelTab('output'); } },
      { id: 'view.problems', category: 'View', title: 'View: Show Problems', kbd: 'F8', action: () => { setPanelOpen(true); setPanelTab('problems'); } },
      { id: 'view.replay', category: 'View', title: 'View: Show Session Replay', action: () => { setPanelOpen(true); setPanelTab('replay'); } },
      { id: 'view.diff', category: 'View', title: 'View: Show Diff (vs Checkpoint)', action: () => { setPanelOpen(true); setPanelTab('diff'); } },
      { id: 'view.sidebar', category: 'View', title: 'View: Toggle Primary Side Bar', kbd: 'Ctrl+B', action: () => setSidebarOpen((v) => !v) },
      { id: 'view.panel', category: 'View', title: 'View: Toggle Panel', kbd: 'Ctrl+J', action: () => setPanelOpen((v) => !v) },
      { id: 'view.agent', category: 'View', title: 'View: Toggle Agent Panel', kbd: 'Ctrl+Shift+A', action: () => setAgentOpen((v) => !v) },
      { id: 'view.split', category: 'View', title: 'View: Split Editor', kbd: 'Ctrl+\\', action: splitEditor },
      { id: 'view.zen', category: 'View', title: 'View: Toggle Zen Mode', kbd: 'Ctrl+K Z', action: () => setZen((v) => !v) },
      { id: 'view.wrap', category: 'View', title: 'View: Toggle Word Wrap', kbd: 'Alt+Z', checked: settings.wordWrap, action: () => setSetting('wordWrap', !settings.wordWrap) },
      { id: 'view.minimap', category: 'View', title: 'View: Toggle Minimap', checked: settings.minimap !== false, action: () => setSetting('minimap', settings.minimap === false) },
      { id: 'view.zoomIn', category: 'View', title: 'View: Zoom In (Editor Font)', kbd: 'Ctrl+=', action: () => setSetting('fontSize', Math.min(24, (settings.fontSize || 13) + 1)) },
      { id: 'view.zoomOut', category: 'View', title: 'View: Zoom Out (Editor Font)', kbd: 'Ctrl+-', action: () => setSetting('fontSize', Math.max(10, (settings.fontSize || 13) - 1)) },

      { id: 'go.file', category: 'Go', title: 'Go to File…', kbd: 'Ctrl+P', action: () => setPalette('files') },
      { id: 'go.symbol', category: 'Go', title: 'Go to Symbol in File…', kbd: 'Ctrl+Shift+O', action: () => setPalette('symbols') },
      { id: 'go.line', category: 'Go', title: 'Go to Line…', kbd: 'Ctrl+G', action: () => setPalette('lines') },
      { id: 'go.command', category: 'Go', title: 'Go to Command…', kbd: 'Ctrl+Shift+P', action: () => setPalette('commands') },
      { id: 'go.nextProblem', category: 'Go', title: 'Go to Next Problem', action: () => { if (problems[0]) jumpToLine(problems[0].path, problems[0].line); } },

      { id: 'run.active', category: 'Run', title: 'Run: Run Active File', kbd: 'F5', icon: <IconDebug width={13} height={13} />, action: () => run() },
      { id: 'run.check', category: 'Run', title: 'Run: Check All Files for Problems', action: checkAll },
      { id: 'run.gitStatus', category: 'Run', title: 'Terminal: Run git status', action: () => runTerminalCmd('git status') },
      { id: 'run.gitLog', category: 'Run', title: 'Terminal: Run git log', action: () => runTerminalCmd('git log') },

      { id: 'agent.open', category: 'Agent', title: 'Agent: Focus Agent Panel', kbd: 'Ctrl+Shift+A', icon: <IconSparkle width={13} height={13} />, action: () => { setAgentOpen(true); } },
      { id: 'agent.mode', category: 'Agent', title: `Agent: Switch to ${settings.agentMode === 'agent' ? 'Ask (read-only)' : 'Agent (edits + runs)'}`, action: () => setSetting('agentMode', settings.agentMode === 'agent' ? 'ask' : 'agent') },
      { id: 'agent.auto', category: 'Agent', title: `Agent: Turn Auto-Reply ${settings.autoReply ? 'Off' : 'On'}`, action: () => setSetting('autoReply', !settings.autoReply) },
      { id: 'agent.review', category: 'Agent', title: 'Agent: Show Review Artifacts', action: () => { setPanelOpen(true); setPanelTab('review'); } },

      { id: 'room.link', category: 'Room', title: 'Room: Copy Share Link', action: copyLink },
      { id: 'room.replay', category: 'Room', title: 'Room: Show Session Replay', action: () => { setPanelOpen(true); setPanelTab('replay'); } },
      { id: 'room.commit', category: 'Room', title: 'Room: Commit (Save Checkpoint)', action: () => { setActivityView('scm'); setSidebarOpen(true); } },

      { id: 'help.welcome', category: 'Help', title: 'Help: Welcome', action: () => openFile('~welcome') },
      { id: 'help.shortcuts', category: 'Help', title: 'Help: Keyboard Shortcuts Reference', action: () => openFile('~welcome') },
      { id: 'help.about', category: 'Help', title: 'Help: About', action: () => notif.notify('CloudStudio — real-time collaborative IDE. CRDT multi-cursor editing · sandboxed execution · agentic AI peer · checkpoints, diff & replay.') },
    ];
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, settings, problems, focusEditor, formatDocument, splitEditor, checkAll, run, runTerminalCmd, copyLink, saveCheckpointNow, downloadFile, closeTab, openFile, jumpToLine, setSetting]);

  // ---------- title bar menus ----------
  const menus = useMemo(() => {
    const find = (id) => commands.find((c) => c.id === id);
    const item = (id) => {
      const c = find(id);
      return c ? { label: c.title.replace(/^[A-Za-z ]+: /, ''), kbd: c.kbd, checked: c.checked, action: c.action } : { label: id };
    };
    return [
      {
        label: 'File',
        items: [
          item('file.new'),
          item('prefs.settings'),
          { sep: true },
          item('file.save'),
          item('room.commit'),
          { sep: true },
          item('file.download'),
          { sep: true },
          item('file.close'),
          item('file.closeAll'),
        ],
      },
      {
        label: 'Edit',
        items: [
          item('edit.undo'),
          item('edit.redo'),
          { sep: true },
          item('edit.find'),
          item('edit.findFiles'),
          item('edit.format'),
        ],
      },
      {
        label: 'Selection',
        items: [item('sel.all')],
      },
      {
        label: 'View',
        items: [
          item('go.command'),
          { sep: true },
          item('view.explorer'),
          item('view.search'),
          item('view.scm'),
          item('view.run'),
          item('view.extensions'),
          item('view.timeline'),
          { sep: true },
          item('view.terminal'),
          item('view.problems'),
          item('view.output'),
          item('view.split'),
          { sep: true },
          item('view.wrap'),
          item('view.minimap'),
          item('view.zen'),
        ],
      },
      {
        label: 'Go',
        items: [
          item('go.file'),
          item('go.symbol'),
          item('go.line'),
          item('go.nextProblem'),
        ],
      },
      {
        label: 'Run',
        items: [
          item('run.active'),
          item('run.check'),
          { sep: true },
          item('run.gitStatus'),
          item('run.gitLog'),
        ],
      },
      {
        label: 'Terminal',
        items: [
          item('view.terminal'),
          { label: 'New Terminal (shared)', action: () => { setPanelOpen(true); setPanelTab('terminal'); } },
          { sep: true },
          item('run.gitStatus'),
          item('run.gitLog'),
        ],
      },
      {
        label: 'Help',
        items: [
          item('help.welcome'),
          item('help.shortcuts'),
          item('help.about'),
          { sep: true },
          item('room.link'),
        ],
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commands]);

  // ---------- keyboard shortcuts ----------
  const chordRef = useRef(0);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (palette) { e.preventDefault(); setPalette(null); return; }
        if (zen) { e.preventDefault(); setZen(false); return; }
        if (notifCenterOpen) { setNotifCenterOpen(false); return; }
      }
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      // Ctrl+K chord → Z (zen)
      if (mod && !e.shiftKey && k === 'k') {
        e.preventDefault();
        chordRef.current = Date.now();
        return;
      }
      if (chordRef.current && Date.now() - chordRef.current < 1600 && !mod && k === 'z') {
        chordRef.current = 0;
        e.preventDefault();
        setZen((v) => !v);
        return;
      }

      if (e.key === 'F5') { e.preventDefault(); run(); return; }
      if (e.key === 'F8') { e.preventDefault(); setPanelOpen(true); setPanelTab('problems'); checkAll(); return; }
      if (e.key === 'F2' && activePath && !activePath.startsWith('~')) { e.preventDefault(); setActivityView('explorer'); setSidebarOpen(true); setRenameRequest({ path: activePath, n: Date.now() }); return; }

      if (!mod || e.altKey) {
        if (e.altKey && k === 'z') { e.preventDefault(); setSetting('wordWrap', !settings.wordWrap); }
        if (e.altKey && k === 'w' && activePath) { e.preventDefault(); closeTab(activePath); }
        return;
      }

      if (e.shiftKey) {
        if (k === 'p') { e.preventDefault(); e.stopPropagation(); setPalette('commands'); }
        else if (k === 'e') { e.preventDefault(); e.stopPropagation(); setActivityView('explorer'); setSidebarOpen(true); }
        else if (k === 'f') { e.preventDefault(); e.stopPropagation(); setActivityView('search'); setSidebarOpen(true); }
        else if (k === 'g') { e.preventDefault(); e.stopPropagation(); setActivityView('scm'); setSidebarOpen(true); }
        else if (k === 'd') { e.preventDefault(); e.stopPropagation(); setActivityView('run'); setSidebarOpen(true); }
        else if (k === 'x') { e.preventDefault(); e.stopPropagation(); setActivityView('extensions'); setSidebarOpen(true); }
        else if (k === 'o') { e.preventDefault(); e.stopPropagation(); setPalette('symbols'); }
        else if (k === 'a') { e.preventDefault(); e.stopPropagation(); setAgentOpen((v) => !v); }
        return;
      }

      if (k === 'p') { e.preventDefault(); e.stopPropagation(); setPalette('files'); }
      else if (k === 'g') { e.preventDefault(); e.stopPropagation(); setPalette('lines'); }
      else if (k === 'b') { e.preventDefault(); e.stopPropagation(); setSidebarOpen((v) => !v); }
      else if (k === 'j') { e.preventDefault(); e.stopPropagation(); setPanelOpen((v) => !v); }
      else if (k === '`') { e.preventDefault(); e.stopPropagation(); setPanelOpen(true); setPanelTab('terminal'); }
      else if (k === 's') { e.preventDefault(); e.stopPropagation(); saveCheckpointNow(); }
      else if (k === 'n') { e.preventDefault(); e.stopPropagation(); setActivityView('explorer'); setSidebarOpen(true); setCreateSignal((n) => n + 1); }
      else if (k === ',') { e.preventDefault(); e.stopPropagation(); openFile('~settings'); }
      else if (k === '\\') { e.preventDefault(); e.stopPropagation(); splitEditor(); }
      else if (k === '=' || k === '+') { e.preventDefault(); e.stopPropagation(); setSetting('fontSize', Math.min(24, (settings.fontSize || 13) + 1)); }
      else if (k === '-') { e.preventDefault(); e.stopPropagation(); setSetting('fontSize', Math.max(10, (settings.fontSize || 13) - 1)); }
      else if (k === 'w') { e.preventDefault(); e.stopPropagation(); if (activePath) closeTab(activePath); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [palette, zen, notifCenterOpen, run, checkAll, saveCheckpointNow, openFile, closeTab, splitEditor, setSetting, settings.wordWrap, settings.fontSize, activePath]);

  // Ctrl+Tab / Ctrl+Shift+Tab: cycle tabs
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== 'Tab') return;
      const grp = groupsRef.current[activeGroupRef.current];
      if (!grp || grp.tabs.length < 2) return;
      e.preventDefault();
      const idx = grp.tabs.indexOf(grp.active);
      const next = e.shiftKey
        ? (idx - 1 + grp.tabs.length) % grp.tabs.length
        : (idx + 1) % grp.tabs.length;
      openFile(grp.tabs[next], activeGroupRef.current);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [openFile]);

  // Double-Esc interrupts every running agent (Skydive-style stop).
  useEffect(() => {
    let last = 0;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      const now = Date.now();
      if (now - last < 450 && room.aiAgents.some((a) => a.state === 'working')) {
        room.aiAgents.filter((a) => a.state === 'working').forEach((a) => room.stopAgent(a.id));
        notif.notify('All agents stopped.');
      }
      last = now;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room.aiAgents, room.stopAgent, notif]);

  // ---------- resizers ----------
  const startPanelResize = useCallback((e) => {
    e.preventDefault();
    const onMove = (ev) => {
      setPanelH(Math.min(Math.max(window.innerHeight - ev.clientY - 26, 80), window.innerHeight * 0.75));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  const startSidebarResize = useCallback((e) => {
    e.preventDefault();
    const onMove = (ev) => {
      setSidebarW(Math.min(Math.max(ev.clientX - 48, 170), Math.min(520, window.innerWidth - 400)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  // ---------- derived ----------
  const aiPeer = room.peers.find((p) => p.ai);
  const openEditors = groups.flatMap((g, gi) => g.tabs.map((p) => ({ path: p, group: gi, activeGroup: activeGroup })));
  const isHtml = activePath && (activePath.endsWith('.html') || activePath.endsWith('.htm'));

  const panelTabs = [
    ['live', 'Live', <IconSparkle key="lv" width={13} height={13} />],
    ['terminal', 'Terminal', <IconTerminal key="t" width={13} height={13} />],
    ['output', 'Output', <IconOutput key="o" width={13} height={13} />],
    ['problems', 'Problems', <IconErrorCircle key="p" width={13} height={13} />],
    ['review', 'Agent Review', <IconHistory key="r" width={13} height={13} />],
    ['diff', 'Diff', <IconSplit key="d" width={13} height={13} />],
    ['replay', 'Replay', <IconBraces key="rp" width={13} height={13} />],
  ];

  const sidebarBody = (
    <>
      {activityView === 'explorer' ? (
        <ExplorerView
          files={room.files}
          openEditors={openEditors}
          dirtySet={dirtySet}
          active={activePath}
          symbols={activePath && !activePath.startsWith('~') ? symbols : []}
          roomName={roomName}
          onOpen={(p) => openFile(p, activeGroup)}
          onOpenToSide={(p) => { if (groups.length < 2) splitEditor(); openFile(p, 1); }}
          onCloseTab={(p, g) => closeTab(p, g)}
          onActivateGroup={activateGroup}
          onCreate={createFile}
          onDelete={deleteFile}
          onRename={renameFile}
          onJump={jumpToLine}
          onFileCtx={fileCtxMenu}
          filePeers={filePeers}
          createSignal={createSignal}
          renameRequest={renameRequest}
        />
      ) : null}
      {activityView === 'search' ? (
        <SearchView
          query={searchQuery}
          setQuery={setSearchQuery}
          content={currentContent}
          onOpen={(p) => openFile(p, activeGroup)}
          onJump={jumpToLine}
          onWriteFile={writeFullFile}
        />
      ) : null}
      {activityView === 'scm' ? (
        <ScmView
          files={room.files}
          content={currentContent}
          baseline={baselineRef.current}
          checkpoints={room.checkpoints}
          onCommit={(label) => saveCheckpointNow(label)}
          onDiff={(id) => { setSelectedDiffId(String(id)); setPanelOpen(true); setPanelTab('diff'); }}
          onDiscard={discardFile}
          onRestore={restoreCp}
          onOpen={(p) => openFile(p, activeGroup)}
        />
      ) : null}
      {activityView === 'run' ? (
        <RunView
          files={room.files}
          activeFile={activePath}
          onRun={run}
          execs={room.execs}
          onOpenOutput={() => { setPanelOpen(true); setPanelTab('output'); }}
        />
      ) : null}
      {activityView === 'extensions' ? (
        <ExtensionsView settings={settings} onSetSetting={setSetting} />
      ) : null}
      {activityView === 'timeline' ? (
        <TimelineView
          checkpoints={room.checkpoints}
          onSave={(label) => saveCheckpointNow(label)}
          onDiff={(id) => { setSelectedDiffId(String(id)); setPanelOpen(true); setPanelTab('diff'); }}
        />
      ) : null}
    </>
  );

  const renderGroup = (grp, gi) => {
    const active = grp.active;
    const showWelcome = grp.tabs.length === 0;
    return (
      <div className="editor-group" key={gi}>
        <TabBar
          tabs={grp.tabs}
          active={active}
          dirtySet={dirtySet}
          filePeers={filePeers}
          onActivate={(p) => activateGroup(gi, p)}
          onClose={(p) => closeTab(p, gi)}
          onMove={(from, to) => moveTab(from, to, gi)}
          onSplit={splitEditor}
          onRun={() => run()}
          onPreview={() => window.open(`/api/preview?room=${encodeURIComponent(roomName)}&path=${encodeURIComponent(active)}`, '_blank')}
          onTabCtx={(e, p) => tabCtxMenu(e, p, gi)}
          isHtml={isHtml}
        />
        <Breadcrumbs
          roomName={roomName}
          path={active}
          symbols={symbols}
          cursorLine={cursor.line}
          onJump={jumpToLine}
          files={room.files}
          presence={(
            <PresenceBar
              cursors={peerCursors}
              followingId={followingId}
              onFollow={followPeer}
              onUnfollow={() => setFollowingId(null)}
            />
          )}
        />
        <div className="editor-wrap" onContextMenu={(e) => { if (!active.startsWith('~')) { e.preventDefault(); editorCtxMenu(e); } }}>
          {active === '~settings' ? (
            <SettingsEditor settings={settings} onSet={setSetting} aiConfig={room.aiConfig} onRefreshAI={room.refreshAI} />
          ) : active === '~welcome' ? (
            <WelcomeTab
              roomName={roomName}
              files={room.files}
              onNewFile={() => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal((n) => n + 1); }}
              onOpenPalette={(m) => setPalette(m || 'files')}
              onRun={() => run()}
              onAgent={() => setAgentOpen(true)}
              onSettings={() => openFile('~settings')}
              onOpenFile={openFile}
              peers={room.peers.filter((p) => p.clientId !== room.awareness.current?.clientID || p.ai)}
              demoActive={room.demoActive}
              onToggleDemo={room.toggleDemo}
            />
          ) : active ? (
            <>
              <Editor
                key={`${gi}-${active}`}
                doc={room.doc.current}
                awareness={room.awareness.current}
                path={active}
                settings={settings}
                liveMark={live.marks[active]}
                annotations={room.annotations.filter((a) => a.path === active && Date.now() - (a.ts || 0) < 120000)}
                onReady={(p, view) => onEditorReady(p, view, gi)}
                onCursor={(c) => onEditorCursor(c, gi, active)}
                onSelection={(s) => onEditorSelection(s, gi, active)}
                onSymbols={(syms) => onEditorSymbols(syms, active)}
              />
              <EditingChip
                typing={live.typing[active]}
                cursors={peerCursors}
                agentBusy={agentBusy}
                aiPeer={aiPeer}
                activePath={active}
              />
            </>
          ) : showWelcome ? (
            <WelcomeTab
              roomName={roomName}
              files={room.files}
              onNewFile={() => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal((n) => n + 1); }}
              onOpenPalette={(m) => setPalette(m || 'files')}
              onRun={() => run()}
              onAgent={() => setAgentOpen(true)}
              onSettings={() => openFile('~settings')}
              onOpenFile={openFile}
              peers={room.peers.filter((p) => p.clientId !== room.awareness.current?.clientID || p.ai)}
              demoActive={room.demoActive}
              onToggleDemo={room.toggleDemo}
            />
          ) : (
            <div className="editor-empty">Loading…</div>
          )}
        </div>
      </div>
    );
  };

  const layout = { sidebar: sidebarOpen, panel: panelOpen, agent: agentOpen };

  if (!mounted) {
    return (
      <div className="ide">
        <div className="editor-empty" style={{ gridRow: '1 / span 3' }}>Starting CloudStudio…</div>
      </div>
    );
  }

  return (
    <div className={`ide ${zen ? 'zen' : ''}`}>
      <TitleBar
        roomName={roomName}
        onRoomNavigate={(r) => { location.assign(`/?room=${encodeURIComponent(r)}`); }}
        status={room.status}
        menus={menus}
        layout={layout}
        onToggle={(what) => {
          if (what === 'sidebar') setSidebarOpen((v) => !v);
          if (what === 'panel') setPanelOpen((v) => !v);
          if (what === 'agent') setAgentOpen((v) => !v);
        }}
        onKebab={kebabMenu}
        zen={zen}
        onZen={() => setZen((v) => !v)}
      />

      <div className="workbench">
        <ActivityBar
          view={activityView}
          sidebarOpen={sidebarOpen}
          onView={(v) => {
            setActivityView(v);
            setSidebarOpen(activityView === v ? !sidebarOpen : true);
          }}
          badges={{ scm: dirtyCount }}
          agentOpen={agentOpen}
          onToggleAgent={() => setAgentOpen((v) => !v)}
          user={user}
          onSettings={() => openFile('~settings')}
          onAccount={() => {
            if (account) {
              fetch('/api/auth/logout', { method: 'POST' }).then(() => {
                notif.notify(`Signed out — you are now “${guest.name}”.`);
                setAccount(null);
              }).catch(() => {});
            } else {
              setLoginOpen(true);
            }
          }}
        />

        {sidebarOpen && !zen ? (
          <>
            <aside className="sidebar" style={{ width: sidebarW }}>{sidebarBody}</aside>
            <div className="sidebar-resizer" onPointerDown={startSidebarResize} />
          </>
        ) : null}

        <section className="editor-area">
          {room.aiAgents.length || aiPeer ? (
            <AgentLanes
              agents={room.aiAgents}
              peers={room.peers}
              onJump={(p, l) => jumpToLine(p, l)}
              activePath={activePath}
            />
          ) : null}
          <div className="groups-row">
            {groups.map(renderGroup)}
          </div>

          <div className="panel-resizer" onPointerDown={startPanelResize} style={{ display: panelOpen && !zen ? 'block' : 'none' }} />
          <div className={`panel ${panelOpen ? '' : 'collapsed'}`} style={panelMax ? { height: '70vh' } : { height: panelH }}>
            <div className="panel-bar">
              {panelTabs.map(([id, label, icon]) => (
                <button
                  key={id}
                  className={`ptab ${panelTab === id ? 'active' : ''}`}
                  onClick={() => { setPanelTab(id); setPanelOpen(true); }}
                >
                  {icon}{label}
                  {id === 'live' && live.events.length > 0 ? <span className="badge ai">{live.events.length}</span> : null}
                  {id === 'problems' && problems.length > 0 ? <span className="badge">{problems.length}</span> : null}
                  {id === 'review' && review && review.files.length > 0 ? <span className="badge ai">{review.files.length}</span> : null}
                </button>
              ))}
              <div className="panel-spacer" />
              <div className="panel-actions">
                {review ? <button className="icon-btn sm" title="Clear review" onClick={() => setReview(null)}>✕</button> : null}
                <button className="icon-btn sm" title={panelMax ? 'Restore panel size' : 'Maximize panel'} onClick={() => setPanelMax((v) => !v)}>{panelMax ? '⤡' : '⤢'}</button>
                <button className="icon-btn sm" title={panelOpen ? 'Close panel' : 'Open panel'} onClick={() => setPanelOpen((v) => !v)}>{panelOpen ? '✕' : '⌃'}</button>
              </div>
            </div>
            {panelOpen ? (
              <div className="panel-body">
                {panelTabs.map(([id]) => (
                  <div key={id} style={{ display: panelTab === id ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}>
                    {id === 'live' ? (
                      <LivePanel events={live.events} agentActions={room.agentActions} onOpen={(p, l) => jumpToLine(p, l)} />
                    ) : null}
                    {id === 'terminal' ? <Terminal room={roomName} injected={terminalFeed} /> : null}
                    {id === 'output' ? <div className="panel-scroll"><OutputPanel execs={room.execs} onRun={() => run()} activeFile={activePath} /></div> : null}
                    {id === 'problems' ? (
                      <ProblemsPanel problems={problems} checking={checking} onRefresh={() => checkProblems(activePath)} onOpen={(p) => openFile(p, activeGroup)} onJump={jumpToLine} />
                    ) : null}
                    {id === 'review' ? <div className="panel-scroll"><AgentReview review={review} onRevert={revertFile} onOpen={(p) => openFile(p, activeGroup)} /></div> : null}
                    {id === 'diff' ? (
                      <div className="panel-scroll"><DiffPanel checkpoints={room.checkpoints} current={currentContent} selectedId={selectedDiffId} onSelectId={setSelectedDiffId} /></div>
                    ) : null}
                    {id === 'replay' ? <ReplayPanel room={roomName} tick={room.replayTick} /> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        <aside className={`agent-dock ${agentOpen && !zen ? '' : 'closed'}`}>
          <div className="agent-head">
            <span>Agent Manager</span>
            {agentBusy ? (
              <span className="agent-live"><span className="pulse" />{room.aiAgents.find((a) => a.state === 'working')?.name || 'working'}…</span>
            ) : aiPeer ? (
              <span className="agent-live"><span style={{ width: 6, height: 6, borderRadius: 3, background: 'var(--ok)' }} />in room</span>
            ) : (
              <span className="agent-live dim">{room.aiAgents.length ? `${room.aiAgents.length} agent${room.aiAgents.length > 1 ? 's' : ''}` : 'idle'}</span>
            )}
          </div>
          <div className="agent-body">
            <ChatPanel
              hub={(
                <AIHub
                  config={room.aiConfig}
                  agents={room.aiAgents}
                  bridge={room.bridgeConnected}
                  maxAgents={settings.maxAgents}
                  onSpawn={(task) => {
                    if (room.aiAgents.filter((a) => a.state === 'working').length >= settings.maxAgents) {
                      notif.notify(`Agent limit reached (${settings.maxAgents}). Wait for one to finish or raise it in Settings.`);
                      return;
                    }
                    const active = room.aiConfig?.active || {};
                    room.spawnAgent(task, {
                      provider: active.provider, model: active.model,
                      mode: settings.agentMode, speed: settings.actionSpeed,
                    });
                  }}
                  onStop={room.stopAgent}
                  onSetActive={(next) => {
                    fetch('/api/ai/providers', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ active: next }),
                    }).then(() => room.refreshAI()).catch(() => {});
                  }}
                  onOpenSettings={() => openFile('~settings')}
                />
              )}
              chat={room.chat}
              agentStatus={room.agentStatus}
        agentCount={room.aiAgents.length}
              agentBusy={agentBusy}
              activeFile={activePath && !activePath.startsWith('~') ? activePath : ''}
              onSend={onSend}
              autoReply={settings.autoReply}
              setAutoReply={(v) => setSetting('autoReply', v)}
              mode={settings.agentMode}
              setMode={(m) => setSetting('agentMode', m)}
            />
          </div>
        </aside>
      </div>

      <StatusBar
        roomName={roomName}
        status={room.status}
        dirtyCount={dirtyCount}
        problems={problems}
        cursor={cursor}
        selection={selection}
        language={activeLang}
        tabSize={settings.tabSize}
        peers={room.peers}
        aiPeer={aiPeer}
        agentBusy={agentBusy}
        agentStatus={room.agentStatus}
        agentCount={room.aiAgents.length}
        autoReply={settings.autoReply}
        notifCount={notif.toasts.length}
        voice={room.voice}
        onJoinVoice={async () => {
          const ok = await room.joinVoice?.();
          if (!ok) notif.notify('Microphone unavailable — check browser permissions.', { severity: 'warn' });
        }}
        accountName={account?.username || null}
        onOpenLogin={() => setLoginOpen(true)}
        liveCount={live.events.length}
        demoActive={room.demoActive}
        selfId={room.awareness.current?.clientId}
        onToggleDemo={room.toggleDemo}
        onCopyLink={copyLink}
        onOpenScm={() => { setActivityView('scm'); setSidebarOpen(true); }}
        onOpenProblems={() => { setPanelOpen(true); setPanelTab('problems'); }}
        onCycleTabSize={() => setSetting('tabSize', settings.tabSize === 2 ? 4 : settings.tabSize === 4 ? 8 : 2)}
        onToggleAutoReply={() => setSetting('autoReply', !settings.autoReply)}
        onToggleAgent={() => setAgentOpen((v) => !v)}
        onBell={() => setNotifCenterOpen((v) => !v)}
        onOpenPalette={() => setPalette('commands')}
      />

      {palette ? (
        <CommandPalette
          initialMode={palette}
          commands={commands}
          files={room.files}
          symbols={symbols}
          activeFile={activePath && !activePath.startsWith('~') ? activePath : (room.files[0] || '')}
          currentTheme={settings.theme}
          onSetTheme={(id) => setSetting('theme', id)}
          onOpenFile={(p) => openFile(p, activeGroup)}
          onClose={() => setPalette(null)}
          onJumpLine={jumpToLine}
        />
      ) : null}

      <LoginDialog
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        onAuth={(u) => { setAccount(u); notif.notify(`Signed in as ${u.username}`); }}
      />

      <Approval approvals={room.approvals} onResolve={room.resolveApproval} />

      <VoicePanel
        voice={room.voice}
        selfUser={user}
        onJoin={async () => {
          const ok = await room.joinVoice?.();
          if (!ok) notif.notify('Microphone unavailable — check browser permissions.', { severity: 'warn' });
        }}
        onLeave={() => room.leaveVoice?.()}
        onToggleMute={() => room.toggleMute?.()}
      />

      <ContextMenu menu={ctx.menu} onClose={ctx.close} />
      <Notifications
        toasts={notif.toasts}
        onDismiss={notif.dismiss}
        center={notif.center}
        centerOpen={notifCenterOpen}
        onToggleCenter={() => setNotifCenterOpen(false)}
        onClearCenter={notif.clearCenter}
      />
    </div>
  );
}
