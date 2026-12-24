import { useEffect, useState } from 'react';
import { APP_VERSION, installUpdate } from '../updates';

const COUNTDOWN = 20;

/**
 * Shown only when the till is idle (no order on screen, nothing printing). Installs by itself after
 * 20 seconds so it happens even if nobody touches the till; "Not now" puts it off until the next check.
 */
export function UpdateModal({ version, onLater }: { version: string; onLater: () => void }) {
  const [left, setLeft] = useState(COUNTDOWN);
  const [phase, setPhase] = useState<'ask' | 'installing' | 'failed'>('ask');
  const [error, setError] = useState('');

  const install = async () => {
    setPhase('installing');
    try {
      await installUpdate(); // on success the installer closes the till, so this rarely returns
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase('failed');
    }
  };

  useEffect(() => {
    if (phase !== 'ask') return;
    if (left <= 0) { void install(); return; }
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left, phase]);

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Till update">
      <div className="modal">
        {phase === 'ask' && <>
          <h2>Till update ready</h2>
          <p>Version {version} is ready (this till has {APP_VERSION}). Updating takes about a minute; the till closes and opens again by itself. Sales are kept.</p>
          <p className="muted">Starting in {left} seconds.</p>
          <div className="foot">
            <button onClick={onLater}>Not now</button>
            <button className="primary" onClick={install}>Update now</button>
          </div>
        </>}
        {phase === 'installing' && <>
          <h2>Updating the till</h2>
          <p>Downloading and installing version {version}. <strong>Don't switch the laptop off.</strong> The till opens again when it's done.</p>
          <div className="progress indeterminate"><div /></div>
        </>}
        {phase === 'failed' && <>
          <h2>Update didn't work</h2>
          <div className="state bad">The till is fine and still on version {APP_VERSION}. It will try again later.</div>
          <p className="muted">Detail: {error}</p>
          <div className="foot"><button className="primary" onClick={onLater}>Back to selling</button></div>
        </>}
      </div>
    </div>
  );
}
