// @vitest-environment node
/**
 * migration_park_manager.sql on top of the other park migrations, in an in-memory Postgres
 * (same Supabase stubs as sql-roles.test.ts).
 */
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../../../..');
const sql = (f: string) => readFileSync(resolve(root, f), 'utf8');

const MD = '22222222-2222-2222-2222-222222222222';
const ADA = '33333333-3333-3333-3333-333333333333';      // sales person
const AUDITOR = '55555555-5555-5555-5555-555555555555';
const ADMIN = '66666666-6666-6666-6666-666666666666';
const PM = '88888888-8888-8888-8888-888888888888';       // park manager
const LAPTOP = 'x'.repeat(48);

let db: PGlite;

async function as(uid: string, token = '') {
  await db.query(`select set_config('test.uid', $1, false), set_config('request.headers', $2, false)`,
    [uid, JSON.stringify({ 'x-device-id': token })]);
}
async function one<T>(q: string, args: unknown[] = []) {
  const { rows } = await db.query<{ r: T }>(q, args);
  return rows[0].r;
}
/** Run statements as the signed-in user with table policies applied, like the portal does. */
async function asUser<T>(fn: () => Promise<T>) {
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}

const SALE = 'a0000000-0000-0000-0000-000000000001';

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
    create function public.handle_new_user() returns text language plpgsql as $f$
    begin
      if 'x' not in ('banqueting_manager','bdm','admin','md','storekeeper','cashier','park_till','gm','hr','staff') then return 'staff'; end if;
      return 'x';
    end $f$;
  `);
  await db.exec(sql('migration_device_binding.sql'));
  await db.exec(sql('migration_park_till.sql'));
  await db.exec(sql('migration_till_roles.sql'));
  await db.exec(sql('migration_park_ticket_lookup.sql'));
  await db.exec(sql('migration_park_manager.sql'));
  await db.exec(`insert into auth.users values ('${MD}'), ('${ADA}'), ('${AUDITOR}'), ('${ADMIN}'), ('${PM}');
    insert into public.profiles (id, role, full_name) values ('${MD}', 'md', 'The MD'), ('${ADA}', 'sales_person', 'Ada Obi'),
      ('${AUDITOR}', 'auditor', 'Audrey'), ('${ADMIN}', 'admin', 'Admin'), ('${PM}', 'park_manager', 'Paul Manager');
    grant usage on schema public to authenticated;
    grant select, insert, update, delete on all tables in schema public to authenticated;`);

  await as(ADA, LAPTOP);
  await db.query(`select public.park_check_till('Oakland till 1', 'test')`);
  await db.query(`update public.devices set status = 'approved' where user_id = $1`, [ADA]);
  const sale = {
    id: SALE, total: 5000, tender: 'pos', cashTendered: null, printStatus: 'printed', createdAtDevice: '2026-12-24T10:00:00Z',
    lines: [{ id: 'b0000000-0000-0000-0000-000000000001', rideId: 'bumper-car', qty: 1, priceId: 'bumper-car:v1', unitPriceCharged: 2000 },
      { id: 'b0000000-0000-0000-0000-000000000002', rideId: 'roller-coaster', qty: 1, priceId: 'roller-coaster:v1', unitPriceCharged: 3000 }],
    tickets: [
      { id: 'c0000000-0000-0000-0000-000000000001', seq: 1, rideId: 'bumper-car', rideName: 'Bumper Car', price: 2000, serialNo: '100001', printStatus: 'printed', attempts: 1, lastError: null },
      { id: 'c0000000-0000-0000-0000-000000000002', seq: 2, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 3000, serialNo: '100002', printStatus: 'printed', attempts: 1, lastError: null }],
  };
  await db.query(`select public.park_upload('T1', $1::jsonb)`, [JSON.stringify([sale])]);
}, 60_000);

afterAll(async () => { await db?.close(); });

describe('migration_park_manager.sql', () => {
  it('adds the park_manager role to the installed role lists', async () => {
    const { rows } = await db.query<{ d: string }>(`select pg_get_functiondef('public.handle_new_user'::regproc) d`);
    expect(rows[0].d).toContain(`'accountant','park_manager'`);
  });

  it('lets only the Park manager change prices and make them final', async () => {
    for (const who of [ADMIN, MD]) {
      await as(who);
      await expect(db.query(`select public.park_set_price('carousel', 1800)`)).rejects.toThrow('Only the Park manager');
      await expect(db.query(`select public.park_set_prices_final(true)`)).rejects.toThrow('Only the Park manager');
    }
    await as(PM);
    await db.query(`select public.park_set_price('carousel', 1800)`);
    await db.query(`select public.park_set_prices_final(true)`);
    const { rows } = await db.query<{ p: number }>(`select price p from park_prices where ride_id = 'carousel' order by effective_from desc limit 1`);
    expect(rows[0].p).toBe(1800);
  });

  it('lets the Park manager add discounted items and hide rides; Admin can only look', async () => {
    await as(PM);
    await asUser(() => db.query(`insert into park_items (id, ride_id, name, price) values ('bumper-kids', 'bumper-car', 'Bumper Car (Kids)', 1500)`));
    await asUser(() => db.query(`update park_rides set active = false where id = 'pirate-ship'`));
    await as(ADMIN);
    const items = await asUser(() => db.query<{ name: string }>(`select name from park_items`));
    expect(items.rows.map((r) => r.name)).toEqual(['Bumper Car (Kids)']);
    await asUser(() => db.query(`update park_rides set active = true where id = 'pirate-ship'`));
    await expect(asUser(() => db.query(`insert into park_items (id, ride_id, name, price) values ('x', 'carousel', 'X', 1)`))).rejects.toThrow();
    const { rows } = await db.query<{ a: boolean }>(`select active a from park_rides where id = 'pirate-ship'`);
    expect(rows[0].a).toBe(false); // Admin's update matched no rows
  });

  it('saves a bundle with its rides, and checks it', async () => {
    await as(PM);
    const id = await one<string>(`select public.park_save_bundle($1::jsonb) r`, [JSON.stringify({
      name: 'Thrill pack', price: 5000, rides: [{ rideId: 'bumper-car' }, { rideId: 'roller-coaster' }, { rideId: 'carousel' }] })]);
    expect(id).toBe('thrill-pack');
    await one(`select public.park_save_bundle($1::jsonb) r`, [JSON.stringify({
      id, name: 'Thrill pack', price: 4500, rides: [{ rideId: 'bumper-car' }, { rideId: 'roller-coaster', qty: 2 }] })]);
    const { rows } = await db.query<{ ride_id: string; qty: number }>(`select ride_id, qty from park_bundle_rides where bundle_id = $1 order by ride_id`, [id]);
    expect(rows).toEqual([{ ride_id: 'bumper-car', qty: 1 }, { ride_id: 'roller-coaster', qty: 2 }]);
    await expect(db.query(`select public.park_save_bundle($1::jsonb)`, [JSON.stringify({ name: 'Solo', price: 1000, rides: [{ rideId: 'carousel' }] })]))
      .rejects.toThrow('at least two rides');
    await expect(db.query(`select public.park_save_bundle($1::jsonb)`, [JSON.stringify({
      name: 'Bad dates', price: 1000, rides: [{ rideId: 'carousel' }, { rideId: 'bumper-car' }], showFrom: '2027-02-01', showUntil: '2027-01-01' })]))
      .rejects.toThrow('end must be after');
    await as(MD);
    await expect(db.query(`select public.park_save_bundle($1::jsonb)`, [JSON.stringify({ name: 'Nope', price: 1, rides: [] })]))
      .rejects.toThrow('Only the Park manager');
  });

  it('gives tills rides that are shown right now, plus items and bundles with their dates', async () => {
    await as(PM);
    await asUser(() => db.query(`update park_rides set active = true, show_from = now() + interval '1 day' where id = 'coffee-cup'`));
    await as(ADA, LAPTOP);
    const c = await one<any>(`select public.park_catalog() r`);
    const shown = Object.fromEntries(c.rides.map((r: any) => [r.id, r.active]));
    expect(shown).toMatchObject({ 'bumper-car': true, 'pirate-ship': false, 'coffee-cup': false });
    expect(c.items[0]).toMatchObject({ id: 'bumper-kids', rideId: 'bumper-car', price: 1500, active: true });
    expect(c.bundles[0]).toMatchObject({ id: 'thrill-pack', price: 4500 });
    expect(c.bundles[0].rides).toEqual([{ rideId: 'bumper-car', qty: 1 }, { rideId: 'roller-coaster', qty: 2 }]);
    expect(c.pricesFinal).toBe(true);
  });

  it('lists sales with their tickets, searchable by ticket number, seller or till', async () => {
    for (const who of [PM, AUDITOR, MD]) {
      await as(who);
      const r = await one<any>(`select public.park_sales_list('2026-12-24', '2026-12-24') r`);
      expect(r.sales).toHaveLength(1);
      expect(r.sales[0]).toMatchObject({ soldBy: 'Ada Obi', tender: 'pos', total: 5000, till: 'T1' });
      expect(r.sales[0].tickets.map((t: any) => t.ticketNo)).toEqual(['100001', '100002']);
    }
    await as(PM);
    for (const q of ['100002', 'ada', 'T1']) {
      expect((await one<any>(`select public.park_sales_list('2026-12-24', '2026-12-24', $1) r`, [q])).sales).toHaveLength(1);
    }
    expect((await one<any>(`select public.park_sales_list('2026-12-24', '2026-12-24', 'nobody') r`)).sales).toEqual([]);
    await as(ADA, LAPTOP);
    await expect(db.query(`select public.park_sales_list('2026-12-24', '2026-12-24')`)).rejects.toThrow('Not allowed');
  });

  it('gives the Park manager takings and ticket tracing', async () => {
    await as(PM);
    expect((await one<any>(`select public.park_summary('2026-12-24', '2026-12-24') r`)).total).toBe(5000);
    expect((await one<any>(`select public.park_ticket_lookup('100001') r`)).found).toBe(true);
  });

  it('can be run twice without errors', async () => {
    await db.exec(sql('migration_park_manager.sql'));
    const { rows } = await db.query<{ d: string }>(`select pg_get_functiondef('public.handle_new_user'::regproc) d`);
    expect(rows[0].d.match(/'park_manager'/g)).toHaveLength(1);
    const s = await db.query<{ d: string }>(`select pg_get_functiondef('public.park_summary(date,date)'::regprocedure) d`);
    expect(s.rows[0].d.match(/'park_manager'/g)).toHaveLength(1);
  });
});
