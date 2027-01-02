import { useEffect, useState, type FormEvent } from 'react';
import { db, getTillId } from '../db/db';
import { quitTill } from '../kiosk';
import { MAX_DESKTOP_TILL } from '../web';
import { checkSupervisor } from '../auth/auth';
import { supabaseAuth } from '../sync/supabase';

/**
 * Supervisor screen. Opened by holding "Till 1" for 3 seconds, or Ctrl+Shift+Q.
 * An Admin (or the MD) unlocks it with their portal email and password; without internet, only
 * an Admin who has unlocked this till before. Behind it: the till number, and closing the till.
 * Who is selling is not changed.
 */

interface Props { onCancel: () => void; onChanged: () => void }

export function SupervisorExit({ onCancel, onChanged }: Props) {
  const [step, setStep] = useState<'login' | 'menu' | 'till'>('login');
  const [admin, setAdmin] = useState('');

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Supervisor">
      <div className="modal">
        {step === 'login' && <AdminLogin onCancel={onCancel} onOk={(name) => { setAdmin(name); setStep('menu'); }} />}

        {step === 'menu' && <>
          <h2>Supervisor</h2>
          <p className="muted">Unlocked by {admin}.</p>
          <div className="menu">
            <button onClick={() => setStep('till')}>
              <strong>Till number</strong>
              <span>Each till at the park needs its own number. It goes on every ticket number.</span>
            </button>
            <button onClick={() => void quitTill()}>
              <strong>Close the till</strong>
              <span>Sales are saved; the till opens again where it left off.</span>
            </button>
          </div>
          <div className="foot"><button onClick={onCancel}>Back</button></div>
        </>}

        {step === 'till' && <TillNumber onBack={() => setStep('menu')} onSaved={() => { onChanged(); setStep('menu'); }} />}
      </div>
    </div>
  );
}

function AdminLogin({ onCancel, onOk }: { onCancel: () => void; onOk: (name: string) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      onOk(await checkSupervisor(supabaseAuth, email, password, navigator.onLine));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <h2>Supervisor</h2>
      <p className="muted">An Admin signs in with their portal email and password.</p>
      <div className="form">
        <label>Admin email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" autoFocus /></label>
        <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" /></label>
      </div>
      {error && <div className="state bad" role="alert">{error}</div>}
      <div className="foot">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button className="primary" type="submit" disabled={busy || !email || !password}>{busy ? 'Checking…' : 'Unlock'}</button>
      </div>
    </form>
  );
}

function TillNumber({ onBack, onSaved }: { onBack: () => void; onSaved: () => void }) {
  const [tillNo, setTillNo] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void getTillId().then((t) => setTillNo(t.replace(/^T/, ''))); }, []);

  const save = async () => {
    const n = Number(tillNo);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DESKTOP_TILL) return setError(`Till number must be 1 to ${MAX_DESKTOP_TILL}. Till ${MAX_DESKTOP_TILL + 1} is the web till.`);
    await db.meta.put({ key: 'tillId', value: `T${n}` });
    onSaved();
  };

  return <>
    <h2>Till number</h2>
    <p className="muted">Till 1 numbers its tickets from 100001, till 2 from 200001, and so on. Never give two tills the same number.</p>
    <div className="form">
      <label>Till number<input inputMode="numeric" value={tillNo} onChange={(e) => { setError(null); setTillNo(e.target.value.replace(/\D/g, '').slice(0, 1)); }} /></label>
    </div>
    {error && <div className="state bad">{error}</div>}
    <div className="foot">
      <button onClick={onBack}>Back</button>
      <button className="primary" onClick={save} disabled={!tillNo}>Save</button>
    </div>
  </>;
}
