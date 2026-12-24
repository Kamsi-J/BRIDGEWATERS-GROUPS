import { useEffect, useState } from 'react';
import { ticketsFor } from '../db/sales';
import type { Ticket } from '../domain/types';
import { reportMissing } from '../print/runner';

interface Props {
  saleId: string;
  onCancel: () => void;
  /** Tickets were put back in the queue: open printing for this sale. */
  onReprint: () => void;
}

/**
 * "Tickets didn't come out?". The VEEDA can't tell us what came out, so the operator does,
 * using the serial printed on each ticket.
 */
export function ProblemModal({ saleId, onCancel, onReprint }: Props) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [step, setStep] = useState<'paper' | 'pick' | 'none'>('paper');

  useEffect(() => { void ticketsFor(saleId).then(setTickets); }, [saleId]);

  const pick = async (lastSeqOut: number) => {
    const n = await reportMissing(saleId, lastSeqOut);
    if (n === 0) setStep('none');
    else onReprint();
  };

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="Tickets didn't come out">
      <div className="modal">
        <h2>Tickets didn't come out?</h2>

        {step === 'paper' && <>
          <p><strong>First:</strong> if the paper ran out or the cover was open, fix it now and <strong>wait 10 seconds</strong>.</p>
          <p className="muted">Tickets already sent are held in the printer and come out by themselves once it has paper. Reprinting before that gives the customer double tickets.</p>
          <div className="foot">
            <button onClick={onCancel}>Cancel</button>
            <button className="primary" onClick={() => setStep('pick')}>I've waited, next</button>
          </div>
        </>}

        {step === 'pick' && <>
          <p>Look at the <strong>Ticket No</strong> printed on each ticket. Tap the <strong>last ticket that came out properly</strong>. Everything after it will be reprinted.</p>
          <div className="tlist">
            {tickets.map((t) => (
              <div key={t.id} className="trow pick" role="button" tabIndex={0} onClick={() => pick(t.seq)}
                onKeyDown={(e) => { if (e.key === 'Enter') void pick(t.seq); }}>
                <span className="serial">{t.serialNo}</span>
                <span>{t.seq}. {t.rideName}</span>
                <span className="st">Last one out?</span>
              </div>
            ))}
          </div>
          <div className="foot">
            <button onClick={onCancel}>Cancel</button>
            <button className="primary" onClick={() => pick(0)}>None came out</button>
          </div>
        </>}

        {step === 'none' && <>
          <div className="state ok">That was the last ticket in the order, so everything came out. Nothing to reprint.</div>
          <div className="foot"><button className="primary" onClick={onCancel}>Close</button></div>
        </>}
      </div>
    </div>
  );
}
