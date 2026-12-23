'use client';

import { useMemo, useState } from 'react';
import { THEMES } from '../lib/themes';
import {
  IconExtensions, IconSearch, IconStar, IconSparkle, IconTerminal, IconBraces, IconFiles,
} from './Icons.jsx';

// Extensions view: a working marketplace. Theme extensions switch the
// workbench theme; feature extensions toggle real IDE features; language
// packs document the built-in syntax support.
export default function ExtensionsView({ settings, onSetSetting }) {
  const [q, setQ] = useState('');

  const all = useMemo(() => {
    const themeExts = Object.values(THEMES).map((t) => ({
      id: `theme.${t.id}`,
      name: `${t.label} Theme`,
      pub: 'CloudStudio',
      desc: `Color theme for the editor and workbench (${t.kind}). One click applies it everywhere — chrome, syntax, minimap.`,
      icon: <IconSparkle width={20} height={20} />,
      installed: settings.theme === t.id,
      installedLabel: settings.theme === t.id ? 'Active' : 'Built-in',
      action: () => onSetSetting('theme', t.id),
    }));

    const featureExts = [
      {
        id: 'feat.minimap',
        name: 'Minimap',
        pub: 'CloudStudio Built-ins',
        desc: 'Shows a code overview in the right side of the editor. Click or drag to scroll.',
        icon: <IconFiles width={20} height={20} />,
        installed: settings.minimap !== false,
        installedLabel: settings.minimap !== false ? 'Enabled' : 'Disabled',
        action: () => onSetSetting('minimap', settings.minimap === false),
      },
      {
        id: 'feat.wordwrap',
        name: 'Word Wrap',
        pub: 'CloudStudio Built-ins',
        desc: 'Wraps long lines at the viewport width instead of scrolling horizontally.',
        icon: <IconBraces width={20} height={20} />,
        installed: !!settings.wordWrap,
        installedLabel: settings.wordWrap ? 'Enabled' : 'Disabled',
        action: () => onSetSetting('wordWrap', !settings.wordWrap),
      },
      {
        id: 'feat.lines',
        name: 'Line Numbers',
        pub: 'CloudStudio Built-ins',
        desc: 'Renders the line-number gutter and highlights the active line.',
        icon: <IconBraces width={20} height={20} />,
        installed: settings.lineNumbers !== false,
        installedLabel: settings.lineNumbers !== false ? 'Enabled' : 'Disabled',
        action: () => onSetSetting('lineNumbers', settings.lineNumbers === false),
      },
      {
        id: 'feat.agent',
        name: 'AI Agent (Antigravity)',
        pub: 'CloudStudio Labs',
        desc: 'Agentic peer with its own visible cursor — edits files live, runs code, reports artifacts for review.',
        icon: <IconSparkle width={20} height={20} />,
        installed: true,
        installedLabel: 'Enabled',
        action: null,
      },
      {
        id: 'feat.terminal',
        name: 'Shared Terminal',
        pub: 'CloudStudio Labs',
        desc: 'Virtual terminal bound to the room: ls, cat, run, git status/log against the CRDT workspace.',
        icon: <IconTerminal width={20} height={20} />,
        installed: true,
        installedLabel: 'Enabled',
        action: null,
      },
    ];

    const langExts = ['JavaScript / TypeScript', 'Python', 'HTML', 'CSS', 'JSON', 'Markdown'].map((l) => ({
      id: `lang.${l}`,
      name: `${l} Language Basics`,
      pub: 'CloudStudio Built-ins',
      desc: 'Syntax highlighting, bracket matching, auto-closing and code folding for this language.',
      icon: <IconBraces width={20} height={20} />,
      installed: true,
      installedLabel: 'Enabled',
      action: null,
    }));

    return [...themeExts, ...featureExts, ...langExts];
  }, [settings, onSetSetting]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return all;
    return all.filter((x) => `${x.name} ${x.pub} ${x.desc}`.toLowerCase().includes(needle));
  }, [q, all]);

  return (
    <div className="view">
      <div className="view-head">
        <span>Extensions</span>
        <div className="view-actions">
          <span className="dim" style={{ fontSize: 11 }}>({list.length})</span>
        </div>
      </div>
      <div className="ext-search">
        <div className="search-box" style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 2, height: 26, padding: '0 6px' }}>
          <IconSearch width={13} height={13} style={{ color: 'var(--text-faint)' }} />
          <input
            value={q}
            placeholder="Search Extensions in Marketplace"
            onChange={(e) => setQ(e.target.value)}
            style={{ background: 'none', border: 'none', flex: 1, minWidth: 0, padding: 0, color: 'var(--text)' }}
            spellCheck={false}
          />
        </div>
      </div>
      <div className="ext-list">
        {list.map((x) => (
          <div key={x.id} className="ext-card" onClick={x.action || undefined} style={{ cursor: x.action ? 'pointer' : 'default' }}>
            <div className="ext-icon">{x.icon}</div>
            <div className="ext-info">
              <div className="ext-name">{x.name}</div>
              <div className="ext-pub">{x.pub}</div>
              <div className="ext-desc">{x.desc}</div>
            </div>
            <div className="ext-side">
              <button
                className={`ext-install ${x.installed ? 'enabled' : ''}`}
                disabled={!x.action}
                onClick={(e) => { e.stopPropagation(); x.action?.(); }}
              >
                {x.installed ? x.installedLabel : 'Install'}
              </button>
              <span className="ext-rating"><IconStar width={11} height={11} /> built-in</span>
            </div>
          </div>
        ))}
        {list.length === 0 ? <div className="view-empty">No matching extensions.</div> : null}
      </div>
    </div>
  );
}
