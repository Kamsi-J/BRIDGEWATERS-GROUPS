import { TillDB, db, seedIfEmpty, useDatabase } from '../db/db';
import { createSale, ticketsFor } from '../db/sales';
import type { TicketPrintData } from '../printer/escpos';
import { ticketHtml } from '../printer/browser';
import type { PrinterPort } from '../printer/PrinterPort';
import { printSale, recoverOnStartup, reportMissing } from '../print/runner';

let n = 0;
beforeEach(async () => {
  useDatabase(new TillDB(`web-${++n}`));
  await seedIfEmpty();
});

/** Like the browser printer: takes the whole order at once. */
function batchPort(opts: { fail?: string; onPrint?: () => Promise<void> } = {}) {
  const batches: TicketPrintData[][] = [];
  const port: PrinterPort = {
    name: 'browser', asksOperator: true,
    open: async () => {}, close: async () => {},
    status: async () => ({ canReport: false, ready: true, detail: '' }),
    write: async () => { throw new Error('write must not be used'); },
    printBatch: async (tickets) => {
      await opts.onPrint?.();
      if (opts.fail) throw new Error(opts.fail);
      batches.push(tickets);
    },
  };
  return { port, batches };
}

const order = { quantities: { 'roller-coaster': 2, 'carousel': 1 }, tender: 'cash' as const, cashTendered: 100000 };

describe('web till printing (one print dialog per order)', () => {
  it('sends the whole order in one batch and marks every ticket printed', async () => {
    const { sale, tickets } = await createSale(order);
    const { port, batches } = batchPort();
    expect(await printSale(sale.id, port)).toEqual({ kind: 'done', printed: 3 });
    expect(batches).toHaveLength(1);
    expect(batches[0].map((d) => d.ticket.serialNo)).toEqual(tickets.map((t) => t.serialNo));
    expect(batches[0].every((d) => d.of === 3 && d.logo)).toBe(true);
    expect((await ticketsFor(sale.id)).every((t) => t.printStatus === 'printed')).toBe(true);
  });

  it('records the tickets as printing before the print window opens', async () => {
    const { sale } = await createSale(order);
    let during: string[] = [];
    const { port } = batchPort({ onPrint: async () => { during = (await ticketsFor(sale.id)).map((t) => t.printStatus); } });
    await printSale(sale.id, port);
    expect(during).toEqual(['printing', 'printing', 'printing']);
  });

  it('a page closed mid-print leaves the tickets for the operator to check', async () => {
    const { sale } = await createSale(order);
    const { port } = batchPort({ onPrint: async () => { throw new Error('page closed'); } });
    await printSale(sale.id, port);
    // What a reload finds after the page died with the print window open: tickets still "printing".
    await db.tickets.where('saleId').equals(sale.id).modify({ printStatus: 'printing' });
    await recoverOnStartup(port);
    expect((await ticketsFor(sale.id)).every((t) => t.printStatus === 'uncertain')).toBe(true);
  });

  it('when some did not come out, only those print again, marked REPRINT', async () => {
    const { sale, tickets } = await createSale(order);
    const { port, batches } = batchPort();
    await printSale(sale.id, port);
    await reportMissing(sale.id, 1);
    await printSale(sale.id, port);
    expect(batches[1].map((d) => d.ticket.serialNo)).toEqual(tickets.slice(1).map((t) => t.serialNo));
    expect(batches[1].every((d) => d.reprint)).toBe(true);
  });

  it('a failed print marks the tickets not printed', async () => {
    const { sale } = await createSale(order);
    const { port } = batchPort({ fail: 'no printer' });
    const out = await printSale(sale.id, port);
    expect(out.kind).toBe('failed');
    expect((await ticketsFor(sale.id)).every((t) => t.printStatus === 'failed')).toBe(true);
    expect((await db.sales.get(sale.id))!.printStatus).toBe('needs_attention');
  });
});

describe('ticket page', () => {
  const d: TicketPrintData = {
    ticket: { rideName: 'Roller <Coaster>', price: 3000, serialNo: '900001', seq: 1, bundleName: 'Family Fun' },
    of: 2, tillId: 'T9', printedAt: new Date(2027, 0, 2, 10, 5, 0), cashier: 'Paul', logo: true, sample: true,
  };
  it('has the same wording as the receipt printer ticket, escaped', () => {
    const html = ticketHtml(d, '/till/brand/oaklands-logo.jpg');
    expect(html).toContain('<img src="/till/brand/oaklands-logo.jpg"');
    expect(html).toContain('NO REFUND OF MONEY AFTER PAYMENT!!!');
    expect(html).toContain('Ticket No: 900001');
    expect(html).toContain('Cashier: PAUL');
    expect(html).toContain('ROLLER &lt;COASTER&gt;');
    expect(html).toContain('PART OF: FAMILY FUN');
    expect(html).toContain('SAMPLE - NOT VALID FOR RIDES');
    expect(html).toContain('TILL 9 - ticket 1 of 2');
    expect(html).not.toContain('<Coaster>');
  });
});
