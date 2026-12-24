import type { PrinterPort, PrinterStatus } from './PrinterPort';

export interface SimulatedFaults {
  /** Every write fails, as if the spooler refused the job. */
  offline: boolean;
  /** Fail the next N writes, then recover. */
  failNext: number;
  /** Paper out: like the real VEEDA, writes still "succeed" but nothing comes out until paper returns. */
  paperOut: boolean;
  /** Milliseconds each ticket takes. */
  delayMs: number;
}

export interface SimulatedOutput { bytes: Uint8Array; at: Date; heldForPaper: boolean }

/**
 * Stand-in for the VEEDA R7S in the browser. Behaves like the spike showed: no status,
 * and with the paper out it accepts jobs and prints them later.
 */
export class SimulatedPrinter implements PrinterPort {
  readonly name = 'Simulated VEEDA R7S';
  faults: SimulatedFaults = { offline: false, failNext: 0, paperOut: false, delayMs: 250 };
  printed: SimulatedOutput[] = [];
  private held: Uint8Array[] = [];
  private listeners = new Set<() => void>();

  onChange(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { this.listeners.forEach((f) => f()); }

  async open() {}
  async close() {}

  async status(): Promise<PrinterStatus> {
    return { canReport: false, ready: true, detail: 'Status not available on this printer' };
  }

  async write(bytes: Uint8Array) {
    await new Promise((r) => setTimeout(r, this.faults.delayMs));
    if (this.faults.offline) throw new Error('Printer offline (simulated)');
    if (this.faults.failNext > 0) { this.faults.failNext--; this.emit(); throw new Error('Write failed (simulated)'); }
    if (this.faults.paperOut) { this.held.push(bytes); this.emit(); return; }
    this.printed.push({ bytes, at: new Date(), heldForPaper: false });
    this.emit();
  }

  setFaults(patch: Partial<SimulatedFaults>) {
    const wasOut = this.faults.paperOut;
    this.faults = { ...this.faults, ...patch };
    if (wasOut && !this.faults.paperOut) {
      // New roll: everything the printer was holding comes out now.
      for (const b of this.held) this.printed.push({ bytes: b, at: new Date(), heldForPaper: true });
      this.held = [];
    }
    this.emit();
  }

  get heldCount() { return this.held.length; }
  clearTray() { this.printed = []; this.emit(); }
}
