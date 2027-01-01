import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db/db';
import type { Catalog, DeviceState, Remote } from './sync';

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

/** Sign the till in with a Sales person account ("park_till" before migration_till_roles.sql). Throws a readable message. */
export async function connectTill(email: string, password: string) {
  const c = await sb();
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(/invalid/i.test(error.message) ? 'Wrong email or password' : error.message);
  const { data: prof } = await c.from('profiles').select('role').eq('id', data.user.id).single();
  if (prof?.role !== 'sales_person' && prof?.role !== 'park_till') {
    await c.auth.signOut();
    throw new Error('That account is not a Sales person account. In the portal, Admin creates one with the role "Sales person".');
  }
}

export async function disconnectTill() {
  await (await sb()).auth.signOut();
}

export async function connectedEmail(): Promise<string | null> {
  const { data } = await (await sb()).auth.getSession();
  return data.session?.user.email ?? null;
}
