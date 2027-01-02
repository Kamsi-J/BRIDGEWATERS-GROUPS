// @vitest-environment node
/**
 * migration_park_ticket_lookup.sql on top of the park till migrations, in an in-memory Postgres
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
const ACCOUNTANT = '66666666-6666-6666-6666-666666666666';
const CASHIER = '77777777-7777-7777-7777-777777777777';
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
const T1 = 'c0000000-0000-0000-0000-000000000001';
const T2 = 'c0000000-0000-0000-0000-000000000002';
const T3 = 'c0000000-0000-0000-0000-000000000003';
const ticket = (id: string, seq: number, no: string, printStatus = 'printed') =>
  ({ id, seq, rideId: 'roller-coaster', rideName: 'Roller Coaster', price: 3000, serialNo: no, printStatus, attempts: 1, lastError: null });
const auditRow = (n: number, action: string, entity: string, entityId: string, payload: object) =>
  ({ id: `d0000000-0000-0000-0000-00000000000${n}`, action, entity, entityId, payload, createdAt: '2026-12-24T10:05:00Z' });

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
  await db.exec(`insert into auth.users values ('${MD}'), ('${ADA}'), ('${AUDITOR}'), ('${ACCOUNTANT}'), ('${CASHIER}');
    insert into public.profiles (id, role, full_name) values ('${MD}', 'md', 'The MD'), ('${ADA}', 'sales_person', 'Ada Obi'),
      ('${AUDITOR}', 'auditor', 'Audrey Okeke'), ('${ACCOUNTANT}', 'accountant', 'Chidi Nnaji'), ('${CASHIER}', 'cashier', 'Cash');`);

  // Ada sells three tickets in one sale. 100002 is reprinted; 100003 never came out.
  await as(ADA, LAPTOP);
  await db.query(`select public.park_check_till('Oakland till 1', 'test')`);
  await db.query(`update public.devices set status = 'approved' where user_id = $1`, [ADA]);
  const sale = {
    id: SALE, total: 9000, tender: 'cash', cashTendered: 10000, printStatus: 'needs_attention', createdAtDevice: '2026-12-24T10:00:00Z',
    lines: [{ id: 'b0000000-0000-0000-0000-000000000001', rideId: 'roller-coaster', qty: 3, priceId: 'roller-coaster:v1', unitPriceCharged: 3000 }],
    tickets: [ticket(T1, 1, '100001'), ticket(T2, 2, '100002'), ticket(T3, 3, '100003', 'failed')],
  };
  await db.query(`select public.park_upload('T1', $1::jsonb, $2::jsonb)`, [JSON.stringify([sale]), JSON.stringify([
    auditRow(1, 'reprint', 'ticket', T2, { serialNo: '100002', saleId: SALE }),
    auditRow(2, 'ticket_problem', 'sale', SALE, { lastSeqOut: 2, missing: ['100003'] }),
  ])]);
}, 60_000);

afterAll(async () => { await db?.close(); });

describe('migration_park_ticket_lookup.sql', () => {
  it('shows a ticket with its sale, seller, the other tickets and what the till logged', async () => {
    await as(AUDITOR);
    const r = await one<any>(`select public.park_ticket_lookup(' 100002 ') r`);
    expect(r.found).toBe(true);
    expect(r.ticket).toMatchObject({ ride: 'Roller Coaster', price: 3000, printStatus: 'printed' });
    expect(r.sale).toMatchObject({ till: 'T1', soldBy: 'Ada Obi', tender: 'cash', total: 9000, cashTendered: 10000 });
    expect(r.saleTickets.map((t: any) => t.ticketNo)).toEqual(['100001', '100002', '100003']);
    expect(r.events.map((e: any) => e.action)).toEqual(['reprint']);
  });

  it('links a "did not come out" report only to the ticket it names', async () => {
    await as(ACCOUNTANT);
    expect((await one<any>(`select public.park_ticket_lookup('100003') r`)).events.map((e: any) => e.action)).toEqual(['ticket_problem']);
    expect((await one<any>(`select public.park_ticket_lookup('100001') r`)).events).toEqual([]);
  });

  it('says plainly when a ticket number was never sold, and still shows notes on it', async () => {
    await as(AUDITOR);
    await db.query(`select public.park_ticket_add_note('999999', 'note', 'Customer showed this at the gate')`);
    const r = await one<any>(`select public.park_ticket_lookup('999999') r`);
    expect(r.found).toBe(false);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatchObject({ kind: 'note', by: 'Audrey Okeke', body: 'Customer showed this at the gate' });
  });

  it('lets a query be raised and resolved once, with who did each', async () => {
    await as(AUDITOR);
    const q = await one<any>(`select public.park_ticket_add_note('100002', 'query', 'Why was this printed twice?') r`);
    let issues = await one<any>(`select public.park_ticket_issues('2026-12-24', '2026-12-24') r`);
    expect(issues.openQueries.map((n: any) => n.ticketNo)).toEqual(['100002']);

    await as(ACCOUNTANT);
    const done = await one<any>(`select public.park_ticket_resolve($1, 'Paper jam, first copy torn') r`, [q.id]);
    expect(done).toMatchObject({ resolvedBy: 'Chidi Nnaji', resolution: 'Paper jam, first copy torn' });
    await expect(db.query(`select public.park_ticket_resolve($1, 'again')`, [q.id])).rejects.toThrow('already resolved');
    issues = await one<any>(`select public.park_ticket_issues('2026-12-24', '2026-12-24') r`);
    expect(issues.openQueries).toEqual([]);
  });

  it('lists the tickets that had issues in the period, with what happened', async () => {
    await as(MD);
    const r = await one<any>(`select public.park_ticket_issues('2026-12-24', '2026-12-24') r`);
    const by = Object.fromEntries(r.tickets.map((t: any) => [t.ticketNo, t.issues]));
    expect(by['100001']).toBeUndefined();
    expect(by['100002']).toEqual(['reprinted', 'has_notes']);
    expect(by['100003']).toEqual(['not_printed', 'reported_missing']);
    expect((await one<any>(`select public.park_ticket_issues('2026-12-25', '2026-12-31') r`)).tickets).toEqual([]);
  });

  it('refuses empty notes and anyone who is not MD, Admin, Auditor or Accountant', async () => {
    await as(AUDITOR);
    await expect(db.query(`select public.park_ticket_add_note('100001', 'note', '   ')`)).rejects.toThrow('Write the note');
    await expect(db.query(`select public.park_ticket_add_note('100001', 'gossip', 'x')`)).rejects.toThrow('note or query');
    for (const who of [ADA, CASHIER]) {
      await as(who, LAPTOP);
      await expect(db.query(`select public.park_ticket_lookup('100001')`)).rejects.toThrow('Not allowed');
      await expect(db.query(`select public.park_ticket_add_note('100001', 'note', 'hi')`)).rejects.toThrow('Not allowed');
    }
  });

  it('lets Auditor and Accountant read rides and prices; only Admin and MD may change them', async () => {
    const { rows } = await db.query<{ p: string; cmd: string; q: string }>(
      `select policyname p, cmd, coalesce(qual, with_check) q from pg_policies where tablename in ('park_rides','park_prices') and policyname <> 'device_gate' order by 1`);
    for (const r of rows) {
      if (r.cmd === 'SELECT') expect(r.q).toMatch(/auditor.*accountant/);
      else expect(r.q).not.toMatch(/auditor|accountant/);
    }
    expect(rows.filter((r) => r.cmd === 'SELECT')).toHaveLength(2);
  });

  it('can be run twice without errors', async () => {
    await db.exec(sql('migration_park_ticket_lookup.sql'));
    await as(AUDITOR);
    expect((await one<any>(`select public.park_ticket_lookup('999999') r`)).notes).toHaveLength(1);
  });
});
