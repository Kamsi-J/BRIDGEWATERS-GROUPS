// @vitest-environment node
/**
 * migration_till_roles.sql on top of migration_park_till.sql, in an in-memory Postgres
 * (same Supabase stubs as sql.test.ts).
 */
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../../../..');
const sql = (f: string) => readFileSync(resolve(root, f), 'utf8');

const OLD_TILL = '11111111-1111-1111-1111-111111111111'; // a park_till account from before
const MD = '22222222-2222-2222-2222-222222222222';
const ADA = '33333333-3333-3333-3333-333333333333';      // sales person
const BEN = '44444444-4444-4444-4444-444444444444';      // sales person
const AUDITOR = '55555555-5555-5555-5555-555555555555';
const ACCOUNTANT = '66666666-6666-6666-6666-666666666666';
const LAPTOP = 'x'.repeat(48);
const OTHER_LAPTOP = 'z'.repeat(48);

let db: PGlite;

async function as(uid: string, token = LAPTOP) {
  await db.query(`select set_config('test.uid', $1, false), set_config('request.headers', $2, false)`,
    [uid, JSON.stringify({ 'x-device-id': token })]);
}

const sale = (n: number, soldBy?: string) => {
  const id = `a0000000-0000-0000-0000-00000000000${n}`;
  return {
    id, total: 3000, tender: 'cash', cashTendered: 5000, printStatus: 'printed', createdAtDevice: '2026-12-24T10:00:00Z', soldBy,
    lines: [{ id: id.replace(/^a/, 'b'), rideId: 'roller-coaster', qty: 1, priceId: 'roller-coaster:v1', unitPriceCharged: 3000 }],
    tickets: [{ id: id.replace(/^a/, 'c'), seq: 1, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 3000,
      serialNo: String(100000 + n), printStatus: 'printed', attempts: 1, lastError: null }],
  };
};
const upload = (...sales: object[]) => db.query(`select public.park_upload('T1', $1::jsonb)`, [JSON.stringify(sales)]);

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
    -- Stand-in for the installed handle_new_user, with its own role list like the real ones.
    create function public.handle_new_user() returns text language plpgsql as $f$
    begin
      if 'x' not in ('banqueting_manager','bdm','admin','md','storekeeper','cashier','park_till','gm','hr','staff') then return 'staff'; end if;
      return 'x';
    end $f$;
  `);
  await db.exec(sql('migration_device_binding.sql'));
  await db.exec(sql('migration_park_till.sql'));
  await db.exec(`insert into auth.users values ('${OLD_TILL}'), ('${MD}'), ('${ADA}'), ('${BEN}'), ('${AUDITOR}'), ('${ACCOUNTANT}');
    insert into public.profiles (id, role, full_name) values ('${OLD_TILL}', 'park_till', 'Till one'), ('${MD}', 'md', 'The MD');`);
  // One sale uploaded by the old till account before the change.
  await as(OLD_TILL);
  await db.query(`select public.check_device('Oakland till 1', 'test')`);
  await db.query(`update public.devices set status = 'approved' where user_id = $1`, [OLD_TILL]);
  await upload(sale(1));

  await db.exec(sql('migration_till_roles.sql'));
  await db.exec(`insert into public.profiles (id, role, full_name) values
    ('${ADA}', 'sales_person', 'Ada Obi'), ('${BEN}', 'sales_person', 'Ben Eze'),
    ('${AUDITOR}', 'auditor', 'Audrey'), ('${ACCOUNTANT}', 'accountant', 'Chidi');`);
}, 60_000);

afterAll(async () => { await db?.close(); });

describe('migration_till_roles.sql', () => {
  it('turns park_till accounts into sales people and no longer allows park_till', async () => {
    const { rows } = await db.query<{ role: string }>(`select role from profiles where id = $1`, [OLD_TILL]);
    expect(rows[0].role).toBe('sales_person');
    await expect(db.query(`update profiles set role = 'park_till' where id = $1`, [ADA])).rejects.toThrow(/check/i);
  });

  it('adds the new roles to the installed role lists', async () => {
    const { rows } = await db.query<{ d: string }>(`select pg_get_functiondef('public.handle_new_user'::regproc) d`);
    expect(rows[0].d).toContain(`'sales_person','auditor','accountant'`);
    expect(rows[0].d).not.toContain(`'park_till'`);
  });

  it('keeps the old till account working and records it as the seller of older sales', async () => {
    await as(OLD_TILL);
    await upload(sale(2));
    const { rows } = await db.query<{ n: string }>(`select sold_by_name n from park_sales order by id`);
    expect(rows.map((r) => r.n)).toEqual(['Till one', 'Till one']);
  });

  it('approves a new sales person on a laptop Admin already approved, but not on an unknown laptop', async () => {
    await as(ADA);
    const r1 = await db.query<{ r: { status: string } }>(`select public.park_check_till('Oakland till 1', 'test') r`);
    expect(r1.rows[0].r.status).toBe('approved');
    await as(BEN, OTHER_LAPTOP);
    const r2 = await db.query<{ r: { status: string } }>(`select public.park_check_till('Some laptop', 'test') r`);
    expect(r2.rows[0].r.status).toBe('pending');
    await expect(upload(sale(3))).rejects.toThrow('not approved');
  });

  it('records the seller the till sends, if it is a sales person; otherwise the uploader', async () => {
    await as(ADA);
    await upload(sale(4, BEN), sale(5, MD), sale(6, 'not-a-uuid'), sale(7));
    const { rows } = await db.query<{ id: string; n: string; by: string }>(
      `select id, sold_by_name n, sold_by::text by from park_sales where id >= 'a0000000-0000-0000-0000-000000000004' order by id`);
    expect(rows.map((r) => r.n)).toEqual(['Ben Eze', 'Ada Obi', 'Ada Obi', 'Ada Obi']);
    expect(rows[0].by).toBe(BEN);
  });

  it('lets a different sales person on the same till update print state', async () => {
    await as(BEN);
    await db.query(`select public.park_check_till('Oakland till 1', 'test')`);
    const s = { ...sale(4, BEN), printStatus: 'needs_attention' };
    await upload(s);
    const { rows } = await db.query<{ st: string }>(`select print_status st from park_sales where id = $1`, [s.id]);
    expect(rows[0].st).toBe('needs_attention');
  });

  it('gives the takings with a by-seller split to MD, Admin, Auditor and Accountant only', async () => {
    for (const who of [MD, AUDITOR, ACCOUNTANT]) {
      await as(who, '');
      const { rows } = await db.query<{ r: { total: number; bySeller: { seller: string; sales: number; total: number }[] } }>(
        `select public.park_summary('2026-12-24', '2026-12-24') r`);
      expect(rows[0].r.total).toBe(18000);
      expect(rows[0].r.bySeller).toEqual([
        { seller: 'Ada Obi', sales: 3, total: 9000 },
        { seller: 'Till one', sales: 2, total: 6000 },
        { seller: 'Ben Eze', sales: 1, total: 3000 },
      ]);
    }
    await as(ADA);
    await expect(db.query(`select public.park_summary('2026-12-24', '2026-12-24')`)).rejects.toThrow('Not allowed');
  });

  it('can be run twice without errors', async () => {
    await db.exec(sql('migration_till_roles.sql'));
    const { rows } = await db.query<{ d: string }>(`select pg_get_functiondef('public.handle_new_user'::regproc) d`);
    expect(rows[0].d.match(/'sales_person'/g)).toHaveLength(1);
  });
});
