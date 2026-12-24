'use client';

import { IconSparkle } from './Icons.jsx';

// A peer's presence token: colour-coded initials (or a sparkle for the AI),
// an optional live ring, and an online dot. Used in the status bar, the
// explorer, tabs, the editor presence rail and the live activity feed.
export default function PeerAvatar({
  name = 'Guest', color = '#7c6bff', ai = false, size = 'md',
  live = false, dot = false, onClick, title, style, className = '',
}) {
  const cleaned = String(name ?? '').trim();
  const initials = ai
    ? <IconSparkle width={size === 'lg' ? 14 : size === 'sm' ? 9 : 11} height={size === 'lg' ? 14 : size === 'sm' ? 9 : 11} />
    : (cleaned || '?').slice(0, 2).toUpperCase();
  const label = title || `${cleaned || (ai ? 'AI agent' : 'Guest')}${ai ? ' (AI agent)' : ''}`;

  return (
    <span
      className={`peer-avatar ${size} ${ai ? 'ai' : ''} ${live ? 'live' : ''} ${onClick ? 'clickable' : ''} ${className}`}
      style={{ '--peer-color': color, ...style }}
      title={label}
      aria-label={ai || onClick ? label : undefined}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(e); } } : undefined}
    >
      {live ? <span className="ring" /> : null}
      {initials}
      {dot ? <span className="dot" /> : null}
    </span>
  );
}
