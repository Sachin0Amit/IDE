'use client';

import {
  IconFiles, IconSearch, IconGitBranch, IconDebug, IconExtensions, IconHistory,
  IconGear, IconSparkle,
} from './Icons.jsx';

// VS Code activity bar: explorer / search / scm / run / extensions / timeline,
// agent toggle, account + settings at the bottom.
const VIEWS = [
  { id: 'explorer', label: 'Explorer (Ctrl+Shift+E)', Icon: IconFiles },
  { id: 'search', label: 'Search (Ctrl+Shift+F)', Icon: IconSearch },
  { id: 'scm', label: 'Source Control (Ctrl+Shift+G)', Icon: IconGitBranch, badge: 'scm' },
  { id: 'run', label: 'Run and Debug (Ctrl+Shift+D)', Icon: IconDebug },
  { id: 'extensions', label: 'Extensions (Ctrl+Shift+X)', Icon: IconExtensions },
  { id: 'timeline', label: 'Timeline — local history', Icon: IconHistory },
];

export default function ActivityBar({
  view, sidebarOpen, onView, badges = {}, agentOpen, onToggleAgent, user, onSettings, onAccount,
}) {
  return (
    <nav className="activitybar">
      {VIEWS.map(({ id, label, Icon, badge }) => (
        <button
          key={id}
          className={`act ${view === id && sidebarOpen ? 'on' : ''}`}
          title={label}
          aria-label={label}
          onClick={() => onView(id)}
        >
          <Icon width={24} height={24} />
          {badges[badge] > 0 ? <span className={`act-badge ${badge === 'scm' ? 'dirty' : ''}`}>{badges[badge]}</span> : null}
        </button>
      ))}
      <div className="act-spacer" />
      <button className={`act ai ${agentOpen ? 'on' : ''}`} title="Agent Manager (Ctrl+Shift+A)" aria-label="Agent Manager" onClick={onToggleAgent}>
        <IconSparkle width={24} height={24} />
      </button>
      <button className="act" title={`Signed in as ${user?.name || 'peer'}`} aria-label={`Account: ${user?.name || 'peer'}`} onClick={onAccount}>
        <span style={{
          width: 26, height: 26, borderRadius: '50%', background: user?.color || '#007acc',
          color: '#fff', fontSize: 11, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          {(user?.name || 'P').slice(0, 2).toUpperCase()}
        </span>
      </button>
      <button className="act" title="Manage (Settings, Keyboard Shortcuts)" aria-label="Settings" onClick={onSettings}>
        <IconGear width={24} height={24} />
      </button>
    </nav>
  );
}
