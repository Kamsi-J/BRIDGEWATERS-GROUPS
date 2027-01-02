import type { Ticket } from '../domain/types';
import { LOGO_BASE64, LOGO_HEIGHT, LOGO_WIDTH_BYTES } from './logo';

// ESC/POS as proven on the VEEDA R7S in the spike (23 Dec 2026): init, align, bold, GS ! size, partial cut.
// The logo uses GS v 0 (raster bit image), which the spike did not try: if it prints garbage on the
// VEEDA, set PRINT_LOGO to false.
const ESC = 0x1b, GS = 0x1d;
const INIT = [ESC, 0x40];
const align = (n: 0 | 1 | 2) => [ESC, 0x61, n];
const bold = (on: boolean) => [ESC, 0x45, on ? 1 : 0];
const size = (n: number) => [GS, 0x21, n];
const feed = (n: number) => [ESC, 0x64, n];
const CUT = [GS, 0x56, 0x42, 0x00]; // feed and partial cut

export const PRINT_LOGO = true;

/** The printer's built-in code page has no ₦ and no accents; keep to printable ASCII. */
export function asciiOnly(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e\n]/g, '?');
}

function text(s: string): number[] {
  return Array.from(asciiOnly(s), (c) => c.charCodeAt(0));
}

/** Printed while prices are placeholders, so a test ticket can never pass as a real one. */
export const SAMPLE = 'SAMPLE - NOT VALID FOR RIDES';

export const PAPER_CHARS = 48; // 80 mm roll, 72 mm printable, 203 dpi, font A

// Wording copied from the park's current ticket (photo, 24 Dec 2026).
export const HEADER = [
  'Hotel | Conference Centre | Amusement Park',
  'Tunnel Crossing Estate, Enugu, Nigeria.',
  '08174640062',
];
export const NO_REFUND = 'NO REFUND OF MONEY AFTER PAYMENT!!!';
export const VALID_FOR = 'VALID FOR ONE VISIT ONLY';

export interface TicketPrintData {
  ticket: Pick<Ticket, 'rideName' | 'price' | 'serialNo' | 'seq'> & { bundleName?: string | null };
  of: number;          // tickets in the order
  tillId: string;
  printedAt: Date;
  /** Who sold it (the signed-in sales person). Sales from before sign-in print the till's name. */
  cashier?: string;
  reprint?: boolean;
  /** Tests and the simulator leave the logo out. */
  logo?: boolean;
  /** Prices aren't confirmed yet: print SAMPLE - NOT VALID FOR RIDES. */
  sample?: boolean;
}

const two = (n: number) => String(n).padStart(2, '0');
/** dd/mm/yyyy hh:mm, for the screen. */
export const stamp = (d: Date) =>
  `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
/** yyyy-mm-dd hh:mm:ss, as the current tickets print it. */
export const ticketStamp = (d: Date) =>
  `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

const tillName = (tillId: string) => `TILL ${tillId.replace(/^T/, '')}`;

let logoBytes: number[] | null = null;
function logo(): number[] {
  if (!logoBytes) {
    const raw = atob(LOGO_BASE64);
    const data = Array.from(raw, (c) => c.charCodeAt(0));
    // GS v 0 m xL xH yL yH d1...dk
    logoBytes = [GS, 0x76, 0x30, 0x00, LOGO_WIDTH_BYTES & 0xff, LOGO_WIDTH_BYTES >> 8, LOGO_HEIGHT & 0xff, LOGO_HEIGHT >> 8, ...data];
  }
  return logoBytes;
}

/** The ticket as lines, shared by the encoder and the on-screen preview so they can't drift apart. */
export type TicketLine = { s: string; center?: boolean; bold?: boolean; big?: boolean; tall?: boolean };

export function ticketLines(d: TicketPrintData, width = PAPER_CHARS): TicketLine[] {
  const rule = '-'.repeat(width);
  return [
    ...HEADER.map((s) => ({ s, center: true })),
    { s: rule },
    { s: NO_REFUND, center: true, bold: true },
    { s: rule },
    { s: `Date Entered: ${ticketStamp(d.printedAt)}` },
    { s: `Cashier: ${(d.cashier ?? tillName(d.tillId)).toUpperCase()}` },
    { s: `Ticket No: ${d.ticket.serialNo}` },
    { s: '' },
    { s: d.ticket.rideName.toUpperCase(), center: true, bold: true, big: true },
    // A bundle ticket names its bundle; the amount is this ride's share of the bundle price.
    ...(d.ticket.bundleName ? [{ s: `Part of: ${d.ticket.bundleName}`.toUpperCase(), center: true }] : []),
    { s: `Amount : ${d.ticket.price}`, center: true, bold: true },
    { s: VALID_FOR, center: true, bold: true },
    ...(d.reprint ? [{ s: 'REPRINT', center: true, bold: true }] : []),
    ...(d.sample ? [{ s: SAMPLE, center: true, bold: true, tall: true }] : []),
    { s: `${tillName(d.tillId)} - ticket ${d.ticket.seq} of ${d.of}`, center: true },
  ];
}

/** One ticket, one buffer. The print runner never batches tickets together. */
export function encodeTicket(d: TicketPrintData, width = PAPER_CHARS): Uint8Array {
  const bytes: number[] = [...INIT];
  if (d.logo && PRINT_LOGO) bytes.push(...align(1), ...logo(), ...feed(1));
  for (const l of ticketLines(d, width)) {
    bytes.push(...align(l.center ? 1 : 0));
    if (l.bold) bytes.push(...bold(true));
    if (l.big || l.tall) bytes.push(...size(l.big ? 0x11 : 0x01));
    bytes.push(...text(l.s + '\n'));
    if (l.big || l.tall) bytes.push(...size(0));
    if (l.bold) bytes.push(...bold(false));
  }
  bytes.push(...feed(4), ...CUT);
  return new Uint8Array(bytes);
}

/** Human-readable preview of what the bytes print, for tests. */
export function previewTicket(d: TicketPrintData, width = PAPER_CHARS): string[] {
  return ticketLines(d, width).map((l) => {
    const s = asciiOnly(l.s);
    const w = l.big ? width / 2 : width;
    return l.center ? ' '.repeat(Math.max(0, Math.floor((w - s.length) / 2))) + s : s;
  });
}
