import { TillDB, db, pricesAreFinal, seedIfEmpty, useDatabase } from '../db/db';
import { activeRides, createSale, currentPrices, ticketsFor, updateSale } from '../db/sales';
import type { AuditEntry } from '../domain/types';
import { printSale, reportMissing } from '../print/runner';
import type { PrinterPort } from '../printer/PrinterPort';
import { getSyncStatus, syncOnce, type Catalog, type DeviceState, type Remote, type UploadSale } from '../sync/sync';

let n = 0;
beforeEach(async () => {
  useDatabase(new TillDB(`sync-${++n}`));
  await seedIfEmpty();
});

const okPort: PrinterPort = {
  name: 'fake', open: async () => {}, close: async () => {}, write: async () => {},
  status: async () => ({ canReport: false, ready: true, detail: '' }),
};

const catalog: Catalog = {
  rides: [
    { id: 'roller-coaster', name: 'Roller Coaster', active: true, sort: 1 },
    { id: 'carousel', name: 'Carousel', active: true, sort: 2 },
    { id: 'go-kart', name: 'Go Kart', active: true, sort: 3 },
  ],
  prices: [
    { id: 'roller-coaster:v1', rideId: 'roller-coaster', price: 3000, effectiveFrom: '2026-01-01T00:00:00Z' },
    { id: 'p-carousel-2', rideId: 'carousel', price: 2500, effectiveFrom: '2026-12-01T00:00:00Z' },
    { id: 'p-kart', rideId: 'go-kart', price: 4000, effectiveFrom: '2026-12-01T00:00:00Z' },
  ],
  pricesFinal: true,
};

function fakeRemote(o: { signedIn?: boolean; device?: DeviceState; failUpload?: boolean } = {}) {
  const uploads: { tillId: string; sales: UploadSale[]; audit: AuditEntry[] }[] = [];
  const remote: Remote = {
    signedIn: async () => o.signedIn ?? true,
    checkDevice: async () => o.device ?? 'approved',
    catalog: async () => catalog,
    upload: async (tillId, sales, audit) => {
      if (o.failUpload) throw new Error('Failed to fetch');
      uploads.push({ tillId, sales: structuredClone(sales), audit: structuredClone(audit) });
    },
  };
  return { remote, uploads };
}

const opts = { tillId: 'T1', label: 'Oakland till 1' };

describe('sync to the office', () => {
  it('does nothing until a supervisor connects the till, and sales stay safe', async () => {
    await createSale({ quantities: { carousel: 1 }, tender: 'pos' });
    const { remote, uploads } = fakeRemote({ signedIn: false });
    expect((await syncOnce(remote, opts)).kind).toBe('not_connected');
    expect(uploads).toHaveLength(0);
    expect(getSyncStatus().waiting).toBe(1);
  });

  it('waits for approval in the portal before downloading or uploading', async () => {
    await createSale({ quantities: { carousel: 1 }, tender: 'pos' });
    const { remote, uploads } = fakeRemote({ device: 'pending' });
    expect((await syncOnce(remote, opts)).kind).toBe('waiting_approval');
    expect(uploads).toHaveLength(0);
    expect(await pricesAreFinal()).toBe(false);
  });

  it('when approved: takes the portal prices, uploads sales with lines and tickets, then marks them synced', async () => {
    const { sale } = await createSale({ quantities: { 'roller-coaster': 2 }, tender: 'cash', cashTendered: 6000 });
    await printSale(sale.id, okPort);
    const { remote, uploads } = fakeRemote();
    expect((await syncOnce(remote, opts)).kind).toBe('ok');

    expect(uploads).toHaveLength(1);
    expect(uploads[0].tillId).toBe('T1');
    expect(uploads[0].sales[0]).toMatchObject({ id: sale.id, total: 6000, printStatus: 'printed' });
    expect(uploads[0].sales[0].lines).toHaveLength(1);
    expect(uploads[0].sales[0].tickets.map((t) => t.serialNo)).toEqual(['100001', '100002']);
    expect((await db.sales.get(sale.id))!.syncStatus).toBe('synced');

    expect((await activeRides()).map((r) => r.name)).toEqual(['Roller Coaster', 'Carousel', 'Go Kart']);
    expect((await currentPrices()).get('carousel')!.price).toBe(2500);
    expect(await pricesAreFinal()).toBe(true);

    // Nothing new: the next pass uploads nothing.
    await syncOnce(remote, opts);
    expect(uploads).toHaveLength(1);
  });

  it('a reprint after upload sends the sale again, with the log entry', async () => {
    const { sale } = await createSale({ quantities: { carousel: 2 }, tender: 'pos' });
    await printSale(sale.id, okPort);
    const { remote, uploads } = fakeRemote();
    await syncOnce(remote, opts);
    await reportMissing(sale.id, 1);
    await printSale(sale.id, okPort);
    await syncOnce(remote, opts);
    expect(uploads).toHaveLength(2);
    expect(uploads[1].sales.map((s) => s.id)).toEqual([sale.id]);
    expect(uploads[1].audit.map((a) => a.action)).toEqual(expect.arrayContaining(['ticket_problem', 'reprint']));
    expect(await db.auditLog.where('synced').equals(0).count()).toBe(0);
  });

  it('a sale that changes while its upload is on the way is sent again next time', async () => {
    const { sale } = await createSale({ quantities: { carousel: 1 }, tender: 'pos' });
    const { remote, uploads } = fakeRemote();
    const realUpload = remote.upload;
    remote.upload = async (...args) => { await realUpload(...args); await updateSale(sale.id, { printStatus: 'printed' }); };
    await syncOnce(remote, opts);
    expect((await db.sales.get(sale.id))!.syncStatus).toBe('local');
    remote.upload = realUpload;
    await syncOnce(remote, opts);
    expect(uploads).toHaveLength(2);
    expect((await db.sales.get(sale.id))!.syncStatus).toBe('synced');
  });

  it('no internet mid-upload is "offline", not an error, and nothing is marked synced', async () => {
    const { sale } = await createSale({ quantities: { carousel: 1 }, tender: 'pos' });
    const { remote } = fakeRemote({ failUpload: true });
    expect((await syncOnce(remote, opts)).kind).toBe('offline');
    expect((await db.sales.get(sale.id))!.syncStatus).toBe('local');
  });

  it('uploads a big backlog in batches', async () => {
    for (let i = 0; i < 60; i++) await createSale({ quantities: { carousel: 1 }, tender: 'pos' });
    const { remote, uploads } = fakeRemote();
    await syncOnce(remote, opts);
    expect(uploads.map((u) => u.sales.length)).toEqual([25, 25, 10]);
    expect(await db.sales.where('syncStatus').equals('local').count()).toBe(0);
  });

  it('a ride dropped in the portal disappears from the till but its old tickets keep its name', async () => {
    const { sale } = await createSale({ quantities: { 'pirate-ship': 1 }, tender: 'pos' });
    await syncOnce(fakeRemote().remote, opts);
    expect((await activeRides()).some((r) => r.id === 'pirate-ship')).toBe(false);
    expect((await ticketsFor(sale.id))[0].rideName).toBe('Pirate Ship');
  });
});
