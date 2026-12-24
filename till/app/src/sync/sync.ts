import { db } from '../db/db';
import type { AuditEntry, Price, Ride, Sale, SaleLine, Ticket } from '../domain/types';

/**
 * Phase 4: copy sales up to the Bridge Waters Supabase project and bring ride prices down.
 * The till never waits for this. Selling and printing work the same with or without internet;
 * this runs in the background and catches up whenever a connection appears.
 */

export type DeviceState = 'pending' | 'approved' | 'revoked' | 'exempt';

export interface Catalog {
  rides: Ride[];
  prices: Price[];
  pricesFinal: boolean;
}

export interface UploadSale extends Sale { lines: SaleLine[]; tickets: Ticket[] }

/** Everything the till needs from the server. Supabase in the app, a fake in tests. */
export interface Remote {
  signedIn(): Promise<boolean>;
  checkDevice(label: string): Promise<DeviceState>;
  catalog(): Promise<Catalog>;
  upload(tillId: string, sales: UploadSale[], audit: AuditEntry[]): Promise<void>;
}

export type SyncState =
  | { kind: 'not_connected' }
  | { kind: 'offline' }
  | { kind: 'waiting_approval' }
  | { kind: 'revoked' }
  | { kind: 'syncing' }
  | { kind: 'ok'; at: string }
  | { kind: 'error'; message: string };

export interface SyncStatus { state: SyncState; waiting: number; lastOk: string | null }

let status: SyncStatus = { state: { kind: 'not_connected' }, waiting: 0, lastOk: null };
const listeners = new Set<(s: SyncStatus) => void>();
const catalogListeners = new Set<() => void>();

export const getSyncStatus = () => status;
export function onSyncStatus(fn: (s: SyncStatus) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }
/** Rides or prices changed: the selling screen should reload them. */
export function onCatalogChange(fn: () => void) { catalogListeners.add(fn); return () => { catalogListeners.delete(fn); }; }

function setStatus(patch: Partial<SyncStatus>) {
  status = { ...status, ...patch };
  listeners.forEach((f) => f(status));
}

export const SALES_PER_BATCH = 25;
export const AUDIT_PER_BATCH = 200;

export async function waitingCount() {
  return db.sales.where('syncStatus').equals('local').count();
}

/** Replace the till's rides and prices with the portal's. Returns true if anything changed. */
export async function applyCatalog(c: Catalog): Promise<boolean> {
  return db.transaction('rw', db.rides, db.prices, db.meta, async () => {
    const before = JSON.stringify([await db.rides.orderBy('sort').toArray(), await db.prices.orderBy('id').toArray(),
      (await db.meta.get('pricesFinal'))?.value ?? false]);
    const keep = new Set(c.rides.map((r) => r.id));
    // A ride the portal doesn't list any more is hidden, not deleted: old tickets still name it.
    for (const r of await db.rides.toArray()) if (!keep.has(r.id) && r.active) await db.rides.update(r.id, { active: false });
    await db.rides.bulkPut(c.rides.map((r) => ({ id: r.id, name: r.name, active: r.active, sort: r.sort })));
    await db.prices.bulkPut(c.prices.map((p) => ({ id: p.id, rideId: p.rideId, price: p.price, effectiveFrom: new Date(p.effectiveFrom).toISOString() })));
    await db.meta.put({ key: 'pricesFinal', value: c.pricesFinal });
    const after = JSON.stringify([await db.rides.orderBy('sort').toArray(), await db.prices.orderBy('id').toArray(), c.pricesFinal]);
    return before !== after;
  });
}

/** Upload everything not yet on the server, in batches. Returns how many sales went up. */
export async function uploadPending(remote: Remote, tillId: string): Promise<number> {
  let sent = 0;
  for (;;) {
    const sales = await db.sales.where('syncStatus').equals('local').limit(SALES_PER_BATCH).toArray();
    const audit = await db.auditLog.where('synced').equals(0).limit(AUDIT_PER_BATCH).toArray();
    if (!sales.length && !audit.length) return sent;
    const full: UploadSale[] = [];
    for (const s of sales) {
      full.push({
        ...s,
        lines: await db.saleLines.where('saleId').equals(s.id).toArray(),
        tickets: await db.tickets.where('[saleId+seq]').between([s.id, 0], [s.id, Infinity]).toArray(),
      });
    }
    await remote.upload(tillId, full, audit);
    // Only mark what didn't change while it was on its way (a reprint mid-upload goes up next time).
    await db.transaction('rw', db.sales, db.auditLog, async () => {
      for (const s of sales) {
        await db.sales.where('id').equals(s.id).modify((cur) => { if (cur.rev === s.rev) cur.syncStatus = 'synced'; });
      }
      await db.auditLog.bulkUpdate(audit.map((a) => ({ key: a.id, changes: { synced: 1 as const } })));
    });
    sent += sales.length;
    if (sales.length < SALES_PER_BATCH && audit.length < AUDIT_PER_BATCH) return sent;
  }
}

let running = false;

/** One pass: check approval, refresh prices, upload. Safe to call often; overlapping calls are skipped. */
export async function syncOnce(remote: Remote, opts: { tillId: string; label: string; online?: boolean }): Promise<SyncState> {
  if (running) return status.state;
  running = true;
  const finish = async (state: SyncState) => {
    setStatus({ state, waiting: await waitingCount(), ...(state.kind === 'ok' ? { lastOk: state.at } : {}) });
    return state;
  };
  try {
    if (opts.online === false) return await finish({ kind: 'offline' });
    if (!(await remote.signedIn())) return await finish({ kind: 'not_connected' });
    setStatus({ state: { kind: 'syncing' } });
    const device = await remote.checkDevice(opts.label);
    if (device === 'pending') return await finish({ kind: 'waiting_approval' });
    if (device === 'revoked') return await finish({ kind: 'revoked' });
    if (await applyCatalog(await remote.catalog())) catalogListeners.forEach((f) => f());
    await uploadPending(remote, opts.tillId);
    return await finish({ kind: 'ok', at: new Date().toISOString() });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // A dropped connection mid-sync is ordinary at the park, not an error worth showing.
    if (/fetch|network|timeout|Failed to fetch|Load failed/i.test(message)) return await finish({ kind: 'offline' });
    return await finish({ kind: 'error', message });
  } finally {
    running = false;
  }
}
