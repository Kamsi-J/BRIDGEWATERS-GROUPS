import { isTauri } from './printer/spooler';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
const invoke = (): Invoke | null =>
  (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__?.invoke ?? null;

export const APP_VERSION = __APP_VERSION__;

/** How often a running till looks for an update (it also looks once at startup). */
export const CHECK_EVERY_MS = 2 * 60 * 60 * 1000;

/**
 * The newer version waiting on the update site, or null. Never throws: with no internet,
 * or in the browser, there's simply no update.
 */
export async function checkForUpdate(): Promise<string | null> {
  const call = invoke();
  if (!isTauri() || !call) return null;
  try {
    return ((await call('check_update')) as string | null) ?? null;
  } catch {
    return null;
  }
}

/** Download, verify and install. The installer closes the till and reopens the new version. */
export async function installUpdate(): Promise<void> {
  const call = invoke();
  if (!call) throw new Error('Updates only work in the desktop app');
  await call('install_update');
}
