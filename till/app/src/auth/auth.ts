import { db } from '../db/db';
import { ITERATIONS, hashPassword, newSalt, sameHash } from './hash';
import { WEB } from '../web';

/**
 * Who is selling. Each sales person signs in with their portal email and password.
 *
 * Online: checked by Supabase, and the account must be a Sales person. A salted hash of the password
 * is then kept on the till, so the same person can sign in again with no internet.
 * Offline: only someone who signed in on this till before, with the password they used then.
 * The password is held in memory (never on disk) until the internet is back; the till then signs in
 * to Supabase with it. If the password was changed, or the account is no longer a Sales person, the
 * person is signed out at that point.
 *
 * The supervisor screen uses the same check for an Admin (or the MD).
 */

export const MIN_PASSWORD = 8;
/** 'park_till' is the old name of the role, before migration_till_roles.sql. */
/** The web till is the Park manager's alone. */
export const SELLER_ROLES = WEB ? ['park_manager'] : ['sales_person', 'park_till'];
export const SUPERVISOR_ROLES = ['admin', 'md'];

export interface RemoteUser { userId: string; name: string; role: string }

/** Why the server refused: wrong email/password, no internet, or anything else. */
export class AuthFailure extends Error {
  constructor(public kind: 'invalid' | 'network' | 'other', message: string) { super(message); }
}

/** The Supabase side. Supabase in the app, a fake in tests. */
export interface AuthRemote {
  /** Sign the till in as this person (the session sales upload with). */
  signIn(email: string, password: string): Promise<RemoteUser>;
  /** End the till's session on this laptop. Works without internet. */
  signOut(): Promise<void>;
  /** Whose session the till holds, if any. */
  sessionUserId(): Promise<string | null>;
  /** Check an Admin's email and password without touching the till's session. */
  checkUser(email: string, password: string): Promise<RemoteUser>;
}

export interface Cashier {
  userId: string;
  name: string;
  email: string;
  /** Signed in without internet; not yet confirmed by Supabase. */
  offline: boolean;
}

interface LocalAccount {
  userId: string;
  email: string;
  name: string;
  kind: 'seller' | 'supervisor';
  salt: string;
  hash: string;
  iterations: number;
  verifiedAt: string;
}

const ACCOUNTS = 'accounts';
const CASHIER = 'cashier';

let current: Cashier | null = null;
let heldPassword: string | null = null;
let notice: string | null = null;
const listeners = new Set<(c: Cashier | null) => void>();

export const getCashier = () => current;
/** A message for the sign-in screen, e.g. why someone was signed out. */
export const takeNotice = () => { const n = notice; notice = null; return n; };
export function onCashier(fn: (c: Cashier | null) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

async function setCashier(c: Cashier | null) {
  current = c;
  if (c) await db.meta.put({ key: CASHIER, value: c });
  else await db.meta.delete(CASHIER);
  listeners.forEach((f) => f(c));
}

const normEmail = (e: string) => e.trim().toLowerCase();

function checkForm(email: string, password: string) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Enter your work email.');
  if (password.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters.`);
}

async function accounts(): Promise<LocalAccount[]> {
  const v = (await db.meta.get(ACCOUNTS))?.value;
  return Array.isArray(v) ? (v as LocalAccount[]) : [];
}

async function remember(u: RemoteUser, email: string, password: string, kind: LocalAccount['kind']) {
  const salt = newSalt();
  const entry: LocalAccount = {
    userId: u.userId, email, name: u.name, kind, salt, hash: await hashPassword(password, salt),
    iterations: ITERATIONS, verifiedAt: new Date().toISOString(),
  };
  const rest = (await accounts()).filter((a) => !(a.userId === u.userId && a.kind === kind) && !(a.email === email && a.kind === kind));
  await db.meta.put({ key: ACCOUNTS, value: [...rest, entry] });
}

async function forget(userId: string, kind: LocalAccount['kind']) {
  await db.meta.put({ key: ACCOUNTS, value: (await accounts()).filter((a) => !(a.userId === userId && a.kind === kind)) });
}

async function checkLocal(email: string, password: string, kind: LocalAccount['kind']): Promise<LocalAccount | null> {
  const a = (await accounts()).find((x) => x.email === email && x.kind === kind);
  if (!a) return null;
  return sameHash(await hashPassword(password, a.salt, a.iterations), a.hash) ? a : null;
}

const wrong = () => new Error('Wrong email or password.');

/** At startup: carry on as the person signed in before, if the till still holds their session. */
export async function restoreCashier(remote: AuthRemote): Promise<Cashier | null> {
  const saved = (await db.meta.get(CASHIER))?.value as Cashier | undefined;
  const sid = await remote.sessionUserId().catch(() => null);
  if (saved && sid === saved.userId) { await setCashier({ ...saved, offline: false }); return current; }
  // Signed in offline before the restart (no session, and the password is gone): sign in again.
  if (saved) await setCashier(null);
  return null;
}

export async function signIn(remote: AuthRemote, emailIn: string, password: string, online: boolean): Promise<Cashier> {
  const email = normEmail(emailIn);
  checkForm(email, password);

  if (online) {
    let u: RemoteUser | null = null;
    try {
      u = await remote.signIn(email, password);
    } catch (e) {
      if (!(e instanceof AuthFailure) || e.kind !== 'network') {
        if (e instanceof AuthFailure && e.kind === 'invalid') throw wrong();
        throw e;
      }
      // No internet after all: fall through to an offline sign-in.
    }
    if (u) {
      if (!SELLER_ROLES.includes(u.role)) {
        await remote.signOut();
        throw new Error(WEB
          ? 'Only the Park manager can sell on the web till.'
          : 'This account cannot sell tickets. In the portal, Admin gives it the role "Sales person".');
      }
      await remember(u, email, password, 'seller');
      heldPassword = null;
      await setCashier({ userId: u.userId, name: u.name, email, offline: false });
      return current!;
    }
  }

  const a = await checkLocal(email, password, 'seller');
  if (!a) {
    const known = (await accounts()).some((x) => x.email === email && x.kind === 'seller');
    if (known) throw wrong();
    throw new Error('No internet. Without internet, only someone who has signed in on this till before can sign in.');
  }
  // Never upload under someone else's session.
  if ((await remote.sessionUserId().catch(() => null)) !== a.userId) await remote.signOut().catch(() => {});
  heldPassword = password;
  await setCashier({ userId: a.userId, name: a.name, email, offline: true });
  return current!;
}

/**
 * When the internet is back after an offline sign-in: sign in to Supabase with the password held in
 * memory. A changed password, or an account that is no longer a Sales person, signs the person out.
 */
export async function confirmOnline(remote: AuthRemote): Promise<void> {
  const c = current;
  if (!c?.offline || heldPassword == null) return;
  try {
    const u = await remote.signIn(c.email, heldPassword);
    if (u.userId !== c.userId || !SELLER_ROLES.includes(u.role)) {
      await remote.signOut();
      await forget(c.userId, 'seller');
      return forceSignOut('This account can no longer sell tickets. Ask Admin.');
    }
    await remember(u, c.email, heldPassword, 'seller');
    heldPassword = null;
    await setCashier({ ...c, name: u.name, offline: false });
  } catch (e) {
    if (e instanceof AuthFailure && e.kind === 'invalid') {
      await forget(c.userId, 'seller');
      return forceSignOut('Your password was changed. Sign in with the new one.');
    }
    // Still no internet, or a passing error: try again next time.
  }
}

async function forceSignOut(message: string) {
  heldPassword = null;
  notice = message;
  await setCashier(null);
}

export async function signOut(remote: AuthRemote): Promise<void> {
  heldPassword = null;
  await remote.signOut().catch(() => {});
  await setCashier(null);
}

/**
 * Supervisor screen: an Admin's (or the MD's) email and password. Online it is checked by Supabase
 * without changing who is selling; offline, only an Admin who unlocked this till before.
 */
export async function checkSupervisor(remote: AuthRemote, emailIn: string, password: string, online: boolean): Promise<string> {
  const email = normEmail(emailIn);
  checkForm(email, password);
  if (online) {
    try {
      const u = await remote.checkUser(email, password);
      if (!SUPERVISOR_ROLES.includes(u.role)) throw new Error('Only an Admin can open the supervisor screen.');
      await remember(u, email, password, 'supervisor');
      return u.name;
    } catch (e) {
      if (e instanceof AuthFailure && e.kind === 'invalid') throw wrong();
      if (!(e instanceof AuthFailure) || e.kind !== 'network') throw e;
    }
  }
  const a = await checkLocal(email, password, 'supervisor');
  if (a) return a.name;
  if ((await accounts()).some((x) => x.email === email && x.kind === 'supervisor')) throw wrong();
  throw new Error('No internet. Without internet, only an Admin who has opened this screen on this till before can.');
}

/** Tests only. */
export function resetAuthForTests() { current = null; heldPassword = null; notice = null; listeners.clear(); }
