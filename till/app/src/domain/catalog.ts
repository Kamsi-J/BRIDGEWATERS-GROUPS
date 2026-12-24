import type { Price, Ride } from './types';

// Seed data for a fresh till. Phase 4 replaces this with rides and prices pulled down from Supabase.
export const SEED_RIDES: Ride[] = [
  { id: 'bumper-car', name: 'Bumper Car', active: true, sort: 1 },
  { id: 'roller-coaster', name: 'Roller Coaster', active: true, sort: 2 },
  { id: 'coffee-cup', name: 'Coffee Cup', active: true, sort: 3 },
  { id: 'carousel', name: 'Carousel', active: true, sort: 4 },
  { id: 'pirate-ship', name: 'Pirate Ship', active: true, sort: 5 },
];

// PLACEHOLDER PRICES, except the Roller Coaster (NGN 3,000, from a real ticket on 24 Dec 2026).
// One price per ride: the park has no adult/child classes. Once the till is connected, the prices
// set in the portal replace these.
const PLACEHOLDER: Record<string, number> = {
  'bumper-car': 2000,
  'roller-coaster': 3000,
  'coffee-cup': 1500,
  carousel: 1500,
  'pirate-ship': 2000,
};

export const SEED_PRICES: Price[] = SEED_RIDES.map((r) => (
  { id: `${r.id}:v1`, rideId: r.id, price: PLACEHOLDER[r.id], effectiveFrom: '2026-01-01T00:00:00Z' }
));

export const naira = (n: number) => '₦' + n.toLocaleString('en-NG');
