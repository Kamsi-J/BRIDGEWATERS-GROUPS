import { useEffect, useRef, useState } from 'react';
import { db } from '../db/db';
import { ticketsFor } from '../db/sales';
import type { Sale, Ticket } from '../domain/types';
import { printSale, resolveUncertain, type Progress } from '../print/runner';
import { printer } from '../printer';
import { stamp } from '../printer/escpos';

type Phase = 'loading' | 'idle' | 'printing' | 'done' | 'failed' | 'blocked';

interface Props {
  saleId: string;
  /** true right after payment; false when reopening an order the till didn't finish (startup recovery). */
  autoStart: boolean;
  onClose: (printedAll: boolean) => void;
}

const STATUS_LABEL: Record<Ticket['printStatus'], string> = {
  queued: 'Waiting', printing: 'Printing', printed: 'Printed', failed: 'Not printed', uncertain: 'Check',
};

export function PrintModal({ saleId, autoStart, onClose }: Props) {
  const [sale, setSale] = useState<Sale | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [phase, setPhase] = useState<Phase>('loading');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const refresh = async () => {
    const ts = await ticketsFor(saleId);
    setTickets(ts);
    return ts;
  };

  const run = async () => {
    setPhase('printing');
    setError(null);
    try {
      const out = await printSale(saleId, printer, (p) => { setProgress(p); void refresh(); });
      await refresh();
      if (out.kind === 'done') {
        setPhase('done');
        setTimeout(() => onClose(true), 900);
      } else if (out.kind === 'failed') {
        setError(out.error);
        setPhase('failed');
      } else {
        setPhase('blocked');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase('failed');
    }
  };

  useEffect(() => {
    if (started.current) return; // React may run effects twice in development; never print twice.
    started.current = true;
    (async () => {
      setSale((await db.sales.get(saleId)) ?? null);
      const ts = await refresh();
      if (autoStart) return run();
      setPhase(ts.some((t) => t.printStatus === 'uncertain') ? 'blocked' : 'idle');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saleId]);

  const total = tickets.length;
  const printed = tickets.filter((t) => t.printStatus === 'printed').length;
  const remaining = total - printed;
  const uncertain = tickets.filter((t) => t.printStatus === 'uncertain');
  const failedAt = tickets.find((t) => t.printStatus === 'failed');
  const pct = total ? Math.round(((progress?.done ?? printed) / total) * 100) : 0;

  const answer = async (t: Ticket, cameOut: boolean) => {
    await resolveUncertain(t.id, cameOut);
    const ts = await refresh();
    if (!ts.some((x) => x.printStatus === 'uncertain')) setPhase('idle');
  };

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Printing tickets">
      <div className="modal">
        {phase === 'printing' && <>
          <h2>Printing tickets</h2>
          <p className="muted">
            {progress?.current ? `Ticket ${progress.current.seq} of ${total}: ${progress.current.rideName}` : `${printed} of ${total} printed`}
          </p>
          <div className="progress"><div style={{ width: pct + '%' }} /></div>
        </>}

        {phase === 'done' && <>
          <h2>All {total} tickets printed</h2>
          <div className="state ok">Hand the tickets over. If any didn't come out, press <strong>Tickets didn't come out?</strong></div>
        </>}

        {phase === 'failed' && <>
          <h2>Printing stopped</h2>
          <div className="state bad">
            {failedAt ? `Ticket ${failedAt.seq} of ${total} (${failedAt.serialNo}) did not print.` : 'The printer did not respond.'}
            {' '}{printed} of {total} printed.
          </div>
          <p>Check the printer is switched on, the cover is shut and there is paper. Then press <strong>Try again</strong>. Only the missing tickets will print.</p>
          {error && <p className="muted">Detail: {error}</p>}
        </>}

        {phase === 'idle' && <>
          <h2>Order not finished</h2>
          <p>
            {sale && <>Order from {stamp(new Date(sale.createdAtDevice))}. </>}
            {printed} of {total} tickets printed. {remaining} still to print.
          </p>
          <p className="muted">The sale is saved. Finish printing for this customer, or leave it for now. The till will remind you.</p>
        </>}

        {phase === 'blocked' && <>
          <h2>Check the last ticket</h2>
          <p>The till stopped while printing. Look at the ticket{uncertain.length > 1 ? 's' : ''} below. Did {uncertain.length > 1 ? 'they' : 'it'} come out complete and readable?</p>
        </>}

        {phase !== 'printing' && phase !== 'loading' && (
          <div className="tlist">
            {tickets.map((t) => (
              <div key={t.id} className="trow">
                <span className="serial">{t.serialNo}</span>
                <span>{t.seq}. {t.rideName}</span>
                {t.printStatus === 'uncertain' ? (
                  <span className="ask">
                    <button onClick={() => answer(t, true)}>Came out</button>
                    <button onClick={() => answer(t, false)}>Reprint</button>
                  </span>
                ) : (
                  <span className={'st ' + t.printStatus}>{STATUS_LABEL[t.printStatus]}</span>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="foot">
          {(phase === 'failed' || phase === 'idle') && <button onClick={() => onClose(false)}>Leave for now</button>}
          {phase === 'failed' && <button className="primary" onClick={run}>Try again</button>}
          {phase === 'idle' && remaining > 0 && <button className="primary" onClick={run}>Print {remaining} ticket{remaining === 1 ? '' : 's'}</button>}
          {phase === 'idle' && remaining === 0 && <button className="primary" onClick={run}>Finish</button>}
        </div>
      </div>
    </div>
  );
}
