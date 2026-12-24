import { useState } from 'react';
import { naira } from '../domain/catalog';
import type { Tender } from '../domain/types';

interface Props {
  total: number;
  ticketCount: number;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (tender: Tender, cashTendered: number | null) => void;
}

const TENDERS: { id: Tender; label: string; confirm: string }[] = [
  { id: 'cash', label: 'Cash', confirm: '' },
  { id: 'pos', label: 'POS card', confirm: 'The POS terminal shows APPROVED' },
  { id: 'transfer', label: 'Transfer', confirm: 'The transfer has arrived in the park account' },
];

/** Quick cash buttons: exact, then the next round notes above the total. */
function quickAmounts(total: number) {
  const set = new Set<number>([total]);
  for (const step of [1000, 5000, 10000]) set.add(Math.ceil(total / step) * step);
  return [...set].filter((n) => n >= total).sort((a, b) => a - b).slice(0, 4);
}

export function PayModal({ total, ticketCount, busy, error, onCancel, onConfirm }: Props) {
  const [tender, setTender] = useState<Tender | null>(null);
  const [cash, setCash] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  const cashNum = cash === '' ? null : Number(cash.replace(/[^\d]/g, ''));
  const change = cashNum == null ? null : cashNum - total;
  const ready = !busy && tender != null && (tender === 'cash' ? change != null && change >= 0 : confirmed);
  const t = TENDERS.find((x) => x.id === tender);

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Take payment">
      <div className="modal">
        <h2>Take payment</h2>
        <div className="sumline"><span>{ticketCount} ticket{ticketCount === 1 ? '' : 's'}</span><strong>{naira(total)}</strong></div>

        <div className="tenders">
          {TENDERS.map((x) => (
            <button key={x.id} className={tender === x.id ? 'on' : ''} onClick={() => { setTender(x.id); setConfirmed(false); }}>
              {x.label}
            </button>
          ))}
        </div>

        {tender === 'cash' && (
          <div className="cash">
            <label htmlFor="cash">Cash received</label>
            <input id="cash" inputMode="numeric" autoFocus value={cash} placeholder="0"
              onChange={(e) => setCash(e.target.value.replace(/[^\d]/g, ''))} />
            <div className="quick">
              {quickAmounts(total).map((n) => <button key={n} onClick={() => setCash(String(n))}>{naira(n)}</button>)}
            </div>
            {change != null && (
              <div className={'change' + (change < 0 ? ' short' : '')}>
                {change < 0 ? `Short by ${naira(-change)}` : `Change: ${naira(change)}`}
              </div>
            )}
          </div>
        )}

        {t && tender !== 'cash' && (
          <label className="confirm">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            {t.confirm}
          </label>
        )}

        {error && <div className="state bad">{error}</div>}

        <div className="foot">
          <button onClick={onCancel} disabled={busy}>Back</button>
          <button className="primary" disabled={!ready} onClick={() => onConfirm(tender!, tender === 'cash' ? cashNum : null)}>
            {busy ? 'Saving…' : 'Done, print tickets'}
          </button>
        </div>
      </div>
    </div>
  );
}
