// @vitest-environment node
import { TillDB, db, seedIfEmpty, useDatabase } from '../db/db';
import {
  AuthFailure, checkSupervisor, confirmOnline, getCashier, resetAuthForTests, restoreCashier, signIn, signOut, takeNotice,
  type AuthRemote, type RemoteUser,
} from '../auth/auth';
import { createSale } from '../db/sales';
import { cashierOnTicket } from '../print/runner';

const ADA: RemoteUser = { userId: 'u-ada', name: 'Ada Obi', role: 'sales_person' };
const BEN: RemoteUser = { userId: 'u-ben', name: 'Ben Eze', role: 'sales_person' };
const BOSS: RemoteUser = { userId: 'u-boss', name: 'Grace Admin', role: 'admin' };
const CASH: RemoteUser = { userId: 'u-cash', name: 'Cashier Kate', role: 'cashier' };

/** A pretend Supabase: accounts by email, a network switch, and the session it holds. */
function fakeRemote() {
  const users: Record<string, { pw: string; user: RemoteUser }> = {
    'ada@bw.ng': { pw: 'ada-secret-1', user: ADA },
    'ben@bw.ng': { pw: 'ben-secret-1', user: BEN },
    'boss@bw.ng': { pw: 'boss-secret-1', user: BOSS },
    'kate@bw.ng': { pw: 'kate-secret-1', user: CASH },
  };
  const state = { online: true, session: null as string | null };
  const check = async (email: string, pw: string) => {
    if (!state.online) throw new AuthFailure('network', 'No internet');
    const u = users[email];
    if (!u || u.pw !== pw) throw new AuthFailure('invalid', 'Wrong email or password.');
    return { ...u.user };
  };
  const remote: AuthRemote = {
    signIn: async (e, p) => { const u = await check(e, p); state.session = u.userId; return u; },
    signOut: async () => { state.session = null; },
    sessionUserId: async () => state.session,
    checkUser: check,
  };
  return { remote, users, state };
}

let n = 0;
beforeEach(async () => {
  resetAuthForTests();
  useDatabase(new TillDB(`auth-${++n}`));
  await seedIfEmpty();
});

describe('signing in on the till', () => {
  it('checks the form before asking anyone', async () => {
    const { remote } = fakeRemote();
    await expect(signIn(remote, 'not-an-email', 'whatever12', true)).rejects.toThrow('work email');
    await expect(signIn(remote, 'ada@bw.ng', 'short', true)).rejects.toThrow('at least 8');
  });

  it('online: a sales person gets in and the till holds their session', async () => {
    const { remote, state } = fakeRemote();
    const c = await signIn(remote, '  Ada@BW.ng ', 'ada-secret-1', true);
    expect(c).toMatchObject({ userId: 'u-ada', name: 'Ada Obi', offline: false, email: 'ada@bw.ng' });
    expect(state.session).toBe('u-ada');
  });

  it('online: refuses a wrong password and an account that is not a sales person', async () => {
    const { remote, state } = fakeRemote();
    await expect(signIn(remote, 'ada@bw.ng', 'wrong-password', true)).rejects.toThrow('Wrong email or password');
    await expect(signIn(remote, 'kate@bw.ng', 'kate-secret-1', true)).rejects.toThrow('cannot sell tickets');
    expect(state.session).toBeNull();
    expect(getCashier()).toBeNull();
  });

  it('never stores the password itself', async () => {
    const { remote } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    const saved = JSON.stringify(await db.meta.toArray());
    expect(saved).not.toContain('ada-secret-1');
  });

  it('offline: only someone who signed in here before, with the same password', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    await signOut(remote);
    state.online = false;
    await expect(signIn(remote, 'ben@bw.ng', 'ben-secret-1', false)).rejects.toThrow('signed in on this till before');
    await expect(signIn(remote, 'ada@bw.ng', 'not-her-password', false)).rejects.toThrow('Wrong email or password');
    const c = await signIn(remote, 'ada@bw.ng', 'ada-secret-1', false);
    expect(c).toMatchObject({ userId: 'u-ada', offline: true });
  });

  it('falls back to offline when the internet drops during sign-in', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    await signOut(remote);
    state.online = false;
    expect(await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true)).toMatchObject({ offline: true });
  });

  it('offline sign-in drops another person\'s session so nothing uploads under their name', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ben@bw.ng', 'ben-secret-1', true);
    await signOut(remote);
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    state.session = 'u-ada';
    await signOut(remote);
    state.session = 'u-ben'; // pretend a stale session survived
    state.online = false;
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', false);
    expect(state.session).toBeNull();
  });

  it('back online: confirms the offline sign-in and gets a session', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    await signOut(remote);
    state.online = false;
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', false);
    await confirmOnline(remote); // still offline: nothing happens
    expect(getCashier()?.offline).toBe(true);
    state.online = true;
    await confirmOnline(remote);
    expect(getCashier()).toMatchObject({ userId: 'u-ada', offline: false });
    expect(state.session).toBe('u-ada');
  });

  it('back online: a password changed in the portal signs the person out', async () => {
    const { remote, state, users } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    await signOut(remote);
    state.online = false;
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', false);
    users['ada@bw.ng'].pw = 'a-new-password';
    state.online = true;
    await confirmOnline(remote);
    expect(getCashier()).toBeNull();
    expect(takeNotice()).toMatch(/password was changed/);
    // The old password no longer works offline either.
    state.online = false;
    await expect(signIn(remote, 'ada@bw.ng', 'ada-secret-1', false)).rejects.toThrow('signed in on this till before');
  });

  it('back online: an account that lost the Sales person role is signed out', async () => {
    const { remote, state, users } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    await signOut(remote);
    state.online = false;
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', false);
    users['ada@bw.ng'].user = { ...ADA, role: 'staff' };
    state.online = true;
    await confirmOnline(remote);
    expect(getCashier()).toBeNull();
  });

  it('after a restart, carries on only if the till still holds that person\'s session', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    resetAuthForTests();
    expect(await restoreCashier(remote)).toMatchObject({ userId: 'u-ada' });
    resetAuthForTests();
    state.session = null;
    expect(await restoreCashier(remote)).toBeNull();
  });

  it('puts the seller on the sale and their first name on the ticket', async () => {
    const { remote } = fakeRemote();
    const c = await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    const { sale } = await createSale({ quantities: { 'roller-coaster': 1 }, tender: 'cash', cashTendered: null, cashier: c });
    expect(sale).toMatchObject({ soldBy: 'u-ada', soldByName: 'Ada Obi' });
    expect(cashierOnTicket(sale.soldByName)).toBe('Ada');
    expect(cashierOnTicket(null)).toBeUndefined();
  });
});

describe('supervisor screen', () => {
  it('opens for an Admin, not for a sales person, and works offline for an Admin seen before', async () => {
    const { remote, state } = fakeRemote();
    expect(await checkSupervisor(remote, 'boss@bw.ng', 'boss-secret-1', true)).toBe('Grace Admin');
    await expect(checkSupervisor(remote, 'ada@bw.ng', 'ada-secret-1', true)).rejects.toThrow('Only an Admin');
    await expect(checkSupervisor(remote, 'boss@bw.ng', 'nope-nope-nope', true)).rejects.toThrow('Wrong email or password');
    expect(state.session).toBeNull(); // the Admin check never signs the till in
    state.online = false;
    expect(await checkSupervisor(remote, 'boss@bw.ng', 'boss-secret-1', false)).toBe('Grace Admin');
    await expect(checkSupervisor(remote, 'other@bw.ng', 'boss-secret-1', false)).rejects.toThrow('No internet');
  });

  it('a sales person\'s offline password does not open the supervisor screen', async () => {
    const { remote, state } = fakeRemote();
    await signIn(remote, 'ada@bw.ng', 'ada-secret-1', true);
    state.online = false;
    await expect(checkSupervisor(remote, 'ada@bw.ng', 'ada-secret-1', false)).rejects.toThrow('No internet');
  });
});
