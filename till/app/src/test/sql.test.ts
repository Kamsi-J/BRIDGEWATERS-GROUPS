// @vitest-environment node
/**
 * Runs the real migration SQL (repo root) in an in-memory Postgres, with just enough of Supabase
 * stubbed (auth.uid(), request headers, roles) to exercise the till functions.
 */
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../../../..');
const sql = (f: string) => readFileSync(resolve(root, f), 'utf8');

const TILL = '11111111-1111-1111-1111-111111111111';
const MD = '22222222-2222-2222-2222-222222222222';
const TOKEN = 'x'.repeat(48);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let db: PGlite;

async function as(uid: string, token = TOKEN) {
  await db.query(`select set_config('test.uid', $1, false), set_config('request.headers', $2, false)`,
    [uid, JSON.stringify({ 'x-device-id': token })]);
}

const sale = (id: string, ticketNo: string, printStatus = 'printed') => ({
  id, total: 6000, tender: 'cash', cashTendered: 10000, printStatus, createdAtDevice: '2026-12-24T10:00:00Z',
  lines: [{ id: id.replace(/^a/, 'b'), rideId: 'roller-coaster', qty: 2, priceId: 'roller-coaster:v1', unitPriceCharged: 3000 }],
  tickets: [
    { id: id.replace(/^a/, 'c'), seq: 1, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 3000, serialNo: ticketNo, printStatus, attempts: 1, lastError: null },
  ],
});

beforeAll(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role authenticated; create role anon;
    create schema auth; create schema extensions;
    create extension pgcrypto with schema extensions;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    create table public.profiles (id uuid primary key, full_name text default '', role text not null default 'admin', email text, property_id text);
    create table public.events (id uuid primary key default gen_random_uuid());
    create table public.requisitions (id uuid primary key default gen_random_uuid());
  `);
  await db.exec(sql('migration_device_binding.sql'));
  await db.exec(sql('migration_park_till.sql'));
  await db.exec(`insert into auth.users values ('${TILL}'), ('${MD}');
    insert into public.profiles (id, role) values ('${TILL}', 'park_till'), ('${MD}', 'md');`);
}, 60_000);

afterAll(async () => { await db?.close(); });

describe('migration_park_till.sql', () => {
  it('an unapproved till can neither download prices nor upload', async () => {
    await as(TILL);
    await db.query(`select public.check_device('Oakland till 1', 'test')`); // registers it as pending
    await expect(db.query(`select public.park_catalog()`)).rejects.toThrow('not approved');
    await expect(db.query(`select public.park_upload('T1', '[]'::jsonb)`)).rejects.toThrow('not approved');
  });

  it('once approved, the till gets rides and prices, with prices not yet final', async () => {
    await db.query(`update public.devices set status = 'approved' where user_id = $1 and token_hash = $2`, [TILL, sha(TOKEN)]);
    await as(TILL);
    const { rows } = await db.query<{ c: { rides: unknown[]; prices: { rideId: string; price: number }[]; pricesFinal: boolean } }>(`select public.park_catalog() c`);
    expect(rows[0].c.rides).toHaveLength(5);
    expect(rows[0].c.prices.find((p) => p.rideId === 'roller-coaster')?.price).toBe(3000);
    expect(rows[0].c.pricesFinal).toBe(false);
  });

  it('a different device with the same till account is refused', async () => {
    await as(TILL, 'y'.repeat(48));
    await expect(db.query(`select public.park_catalog()`)).rejects.toThrow('not approved');
  });

  it('stores a sale once however often it is sent, and takes later print changes', async () => {
    await as(TILL);
    const id = 'a0000000-0000-0000-0000-000000000001';
    await db.query(`select public.park_upload('T1', $1::jsonb, $2::jsonb)`, [JSON.stringify([sale(id, '100001', 'needs_attention')]),
      JSON.stringify([{ id: 'd0000000-0000-0000-0000-000000000001', action: 'reprint', entity: 'ticket', entityId: 'x', payload: { a: 1 }, createdAt: '2026-12-24T10:01:00Z' }])]);
    await db.query(`select public.park_upload('T1', $1::jsonb)`, [JSON.stringify([sale(id, '100001', 'printed')])]);
    const counts = await db.query<{ s: number; l: number; t: number; a: number; st: string }>(`select
      (select count(*)::int from park_sales) s, (select count(*)::int from park_sale_lines) l,
      (select count(*)::int from park_tickets) t, (select count(*)::int from park_audit) a,
      (select print_status from park_sales) st`);
    expect(counts.rows[0]).toEqual({ s: 1, l: 1, t: 1, a: 1, st: 'printed' });
  });

  it('refuses a ticket number already used by another sale', async () => {
    await as(TILL);
    await expect(db.query(`select public.park_upload('T1', $1::jsonb)`,
      [JSON.stringify([sale('a0000000-0000-0000-0000-000000000002', '100001')])])).rejects.toThrow(/duplicate|unique/i);
  });

  it('gives the MD the takings by ride, payment type and till; nobody else', async () => {
    await as(MD, '');
    const { rows } = await db.query<{ r: { total: number; tickets: number; byRide: { ride: string; total: number }[]; byTender: Record<string, number>; byTill: Record<string, number>; reprints: number } }>(
      `select public.park_summary('2026-12-24', '2026-12-24') r`);
    expect(rows[0].r.total).toBe(6000);
    expect(rows[0].r.tickets).toBe(2);
    expect(rows[0].r.byRide).toEqual([{ ride: 'Roller Coaster', tickets: 2, total: 6000 }]);
    expect(rows[0].r.byTender).toEqual({ cash: 6000 });
    expect(rows[0].r.byTill).toEqual({ T1: 6000 });
    expect(rows[0].r.reprints).toBe(1);
    await as(TILL);
    await expect(db.query(`select public.park_summary('2026-12-24', '2026-12-24')`)).rejects.toThrow('Not allowed');
  });

  it('a new price is a new row, and the till picks up the latest; prices can be made final', async () => {
    await as(MD, '');
    await db.query(`select public.park_set_price('carousel', 2500)`);
    await db.query(`select public.park_set_prices_final(true)`);
    await as(TILL);
    const { rows } = await db.query<{ c: { prices: { rideId: string; price: number }[]; pricesFinal: boolean } }>(`select public.park_catalog() c`);
    expect(rows[0].c.prices.filter((p) => p.rideId === 'carousel').map((p) => p.price).sort()).toEqual([1500, 2500]);
    expect(rows[0].c.pricesFinal).toBe(true);
    await expect(db.query(`select public.park_set_price('carousel', 1)`)).rejects.toThrow('Not allowed');
  });

  it('can be run twice without errors', async () => {
    await db.exec(sql('migration_park_till.sql'));
  });
});
