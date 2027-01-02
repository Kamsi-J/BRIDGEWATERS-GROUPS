import Dexie, { type Table } from 'dexie';
import { SEED_PRICES, SEED_RIDES } from '../domain/catalog';
import { WEB, WEB_TILL_ID } from '../web';
import type { AuditEntry, Bundle, Item, Price, Ride, Sale, SaleLine, Ticket } from '../domain/types';

interface Meta { key: string; value: unknown }

/**
 * The till's on-disk store (IndexedDB). Every write that matters is committed here before
 * anything is printed, so a power cut can never leave a printed ticket with no record.
 */
export class TillDB extends Dexie {
  meta!: Table<Meta, string>;
  rides!: Table<Ride, string>;
  prices!: Table<Price, string>;
  items!: Table<Item, string>;
  bundles!: Table<Bundle, string>;
  sales!: Table<Sale, string>;
  saleLines!: Table<SaleLine, string>;
  tickets!: Table<Ticket, string>;
  auditLog!: Table<AuditEntry, string>;

  constructor(name = 'oakland-till') {
    super(name);
    this.version(1).stores({
      meta: 'key',
      rides: 'id, sort',
      prices: 'id, [rideId+ticketType], effectiveFrom',
      sales: 'id, printStatus, syncStatus, createdAtDevice',
      saleLines: 'id, saleId',
      tickets: 'id, saleId, [saleId+seq], printStatus, serialNo',
      auditLog: 'id, action, createdAt',
    });
    // v2 (24 Dec 2026): one price per ride, no adult/child. Child prices go; the rest lose the field.
    this.version(2).stores({ prices: 'id, rideId, effectiveFrom' }).upgrade(async (tx) => {
      await tx.table('prices').filter((p) => p.ticketType === 'child').delete();
      await tx.table('prices').toCollection().modify((p) => { delete p.ticketType; });
    });
    // v3 (24 Dec 2026): upload to Supabase. Sales carry a revision; log entries a synced flag.
    this.version(3).stores({ auditLog: 'id, action, createdAt, synced' }).upgrade(async (tx) => {
      await tx.table('sales').toCollection().modify((s) => { s.rev ??= 0; });
      await tx.table('auditLog').toCollection().modify((a) => { a.synced ??= 0; });
    });
    // v4 (2 Jan 2027): the Park manager's discounted items and bundles.
    this.version(4).stores({ items: 'id, sort', bundles: 'id, sort' });
  }
}

export let db = new TillDB();

/** Tests swap in a fresh database. */
export function useDatabase(next: TillDB) { db = next; }

export async function seedIfEmpty(database: TillDB = db) {
  await database.transaction('rw', database.rides, database.prices, database.meta, async () => {
    if ((await database.rides.count()) === 0) await database.rides.bulkAdd(SEED_RIDES);
    if ((await database.prices.count()) === 0) await database.prices.bulkAdd(SEED_PRICES);
    if (!(await database.meta.get('tillId'))) await database.meta.put({ key: 'tillId', value: WEB ? WEB_TILL_ID : 'T1' });
    if (!(await database.meta.get('serialCounter'))) await database.meta.put({ key: 'serialCounter', value: 0 });
  });
}

/** False until the portal says prices are real; tickets print SAMPLE until then. */
export async function pricesAreFinal(database: TillDB = db): Promise<boolean> {
  return (await database.meta.get('pricesFinal'))?.value === true;
}

export async function getTillId(database: TillDB = db): Promise<string> {
  if (WEB) return WEB_TILL_ID;
  return String((await database.meta.get('tillId'))?.value ?? 'T1');
}

/** Ask the browser not to evict our data under storage pressure. Best effort. */
export async function requestPersistentStorage() {
  try { return (await navigator.storage?.persist?.()) ?? false; } catch { return false; }
}
