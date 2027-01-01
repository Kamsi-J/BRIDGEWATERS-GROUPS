import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db/db';
import type { Catalog, DeviceState, Remote } from './sync';
import { AuthFailure, type AuthRemote, type RemoteUser } from '../auth/auth';

// The Bridge Waters group project, the same one the staff portal uses. The publishable key is
// public by design; the database's row rules and functions decide what a till may do.
export const SB_URL = 'https://brkzsxqqihbpnrsohhij.supabase.co';
export const SB_ANON = 'sb_publishable_zQdEhR6vwnrFZXykrV8D3A_3w4UTh-Z';

/**
 * This till's secret device id, made once and kept in the till's database. Sent with every
 * request (x-device-id) so the server can tell an approved till from anyone with the password.
 */
export async function deviceToken(): Promise<string> {
  const have = (await db.meta.get('deviceToken'))?.value;
  if (typeof have === 'string' && have.length >= 32) return have;
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  await db.meta.put({ key: 'deviceToken', value: token });
  return token;
}

let client: SupabaseClient | null = null;
async function sb(): Promise<SupabaseClient> {
  if (!client) {
    client = createClient(SB_URL, SB_ANON, {
      global: { headers: { 'x-device-id': await deviceToken() } },
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'oakland-till-auth' },
    });
  }
  return client;
}

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await (await sb()).rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const supabaseRemote: Remote = {
  async signedIn() {
    const { data } = await (await sb()).auth.getSession();
    return !!data.session;
  },
  async checkDevice(label) {
    const args = { p_label: label, p_ua: navigator.userAgent };
    // park_check_till (migration_till_roles.sql) also approves a sales person on a till Admin
    // already approved for someone else. Before that migration runs, fall back to check_device.
    const r = await rpc<{ status: DeviceState }>('park_check_till', args)
      .catch((e: Error) => {
        if (/park_check_till|could not find the function/i.test(e.message)) return rpc<{ status: DeviceState }>('check_device', args);
        throw e;
      });
    return r.status;
  },
  async catalog() {
    return rpc<Catalog>('park_catalog');
  },
  async upload(tillId, sales, audit) {
    await rpc('park_upload', { p_till: tillId, p_sales: sales, p_audit: audit });
  },
};

function failure(error: { message: string; name?: string; status?: number }): AuthFailure {
  if (/invalid login credentials/i.test(error.message)) return new AuthFailure('invalid', 'Wrong email or password.');
  if (error.name === 'AuthRetryableFetchError' || error.status === 0 || /fetch|network|timeout|load failed/i.test(error.message)) {
    return new AuthFailure('network', 'No internet');
  }
  return new AuthFailure('other', error.message);
}

async function profile(c: SupabaseClient, userId: string, email: string): Promise<RemoteUser> {
  const { data, error } = await c.from('profiles').select('full_name, role').eq('id', userId).single();
  if (error) throw failure(error);
  return { userId, name: (data?.full_name as string | null)?.trim() || email, role: String(data?.role ?? '') };
}

/** Sign-in for sales people (the till's own session) and Admin checks (a throwaway client). */
export const supabaseAuth: AuthRemote = {
  async signIn(email, password) {
    const c = await sb();
    let res;
    try { res = await c.auth.signInWithPassword({ email, password }); } catch (e) { throw failure(e as Error); }
    if (res.error) throw failure(res.error);
    return profile(c, res.data.user.id, email);
  },
  async signOut() {
    await (await sb()).auth.signOut({ scope: 'local' });
  },
  async sessionUserId() {
    const { data } = await (await sb()).auth.getSession();
    return data.session?.user.id ?? null;
  },
  async checkUser(email, password) {
    const c = createClient(SB_URL, SB_ANON, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'oakland-till-supervisor' },
    });
    let res;
    try { res = await c.auth.signInWithPassword({ email, password }); } catch (e) { throw failure(e as Error); }
    if (res.error) throw failure(res.error);
    try { return await profile(c, res.data.user.id, email); } finally { void c.auth.signOut({ scope: 'local' }); }
  },
};
