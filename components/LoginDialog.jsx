'use client';

import { useState } from 'react';
import { IconRocket, IconClose } from './Icons.jsx';

// Account dialog: sign in, create an account, or continue as a guest.
// Identity decides your name + colour in the room and persists via an
// httpOnly session cookie.
export default function LoginDialog({ open, onClose, onAuth }) {
  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!open) return null;

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (data.ok && data.user) {
        onAuth?.(data.user);
        onClose?.();
      } else {
        setError(data.error || 'Something went wrong');
      }
    } catch (e) {
      setError(e.message);
    }
    setBusy(false);
  };

  return (
    <div className="login-overlay">
      <div className="login-card">
        <div className="login-head">
          <span className="tb-logo"><IconRocket width={13} height={13} /></span>
          <span className="login-title">CloudStudio</span>
          <button className="icon-btn" title="Continue as guest" onClick={() => { onClose?.(); }}>
            <IconClose width={13} height={13} />
          </button>
        </div>
        <div className="login-modes">
          <button className={`mode ${mode === 'login' ? 'on' : ''}`} onClick={() => { setMode('login'); setError(''); }}>Sign in</button>
          <button className={`mode ${mode === 'register' ? 'on' : ''}`} onClick={() => { setMode('register'); setError(''); }}>Create account</button>
        </div>
        <div className="login-form">
          <input
            autoFocus
            placeholder="username"
            value={username}
            spellCheck={false}
            onChange={(e) => setUsername(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
          />
          <input
            type="password"
            placeholder="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
          />
          {error ? <div className="login-error">{error}</div> : null}
          <button className="btn primary" onClick={submit} disabled={busy || !username.trim() || !password}>
            {busy ? '…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </div>
        <div className="login-note">
          An account pins your name, colour and identity across rooms. Guests are welcome too —
          you can always sign in later from the account button in the activity bar.
        </div>
      </div>
    </div>
  );
}
