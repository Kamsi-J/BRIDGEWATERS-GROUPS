import { db } from './db';
import type { Bundle, Item, OrderQuantities, Price, Ride, Sale, SaleLine, Tender, Ticket } from '../domain/types';
import { shownNow, splitBundle } from '../domain/shown';

const uuid = () => crypto.randomUUID();

/**
 * The number printed as "Ticket No", plain digits like the park's current tickets (which were near
 * 85,000 in Dec 2026). Till 1 counts from 100001 and till 2 from 200001, so new tickets never repeat
 * an old number during the parallel run, and two tills never share one.
 */
export function ticketNo(tillId: string, n: number): string {
  const till = Number(tillId.replace(/^T/, '')) || 1;
  return String(till * 100000 + n);
}
const now = () => new Date().toISOString();

/** The price in force for each ride: the newest version that has started. Keyed by ride id. */
export async function currentPrices(at = now()): Promise<Map<string, Price>> {
  const all = await db.prices.toArray();
  const best = new Map<string, Price>();
  for (const p of all) {
    if (p.effectiveFrom > at) continue;
    const k = p.rideId;
    const cur = best.get(k);
    if (!cur || p.effectiveFrom > cur.effectiveFrom) best.set(k, p);
  }
  return best;
}

/** Rides sellers see right now (switched on, and inside their dates). */
export async function activeRides(at = new Date()): Promise<Ride[]> {
  return (await db.rides.orderBy('sort').toArray()).filter((r) => shownNow(r, at));
}

/** Discounted items sellers see right now. Their ride must still exist. */
export async function activeItems(at = new Date()): Promise<Item[]> {
  const rides = new Set((await db.rides.toArray()).map((r) => r.id));
  return (await db.items.orderBy('sort').toArray()).filter((i) => shownNow(i, at) && rides.has(i.rideId));
}

/** Bundles sellers see right now. Every ride in one must exist; a ride hidden on its own can still be in a bundle. */
export async function activeBundles(at = new Date()): Promise<Bundle[]> {
  const rides = new Set((await db.rides.toArray()).map((r) => r.id));
  return (await db.bundles.orderBy('sort').toArray())
    .filter((b) => shownNow(b, at) && b.rides.length > 0 && b.rides.every((r) => rides.has(r.rideId)));
}

/** How many tickets one of a bundle prints: one per ride. */
export const bundleTickets = (b: Bundle) => b.rides.reduce((n, r) => n + r.qty, 0);

export interface NewSaleInput {
  quantities: OrderQuantities;
  tender: Tender;
  cashTendered?: number | null;
  shiftId?: string | null;
  /** The sales person signed in. */
  cashier?: { userId: string; name: string } | null;
}

export interface CreatedSale { sale: Sale; lines: SaleLine[]; tickets: Ticket[] }

/**
 * Step 1 of the PRD's write order: the sale, its lines and one row per ticket (with serials)
 * are committed to disk in a single transaction, status `pending`, BEFORE any printing.
 */
export async function createSale(input: NewSaleInput): Promise<CreatedSale> {
  const entries = Object.entries(input.quantities).filter(([, q]) => q > 0);
  if (entries.length === 0) throw new Error('Order is empty');

  return db.transaction('rw', [db.meta, db.rides, db.prices, db.items, db.bundles, db.sales, db.saleLines, db.tickets, db.auditLog], async () => {
    const at = new Date();
    const prices = await currentPrices(at.toISOString());
    const rides = new Map((await db.rides.toArray()).map((r) => [r.id, r]));
    const items = new Map((await db.items.toArray()).map((i) => [i.id, i]));
    const bundles = new Map((await db.bundles.toArray()).map((b) => [b.id, b]));
    const tillId = String((await db.meta.get('tillId'))?.value ?? 'T1');
    const saleId = uuid();

    // Each thing tapped becomes tickets-to-be (ride, name, price) in the order they appear on screen:
    // rides, then discounted items, then bundles, each bundle's tickets kept together.
    type Want = { rideId: string; rideName: string; price: number; priceId: string; itemId?: string; bundleId?: string; bundleName?: string };
    const groups: { order: number; wants: Want[] }[] = [];
    for (const [key, qty] of entries) {
      if (key.startsWith('item:')) {
        const item = items.get(key.slice(5));
        if (!item || !rides.has(item.rideId)) throw new Error('That discounted ticket is no longer on the till');
        if (!shownNow(item, at)) throw new Error(`${item.name} is not on sale right now`);
        const w: Want = { rideId: item.rideId, rideName: item.name, price: item.price, priceId: `item:${item.id}`, itemId: item.id };
        groups.push({ order: 1e6 + item.sort, wants: Array.from({ length: qty }, () => w) });
      } else if (key.startsWith('bundle:')) {
        const b = bundles.get(key.slice(7));
        if (!b || !b.rides.every((r) => rides.has(r.rideId))) throw new Error('That bundle is no longer on the till');
        if (!shownNow(b, at)) throw new Error(`${b.name} is not on sale right now`);
        const one = b.rides.flatMap((r) => Array.from({ length: r.qty }, () => r.rideId));
        const shares = splitBundle(b.price, one.map((id) => prices.get(id)?.price ?? 0));
        const wants: Want[] = [];
        for (let i = 0; i < qty; i++) {
          one.forEach((rideId, k) => wants.push({
            rideId, rideName: rides.get(rideId)!.name, price: shares[k], priceId: `bundle:${b.id}`, bundleId: b.id, bundleName: b.name,
          }));
        }
        groups.push({ order: 2e6 + b.sort, wants });
      } else {
        const price = prices.get(key);
        const ride = rides.get(key);
        if (!price || !ride) throw new Error(`No price for ${key}`);
        if (!shownNow(ride, at)) throw new Error(`${ride.name} is not on sale right now`);
        const w: Want = { rideId: ride.id, rideName: ride.name, price: price.price, priceId: price.id };
        groups.push({ order: ride.sort, wants: Array.from({ length: qty }, () => w) });
      }
    }
    groups.sort((a, b) => a.order - b.order);
    const wants = groups.flatMap((g) => g.wants);

    // Lines: one per ride, price and source, so takings by ride still add up.
    const lines: SaleLine[] = [];
    const byKey = new Map<string, SaleLine>();
    for (const w of wants) {
      const k = [w.rideId, w.priceId, w.price].join('|');
      const have = byKey.get(k);
      if (have) { have.qty++; continue; }
      const l: SaleLine = { id: uuid(), saleId, rideId: w.rideId, qty: 1, priceId: w.priceId, unitPriceCharged: w.price,
        ...(w.itemId ? { itemId: w.itemId } : {}), ...(w.bundleId ? { bundleId: w.bundleId } : {}) };
      byKey.set(k, l); lines.push(l);
    }

    const counter = Number((await db.meta.get('serialCounter'))?.value ?? 0);
    await db.meta.put({ key: 'serialCounter', value: counter + wants.length });

    const tickets: Ticket[] = wants.map((w, i) => ({
      id: uuid(), saleId, seq: i + 1, rideId: w.rideId, rideName: w.rideName, price: w.price,
      ...(w.itemId ? { itemId: w.itemId } : {}),
      ...(w.bundleId ? { bundleId: w.bundleId, bundleName: w.bundleName } : {}),
      serialNo: ticketNo(tillId, counter + i + 1),
      printStatus: 'queued' as const, attempts: 0, lastError: null,
    }));

    const total = lines.reduce((s, l) => s + l.qty * l.unitPriceCharged, 0);
    if (input.tender === 'cash' && input.cashTendered != null && input.cashTendered < total) {
      throw new Error('Cash tendered is less than the total');
    }
    const sale: Sale = {
      id: saleId, tillId, shiftId: input.shiftId ?? null, total, tender: input.tender,
      cashTendered: input.tender === 'cash' ? input.cashTendered ?? null : null,
      printStatus: 'pending', syncStatus: 'local', rev: 0, createdAtDevice: now(),
      soldBy: input.cashier?.userId ?? null, soldByName: input.cashier?.name ?? null,
    };

    await db.sales.add(sale);
    await db.saleLines.bulkAdd(lines);
    await db.tickets.bulkAdd(tickets);
    return { sale, lines, tickets };
  });
}

export async function ticketsFor(saleId: string): Promise<Ticket[]> {
  return db.tickets.where('[saleId+seq]').between([saleId, 0], [saleId, Infinity]).toArray();
}

export async function audit(action: string, entity: string, entityId: string, payload: unknown = null) {
  await db.auditLog.add({ id: uuid(), action, entity, entityId, payload, createdAt: now(), synced: 0 });
}

/** Change a sale (or note that its tickets changed) so the next upload sends it again. */
export async function updateSale(saleId: string, patch: Partial<Sale> = {}) {
  await db.sales.where('id').equals(saleId).modify((s) => {
    Object.assign(s, patch);
    s.rev = (s.rev ?? 0) + 1;
    s.syncStatus = 'local';
  });
}

export async function unsyncedCount(): Promise<number> {
  return db.sales.where('syncStatus').equals('local').count();
}

export async function todaysTakings(): Promise<{ count: number; total: number }> {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const sales = await db.sales.where('createdAtDevice').aboveOrEqual(start.toISOString()).toArray();
  return { count: sales.length, total: sales.reduce((s, x) => s + x.total, 0) };
}
