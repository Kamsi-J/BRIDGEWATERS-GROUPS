// Mirrors the PRD data model. Money is whole naira (NGN); the park has no kobo prices.

export type Tender = 'cash' | 'pos' | 'transfer';

export interface Ride {
  id: string;          // stable slug, e.g. 'roller-coaster'
  name: string;        // printed on the ticket
  /** Switched on in the portal. Whether sellers see it right now also depends on the dates. */
  active: boolean;
  sort: number;
  /** Optional dates set by the Park manager: on sale from, and until. The till checks them on its own clock. */
  showFrom?: string | null;
  showUntil?: string | null;
}

/** A discounted ticket for a ride under its own name and price, e.g. "Bumper Car (Kids)". */
export interface Item {
  id: string;
  rideId: string;
  name: string;        // printed on the ticket instead of the ride's name
  price: number;
  active: boolean;
  showFrom?: string | null;
  showUntil?: string | null;
  sort: number;
}

/** Several rides for one price. Prints one ticket per ride. */
export interface Bundle {
  id: string;
  name: string;
  price: number;
  active: boolean;
  showFrom?: string | null;
  showUntil?: string | null;
  sort: number;
  rides: { rideId: string; qty: number }[];
}

export interface Price {
  id: string;
  rideId: string;
  price: number;       // NGN
  effectiveFrom: string; // ISO timestamp
}

/** print_status on a sale: where the order is in printing. */
export type SalePrintStatus = 'pending' | 'printing' | 'printed' | 'needs_attention';
/** sync_status on a sale: whether Supabase has it yet (phase 4). */
export type SaleSyncStatus = 'local' | 'synced';

export interface Sale {
  id: string;                 // client UUID
  tillId: string;
  shiftId: string | null;     // shifts arrive in phase 3
  total: number;
  tender: Tender;
  cashTendered: number | null;
  printStatus: SalePrintStatus;
  syncStatus: SaleSyncStatus;
  /** Goes up on every local change; an upload only marks the sale synced if nothing changed meanwhile. */
  rev: number;
  createdAtDevice: string;
  /** The sales person signed in when it was sold (their Supabase user id and name). Older sales have none. */
  soldBy?: string | null;
  soldByName?: string | null;
}

export interface SaleLine {
  id: string;
  saleId: string;
  rideId: string;
  qty: number;
  priceId: string;
  unitPriceCharged: number;
  /** Set when the line is a discounted item. */
  itemId?: string | null;
  /** Set when the line is a bundle's share for this ride (the bundle price split by normal ride prices). */
  bundleId?: string | null;
}

/**
 * One row per physical ticket.
 * queued    → not sent yet
 * printing  → bytes being handed to the printer right now
 * printed   → handed over successfully (the VEEDA can't confirm paper; see PRD)
 * failed    → the write failed, or the operator said it never came out
 * uncertain → the till stopped (crash, power) while this ticket was printing
 */
export type TicketPrintStatus = 'queued' | 'printing' | 'printed' | 'failed' | 'uncertain';

export interface Ticket {
  id: string;
  saleId: string;
  seq: number;              // 1..n within the sale, the print order
  rideId: string;
  rideName: string;         // frozen for reprints; a discounted item's own name
  price: number;            // for a bundle, this ride's share of the bundle price
  itemId?: string | null;
  bundleId?: string | null;
  bundleName?: string | null; // printed under the ride, frozen for reprints
  serialNo: string;         // printed "Ticket No", e.g. 100123 (see ticketNo in db/sales.ts)
  printStatus: TicketPrintStatus;
  attempts: number;
  lastError: string | null;
}

export interface AuditEntry {
  id: string;
  action: string;
  entity: string;
  entityId: string;
  payload: unknown;
  createdAt: string;
  /** 0 until uploaded, then 1 (a number so IndexedDB can index it). */
  synced: 0 | 1;
}

/**
 * What the operator is building before Pay, keyed by what was tapped: a ride id, 'item:<id>' or
 * 'bundle:<id>'. One price per ride; the park has no adult/child classes.
 */
export type OrderQuantities = Record<string, number>;
export const itemKey = (id: string) => `item:${id}`;
export const bundleKey = (id: string) => `bundle:${id}`;
