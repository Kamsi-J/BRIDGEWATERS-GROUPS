import { TillDB, db, seedIfEmpty, useDatabase } from '../db/db';
import { createSale, ticketsFor } from '../db/sales';
import { encodeTicket, previewTicket, PAPER_CHARS } from '../printer/escpos';
import { decodeEscPos } from '../printer/decode';
import type { PrinterPort } from '../printer/PrinterPort';
import { printSale, recoverOnStartup, reportMissing, resolveUncertain } from '../print/runner';

let n = 0;
beforeEach(async () => {
  useDatabase(new TillDB(`test-${++n}`));
  await seedIfEmpty();
});

/** Fake printer: records writes, fails on chosen write numbers, can inspect the DB mid-write. */
function fakePort(opts: { failOn?: number[]; onWrite?: (i: number) => Promise<void>; leftovers?: string[] } = {}) {
  const writes: Uint8Array[] = [];
  const jobNames: string[] = [];
  let i = 0;
  const port: PrinterPort = {
    name: 'fake', open: async () => {}, close: async () => {},
    status: async () => ({ canReport: false, ready: true, detail: '' }),
    write: async (b, name) => {
      i++;
      jobNames.push(name ?? '');
      await opts.onWrite?.(i);
      if (opts.failOn?.includes(i)) throw new Error(`jam on write ${i}`);
      writes.push(b);
    },
    ...(opts.leftovers ? { purgeLeftovers: async () => opts.leftovers! } : {}),
  };
  return { port, writes, jobNames };
}

const ascii = (b: Uint8Array) => String.fromCharCode(...b);

describe('ESC/POS encoder', () => {
  const data = {
    ticket: { rideName: 'Roller Coaster', price: 3000, serialNo: '100123', seq: 2 },
    of: 7, tillId: 'T1', printedAt: new Date(2026, 11, 23, 15, 55, 3),
  };

  it('carries the wording of the park\'s current ticket and ends with a partial cut', () => {
    const b = encodeTicket(data);
    expect(Array.from(b.slice(0, 2))).toEqual([0x1b, 0x40]);
    expect(Array.from(b.slice(-4))).toEqual([0x1d, 0x56, 0x42, 0x00]);
    const s = ascii(b);
    for (const want of [
      'Hotel | Conference Centre | Amusement Park', 'Tunnel Crossing Estate, Enugu, Nigeria.', '08174640062',
      'NO REFUND OF MONEY AFTER PAYMENT!!!', 'Date Entered: 2026-12-23 15:55:03', 'Cashier: TILL 1',
      'Ticket No: 100123', 'ROLLER COASTER', 'Amount : 3000', 'VALID FOR ONE VISIT ONLY', 'TILL 1 - ticket 2 of 7',
    ]) expect(s).toContain(want);
    expect(s).not.toMatch(/ADULT|CHILD/);
    expect(s).not.toContain('REPRINT');
  });

  it('prints a cashier name when given', () => {
    expect(ascii(encodeTicket({ ...data, cashier: 'Vivian' }))).toContain('Cashier: VIVIAN');
  });

  it('puts the logo first as a GS v 0 raster, and the simulator shows it as one line', () => {
    const b = encodeTicket({ ...data, logo: true });
    const at = b.findIndex((x, i) => x === 0x1d && b[i + 1] === 0x76 && b[i + 2] === 0x30);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(ascii(b).indexOf('Hotel'));
    const lines = decodeEscPos(b);
    expect(lines[0].trim()).toBe('[ The Oaklands logo ]');
    expect(lines.some((l) => l.includes('Ticket No: 100123'))).toBe(true);
  });

  it('marks reprints and keeps to ASCII', () => {
    const s = ascii(encodeTicket({ ...data, reprint: true, ticket: { ...data.ticket, rideName: 'Café ₦ Ride' } }));
    expect(s).toContain('REPRINT');
    expect(s).toContain('CAFE ? RIDE');
  });

  it('every preview line fits 80 mm paper', () => {
    for (const l of previewTicket(data)) expect(l.length).toBeLessThanOrEqual(PAPER_CHARS);
  });
});

describe('createSale (write before print)', () => {
  it('commits sale, lines and one pending ticket row per ticket with sequential serials', async () => {
    const a = await createSale({ quantities: { 'roller-coaster': 2, 'bumper-car': 1 }, tender: 'pos' });
    expect(a.sale.printStatus).toBe('pending');
    expect(a.sale.syncStatus).toBe('local');
    expect(a.sale.total).toBe(2 * 3000 + 2000);
    // Screen order: bumper car (sort 1) before roller coaster (sort 2)
    expect(a.tickets.map((t) => [t.seq, t.rideId, t.serialNo])).toEqual([
      [1, 'bumper-car', '100001'], [2, 'roller-coaster', '100002'], [3, 'roller-coaster', '100003'],
    ]);
    expect(await db.tickets.where('printStatus').equals('queued').count()).toBe(3);

    const b = await createSale({ quantities: { 'carousel': 1 }, tender: 'cash', cashTendered: 2000 });
    expect(b.tickets[0].serialNo).toBe('100004');
    expect(b.sale.cashTendered).toBe(2000);
  });

  it('freezes the price charged even if prices change later', async () => {
    const a = await createSale({ quantities: { 'carousel': 1 }, tender: 'pos' });
    await db.prices.add({ id: 'carousel:v2', rideId: 'carousel', price: 9999, effectiveFrom: '2026-01-02T00:00:00Z' });
    const lines = await db.saleLines.where('saleId').equals(a.sale.id).toArray();
    expect(lines[0].unitPriceCharged).toBe(1500);
    const b = await createSale({ quantities: { 'carousel': 1 }, tender: 'pos' });
    expect(b.sale.total).toBe(9999);
  });

  it('rejects an empty order and short cash, writing nothing', async () => {
    await expect(createSale({ quantities: {}, tender: 'cash' })).rejects.toThrow('empty');
    await expect(createSale({ quantities: { 'carousel': 1 }, tender: 'cash', cashTendered: 100 })).rejects.toThrow('less than');
    expect(await db.sales.count()).toBe(0);
    expect((await db.meta.get('serialCounter'))?.value).toBe(0);
  });
});

describe('print state machine', () => {
  const order = { quantities: { 'roller-coaster': 3, 'carousel': 2 }, tender: 'pos' as const };

  it('prints one ticket per write and marks the sale printed', async () => {
    const { sale, tickets } = await createSale(order);
    const { port, writes, jobNames } = fakePort();
    const out = await printSale(sale.id, port);
    expect(out).toEqual({ kind: 'done', printed: 5 });
    expect(writes).toHaveLength(5);
    expect(jobNames).toEqual(tickets.map((t) => `Oakland ticket ${t.serialNo}`));
    expect((await db.sales.get(sale.id))!.printStatus).toBe('printed');
    expect((await ticketsFor(sale.id)).every((t) => t.printStatus === 'printed')).toBe(true);
  });

  it('records each ticket as printing on disk before its bytes are sent', async () => {
    const { sale } = await createSale(order);
    const seen: string[] = [];
    const { port } = fakePort({
      onWrite: async (i) => {
        const t = (await ticketsFor(sale.id))[i - 1];
        seen.push(t.printStatus);
      },
    });
    await printSale(sale.id, port);
    expect(seen).toEqual(['printing', 'printing', 'printing', 'printing', 'printing']);
  });

  it('stops at a jam and resumes with only what is missing', async () => {
    const { sale } = await createSale(order);
    const first = fakePort({ failOn: [3] });
    const out = await printSale(sale.id, first.port);
    expect(out.kind).toBe('failed');
    expect(first.writes).toHaveLength(2);
    expect((await ticketsFor(sale.id)).map((t) => t.printStatus)).toEqual(['printed', 'printed', 'failed', 'queued', 'queued']);
    expect((await db.sales.get(sale.id))!.printStatus).toBe('needs_attention');

    const second = fakePort();
    expect(await printSale(sale.id, second.port)).toEqual({ kind: 'done', printed: 5 });
    expect(second.writes).toHaveLength(3);
    expect(ascii(second.writes[0])).toContain('ticket 3 of 5');
    expect(ascii(second.writes[0])).not.toContain('REPRINT'); // the failed write never printed
  });

  it('after a power cut mid-print, asks about the uncertain ticket before going on', async () => {
    const { sale } = await createSale(order);
    // Simulate: tickets 1-2 printed, power died while ticket 3 was being written.
    const ts = await ticketsFor(sale.id);
    await db.tickets.update(ts[0].id, { printStatus: 'printed' });
    await db.tickets.update(ts[1].id, { printStatus: 'printed' });
    await db.tickets.update(ts[2].id, { printStatus: 'printing', attempts: 1 });
    await db.sales.update(sale.id, { printStatus: 'printing' });

    expect(await recoverOnStartup()).toEqual([sale.id]);
    expect((await db.tickets.get(ts[2].id))!.printStatus).toBe('uncertain');

    const blocked = await printSale(sale.id, fakePort().port);
    expect(blocked.kind).toBe('blocked');

    await resolveUncertain(ts[2].id, false); // operator: it didn't come out fully → reprint
    const { port, writes } = fakePort();
    expect((await printSale(sale.id, port)).kind).toBe('done');
    expect(writes).toHaveLength(3);
    expect(ascii(writes[0])).toContain('REPRINT');
    expect(ascii(writes[1])).not.toContain('REPRINT');
    expect(await db.auditLog.where('action').equals('uncertain_reprint').count()).toBe(1);
  });

  it('on startup cancels leftover jobs in the print queue before asking, and logs them', async () => {
    const { sale } = await createSale(order);
    const ts = await ticketsFor(sale.id);
    await db.tickets.update(ts[0].id, { printStatus: 'printing', attempts: 1 });
    const { port } = fakePort({ leftovers: [`Oakland ticket ${ts[0].serialNo}`] });
    expect(await recoverOnStartup(port)).toEqual([sale.id]);
    const log = await db.auditLog.where('action').equals('queue_purged').toArray();
    expect(log).toHaveLength(1);
    expect(log[0].payload).toEqual({ jobs: [`Oakland ticket ${ts[0].serialNo}`] });
    expect((await db.tickets.get(ts[0].id))!.printStatus).toBe('uncertain');
  });

  it('a failed queue purge is logged and does not stop startup', async () => {
    const { sale } = await createSale(order);
    const { port } = fakePort();
    port.purgeLeftovers = async () => { throw new Error('spooler stopped'); };
    expect(await recoverOnStartup(port)).toEqual([sale.id]);
    expect(await db.auditLog.where('action').equals('queue_purge_failed').count()).toBe(1);
  });

  it('a sale saved but never printed (power cut before printing) needs attention on startup', async () => {
    const { sale } = await createSale(order);
    expect(await recoverOnStartup()).toEqual([sale.id]);
    expect((await printSale(sale.id, fakePort().port)).kind).toBe('done');
  });

  it('"Tickets didn\'t come out?" reprints everything after the last ticket that came out', async () => {
    const { sale } = await createSale(order);
    await printSale(sale.id, fakePort().port);
    expect(await reportMissing(sale.id, 2)).toBe(3);
    const { port, writes } = fakePort();
    await printSale(sale.id, port);
    expect(writes.map((w) => ascii(w).includes('REPRINT'))).toEqual([true, true, true]);
    expect(await db.auditLog.where('action').equals('reprint').count()).toBe(3);
  });

  it('refuses to print the same order twice at once', async () => {
    const { sale } = await createSale(order);
    const slow = fakePort({ onWrite: () => new Promise((r) => setTimeout(r, 20)) });
    const a = printSale(sale.id, slow.port);
    await expect(printSale(sale.id, slow.port)).rejects.toThrow('already printing');
    await a;
    expect(slow.writes).toHaveLength(5);
  });
});

describe('sample tickets', () => {
  it('say they are not valid until the portal marks prices final', () => {
    const d = { ticket: { rideName: 'Carousel', price: 1000, serialNo: '100001', seq: 1 }, of: 1, tillId: 'T1', printedAt: new Date() };
    expect(String.fromCharCode(...encodeTicket({ ...d, sample: true }))).toContain('SAMPLE - NOT VALID FOR RIDES');
    expect(String.fromCharCode(...encodeTicket(d))).not.toContain('SAMPLE');
  });
});

describe('database upgrade', () => {
  it('a till from before 24 Dec keeps one price per ride and drops child prices', async () => {
    const Dexie = (await import('dexie')).default;
    const name = `upgrade-${++n}`;
    const old = new Dexie(name);
    old.version(1).stores({ meta: 'key', rides: 'id, sort', prices: 'id, [rideId+ticketType], effectiveFrom',
      sales: 'id, printStatus, syncStatus, createdAtDevice', saleLines: 'id, saleId',
      tickets: 'id, saleId, [saleId+seq], printStatus, serialNo', auditLog: 'id, action, createdAt' });
    await old.open();
    await old.table('prices').bulkAdd([
      { id: 'carousel:adult:v1', rideId: 'carousel', ticketType: 'adult', price: 1500, effectiveFrom: '2026-01-01T00:00:00Z' },
      { id: 'carousel:child:v1', rideId: 'carousel', ticketType: 'child', price: 1000, effectiveFrom: '2026-01-01T00:00:00Z' },
    ]);
    old.close();
    const upgraded = new TillDB(name);
    const prices = await upgraded.prices.toArray();
    expect(prices).toEqual([{ id: 'carousel:adult:v1', rideId: 'carousel', price: 1500, effectiveFrom: '2026-01-01T00:00:00Z' }]);
    expect(await upgraded.prices.where('rideId').equals('carousel').count()).toBe(1);
  });
});
