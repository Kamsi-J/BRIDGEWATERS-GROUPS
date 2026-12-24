import { useEffect, useReducer } from 'react';
import { simulated } from '../printer';
import { decodeEscPos } from '../printer/decode';

/** Browser-only stand-in for the VEEDA R7S, with switches to recreate printer problems. */
export function SimulatorPanel() {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => simulated.onChange(rerender), []);
  const f = simulated.faults;
  const recent = simulated.printed.slice(-8).reverse();

  return (
    <details className="sim">
      <summary>Printer simulator · {simulated.printed.length} printed{simulated.heldCount ? ` · ${simulated.heldCount} waiting for paper` : ''}</summary>
      <div className="body">
        <label><input type="checkbox" checked={f.paperOut} onChange={(e) => simulated.setFaults({ paperOut: e.target.checked })} /> Paper out (tickets wait inside)</label>
        <label><input type="checkbox" checked={f.offline} onChange={(e) => simulated.setFaults({ offline: e.target.checked })} /> Printer off (every print fails)</label>
        <label>
          <button onClick={() => simulated.setFaults({ failNext: f.failNext + 1 })}>Jam next ticket</button>
          {f.failNext > 0 && <span>{f.failNext} queued</span>}
        </label>
        <label>Speed
          <select value={f.delayMs} onChange={(e) => simulated.setFaults({ delayMs: Number(e.target.value) })}>
            <option value={50}>Fast</option><option value={250}>Normal</option><option value={1000}>Slow</option>
          </select>
          <span className="spacer" />
          <button onClick={() => simulated.clearTray()}>Clear tray</button>
        </label>
        <div className="tray">
          {recent.map((p, i) => (
            <div key={simulated.printed.length - i} className={'paper' + (p.heldForPaper ? ' held' : '')}>
              {decodeEscPos(p.bytes).join('\n')}
            </div>
          ))}
        </div>
      </div>
    </details>
  );
}
