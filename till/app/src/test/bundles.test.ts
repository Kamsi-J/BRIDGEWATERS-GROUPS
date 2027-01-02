/** Phase 2 of the Park manager plan: the till sells discounted items and bundles, and applies show dates itself. */
import { TillDB, db, seedIfEmpty, useDatabase } from '../db/db';
import { activeBundles, activeItems, activeRides, createSale } from '../db/sales';
import { shownNow, splitBundle } from '../domain/shown';
import { applyCatalog, type Catalog } from '../sync/sync';
import { previewTicket } from '../printer/escpos';
import { SEED_PRICES, SEED_RIDES } from '../domain/catalog';

let n = 0;
beforeEach(async () => {
  useDatabase(new TillDB(`bundles-${++n}`));
  await seedIfEmpty();
});

const H = 3600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

// Seed prices: bumper-car 2000, roller-coaster 3000, coffee-cup 1500, carousel 1500, pirate-ship 2000.
function catalog(extra: Partial<Catalog> = {}): Catalog {
  return {
    rides: SEED_RIDES.map((r) => ({ ...r, showFrom: null, showUntil: null })),
    prices: SEED_PRICES,
    pricesFinal: true,
    items: [{ id: 'bumper-kids', rideId: 'bumper-car', name: 'Bumper Car (Kids)', price: 1500, active: true, sort: 1 }],
    bundles: [{ id: 'thrill', name: 'Thrill pack', price: 4000, active: true, sort: 1,
      rides: [{ rideId: 'bumper-car', qty: 1 }, { rideId: 'roller-coaster', qty: 1 }] }],
    ...extra,
  };
}

describe('show dates', () => {
  it('needs the switch on and the clock inside the dates', () => {
    const now = new Date('2027-01-10T12:00:00Z');
    expect(shownNow({ active: true }, now)).toBe(true);
    expect(shownNow({ active: false }, now)).toBe(false);
    expect(shownNow({ active: true, showFrom: '2027-01-10T13:00:00Z' }, now)).toBe(false);
    expect(shownNow({ active: true, showUntil: '2027-01-10T12:00:00Z' }, now)).toBe(false);
    expect(shownNow({ active: true, showFrom: '2027-01-01T00:00:00Z', showUntil: '2027-02-01T00:00:00Z' }, now)).toBe(true);
  });

  it('uses the ride switch ("on") from the portal, so a ride that starts later appears on time offline', async () => {
    await applyCatalog(catalog({ rides: SEED_RIDES.map((r) => (r.id === 'carousel'
      ? { ...r, active: false, on: true, showFrom: iso(H), showUntil: null } : { ...r })) }));
    expect((await activeRides()).map((r) => r.id)).not.toContain('carousel');
    expect((await activeRides(new Date(Date.now() + 2 * H))).map((r) => r.id)).toContain('carousel');
  });

  it('hides items and bundles outside their dates, and brings them in when they start', async () => {
    await applyCatalog(catalog({
      items: [{ id: 'later', rideId: 'carousel', name: 'Carousel (Kids)', price: 1000, active: true, sort: 1, showFrom: iso(H) }],
      bundles: [{ id: 'gone', name: 'Old pack', price: 3000, active: true, sort: 1, showUntil: iso(-H),
        rides: [{ rideId: 'carousel', qty: 1 }, { rideId: 'coffee-cup', qty: 1 }] }],
    }));
    expect(await activeItems()).toHaveLength(0);
    expect(await activeBundles()).toHaveLength(0);
    expect((await activeItems(new Date(Date.now() + 2 * H)))[0].name).toBe('Carousel (Kids)');
    await expect(createSale({ quantities: { 'item:later': 1 }, tender: 'pos' })).rejects.toThrow('not on sale right now');
  });
});

describe('splitting a bundle price', () => {
  it('splits by normal prices in whole naira and always adds up', () => {
    expect(splitBundle(4000, [2000, 3000])).toEqual([1600, 2400]);
    expect(splitBundle(5000, [1500, 1500, 1500])).toEqual([1667, 1667, 1666]);
    expect(splitBundle(1000, [0, 3000])).toEqual([500, 500]);
    for (const [p, w] of [[4999, [2000, 3000, 1500]], [1, [1, 1, 1]], [7777, [3000, 3000, 2000, 1500]]] as const) {
      expect(splitBundle(p, [...w]).reduce((s, x) => s + x, 0)).toBe(p);
    }
  });
});

describe('selling items and bundles', () => {
  beforeEach(async () => { await applyCatalog(catalog()); });

  it('sells a discounted item under its own name and price, counted under its ride', async () => {
    const { sale, lines, tickets } = await createSale({ quantities: { 'item:bumper-kids': 2 }, tender: 'pos' });
    expect(sale.total).toBe(3000);
    expect(lines).toEqual([expect.objectContaining({ rideId: 'bumper-car', qty: 2, unitPriceCharged: 1500, itemId: 'bumper-kids' })]);
    expect(tickets.map((t) => t.rideName)).toEqual(['Bumper Car (Kids)', 'Bumper Car (Kids)']);
  });

  it('prints one ticket per ride for a bundle, with the price split so takings add up', async () => {
    const { sale, lines, tickets } = await createSale({ quantities: { 'bundle:thrill': 2, carousel: 1 }, tender: 'cash', cashTendered: 10000 });
    expect(sale.total).toBe(2 * 4000 + 1500);
    expect(tickets.map((t) => t.rideName)).toEqual(['Carousel', 'Bumper Car', 'Roller Coaster', 'Bumper Car', 'Roller Coaster']);
    expect(tickets.map((t) => t.price)).toEqual([1500, 1600, 2400, 1600, 2400]);
    expect(tickets.slice(1).every((t) => t.bundleName === 'Thrill pack' && t.bundleId === 'thrill')).toBe(true);
    expect(lines.reduce((s, l) => s + l.qty * l.unitPriceCharged, 0)).toBe(sale.total);
    expect(lines.find((l) => l.rideId === 'roller-coaster')).toEqual(expect.objectContaining({ qty: 2, unitPriceCharged: 2400, bundleId: 'thrill' }));
    const serials = tickets.map((t) => Number(t.serialNo));
    expect(serials).toEqual([serials[0], serials[0] + 1, serials[0] + 2, serials[0] + 3, serials[0] + 4]);
  });

  it('still sells a bundle whose ride is hidden on its own', async () => {
    await applyCatalog(catalog({ rides: SEED_RIDES.map((r) => (r.id === 'roller-coaster' ? { ...r, active: false } : r)) }));
    expect((await activeRides()).map((r) => r.id)).not.toContain('roller-coaster');
    expect(await activeBundles()).toHaveLength(1);
    await expect(createSale({ quantities: { 'roller-coaster': 1 }, tender: 'pos' })).rejects.toThrow('not on sale');
    const { tickets } = await createSale({ quantities: { 'bundle:thrill': 1 }, tender: 'pos' });
    expect(tickets).toHaveLength(2);
  });

  it('prints the bundle name on its tickets', () => {
    const lines = previewTicket({ ticket: { rideName: 'Roller Coaster', price: 2400, serialNo: '100005', seq: 3, bundleName: 'Thrill pack' },
      of: 5, tillId: 'T1', printedAt: new Date() });
    expect(lines.join('\n')).toContain('PART OF: THRILL PACK');
    expect(lines.join('\n')).toContain('Amount : 2400');
  });

  it('replaces items and bundles when the portal changes them, and keeps older catalogs working', async () => {
    await applyCatalog(catalog({ items: [], bundles: [] }));
    expect(await db.items.count()).toBe(0);
    expect(await db.bundles.count()).toBe(0);
    // A server without the Park manager migration sends no items or bundles: nothing is wiped.
    await applyCatalog(catalog());
    const { items: _i, bundles: _b, ...old } = catalog();
    await applyCatalog(old);
    expect(await db.items.count()).toBe(1);
  });
});
