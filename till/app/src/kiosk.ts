import { isTauri } from './printer/spooler';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Leave the till app. Only the supervisor screen calls this. */
export async function quitTill() {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;
  if (internals) await internals.invoke('quit_till');
  else alert('In the browser there is nothing to close. On the till this exits the app.');
}

/**
 * In the desktop app: no right-click menu, no browser print dialog, no zoom. The window itself
 * (no buttons, Alt+F4 ignored) is locked by the Tauri side.
 */
export function lockDown() {
  if (!isTauri()) return;
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey && ['p', 's', 'f', 'g', 'u', 'j', '+', '-', '=', '0'].includes(k)) || k === 'f3' || k === 'f7') e.preventDefault();
  }, true);
  document.addEventListener('wheel', (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
}
