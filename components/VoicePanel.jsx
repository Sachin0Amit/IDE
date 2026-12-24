'use client';

import { IconMic, IconMicOff, IconClose } from './Icons.jsx';
import PeerAvatar from './PeerAvatar';

// Floating voice-conference strip: join/leave, mute, and the avatars of
// everyone currently in the call. Audio itself flows peer-to-peer.
export function VoiceJoinButton({ joined, onJoin, onLeave, count = 0 }) {
  if (joined) return null;
  return (
    <button
      type="button"
      className="sb-item"
      title="Join the room voice call"
      aria-label={count > 0 ? `Join voice call (${count} on call)` : 'Join voice call'}
      onClick={onJoin}
    >
      <IconMic width={13} height={13} />
      {count > 0 ? `voice (${count})` : 'voice'}
    </button>
  );
}

export default function VoicePanel({ voice, onJoin, onLeave, onToggleMute, selfUser }) {
  if (!voice?.joined) return null;
  const peers = voice.peers || [];
  return (
    <div className="voice-panel">
      <div className="vp-avatars">
        <PeerAvatar
          name={selfUser?.name || 'You'}
          color={selfUser?.color}
          live={!voice.muted}
          dot
          title={voice.muted ? 'You (muted)' : 'You'}
          style={voice.muted ? { opacity: 0.55 } : undefined}
        />
        {peers.map((p) => (
          <PeerAvatar key={p.clientId} name={p.name} color={p.color} live dot title={p.name} />
        ))}
      </div>
      <span className="vp-label">
        {voice.muted ? 'muted' : 'live'} · {peers.length + 1} on call
      </span>
      <button
        type="button"
        className={`icon-btn ${voice.muted ? 'on' : ''}`}
        title={voice.muted ? 'Unmute' : 'Mute your microphone'}
        aria-label={voice.muted ? 'Unmute microphone' : 'Mute microphone'}
        aria-pressed={!!voice.muted}
        onClick={onToggleMute}
      >
        {voice.muted ? <IconMicOff width={13} height={13} /> : <IconMic width={13} height={13} />}
      </button>
      <button
        type="button"
        className="icon-btn danger"
        title="Leave the voice call"
        aria-label="Leave voice call"
        onClick={onLeave}
      >
        <IconClose width={13} height={13} />
      </button>
    </div>
  );
}
