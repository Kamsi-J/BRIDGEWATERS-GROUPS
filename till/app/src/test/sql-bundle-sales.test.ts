// @vitest-environment node
/**
 * migration_park_bundle_sales.sql on top of the other park migrations, in an in-memory Postgres
 * (same Supabase stubs as sql-park-manager.test.ts).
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
  await db.exec(sql('migration_park_bundle_sales.sql'));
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

const BSALE = 'a0000000-0000-0000-0000-000000000002';
const bundleSale = {
  id: BSALE, total: 4000, tender: 'cash', cashTendered: 5000, printStatus: 'printed', createdAtDevice: '2026-12-24T11:00:00Z',
  lines: [
    { id: 'b0000000-0000-0000-0000-000000000011', rideId: 'bumper-car', qty: 1, priceId: 'bundle:thrill', unitPriceCharged: 1600, bundleId: 'thrill' },
    { id: 'b0000000-0000-0000-0000-000000000012', rideId: 'roller-coaster', qty: 1, priceId: 'bundle:thrill', unitPriceCharged: 2400, bundleId: 'thrill' }],
  tickets: [
    { id: 'c0000000-0000-0000-0000-000000000011', seq: 1, rideId: 'bumper-car', rideName: 'Bumper Car', price: 1600, serialNo: '100011',
      printStatus: 'printed', attempts: 1, lastError: null, bundleId: 'thrill', bundleName: 'Thrill pack' },
    { id: 'c0000000-0000-0000-0000-000000000012', seq: 2, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 2400, serialNo: '100012',
      printStatus: 'printed', attempts: 1, lastError: null, bundleId: 'thrill', bundleName: 'Thrill pack' }],
};

describe('migration_park_bundle_sales.sql', () => {
  it('stores which bundle or discounted item a sale came from; old-style uploads still work', async () => {
    await as(ADA, LAPTOP);
    await db.query(`select public.park_upload('T1', $1::jsonb)`, [JSON.stringify([bundleSale])]);
    const { rows } = await db.query<{ ticket_no: string; bundle_id: string; bundle_name: string }>(
      `select ticket_no, bundle_id, bundle_name from public.park_tickets where sale_id in ($1, $2) order by ticket_no`, [SALE, BSALE]);
    expect(rows).toEqual([
      { ticket_no: '100001', bundle_id: null, bundle_name: null }, { ticket_no: '100002', bundle_id: null, bundle_name: null },
      { ticket_no: '100011', bundle_id: 'thrill', bundle_name: 'Thrill pack' }, { ticket_no: '100012', bundle_id: 'thrill', bundle_name: 'Thrill pack' }]);
    const { rows: l } = await db.query<{ n: number }>(`select count(*)::int n from public.park_sale_lines where bundle_id = 'thrill'`);
    expect(l[0].n).toBe(2);
  });

  it('sends each ride\'s switch so the till can apply dates itself', async () => {
    await db.query(`update public.park_rides set show_from = now() + interval '1 hour' where id = 'carousel'`);
    await as(ADA, LAPTOP);
    const c = await one<any>(`select public.park_catalog() r`);
    const carousel = c.rides.find((r: any) => r.id === 'carousel');
    expect(carousel.active).toBe(false);
    expect(carousel.on).toBe(true);
  });

  it('shows the bundle in sales records and ticket tracing', async () => {
    await as(AUDITOR);
    const list = await one<any>(`select public.park_sales_list('2026-12-24', '2026-12-24', '100011') r`);
    expect(list.sales[0].tickets.map((t: any) => t.bundle)).toEqual(['Thrill pack', 'Thrill pack']);
    const t = await one<any>(`select public.park_ticket_lookup('100012') r`);
    expect(t.ticket.bundle).toBe('Thrill pack');
    expect(t.saleTickets[0].bundle).toBe('Thrill pack');
  });

  it('can be run twice without errors', async () => {
    await db.exec(sql('migration_park_bundle_sales.sql'));
    await as(ADA, LAPTOP);
    const c = await one<any>(`select public.park_catalog() r`);
    expect(Object.keys(c.rides[0])).toContain('on');
    expect(JSON.stringify(c).match(/"on":/g)).toHaveLength(c.rides.length);
  });
});
