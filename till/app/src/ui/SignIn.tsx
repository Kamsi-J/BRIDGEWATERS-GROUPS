import { useEffect, useState, type FormEvent, type PointerEventHandler } from 'react';
import { signIn, takeNotice } from '../auth/auth';
import { supabaseAuth } from '../sync/supabase';
import { APP_VERSION } from '../updates';
import { WEB } from '../web';

interface Props {
  tillId: string;
  /** Hold "Till 1" for 3 seconds to reach the supervisor screen, as on the selling screen. */
  onHoldStart: PointerEventHandler;
  onHoldEnd: PointerEventHandler;
}

/** The first screen: each sales person signs in with their portal email and password. */
export function SignIn({ tillId, onHoldStart, onHoldEnd }: Props) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice] = useState(() => takeNotice());
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await signIn(supabaseAuth, email, password, navigator.onLine);
      // The app switches to the selling screen when the cashier changes.
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <div className="signin-brand">
        <div className="signin-park">
          <img src={`${import.meta.env.BASE_URL}brand/oaklands-mark.png`} alt="" />
          <div>
            <div className="the">The Oaklands</div>
            <div className="kind">Amusement Park</div>
          </div>
        </div>
        <h1>Ticketing</h1>
        <p>Sign in with your work email and password to start selling. Every ticket you sell carries your name.</p>
        <div className="signin-group">
          <img src={`${import.meta.env.BASE_URL}brand/bridgewaters-white.png`} alt="Bridge Waters" />
          <span>A Bridge Waters property</span>
        </div>
      </div>

      <div className="signin-form">
        <form onSubmit={submit} noValidate>
          <h2>Sign in</h2>
          <p className="sub">Use the email and password you use for the staff portal.</p>
          {notice && <div className="state warn" role="status">{notice}</div>}
          {!online && (
            <div className="state warn" role="status">
              No internet. You can still sign in if you have signed in on this till before.
            </div>
          )}
          <label>
            Work email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" autoFocus
              placeholder="you@bridgewaters.com" />
          </label>
          <label>
            Password
            <span className="pw">
              <input type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
                autoComplete="off" placeholder="At least 8 characters" />
              <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide password' : 'Show password'}>
                {show ? 'Hide' : 'Show'}
              </button>
            </span>
          </label>
          {error && <div className="state bad" role="alert">{error}</div>}
          <button className="primary go" type="submit" disabled={busy || !email || !password}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="help">No account, or forgot your password? Ask Admin to set it up on the Staff page of the portal.</p>
          {WEB && <p className="help"><a href="../events.html">← Back to the Bridge Waters portal</a></p>}
        </form>
        <div className="signin-foot">
          <span className="till" onPointerDown={onHoldStart} onPointerUp={onHoldEnd} onPointerLeave={onHoldEnd}>
            {WEB ? 'Web till' : `Till ${tillId.replace(/^T/, '')}`}
          </span>
          <span>v{APP_VERSION}</span>
        </div>
      </div>
    </div>
  );
}
