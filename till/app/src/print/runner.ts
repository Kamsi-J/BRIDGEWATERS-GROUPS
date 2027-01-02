import { db, getTillId, pricesAreFinal } from '../db/db';
import { audit, ticketsFor, updateSale } from '../db/sales';
import type { Ticket } from '../domain/types';
import { encodeTicket } from '../printer/escpos';
import { JOB_PREFIX, type PrinterPort } from '../printer/PrinterPort';

/** "Ada Obi" prints as "Ada" (printed in capitals). No name: the ticket prints the till instead. */
export function cashierOnTicket(name: string | null | undefined): string | undefined {
  const first = (name ?? '').trim().split(/\s+/)[0];
  return first ? first.slice(0, 24) : undefined;
}

/**
 * Per-ticket print state machine (PRD: "Print state machine and recovery").
 * Rule: never batch. One ticket per write, and its outcome is on disk before the next one starts.
 */

export const OPERATOR_MISSING = 'Operator: did not come out';
export const OPERATOR_REPRINT_UNCERTAIN = 'Operator: reprint after uncertain';

export type PrintOutcome =
  | { kind: 'done'; printed: number }
  | { kind: 'failed'; ticket: Ticket; error: string }
  | { kind: 'blocked'; reason: 'uncertain'; tickets: Ticket[] };

export interface Progress { done: number; total: number; current: Ticket | null }

const running = new Set<string>();

function needsReprintMark(t: Ticket) {
  return t.lastError === OPERATOR_MISSING || t.lastError === OPERATOR_REPRINT_UNCERTAIN;
}

/** Print every ticket of a sale that isn't printed yet. Safe to call again to resume. */
export async function printSale(
  saleId: string,
  port: PrinterPort,
  onProgress: (p: Progress) => void = () => {},
): Promise<PrintOutcome> {
  if (running.has(saleId)) throw new Error('This order is already printing');
  running.add(saleId);
  try {
    const tillId = await getTillId();
    const sample = !(await pricesAreFinal());
    // The ticket names who sold it (first name, like the park's current tickets), reprints included.
    const cashier = cashierOnTicket((await db.sales.get(saleId))?.soldByName);
    let tickets = await ticketsFor(saleId);
    const uncertain = tickets.filter((t) => t.printStatus === 'uncertain');
    if (uncertain.length) {
      await updateSale(saleId, { printStatus: 'needs_attention' });
      return { kind: 'blocked', reason: 'uncertain', tickets: uncertain };
    }

    await updateSale(saleId, { printStatus: 'printing' });
    const total = tickets.length;
    let done = tickets.filter((t) => t.printStatus === 'printed').length;
    onProgress({ done, total, current: null });

    const todo = tickets.filter((t) => t.printStatus !== 'printed');
    if (port.printBatch && todo.length) {
      // Browser print: the whole order in one print dialog, one page per ticket.
      await db.transaction('rw', db.tickets, async () => {
        for (const t of todo) await db.tickets.update(t.id, { printStatus: 'printing', attempts: t.attempts + 1 });
      });
      onProgress({ done, total, current: todo[0] ?? null });
      const printedAt = new Date();
      try {
        await port.printBatch(todo.map((t) => ({
          ticket: t, of: total, tillId, cashier, printedAt, reprint: needsReprintMark(t), logo: true, sample,
        })));
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        await db.transaction('rw', db.tickets, async () => {
          for (const t of todo) await db.tickets.update(t.id, { printStatus: 'failed', lastError: error });
        });
        await updateSale(saleId, { printStatus: 'needs_attention' });
        tickets = await ticketsFor(saleId);
        return { kind: 'failed', ticket: tickets.find((x) => x.id === todo[0].id)!, error };
      }
      // Sent to the print dialog. Whether the paper came out, the operator is asked next (asksOperator).
      for (const t of todo) {
        await db.tickets.update(t.id, { printStatus: 'printed', lastError: null });
        if (needsReprintMark(t)) await audit('reprint', 'ticket', t.id, { serialNo: t.serialNo, saleId });
      }
      await updateSale(saleId, { printStatus: 'printed' });
      onProgress({ done: total, total, current: null });
      return { kind: 'done', printed: total };
    }

    for (const t of tickets) {
      if (t.printStatus === 'printed') continue;
      const reprint = needsReprintMark(t);
      // 1. On disk: this ticket is going to the printer now.
      await db.tickets.update(t.id, { printStatus: 'printing', attempts: t.attempts + 1 });
      onProgress({ done, total, current: t });
      try {
        await port.write(
          encodeTicket({ ticket: t, of: total, tillId, cashier, printedAt: new Date(), reprint, logo: true, sample }),
          `${JOB_PREFIX} ${t.serialNo}`,
        );
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        // 2a. On disk: it failed. Stop here; nothing after it is attempted.
        await db.tickets.update(t.id, { printStatus: 'failed', lastError: error });
        await updateSale(saleId, { printStatus: 'needs_attention' });
        tickets = await ticketsFor(saleId);
        return { kind: 'failed', ticket: tickets.find((x) => x.id === t.id)!, error };
      }
      // 2b. On disk: it left the print queue for the printer. (The VEEDA can't confirm paper; see PRD.)
      await db.tickets.update(t.id, { printStatus: 'printed', lastError: null });
      if (reprint) await audit('reprint', 'ticket', t.id, { serialNo: t.serialNo, saleId });
      done++;
      onProgress({ done, total, current: null });
    }

    await updateSale(saleId, { printStatus: 'printed' });
    return { kind: 'done', printed: total };
  } finally {
    running.delete(saleId);
  }
}

/**
 * Run once at startup. A ticket left `printing` means the till died mid-write: its fate is unknown,
 * so it becomes `uncertain` and the operator is asked. Any sale not fully printed needs attention.
 *
 * First, any of our jobs still in the Windows queue are cancelled. After a power cut Windows resumes
 * queued jobs by itself, which would print a ticket while the operator is being asked about it.
 */
export async function recoverOnStartup(port?: PrinterPort): Promise<string[]> {
  if (port?.purgeLeftovers) {
    try {
      const purged = await port.purgeLeftovers();
      if (purged.length) await audit('queue_purged', 'printer', port.name, { jobs: purged });
    } catch (e) {
      await audit('queue_purge_failed', 'printer', port.name, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return db.transaction('rw', db.tickets, db.sales, db.auditLog, async () => {
    const interrupted = await db.tickets.where('printStatus').equals('printing').toArray();
    for (const t of interrupted) {
      await db.tickets.update(t.id, { printStatus: 'uncertain', lastError: 'Till stopped while printing' });
      await audit('ticket_uncertain', 'ticket', t.id, { serialNo: t.serialNo, saleId: t.saleId });
    }
    const open = await db.sales.where('printStatus').anyOf('pending', 'printing', 'needs_attention').toArray();
    for (const s of open) if (s.printStatus !== 'needs_attention') await updateSale(s.id, { printStatus: 'needs_attention' });
    for (const t of interrupted) await updateSale(t.saleId);
    return open.sort((a, b) => a.createdAtDevice.localeCompare(b.createdAtDevice)).map((s) => s.id);
  });
}

/** "Ticket 3 of 7: did it print fully?" Yes → printed. Reprint → it goes back in the queue. */
export async function resolveUncertain(ticketId: string, cameOut: boolean) {
  const t = await db.tickets.get(ticketId);
  if (!t || t.printStatus !== 'uncertain') return;
  await db.tickets.update(ticketId, cameOut
    ? { printStatus: 'printed', lastError: null }
    : { printStatus: 'failed', lastError: OPERATOR_REPRINT_UNCERTAIN });
  await audit(cameOut ? 'uncertain_confirmed' : 'uncertain_reprint', 'ticket', ticketId, { serialNo: t.serialNo, saleId: t.saleId });
  await updateSale(t.saleId);
}

/**
 * "Tickets didn't come out?": the operator says the last ticket that actually came out was `lastSeqOut`
 * (0 = none). Everything after it is put back in the queue to be reprinted, marked REPRINT.
 */
export async function reportMissing(saleId: string, lastSeqOut: number) {
  const tickets = await ticketsFor(saleId);
  const missing = tickets.filter((t) => t.seq > lastSeqOut && t.printStatus === 'printed');
  await db.transaction('rw', db.tickets, db.sales, db.auditLog, async () => {
    for (const t of missing) await db.tickets.update(t.id, { printStatus: 'failed', lastError: OPERATOR_MISSING });
    if (missing.length) await updateSale(saleId, { printStatus: 'needs_attention' });
    await audit('ticket_problem', 'sale', saleId, { lastSeqOut, missing: missing.map((t) => t.serialNo) });
  });
  return missing.length;
}
