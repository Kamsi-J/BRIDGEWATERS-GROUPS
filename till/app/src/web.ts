/**
 * The web till: the same app built with `vite build --mode web` and served inside the staff portal
 * at /till/. Only the Park manager sells on it, it prints through the browser, and it is always
 * till 9 (tickets from 900001), so its numbers never clash with the desktop tills (1 to 8).
 */
export const WEB = import.meta.env.MODE === 'web';
export const WEB_TILL_ID = 'T9';
/** Desktop tills may be numbered 1 to this; the number after it belongs to the web till. */
export const MAX_DESKTOP_TILL = 8;
