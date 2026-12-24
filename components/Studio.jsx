'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { useRoom } from '../lib/useRoom';
import { useLiveEdits, peersByFile } from '../lib/collab';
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
// Rarely-opened secondary views load on interaction, keeping their code out
// of the initial bundle (settings view and the replay timeline).
const ReplayPanel = dynamic(() => import('./ReplayPanel'));
import LivePanel from './LivePanel';
import { PresenceBar, EditingChip } from './Presence';
import AIHub from './AIHub';
import Approval from './Approval';
import AgentLanes from './AgentLanes';
import LoginDialog from './LoginDialog';
import VoicePanel from './VoicePanel';
import CommandPalette from './CommandPalette';
import StatusBar from './StatusBar';
import TitleBar from './TitleBar';
import ActivityBar from './ActivityBar';
import TabBar from './TabBar';
import Breadcrumbs from './Breadcrumbs';
const SettingsEditor = dynamic(() => import('./SettingsEditor'));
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
  let name = '';
  try {
    name = sessionStorage.getItem('cs-name') || '';
    if (!name) {
      name = NAMES[Math.floor(Math.random() * NAMES.length)];
      sessionStorage.setItem('cs-name', name);
    }
  } catch {
    name = NAMES[Math.floor(Math.random() * NAMES.length)];
  }
  const color = COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
  return { name, color };
}

function getRoomName() {
  if (typeof window === 'undefined') return 'studio';
  const p = new URLSearchParams(location.search);
  const tpl = p.get('template');
  const room = p.get('room');
  // ?template=<id> without a room: pick a fresh room named `<id>-<token>` —
  // the server seeds that room from the template on first access.
  if (tpl && !room) {
    const id = tpl.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30);
    if (id) {
      const token = Math.random().toString(36).slice(2, 8);
      const name = `${id}-${token}`.slice(0, 40);
      p.set('room', name);
      p.delete('template');
      history.replaceState(null, '', `?${p.toString()}`);
      return name;
    }
    p.delete('template');
    history.replaceState(null, '', `?${p.toString()}`);
  }
  return room ? room.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : 'studio';
}

function clampInt(val, min, max, fallback) {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function loadSettings() {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  try {
    const raw = localStorage.getItem('cloudstudio.settings');
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_SETTINGS;
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    merged.tabSize = clampInt(merged.tabSize, 1, 16, DEFAULT_SETTINGS.tabSize);
    merged.fontSize = clampInt(merged.fontSize, 10, 24, DEFAULT_SETTINGS.fontSize);
    merged.maxAgents = clampInt(merged.maxAgents, 1, 8, DEFAULT_SETTINGS.maxAgents);
    return merged;
  } catch { return DEFAULT_SETTINGS; }
}

const BRACE_EXTS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'json',
  'c', 'cpp', 'cc', 'cxx', 'h', 'hpp', 'java', 'rs', 'go',
]);

export default function Studio() {
  // The workbench depends on browser state (session user, localStorage
  // settings, viewport width, ?room param). Render a shell during SSR and
  // hydrate after mount to avoid text mismatches.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  // drive time-dependent UI (annotation 2-minute TTL expiry) even when nothing else changes
  const [clockTick, setClockTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClockTick((t) => t + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  const [guest] = useState(() => (typeof window === 'undefined' ? { name: 'Ada', color: COLORS[0] } : getUser()));
  const [account, setAccount] = useState(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const user = account ? { name: account.username, color: account.color } : guest;
  const [roomName] = useState(() => getRoomName());
  const room = useRoom(roomName, user.name, user.color);
  const notif = useNotifications();

  // project-template gallery (metadata from /api/templates — both backends)
  const [templates, setTemplates] = useState([]);
  useEffect(() => {
    let alive = true;
    fetch('/api/templates')
      .then((r) => (r.ok ? r.json() : { templates: [] }))
      .then((d) => { if (alive && Array.isArray(d.templates)) setTemplates(d.templates); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Start a fresh collaborative room seeded from a template: navigate to
  // ?room=<template-id>-<token>. Full navigation on purpose — a fresh room
  // is a fresh session (same as clicking a shared link).
  const openTemplate = useCallback((id) => {
    const clean = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30);
    if (!clean) return;
    const token = Math.random().toString(36).slice(2, 8);
    const name = `${clean}-${token}`.slice(0, 40);
    const p = new URLSearchParams(location.search);
    p.set('room', name);
    p.delete('template');
    location.href = `${location.pathname}?${p.toString()}`;
  }, []);

  // Session check on load — a signed-in user keeps their identity and colour
  // across rooms and reloads; everyone else stays a guest.
  useEffect(() => {
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.user) setAccount(d.user); })
      .catch(() => { /* ignore */ });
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
  }, [settings]);

  // keep the server in sync with the room's agent policy
  useEffect(() => {
    fetch('/api/ai/policy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, policy: settings.approvalPolicy }),
    }).catch(() => { /* ignore */ });
  }, [roomName, settings.approvalPolicy, account]);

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
  const safeActiveGroup = Math.min(activeGroup, Math.max(0, groups.length - 1));
  const activeGroupRef = useRef(0);
  activeGroupRef.current = safeActiveGroup;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  useEffect(() => {
    if (activeGroup >= groups.length) setActiveGroup(Math.max(0, groups.length - 1));
  }, [groups.length, activeGroup]);

  // ---------- editor state (per group) ----------
  const [groupMeta, setGroupMeta] = useState({});
  const [currentContent, setCurrentContent] = useState({});
  const currentRef = useRef({});
  currentRef.current = currentContent;

  // ---------- features ----------
  const [searchQuery, setSearchQuery] = useState('');
  const [problems, setProblems] = useState([]);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState(null);
  const [selectedDiffId, setSelectedDiffId] = useState('');
  const [createSignal, setCreateSignal] = useState(null);
  const [renameRequest, setRenameRequest] = useState(null);
  const [baselineVersion, setBaselineVersion] = useState(0);

  const baselineRef = useRef({});
  const baselineInitRef = useRef(false);
  const baselineFromCpRef = useRef(false);
  const preTurnRef = useRef(null);
  const prevBusyRef = useRef(false);
  const reviewArmedRef = useRef(false);
  const viewsRef = useRef(new Map());
  const termSeqRef = useRef(0);
  const seenIdeIdsRef = useRef(new Set());
  const seenNoticeIdsRef = useRef(new Set());
  const lastFollowPosRef = useRef('');
  const jumpTimerRef = useRef(null);
  const followTimerRef = useRef(null);
  const checkAbortRef = useRef(null);
  const resizeCleanupRef = useRef(null);
  const hadTerminalEventsRef = useRef(false);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activePath = groups[safeActiveGroup]?.active || '';
  const activePathRef = useRef('');
  activePathRef.current = activePath;
  const activeFilePath = activePath && !activePath.startsWith('~') ? activePath : '';

  const activeMeta = groupMeta[safeActiveGroup];
  const isMetaValid = !!(activeFilePath && activeMeta && activeMeta.path === activeFilePath);
  const cursor = isMetaValid ? (activeMeta.cursor || { line: 1, col: 1 }) : { line: 1, col: 1 };
  const selection = isMetaValid ? (activeMeta.selection || null) : null;
  const symbols = isMetaValid ? (activeMeta.symbols || []) : [];

  useEffect(() => {
    room.setFilePresence(activeFilePath);
  }, [activeFilePath, room.setFilePresence]);

  useEffect(() => () => {
    if (jumpTimerRef.current) { clearTimeout(jumpTimerRef.current); jumpTimerRef.current = null; }
    if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
    if (checkAbortRef.current) { checkAbortRef.current.abort(); checkAbortRef.current = null; }
    if (resizeCleanupRef.current) { resizeCleanupRef.current(); resizeCleanupRef.current = null; }
  }, []);

  // ---------- live collaboration ----------
  const live = useLiveEdits({
    doc: room.docState,
    files: room.files,
    peers: room.peers,
  });

  // Compute remote cursors for every file so split editor panes each show their own file's cursors.
  const [cursorsByFile, setCursorsByFile] = useState({});
  useEffect(() => {
    const awareness = room.awarenessState;
    const doc = room.docState;
    if (!awareness || !doc) { setCursorsByFile({}); return undefined; }
    let timer = null;

    const compute = () => {
      const byFile = {};
      const states = awareness.getStates();
      for (const [cid, st] of states) {
        if (cid === awareness.clientID) continue;
        if (!st?.user || !st.file || st.file.startsWith('~')) continue;
        let index = null;
        const head = st.cursor?.head || st.cursor?.anchor;
        if (head) {
          try {
            const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(head), doc);
            if (abs) index = abs.index;
          } catch { /* position from unknown doc */ }
        }
        let line = null;
        if (index != null) {
          try {
            const text = doc.getText(`file:${st.file}`).toString().slice(0, index);
            line = text.split('\n').length;
          } catch { /* ignore */ }
        }
        (byFile[st.file] ||= []).push({
          clientId: cid, name: st.user.name, color: st.user.color,
          ai: !!st.user.ai, file: st.file, line, index,
        });
      }
      for (const list of Object.values(byFile)) {
        list.sort((a, b) => (a.ai ? 1 : 0) - (b.ai ? 1 : 0));
      }
      setCursorsByFile(byFile);
    };

    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; compute(); }, 110);
    };

    awareness.on('change', schedule);
    doc.on('update', schedule);
    compute();
    return () => {
      awareness.off('change', schedule);
      doc.off('update', schedule);
      if (timer) clearTimeout(timer);
    };
  }, [room.awarenessState, room.docState]);

  const peerCursors = activeFilePath ? (cursorsByFile[activeFilePath] || []) : [];
  const allPeerCursors = useMemo(() => Object.values(cursorsByFile).flat(), [cursorsByFile]);

  const annotationsByFile = useMemo(() => {
    const now = Date.now();
    const map = {};
    for (const a of room.annotations || []) {
      if (!a?.path || now - (a.ts || 0) >= 120000) continue;
      (map[a.path] ||= []).push(a);
    }
    return map;
    // clockTick re-evaluates the TTL even when no new annotations arrive
  }, [room.annotations, clockTick]);

  const filePeers = useMemo(
    () => peersByFile(room.peers, room.awarenessState?.clientID),
    [room.peers, room.awarenessState]
  );
  const [followingId, setFollowingId] = useState(null);
  const [terminalFeed, setTerminalFeed] = useState([]);
  const agentBusy = room.aiAgents.some((a) => a.state === 'working');
  const agentBusyRef = useRef(false);
  agentBusyRef.current = agentBusy;

  useEffect(() => {
    if (room.terminalEvents.some((e) => e?.clear)) {
      setTerminalFeed([]);
      return;
    }
    if (room.terminalEvents.length > 0) {
      hadTerminalEventsRef.current = true;
    } else if (hadTerminalEventsRef.current) {
      hadTerminalEventsRef.current = false;
      setTerminalFeed([]);
    }
  }, [room.terminalEvents]);

  const activeLang = useMemo(() => {
    if (!activePath || activePath.startsWith('~')) return '';
    const ext = activePath.split('.').pop().toLowerCase();
    return {
      js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript React',
      jsx: 'JavaScript React', py: 'Python', rs: 'Rust', c: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++',
      h: 'C/C++ Header', hpp: 'C++ Header', java: 'Java', pl: 'Perl', go: 'Go', sh: 'Shell', bash: 'Shell',
      html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', json: 'JSON', md: 'Markdown', markdown: 'Markdown',
      yml: 'YAML', yaml: 'YAML', sql: 'SQL', xml: 'XML', svg: 'SVG', toml: 'TOML', ini: 'INI', txt: 'Plain Text',
    }[ext] || (ext ? ext.toUpperCase() : '');
  }, [activePath]);

  // ---------- content tracking ----------
  useEffect(() => {
    const doc = room.docState;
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
  }, [room.docState, room.files]);

  // baseline = last checkpoint (or first-seen contents when no checkpoint yet).
  // If baseline was initialized before hello checkpoints arrived, re-baseline once.
  useEffect(() => {
    if (room.files.length === 0 || Object.keys(currentContent).length === 0) return;
    const cps = room.checkpoints;
    if (cps && cps.length) {
      if (!baselineFromCpRef.current) {
        baselineRef.current = { ...(cps[cps.length - 1].files || {}) };
        baselineInitRef.current = true;
        baselineFromCpRef.current = true;
        setBaselineVersion((v) => v + 1);
      }
      return;
    }
    if (!baselineInitRef.current) {
      baselineRef.current = { ...currentContent };
      baselineInitRef.current = true;
      setBaselineVersion((v) => v + 1);
    }
  }, [room.files, room.checkpoints, currentContent]);

  const dirtySet = useMemo(() => {
    const paths = new Set([...Object.keys(baselineRef.current), ...room.files]);
    const fileSet = new Set(room.files);
    const out = new Set();
    for (const p of paths) {
      const base = Object.prototype.hasOwnProperty.call(baselineRef.current, p) ? baselineRef.current[p] : null;
      const cur = fileSet.has(p) ? (currentContent[p] ?? '') : null;
      if (base !== cur) out.add(p);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.files, currentContent, baselineVersion]);
  const dirtyCount = dirtySet.size;
  const dirtyCountRef = useRef(dirtyCount);
  dirtyCountRef.current = dirtyCount;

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
  }, []);

  const closeTab = useCallback((p, groupIdx, allGroups = false) => {
    if (!p) return;
    const g = groupIdx ?? activeGroupRef.current;
    setGroups((gs) => {
      let next = gs.map((grp, i) => {
        if (!allGroups && i !== g) return grp;
        const idx = grp.tabs.indexOf(p);
        if (idx === -1) return grp;
        const tabs = grp.tabs.filter((t) => t !== p);
        let active = grp.active;
        if (active === p) {
          active = tabs[Math.min(idx, tabs.length - 1)] || '';
        }
        return { ...grp, tabs, active };
      });
      next = next.filter((grp, i) => i === 0 || grp.tabs.length > 0 || (!allGroups && i !== g));
      return next;
    });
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
      const cur = activePathRef.current;
      if (gs.length >= 2) {
        const next = gs.map((g) => ({ ...g, tabs: [...g.tabs] }));
        if (cur && !next[1].tabs.includes(cur)) {
          next[1].tabs.push(cur);
        }
        next[1].active = cur || next[1].active;
        return next;
      }
      return [...gs, { tabs: cur ? [cur] : [], active: cur }];
    });
    setActiveGroup(1);
  }, []);

  const activateGroup = useCallback((g, p) => {
    setActiveGroup(g);
    if (p) openFile(p, g);
  }, [openFile]);

  const activeViewFor = useCallback((g, p) => {
    const candidates = [viewsRef.current.get(`${g}:${p}`), viewsRef.current.get(`0:${p}`), viewsRef.current.get(p)];
    return candidates.find((v) => v && !v.isDestroyed) || null;
  }, []);

  // auto-open the first file once per session (not again after the user
  // deliberately closes every tab or deletes their last open file)
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (room.files.length === 0 || autoOpenedRef.current) return;
    const g0 = groupsRef.current[0];
    if (g0 && g0.tabs.length === 0) {
      autoOpenedRef.current = true;
      openFile(room.files[0], 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.files]);

  // ---------- agent review (Antigravity artifacts) ----------
  useEffect(() => {
    if (prevBusyRef.current && !agentBusy && preTurnRef.current) {
      reviewArmedRef.current = true;
    }
    prevBusyRef.current = agentBusy;
    if (!reviewArmedRef.current || agentBusy || !preTurnRef.current) return undefined;
    const t = setTimeout(() => {
      reviewArmedRef.current = false;
      const before = preTurnRef.current;
      if (!before) return;
      preTurnRef.current = null;
      const allPaths = new Set([...Object.keys(before), ...room.files]);
      const fileSet = new Set(room.files);
      const changed = [];
      const stats = {};
      for (const p of allPaths) {
        const prevVal = Object.prototype.hasOwnProperty.call(before, p) ? before[p] : null;
        const curVal = fileSet.has(p) ? (currentRef.current[p] ?? '') : null;
        if (prevVal === curVal) continue;
        changed.push(p);
        if (prevVal !== null && curVal !== null) {
          const lines = diffLines(prevVal, curVal);
          stats[p] = {
            added: lines.filter((l) => l.kind === 'add').length,
            removed: lines.filter((l) => l.kind === 'del').length,
          };
        } else if (curVal !== null) {
          stats[p] = { added: curVal === '' ? 0 : curVal.split('\n').length, removed: 0 };
        } else {
          stats[p] = { added: 0, removed: prevVal === '' ? 0 : prevVal.split('\n').length };
        }
      }
      setReview({ files: changed, stats, before });
      if (changed.length > 0) {
        setPanelOpen(true);
        setPanelTab('review');
        notif.notify('Agent finished — its edits await review in the panel.', { severity: 'ai' });
      }
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentBusy, room.files]);

  const revertFile = useCallback((p) => {
    const doc = room.doc.current;
    if (!doc || !review) return;
    const old = Object.prototype.hasOwnProperty.call(review.before, p) ? review.before[p] : null;
    if (old == null) {
      room.deleteFile(p);
      closeTab(p, undefined, true);
    } else {
      room.restoreFile(p, old);
    }
    setReview((r) => (r ? { ...r, files: r.files.filter((f) => f !== p) } : null));
  }, [review, room, closeTab]);

  // ---------- run / check / save ----------
  const checkProblems = useCallback(async (p) => {
    if (!p || p.startsWith('~')) return;
    if (checkAbortRef.current) checkAbortRef.current.abort();
    const ac = new AbortController();
    checkAbortRef.current = ac;
    setChecking(true);
    try {
      const res = await fetch('/api/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, path: p }),
        signal: ac.signal,
      });
      if (res.status === 401) {
        setLoginOpen(true);
        throw new Error('sign in required');
      }
      if (!res.ok) throw new Error(`check failed (${res.status})`);
      const data = await res.json();
      if (checkAbortRef.current === ac) setProblems(data.problems || []);
    } catch (e) {
      if (e?.name !== 'AbortError') notif.notify(`Problem check failed: ${e.message}`, { severity: 'warn' });
    } finally {
      if (checkAbortRef.current === ac) {
        checkAbortRef.current = null;
        setChecking(false);
      }
    }
  }, [roomName, notif]);

  const checkAll = useCallback(async () => {
    if (checkAbortRef.current) checkAbortRef.current.abort();
    const ac = new AbortController();
    checkAbortRef.current = ac;
    setChecking(true);
    try {
      const res = await fetch('/api/check-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName }),
        signal: ac.signal,
      });
      if (res.status === 401) {
        setLoginOpen(true);
        throw new Error('sign in required');
      }
      if (!res.ok) throw new Error(`check failed (${res.status})`);
      const data = await res.json();
      if (checkAbortRef.current !== ac) return;
      setProblems(data.problems || []);
      if ((data.problems || []).length) {
        setPanelOpen(true);
        setPanelTab('problems');
      } else {
        notif.notify(`No problems found in ${data.checked} files.`);
      }
    } catch (e) {
      if (e?.name !== 'AbortError') notif.notify(`Problem check failed: ${e.message}`, { severity: 'warn' });
    } finally {
      if (checkAbortRef.current === ac) {
        checkAbortRef.current = null;
        setChecking(false);
      }
    }
  }, [roomName, notif]);

  const run = useCallback(async (p) => {
    const path = p || activePathRef.current;
    if (!path || path.startsWith('~')) return;
    setPanelOpen(true);
    setPanelTab('output');
    try {
      const r = await room.runFile(path);
      if (r?.status === 401) {
        setLoginOpen(true);
        notif.notify('Sign in required to run code.', { severity: 'warn' });
        return;
      }
      const ok = !!(r && r.ok && !r.error);
      notif.notify(ok ? `Ran ${path} (${r.durationMs}ms)` : `Run failed: ${path}${r?.error ? ` — ${r.error}` : ''}`, {
        severity: ok ? 'info' : 'error',
        actions: [{ label: 'Show Output', onClick: () => { setPanelOpen(true); setPanelTab('output'); } }],
      });
      if (path === activePathRef.current) checkProblems(path);
    } catch (e) {
      notif.notify(`Run error for ${path}: ${e.message}`, { severity: 'error' });
    }
  }, [room, checkProblems, notif]);

  const saveCheckpointNow = useCallback(async (label, silent = false) => {
    const name = label || `checkpoint ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const snap = { ...currentRef.current };
    try {
      const res = await room.saveCheckpoint(name);
      if (res?.status === 401) {
        setLoginOpen(true);
        notif.notify('Sign in required to save checkpoints.', { severity: 'warn' });
        return false;
      }
      if (!res || res.ok === false || res.error) {
        notif.notify(`Checkpoint failed: ${res?.error || 'server rejected save'}`, { severity: 'error' });
        return false;
      }
      baselineRef.current = snap;
      baselineFromCpRef.current = true;
      setBaselineVersion((v) => v + 1);
      if (!silent) notif.notify(`Checkpoint saved — “${name}”. Restore it from Source Control or Timeline.`);
      return true;
    } catch (e) {
      notif.notify(`Checkpoint failed: ${e.message}`, { severity: 'error' });
      return false;
    }
  }, [room, notif]);

  const saveCheckpointRef = useRef(saveCheckpointNow);
  saveCheckpointRef.current = saveCheckpointNow;

  // auto-save
  useEffect(() => {
    if (!settings.autoSave) return undefined;
    const iv = setInterval(() => {
      if (dirtyCountRef.current > 0) saveCheckpointRef.current?.('auto-save', true);
    }, 120_000);
    return () => clearInterval(iv);
  }, [settings.autoSave]);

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
    if (!p || p.startsWith('~')) return;
    const blob = new Blob([currentRef.current[p] ?? ''], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = p.split('/').pop();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }, []);

  const runTerminalCmd = useCallback(async (cmd) => {
    try {
      setPanelOpen(true);
      setPanelTab('terminal');
      const res = await fetch('/api/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: roomName, cmd, name: user.name }),
      });
      if (res.status === 401) {
        setLoginOpen(true);
        throw new Error('sign in required');
      }
      if (!res.ok) throw new Error(`terminal failed (${res.status})`);
      const data = await res.json();
      if (data.clear) setTerminalFeed([]);
      if (data.output) notif.notify(`${data.output}`.slice(0, 240));
    } catch (e) {
      notif.notify(`terminal error: ${e.message}`, { severity: 'error' });
    }
  }, [roomName, user.name, notif]);

  // ---------- editor actions ----------
  const focusEditor = useCallback((g = activeGroupRef.current, p = activePathRef.current) => {
    const v = activeViewFor(g, p);
    if (v && !v.isDestroyed) {
      v.focus();
      return v;
    }
    return null;
  }, [activeViewFor]);

  const jumpToLine = useCallback((p, line) => {
    if (!p || p.startsWith('~')) return;
    const ln = Number.isFinite(Number(line)) ? Math.trunc(Number(line)) : 1;
    openFile(p);
    if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = setTimeout(() => {
      jumpTimerRef.current = null;
      const view = activeViewFor(activeGroupRef.current, p);
      if (view && !view.isDestroyed) {
        const l = view.state.doc.line(Math.min(Math.max(1, ln), view.state.doc.lines));
        view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
        view.focus();
      }
    }, 280);
  }, [openFile, activeViewFor]);

  // Surface agent `notify` tool messages as workbench toast notifications.
  useEffect(() => {
    for (const n of room.agentNotices) {
      if (!n?.id || seenNoticeIdsRef.current.has(n.id)) continue;
      seenNoticeIdsRef.current.add(n.id);
      if (n.text) {
        notif.notify(n.name ? `${n.name}: ${n.text}` : n.text, { severity: 'ai' });
      }
    }
  }, [room.agentNotices, notif]);

  // Agents can drive the IDE itself: open files, focus lines, push terminal
  // output, switch panels and pin callouts — process every unseen action.
  useEffect(() => {
    for (const act of room.ideActions) {
      if (!act?.id || seenIdeIdsRef.current.has(act.id)) continue;
      seenIdeIdsRef.current.add(act.id);
      const { tool, args = {} } = act;
      if (tool === 'open_file' && args.path) {
        if (!settingsRef.current?.autoFollow) continue;
        if (args.line) jumpToLine(args.path, args.line);
        else openFile(args.path);
      } else if (tool === 'focus' && args.path) {
        if (!settingsRef.current?.autoFollow) continue;
        jumpToLine(args.path, args.line || 1);
      } else if (tool === 'open_panel') {
        setPanelOpen(true);
        setPanelTab(['live', 'terminal', 'output', 'problems', 'review', 'diff', 'replay'].includes(args.tab) ? args.tab : 'live');
      } else if (tool === 'terminal') {
        setPanelOpen(true);
        setPanelTab('terminal');
        const cmdId = ++termSeqRef.current;
        const outId = ++termSeqRef.current;
        setTerminalFeed((f) => [
          ...f,
          { id: cmdId, kind: 'cmd', text: args.cmd },
          { id: outId, kind: 'out', text: args.output || '(no output)' },
        ].slice(-40));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.ideActions]);

  const onEditorReady = useCallback((p, view, g) => {
    viewsRef.current.set(`${g}:${p}`, view);
    viewsRef.current.set(p, view);
  }, []);

  const onEditorDispose = useCallback((p, view, g) => {
    if (viewsRef.current.get(`${g}:${p}`) === view) viewsRef.current.delete(`${g}:${p}`);
    if (viewsRef.current.get(p) === view) viewsRef.current.delete(p);
  }, []);

  // Follow a peer: open their file and put our cursor on their line.
  const followPeer = useCallback((peer) => {
    if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
    if (!peer) {
      setFollowingId(null);
      lastFollowPosRef.current = '';
      return;
    }
    setFollowingId(peer.clientId);
    if (peer.file) {
      const target = Number.isFinite(Number(peer.line)) ? Math.trunc(Number(peer.line)) : 1;
      lastFollowPosRef.current = `${peer.file}:${target}`;
      openFile(peer.file);
      followTimerRef.current = setTimeout(() => {
        followTimerRef.current = null;
        const view = activeViewFor(activeGroupRef.current, peer.file);
        if (view && !view.isDestroyed) {
          const l = view.state.doc.line(Math.min(Math.max(1, target), view.state.doc.lines));
          view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
          view.focus();
        }
      }, 300);
    }
  }, [openFile, activeViewFor]);

  // Continuously follow the selected peer across file switches and cursor moves.
  useEffect(() => {
    if (followingId == null) return;
    const peer = room.peers.find((p) => p.clientId === followingId);
    if (!peer) {
      if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
      setFollowingId(null);
      lastFollowPosRef.current = '';
      notif.notify('Stopped following — peer left the room.');
      return;
    }
    const cursorMatch = allPeerCursors.find((c) => c.clientId === followingId);
    const targetFile = peer.file;
    const targetLine = cursorMatch?.line || 0;
    if (!targetFile) return;
    const key = `${targetFile}:${targetLine}`;
    if (key === lastFollowPosRef.current) return;
    const fileChanged = !lastFollowPosRef.current.startsWith(`${targetFile}:`);
    lastFollowPosRef.current = key;
    if (fileChanged) {
      openFile(targetFile);
    }
    if (targetLine > 0) {
      if (followTimerRef.current) clearTimeout(followTimerRef.current);
      followTimerRef.current = setTimeout(() => {
        followTimerRef.current = null;
        const view = activeViewFor(activeGroupRef.current, targetFile);
        if (view && !view.isDestroyed) {
          const l = view.state.doc.line(Math.min(Math.max(1, targetLine), view.state.doc.lines));
          view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true });
        }
      }, fileChanged ? 280 : 0);
    }
  }, [followingId, room.peers, allPeerCursors, openFile, activeViewFor, notif]);

  const onEditorCursor = useCallback((info, g, p) => {
    if (!p || p.startsWith('~') || p !== (groupsRef.current[g]?.active || '')) return;
    setGroupMeta((prev) => {
      const cur = prev[g]?.path === p ? prev[g] : { path: p };
      return { ...prev, [g]: { ...cur, path: p, cursor: info } };
    });
  }, []);

  const onEditorSelection = useCallback((sel, g, p) => {
    if (!p || p.startsWith('~') || p !== (groupsRef.current[g]?.active || '')) return;
    setGroupMeta((prev) => {
      const cur = prev[g]?.path === p ? prev[g] : { path: p };
      return { ...prev, [g]: { ...cur, path: p, selection: sel } };
    });
  }, []);

  const onEditorSymbols = useCallback((syms, p, gi) => {
    const g = gi ?? activeGroupRef.current;
    if (!p || p.startsWith('~') || p !== (groupsRef.current[g]?.active || '')) return;
    setGroupMeta((prev) => {
      const cur = prev[g]?.path === p ? prev[g] : { path: p };
      return { ...prev, [g]: { ...cur, path: p, symbols: syms } };
    });
  }, []);

  const formatDocument = useCallback((p) => {
    const path = p || activePathRef.current;
    if (!path || path.startsWith('~')) return;
    const ext = path.includes('.') ? path.split('.').pop().toLowerCase() : '';
    if (!BRACE_EXTS.has(ext)) {
      notif.notify(`Format skipped for ${path} — brace formatter does not support .${ext || 'txt'} files.`, { severity: 'warn' });
      return;
    }
    const src = currentRef.current[path];
    if (src == null) return;
    const indent = clampInt(settings.tabSize, 1, 16, 2);
    const out = [];
    let depth = 0;
    for (const rawLine of String(src).split('\n')) {
      const line = rawLine.replace(/\s+$/, '');
      const opens = (line.match(/[{[(]/g) || []).length;
      const closes = (line.match(/[}\])]/g) || []).length;
      const closesFirst = /^[\s]*[}\])]/.test(line);
      const effDepth = closesFirst ? Math.max(0, depth - closes) : depth;
      out.push(' '.repeat(effDepth * indent) + line.trim());
      depth = Math.max(0, depth + opens - closes);
    }
    room.writeFile(path, out.join('\n'));
    notif.notify(`Formatted ${path} (re-indented, ${indent} spaces).`);
  }, [room, settings.tabSize, notif]);

  // ---------- chat / agent ----------
  const spawnAgentSafe = useCallback((text) => {
    if (room.aiAgents.filter((a) => a.state === 'working').length >= settings.maxAgents) {
      notif.notify(`Agent limit reached (${settings.maxAgents}). Wait for one to finish or raise it in Settings.`);
      return;
    }
    const capturedPreTurn = settings.agentMode === 'agent' && !preTurnRef.current;
    if (capturedPreTurn) preTurnRef.current = { ...currentRef.current };
    const active = room.aiConfig?.active || {};
    Promise.resolve(room.spawnAgent(text, {
      provider: active.provider,
      model: active.model,
      mode: settings.agentMode,
      speed: settings.actionSpeed,
    })).then((res) => {
      if (!res || res.ok === false || res.error || !res.agent) {
        if (capturedPreTurn && !agentBusyRef.current) preTurnRef.current = null;
        if (res?.status === 401) {
          setLoginOpen(true);
          notif.notify('Sign in required to start agents.', { severity: 'warn' });
        } else if (res?.error) {
          notif.notify(`Agent failed to start: ${res.error}`, { severity: 'error' });
        }
      }
    }).catch((e) => {
      if (capturedPreTurn && !agentBusyRef.current) preTurnRef.current = null;
      notif.notify(`Agent failed to start: ${e.message}`, { severity: 'error' });
    });
  }, [room, settings.agentMode, settings.actionSpeed, settings.maxAgents, notif]);

  const onSend = useCallback((text, reply) => {
    const sent = room.sendChat(text);
    if (reply && sent) spawnAgentSafe(text);
    // return false while disconnected so the chat input keeps the draft
    return sent;
  }, [room, spawnAgentSafe]);

  // ---------- replace all (search view) ----------
  const writeFullFile = useCallback((p, content) => {
    room.writeFile(p, content);
    notif.notify(`Replaced matches in ${p}.`);
  }, [room, notif]);

  // ---------- SCM helpers ----------
  const discardFile = useCallback((p) => {
    const hasBase = Object.prototype.hasOwnProperty.call(baselineRef.current, p);
    if (!hasBase) {
      room.deleteFile(p);
      closeTab(p, undefined, true);
      notif.notify(`Removed untracked file ${p}.`);
    } else {
      room.restoreFile(p, baselineRef.current[p]);
      notif.notify(`Discarded changes in ${p}.`);
    }
  }, [room, closeTab, notif]);

  const restoreCp = useCallback((cp) => {
    if (!cp || !cp.files) return;
    room.restoreCheckpoint(cp);
    baselineRef.current = { ...cp.files };
    baselineFromCpRef.current = true;
    setBaselineVersion((v) => v + 1);
    notif.notify(`Workspace restored to “${cp.label}”.`);
  }, [room, notif]);

  // ---------- file ops ----------
  const createFile = useCallback((p) => {
    const ok = room.createFile(p);
    if (ok) openFile(p);
    return ok;
  }, [room, openFile]);

  const deleteFile = useCallback((p) => {
    room.deleteFile(p);
    closeTab(p, undefined, true);
    notif.notify(`Deleted ${p}.`);
  }, [room, closeTab, notif]);

  const deleteFolder = useCallback((prefix) => {
    const targets = room.files.filter((p) => p.startsWith(`${prefix}/`));
    if (!targets.length) return;
    const targetSet = new Set(targets);
    targets.forEach((p) => room.deleteFile(p));
    setGroups((gs) => gs.map((g) => {
      const tabs = g.tabs.filter((t) => !targetSet.has(t));
      const active = targetSet.has(g.active) ? (tabs[0] || '') : g.active;
      return { ...g, tabs, active };
    }).filter((g, i) => i === 0 || g.tabs.length > 0));
    notif.notify(`Deleted folder ${prefix} (${targets.length} file${targets.length === 1 ? '' : 's'}).`);
  }, [room, notif]);

  const duplicateFile = useCallback((p) => {
    const dot = p.lastIndexOf('.');
    const slash = p.lastIndexOf('/');
    const hasExt = dot > slash;
    const stem = hasExt ? p.slice(0, dot) : p;
    const ext = hasExt ? p.slice(dot) : '';
    let copyPath = `${stem}.copy${ext}`;
    let n = 2;
    while (room.files.includes(copyPath)) {
      copyPath = `${stem}.copy${n}${ext}`;
      n += 1;
    }
    if (room.restoreFile(copyPath, currentRef.current[p] ?? '')) {
      openFile(copyPath);
      notif.notify(`Duplicated ${p} → ${copyPath}.`);
    }
  }, [room, openFile, notif]);

  const importFiles = useCallback(async (fileList, prefix = '') => {
    const list = [...(fileList || [])];
    if (!list.length) return;
    let imported = 0;
    let skipped = 0;
    let first = '';
    for (const f of list) {
      if (f.size > 200_000) { skipped += 1; continue; }
      try {
        const text = await f.text();
        if (text.includes('\0')) { skipped += 1; continue; }
        const rel = (f.webkitRelativePath || f.name).replace(/^\/+/, '');
        const target = prefix ? `${prefix}/${rel}` : rel;
        if (room.restoreFile(target, text)) {
          if (!first) first = target;
          imported += 1;
        } else {
          skipped += 1;
        }
      } catch {
        skipped += 1;
      }
    }
    if (first) openFile(first);
    if (imported || skipped) {
      notif.notify(
        `Imported ${imported} file${imported === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped — binary, >200 KB, or invalid path)` : ''}.`,
        { severity: imported ? 'info' : 'warn' }
      );
    }
  }, [room, openFile, notif]);

  const handleToggleDemo = useCallback(async (on) => {
    const res = await room.toggleDemo(on);
    if (res?.status === 401) {
      setLoginOpen(true);
      notif.notify('Sign in required to toggle simulated peers.', { severity: 'warn' });
    } else if (res?.ok === false && res?.error) {
      notif.notify(`Simulated peers failed: ${res.error}`, { severity: 'error' });
    }
  }, [room, notif]);

  const handleAccount = useCallback(() => {
    if (account) {
      fetch('/api/auth/logout', { method: 'POST' }).then(() => {
        notif.notify(`Signed out — you are now “${guest.name}”.`);
        setAccount(null);
      }).catch(() => {});
    } else {
      setLoginOpen(true);
    }
  }, [account, guest.name, notif]);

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
      if (activePathRef.current === from) room.setFilePresence(to);
      if (Object.prototype.hasOwnProperty.call(baselineRef.current, from)) {
        const nextBase = { ...baselineRef.current };
        nextBase[to] = nextBase[from];
        delete nextBase[from];
        baselineRef.current = nextBase;
        setBaselineVersion((v) => v + 1);
      }
      notif.notify(`Renamed ${from} → ${to}.`);
    } else {
      notif.notify(`Rename failed — “${to}” already exists or is invalid.`, { severity: 'error' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, notif]);

  const copyPath = useCallback((p, notifyOk = true) => {
    if (!navigator.clipboard?.writeText) {
      notif.notify('Clipboard unavailable.', { severity: 'warn' });
      return;
    }
    navigator.clipboard.writeText(p)
      .then(() => { if (notifyOk) notif.notify(`Copied ${p}`); })
      .catch(() => notif.notify('Clipboard permission denied.', { severity: 'warn' }));
  }, [notif]);

  // ---------- context menus ----------
  const fileCtxMenu = useCallback((e, p, isFolder = false) => {
    if (!p || p.startsWith('~')) return;
    if (isFolder) {
      ctx.open(e, [
        { label: 'New File in Folder…', onClick: () => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal({ prefix: p, n: Date.now() }); } },
        { sep: true },
        { label: 'Copy Folder Path', onClick: () => copyPath(p) },
        { sep: true },
        { label: 'Delete Folder', danger: true, onClick: () => deleteFolder(p) },
      ]);
      return;
    }
    ctx.open(e, [
      { label: 'Open', onClick: () => openFile(p) },
      { label: 'Open to the Side', icon: <IconSplit width={13} height={13} />, onClick: () => { if (groupsRef.current.length < 2) splitEditor(); openFile(p, 1); } },
      { sep: true },
      { label: 'Rename…', kbd: 'F2', onClick: () => { setActivityView('explorer'); setSidebarOpen(true); setRenameRequest({ path: p, n: Date.now() }); } },
      { label: 'Duplicate', onClick: () => duplicateFile(p) },
      { label: 'Download', onClick: () => downloadFile(p) },
      { label: 'Copy Path', onClick: () => copyPath(p) },
      { sep: true },
      { label: 'Delete', danger: true, kbd: 'Del', onClick: () => deleteFile(p) },
    ]);
  }, [ctx, openFile, splitEditor, duplicateFile, downloadFile, deleteFile, deleteFolder, copyPath]);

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
        { label: 'Copy Path', onClick: () => copyPath(p, false) },
      ]),
    ]);
  }, [ctx, closeTab, downloadFile, copyPath]);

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
      { id: 'file.new', category: 'File', title: 'File: New File…', kbd: 'Ctrl+N', icon: <IconFiles width={13} height={13} />, action: () => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal({ prefix: '', n: Date.now() }); } },
      { id: 'room.template', category: 'File', title: 'File: New Room from Template…', action: () => setPalette('templates') },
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
      const t = e.target;
      const inInput = !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.isContentEditable && !t.closest?.('.cm-editor'))));
      const inTerminal = !!t?.closest?.('.term');
      const inSearch = !!t?.closest?.('.search-view');
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      if (e.key === 'Escape') {
        if (e.defaultPrevented || ctx.menu || loginOpen) return;
        if (palette) { e.preventDefault(); setPalette(null); return; }
        if (inInput || inTerminal) return;
        if (zen) { e.preventDefault(); setZen(false); return; }
        if (notifCenterOpen) { e.preventDefault(); setNotifCenterOpen(false); return; }
        return;
      }

      // Ctrl+K chord → Z (zen)
      if (mod && !e.shiftKey && !e.altKey && k === 'k') {
        if (inInput || inTerminal) return;
        e.preventDefault();
        chordRef.current = Date.now();
        return;
      }
      if (chordRef.current) {
        const within = Date.now() - chordRef.current < 1600;
        const isModOnly = e.key === 'Control' || e.key === 'Meta' || e.key === 'Shift' || e.key === 'Alt';
        if (!isModOnly) {
          chordRef.current = 0;
          if (within && !mod && !e.altKey && k === 'z' && !inInput && !inTerminal) {
            e.preventDefault();
            setZen((v) => !v);
            return;
          }
        }
      }

      if (e.key === 'F5') { e.preventDefault(); run(); return; }
      if (e.key === 'F8') { e.preventDefault(); setPanelOpen(true); setPanelTab('problems'); checkAll(); return; }
      if (e.key === 'F2' && !inInput && !inTerminal && activePath && !activePath.startsWith('~')) {
        e.preventDefault();
        setActivityView('explorer');
        setSidebarOpen(true);
        setRenameRequest({ path: activePath, n: Date.now() });
        return;
      }

      if (!mod) {
        if (e.altKey && !inInput && !inTerminal) {
          if (k === 'z') { e.preventDefault(); setSetting('wordWrap', !settings.wordWrap); }
          if (k === 'w' && !inSearch && activePath) { e.preventDefault(); closeTab(activePath); }
        }
        return;
      }
      if (e.altKey) return;

      if (e.shiftKey) {
        if (k === 'p') { e.preventDefault(); e.stopPropagation(); setPalette('commands'); }
        else if (k === 'e') { e.preventDefault(); e.stopPropagation(); setActivityView('explorer'); setSidebarOpen(true); }
        else if (k === 'f') { e.preventDefault(); e.stopPropagation(); setActivityView('search'); setSidebarOpen(true); }
        else if (k === 'g') { e.preventDefault(); e.stopPropagation(); setActivityView('scm'); setSidebarOpen(true); }
        else if (k === 'd') { e.preventDefault(); e.stopPropagation(); setActivityView('run'); setSidebarOpen(true); }
        else if (k === 'x') { e.preventDefault(); e.stopPropagation(); setActivityView('extensions'); setSidebarOpen(true); }
        else if (k === 'o') { e.preventDefault(); e.stopPropagation(); setPalette('symbols'); }
        else if (k === 'a') { e.preventDefault(); e.stopPropagation(); setAgentOpen((v) => !v); }
        else if (k === '=' || k === '+' || e.code === 'Equal') { e.preventDefault(); e.stopPropagation(); setSetting('fontSize', Math.min(24, (settings.fontSize || 13) + 1)); }
        return;
      }

      if (k === 'p') { e.preventDefault(); e.stopPropagation(); setPalette('files'); }
      else if (k === 'g') { e.preventDefault(); e.stopPropagation(); setPalette('lines'); }
      else if (k === 'b') { e.preventDefault(); e.stopPropagation(); setSidebarOpen((v) => !v); }
      else if (k === 'j') { e.preventDefault(); e.stopPropagation(); setPanelOpen((v) => !v); }
      else if (k === '`') { e.preventDefault(); e.stopPropagation(); setPanelOpen(true); setPanelTab('terminal'); }
      else if (k === 's') { e.preventDefault(); e.stopPropagation(); saveCheckpointNow(); }
      else if (k === 'n') { e.preventDefault(); e.stopPropagation(); setActivityView('explorer'); setSidebarOpen(true); setCreateSignal({ prefix: '', n: Date.now() }); }
      else if (k === ',') { e.preventDefault(); e.stopPropagation(); openFile('~settings'); }
      else if (k === '\\') { e.preventDefault(); e.stopPropagation(); splitEditor(); }
      else if (k === '=' || k === '+') { e.preventDefault(); e.stopPropagation(); setSetting('fontSize', Math.min(24, (settings.fontSize || 13) + 1)); }
      else if (k === '-') { e.preventDefault(); e.stopPropagation(); setSetting('fontSize', Math.max(10, (settings.fontSize || 13) - 1)); }
      else if (k === 'w') { e.preventDefault(); e.stopPropagation(); if (activePath) closeTab(activePath); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [palette, zen, notifCenterOpen, loginOpen, ctx.menu, run, checkAll, saveCheckpointNow, openFile, closeTab, splitEditor, setSetting, settings.wordWrap, settings.fontSize, activePath]);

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
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target;
      const inInput = !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.isContentEditable && !t.closest?.('.cm-editor'))));
      const inTerminal = !!t?.closest?.('.term');
      if (palette || ctx.menu || loginOpen || notifCenterOpen || zen || inInput || inTerminal) return;
      const now = Date.now();
      if (now - last < 450 && room.aiAgents.some((a) => a.state === 'working')) {
        room.aiAgents.filter((a) => a.state === 'working').forEach((a) => room.stopAgent(a.id));
        notif.notify('All agents stopped.');
      }
      last = now;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room.aiAgents, room.stopAgent, notif, palette, ctx.menu, loginOpen, notifCenterOpen, zen]);

  // ---------- resizers ----------
  const startPanelResize = useCallback((e) => {
    if (panelMax) return;
    e.preventDefault();
    if (resizeCleanupRef.current) resizeCleanupRef.current();
    const onMove = (ev) => {
      setPanelH(Math.min(Math.max(window.innerHeight - ev.clientY - 26, 80), window.innerHeight * 0.75));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, [panelMax]);

  const startSidebarResize = useCallback((e) => {
    e.preventDefault();
    if (resizeCleanupRef.current) resizeCleanupRef.current();
    const onMove = (ev) => {
      setSidebarW(Math.min(Math.max(ev.clientX - 48, 170), Math.min(520, window.innerWidth - 400)));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, []);

  // ---------- derived ----------
  const aiPeer = room.peers.find((p) => p.ai);
  const openEditors = groups.flatMap((g, gi) => g.tabs.map((p) => ({ path: p, group: gi, activeGroup: safeActiveGroup })));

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
          onOpen={(p) => openFile(p, safeActiveGroup)}
          onCloseTab={(p, g) => closeTab(p, g)}
          onActivateGroup={activateGroup}
          onCreate={createFile}
          onRename={renameFile}
          onImportFiles={importFiles}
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
          onOpen={(p) => openFile(p, safeActiveGroup)}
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
          onOpen={(p) => openFile(p, safeActiveGroup)}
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
    const isReal = !!(active && !active.startsWith('~'));
    const showWelcome = grp.tabs.length === 0;
    const gm = groupMeta[gi];
    const gmValid = isReal && gm && gm.path === active;
    const grpCursor = gmValid ? (gm.cursor || { line: 1, col: 1 }) : { line: 1, col: 1 };
    const grpSymbols = gmValid ? (gm.symbols || []) : [];
    const grpCursors = isReal ? (cursorsByFile[active] || []) : [];
    const grpAnnotations = isReal ? (annotationsByFile[active] || []) : [];
    return (
      <div
        className="editor-group"
        key={gi}
        onMouseDownCapture={() => { if (activeGroupRef.current !== gi) setActiveGroup(gi); }}
        onFocus={() => { if (activeGroupRef.current !== gi) setActiveGroup(gi); }}
      >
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
          onPreview={() => window.open(`/api/preview?room=${encodeURIComponent(roomName)}&path=${encodeURIComponent(active)}`, '_blank', 'noopener,noreferrer')}
          onTabCtx={(e, p) => tabCtxMenu(e, p, gi)}
          isHtml={!!active && (active.endsWith('.html') || active.endsWith('.htm'))}
        />
        <Breadcrumbs
          roomName={roomName}
          path={active}
          symbols={grpSymbols}
          cursorLine={grpCursor.line}
          onJump={jumpToLine}
          onPickFile={() => setPalette('files')}
          files={room.files}
          presence={(
            <PresenceBar
              cursors={grpCursors}
              followingId={followingId}
              onFollow={followPeer}
              onUnfollow={() => {
                if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
                setFollowingId(null);
                lastFollowPosRef.current = '';
              }}
            />
          )}
        />
        <div className="editor-wrap" onContextMenu={(e) => { if (isReal) { e.preventDefault(); editorCtxMenu(e); } }}>
          {active === '~settings' ? (
            <SettingsEditor settings={settings} onSet={setSetting} aiConfig={room.aiConfig} onRefreshAI={room.refreshAI} />
          ) : active === '~welcome' ? (
            <WelcomeTab
              roomName={roomName}
              files={room.files}
              onNewFile={() => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal({ prefix: '', n: Date.now() }); }}
              onOpenPalette={(m) => setPalette(m || 'files')}
              onRun={() => run()}
              onAgent={() => setAgentOpen(true)}
              onSettings={() => openFile('~settings')}
              onOpenFile={openFile}
              peers={room.peers.filter((p) => p.clientId !== room.awarenessState?.clientID || p.ai)}
              demoActive={room.demoActive}
              onToggleDemo={handleToggleDemo}
              onOpenTemplate={openTemplate}
            />
          ) : active ? (
            <>
              <Editor
                key={`${gi}-${active}`}
                doc={room.docState}
                awareness={room.awarenessState}
                path={active}
                settings={settings}
                liveMark={live.marks[active]}
                annotations={grpAnnotations}
                onReady={(p, view) => onEditorReady(p, view, gi)}
                onDispose={(p, view) => onEditorDispose(p, view, gi)}
                onCursor={(c) => onEditorCursor(c, gi, active)}
                onSelection={(s) => onEditorSelection(s, gi, active)}
                onSymbols={(syms) => onEditorSymbols(syms, active, gi)}
              />
              <EditingChip
                typing={live.typing[active]}
                cursors={grpCursors}
                agentBusy={agentBusy}
                aiPeer={aiPeer}
                activePath={active}
              />
            </>
          ) : showWelcome ? (
            <WelcomeTab
              roomName={roomName}
              files={room.files}
              onNewFile={() => { setActivityView('explorer'); setSidebarOpen(true); setCreateSignal({ prefix: '', n: Date.now() }); }}
              onOpenPalette={(m) => setPalette(m || 'files')}
              onRun={() => run()}
              onAgent={() => setAgentOpen(true)}
              onSettings={() => openFile('~settings')}
              onOpenFile={openFile}
              peers={room.peers.filter((p) => p.clientId !== room.awarenessState?.clientID || p.ai)}
              demoActive={room.demoActive}
              onToggleDemo={handleToggleDemo}
              onOpenTemplate={openTemplate}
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
          onAccount={handleAccount}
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
              peers={room.peers.map((p) => {
                const match = allPeerCursors.find((c) => c.clientId === p.clientId);
                return match?.line ? { ...p, line: match.line } : p;
              })}
              onJump={(p, l) => jumpToLine(p, l)}
            />
          ) : null}
          <div className="groups-row">
            {groups.map(renderGroup)}
          </div>

          <div className="panel-resizer" onPointerDown={startPanelResize} style={{ display: panelOpen && !zen && !panelMax ? 'block' : 'none' }} />
          <div className={`panel ${panelOpen ? '' : 'collapsed'}`} style={panelOpen ? { height: panelMax ? '70vh' : panelH } : undefined}>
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
            <div className="panel-body">
              {panelTabs.map(([id]) => (
                <div key={id} style={{ display: panelTab === id ? 'flex' : 'none', flex: 1, minHeight: 0, flexDirection: 'column' }}>
                  {id === 'live' ? (
                    <LivePanel events={live.events} agentActions={room.agentActions} onOpen={(p, l) => jumpToLine(p, l)} />
                  ) : null}
                  {id === 'terminal' ? <Terminal room={roomName} actor={user.name} events={room.terminalEvents} injected={terminalFeed} /> : null}
                  {id === 'output' ? <div className="panel-scroll"><OutputPanel execs={room.execs} onRun={() => run()} activeFile={activePath} /></div> : null}
                  {id === 'problems' ? (
                    <ProblemsPanel problems={problems} checking={checking} onRefresh={() => checkProblems(activePath)} onOpen={(p) => openFile(p, safeActiveGroup)} onJump={jumpToLine} />
                  ) : null}
                  {id === 'review' ? <div className="panel-scroll"><AgentReview review={review} onRevert={revertFile} onOpen={(p) => openFile(p, safeActiveGroup)} /></div> : null}
                  {id === 'diff' ? (
                    <div className="panel-scroll"><DiffPanel checkpoints={room.checkpoints} current={currentContent} selectedId={selectedDiffId} onSelectId={setSelectedDiffId} /></div>
                  ) : null}
                  {id === 'replay' ? <ReplayPanel room={roomName} tick={room.replayTick} /> : null}
                </div>
              ))}
            </div>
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
                  onSpawn={spawnAgentSafe}
                  onStop={room.stopAgent}
                  onSetActive={(next) => {
                    fetch('/api/ai/providers', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ active: next }),
                    })
                      .then((res) => {
                        if (res.status === 401) {
                          setLoginOpen(true);
                          throw new Error('sign in required');
                        }
                        if (!res.ok) throw new Error(`save failed (${res.status})`);
                        return room.refreshAI();
                      })
                      .catch((e) => notif.notify(`Failed to switch active provider: ${e.message}`, { severity: 'error' }));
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
              onNotify={(msg) => notif.notify(msg, { severity: 'warn' })}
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
        notifCount={notif.center.length}
        voice={room.voice}
        onJoinVoice={async () => {
          const ok = await room.joinVoice?.();
          if (!ok) notif.notify('Microphone unavailable — check browser permissions.', { severity: 'warn' });
        }}
        accountName={account?.username || null}
        onOpenLogin={() => setLoginOpen(true)}
        liveCount={live.events.length}
        demoActive={room.demoActive}
        selfId={room.awarenessState?.clientID}
        onToggleDemo={handleToggleDemo}
        onCopyLink={copyLink}
        onOpenScm={() => { setActivityView('scm'); setSidebarOpen(true); }}
        onSaveCheckpoint={() => saveCheckpointNow()}
        onOpenProblems={() => { setPanelOpen(true); setPanelTab('problems'); }}
        onCycleTabSize={() => setSetting('tabSize', settings.tabSize === 2 ? 4 : settings.tabSize === 4 ? 8 : 2)}
        onToggleAutoReply={() => setSetting('autoReply', !settings.autoReply)}
        onToggleAgent={() => setAgentOpen((v) => !v)}
        onBell={() => setNotifCenterOpen((v) => !v)}
        onOpenPalette={() => setPalette('commands')}
        onAccount={handleAccount}
      />

      {palette ? (
        <CommandPalette
          initialMode={palette}
          commands={commands}
          files={room.files}
          symbols={activeFilePath ? symbols : []}
          activeFile={activeFilePath}
          currentTheme={settings.theme}
          onSetTheme={(id) => setSetting('theme', id)}
          onOpenFile={(p) => openFile(p, safeActiveGroup)}
          onClose={() => setPalette(null)}
          onJumpLine={jumpToLine}
          templates={templates}
          onOpenTemplate={openTemplate}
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
