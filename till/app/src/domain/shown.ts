/**
 * Whether sellers see a ride, item or bundle right now: switched on in the portal, and inside its
 * dates if it has any. Checked on the till's own clock, so a bundle that starts at 9:00 appears at
 * 9:00 even with no internet.
 */
export function shownNow(x: { active: boolean; showFrom?: string | null; showUntil?: string | null }, at: Date = new Date()): boolean {
  if (!x.active) return false;
  const t = at.getTime();
  if (x.showFrom && new Date(x.showFrom).getTime() > t) return false;
  if (x.showUntil && new Date(x.showUntil).getTime() <= t) return false;
  return true;
}

/**
 * Split a bundle's price across its tickets in proportion to each ride's normal price, in whole
 * naira, so takings by ride still add up. Any naira left over by rounding goes to the first tickets.
 * If a ride has no price, the bundle is split evenly.
 */
export function splitBundle(price: number, normal: number[]): number[] {
  const n = normal.length;
  if (n === 0) return [];
  const sum = normal.reduce((s, x) => s + x, 0);
  const weights = sum > 0 && normal.every((x) => x > 0) ? normal : normal.map(() => 1);
  const wsum = weights.reduce((s, x) => s + x, 0);
  const exact = weights.map((w) => (price * w) / wsum);
  const out = exact.map(Math.floor);
  let left = price - out.reduce((s, x) => s + x, 0);
  // Largest remainders first; ties go to the earlier ticket.
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left <= 0) break; out[i]++; left--; }
  return out;
}
