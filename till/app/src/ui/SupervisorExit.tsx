import { useEffect, useState } from 'react';
import { db, getTillId } from '../db/db';
import { quitTill } from '../kiosk';
import { connectTill, connectedEmail, disconnectTill } from '../sync/supabase';

/**
 * Supervisor screen. Opened by holding "Till 1" in the top bar for 3 seconds, or Ctrl+Shift+Q.
 * Behind the PIN: connect the till to the office (portal), or close the till.
 * Placeholder PIN until supervisor sign-in arrives in phase 3.
 */
export const SUPERVISOR_PIN = '2580';

interface Props { onCancel: () => void; onConnected: () => void }

export function SupervisorExit({ onCancel, onConnected }: Props) {
  const [pin, setPin] = useState('');
  const [wrong, setWrong] = useState(false);
  const [step, setStep] = useState<'pin' | 'menu' | 'connect'>('pin');

  const press = (k: string) => {
    setWrong(false);
    if (k === 'del') return setPin((p) => p.slice(0, -1));
    const next = (pin + k).slice(0, 8);
    setPin(next);
    if (next.length === SUPERVISOR_PIN.length) {
      if (next === SUPERVISOR_PIN) setStep('menu');
      else { setWrong(true); setPin(''); }
    }
  };

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Supervisor">
      <div className={'modal' + (step === 'pin' ? ' pinpad' : '')}>
        {step === 'pin' && <>
          <h2>Supervisor</h2>
          <p className="muted">Enter the supervisor PIN.</p>
          <div className={'pin' + (wrong ? ' wrong' : '')} aria-live="polite">
            {wrong ? 'Wrong PIN' : '•'.repeat(pin.length) || '\u00a0'}
          </div>
          <div className="keys">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].map((k, i) =>
              k ? <button key={i} onClick={() => press(k)} aria-label={k === 'del' ? 'Delete' : k}>{k === 'del' ? '⌫' : k}</button>
                : <span key={i} />)}
          </div>
          <div className="foot"><button onClick={onCancel}>Cancel</button></div>
        </>}

        {step === 'menu' && <>
          <h2>Supervisor</h2>
          <div className="menu">
            <button onClick={() => setStep('connect')}>
              <strong>Connect to the office</strong>
              <span>Sign the till in so sales upload to the portal and prices come down.</span>
            </button>
            <button onClick={() => void quitTill()}>
              <strong>Close the till</strong>
              <span>Sales are saved; the till opens again where it left off.</span>
            </button>
          </div>
          <div className="foot"><button onClick={onCancel}>Back to selling</button></div>
        </>}

        {step === 'connect' && <ConnectForm onDone={() => { onConnected(); onCancel(); }} onBack={() => setStep('menu')} />}
      </div>
    </div>
  );
}

function ConnectForm({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [tillNo, setTillNo] = useState('1');
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void connectedEmail().then(setCurrent).catch(() => setCurrent(null));
    void getTillId().then((t) => setTillNo(t.replace(/^T/, '')));
  }, []);

  const connect = async () => {
    setBusy(true); setError(null);
    try {
      const n = Number(tillNo);
      if (!Number.isInteger(n) || n < 1 || n > 9) throw new Error('Till number must be 1 to 9');
      await connectTill(email.trim(), password);
      await db.meta.put({ key: 'tillId', value: `T${n}` });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try { await disconnectTill(); setCurrent(null); } finally { setBusy(false); }
  };

  return <>
    <h2>Connect to the office</h2>
    {current ? <>
      <div className="state ok">Connected as {current}.</div>
      <p className="muted">Sales upload whenever there is internet. To use a different account, disconnect first.</p>
      <div className="foot">
        <button onClick={onBack}>Back</button>
        <button onClick={disconnect} disabled={busy}>Disconnect</button>
      </div>
    </> : <>
      <p className="muted">Use the till's own account (role "Park till"), created by Admin on the Staff page of the portal. After connecting, Admin or MD approves this till on the Approved phones page.</p>
      <div className="form">
        <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" /></label>
        <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" /></label>
        <label>Till number<input inputMode="numeric" value={tillNo} onChange={(e) => setTillNo(e.target.value.replace(/\D/g, '').slice(0, 1))} /></label>
      </div>
      {error && <div className="state bad">{error}</div>}
      <p className="muted">Needs internet now. Selling carries on without it afterwards.</p>
      <div className="foot">
        <button onClick={onBack}>Back</button>
        <button className="primary" disabled={busy || !email || !password} onClick={connect}>{busy ? 'Connecting…' : 'Connect'}</button>
      </div>
    </>}
  </>;
}
