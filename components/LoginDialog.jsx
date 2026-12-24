'use client';

import { useEffect, useRef, useState } from 'react';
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
  const abortRef = useRef(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setPassword('');
      setError('');
      setBusy(false);
      return undefined;
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        abortRef.current?.abort();
        abortRef.current = null;
        setPassword('');
        setError('');
        setBusy(false);
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, onClose]);

  if (!open) return null;

  const close = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPassword('');
    setError('');
    setBusy(false);
    onClose?.();
  };

  const switchMode = (next) => {
    abortRef.current?.abort();
    abortRef.current = null;
    setMode(next);
    setError('');
    setBusy(false);
  };

  const submit = async () => {
    if (busy || !username.trim() || !password) return;
    const reqMode = mode;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/auth/${reqMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (ac.signal.aborted || modeRef.current !== reqMode) return;
      if (!res.ok) {
        setError(data.error || `Request failed (${res.status})`);
      } else if (data.ok && data.user) {
        setPassword('');
        onAuth?.(data.user);
        onClose?.();
      } else {
        setError(data.error || 'Something went wrong');
      }
    } catch (e) {
      if (ac.signal.aborted || modeRef.current !== reqMode) return;
      setError(e.message);
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <div className="login-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="login-card" role="dialog" aria-modal="true" aria-labelledby="login-dialog-title">
        <div className="login-head">
          <span className="tb-logo"><IconRocket width={13} height={13} /></span>
          <span className="login-title" id="login-dialog-title">CloudStudio</span>
          <button type="button" className="icon-btn" title="Continue as guest" aria-label="Close" onClick={close}>
            <IconClose width={13} height={13} />
          </button>
        </div>
        <div className="login-modes">
          <button type="button" className={`mode ${mode === 'login' ? 'on' : ''}`} onClick={() => switchMode('login')}>Sign in</button>
          <button type="button" className={`mode ${mode === 'register' ? 'on' : ''}`} onClick={() => switchMode('register')}>Create account</button>
        </div>
        <form
          className="login-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            autoFocus
            placeholder="username"
            aria-label="Username"
            autoComplete="username"
            value={username}
            spellCheck={false}
            onChange={(e) => setUsername(e.target.value)}
          />
          <input
            type="password"
            placeholder="password"
            aria-label="Password"
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error ? <div className="login-error" role="alert">{error}</div> : null}
          <button type="submit" className="btn primary" disabled={busy || !username.trim() || !password}>
            {busy ? '…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <div className="login-note">
          An account pins your name, colour and identity across rooms. Guests are welcome too —
          you can always sign in later from the account button in the activity bar.
        </div>
      </div>
    </div>
  );
}
