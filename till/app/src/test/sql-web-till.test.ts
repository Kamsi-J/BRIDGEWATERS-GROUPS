// @vitest-environment node
/**
 * migration_park_web_till.sql: the Park manager sells on the web till (till 9), in an in-memory
 * Postgres (same Supabase stubs as sql-park-manager.test.ts).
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
  await db.exec(sql('migration_park_web_till.sql'));
  await db.exec(`insert into auth.users values ('${MD}'), ('${ADA}'), ('${AUDITOR}'), ('${ADMIN}'), ('${PM}');
    insert into public.profiles (id, role, full_name) values ('${MD}', 'md', 'The MD'), ('${ADA}', 'sales_person', 'Ada Obi'),
      ('${AUDITOR}', 'auditor', 'Audrey'), ('${ADMIN}', 'admin', 'Admin'), ('${PM}', 'park_manager', 'Paul Manager');
    grant usage on schema public to authenticated;
    grant select, insert, update, delete on all tables in schema public to authenticated;`);

  await as(ADA, LAPTOP);
  await db.query(`select public.park_check_till('Oakland till 1', 'test')`);
  await db.query(`update public.devices set status = 'approved' where user_id = $1`, [ADA]);
}, 60_000);

afterAll(async () => { await db?.close(); });

const PC = 'p'.repeat(48); // the manager's computer
let n = 0;
function sale(serialNo: string) {
  n++;
  const id = `a0000000-0000-0000-0000-00000000000${n}`;
  return {
    id, total: 3000, tender: 'cash', cashTendered: 3000, printStatus: 'printed', createdAtDevice: '2027-01-02T10:00:00Z', soldBy: PM,
    lines: [{ id: `b0000000-0000-0000-0000-00000000000${n}`, rideId: 'roller-coaster', qty: 1, priceId: 'roller-coaster:v1', unitPriceCharged: 3000 }],
    tickets: [{ id: `c0000000-0000-0000-0000-00000000000${n}`, seq: 1, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 3000, serialNo, printStatus: 'printed', attempts: 1, lastError: null }],
  };
}
const upload = (till: string, s: object) => db.query(`select public.park_upload($1, $2::jsonb)`, [till, JSON.stringify([s])]);

test('the Park manager needs Admin to approve the computer first', async () => {
  await as(PM, PC);
  const r = await one<{ status: string }>(`select public.park_check_till('Oakland web till', 'test') as r`);
  expect(r.status).toBe('pending');
  await expect(db.query(`select public.park_catalog()`)).rejects.toThrow(/not approved/);
  await expect(upload('T9', sale('900001'))).rejects.toThrow(/not approved/);
});

test('once approved, the Park manager gets the catalog and uploads till 9 sales as the seller', async () => {
  await db.query(`update public.devices set status = 'approved' where user_id = $1`, [PM]);
  await as(PM, PC);
  await db.query(`select public.park_catalog()`);
  await upload('T9', sale('900001'));
  const { rows } = await db.query<{ till_id: string; sold_by: string; sold_by_name: string }>(
    `select till_id, sold_by, sold_by_name from public.park_sales where till_id = 'T9'`);
  expect(rows).toEqual([{ till_id: 'T9', sold_by: PM, sold_by_name: 'Paul Manager' }]);
});

test('the Park manager can only sell as till 9', async () => {
  await as(PM, PC);
  await expect(upload('T1', sale('100050'))).rejects.toThrow(/till 9/);
});

test('a sales person cannot use till 9', async () => {
  await as(ADA, LAPTOP);
  await expect(upload('T9', sale('900002'))).rejects.toThrow(/Till 9 is the web till/);
  await upload('T1', sale('100001'));
});

test('other roles still cannot use a till', async () => {
  await as(AUDITOR, PC);
  await expect(upload('T9', sale('900003'))).rejects.toThrow(/not approved/);
});
