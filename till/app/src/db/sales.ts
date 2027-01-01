import { db } from './db';
import type { OrderQuantities, Price, Ride, Sale, SaleLine, Tender, Ticket } from '../domain/types';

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

export async function activeRides(): Promise<Ride[]> {
  return (await db.rides.orderBy('sort').toArray()).filter((r) => r.active);
}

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

  return db.transaction('rw', [db.meta, db.rides, db.prices, db.sales, db.saleLines, db.tickets, db.auditLog], async () => {
    const prices = await currentPrices();
    const rides = new Map((await db.rides.toArray()).map((r) => [r.id, r]));
    const tillId = String((await db.meta.get('tillId'))?.value ?? 'T1');
    const saleId = uuid();

    const lines: SaleLine[] = [];
    for (const [key, qty] of entries) {
      const rideId = key;
      const price = prices.get(rideId);
      const ride = rides.get(rideId);
      if (!price || !ride) throw new Error(`No price for ${key}`);
      lines.push({ id: uuid(), saleId, rideId, qty, priceId: price.id, unitPriceCharged: price.price });
    }
    // Print in the order rides appear on screen.
    lines.sort((a, b) => rides.get(a.rideId)!.sort - rides.get(b.rideId)!.sort);

    const ticketCount = lines.reduce((n, l) => n + l.qty, 0);
    const counter = Number((await db.meta.get('serialCounter'))?.value ?? 0);
    await db.meta.put({ key: 'serialCounter', value: counter + ticketCount });

    const tickets: Ticket[] = [];
    let seq = 0;
    for (const l of lines) {
      for (let i = 0; i < l.qty; i++) {
        seq++;
        tickets.push({
          id: uuid(), saleId, seq, rideId: l.rideId, rideName: rides.get(l.rideId)!.name,
          price: l.unitPriceCharged,
          serialNo: ticketNo(tillId, counter + seq),
          printStatus: 'queued', attempts: 0, lastError: null,
        });
      }
    }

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
