import { JOB_PREFIX, type PrinterPort, type PrinterStatus } from './PrinterPort';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** True inside the Tauri desktop shell. */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function invoke(): Invoke {
  // Tauri v2 injects this object; using it directly keeps the web build free of a Tauri dependency.
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;
  if (!internals) throw new Error('Not running in the desktop app');
  return internals.invoke;
}

/**
 * The VEEDA R7S through the Windows print queue in RAW mode, as proven by the spike.
 * The Rust side (src-tauri, `print_raw`) does OpenPrinter → StartDocPrinter(RAW) → WritePrinter.
 */
export class SpoolerPrinter implements PrinterPort {
  constructor(readonly name: string) {}
  async open() {}
  async close() {}
  async status(): Promise<PrinterStatus> {
    // Bidirectional support is greyed out for this printer, so there is nothing to ask.
    return { canReport: false, ready: true, detail: 'Status not available on this printer' };
  }
  /** The Rust side waits until Windows has passed the job to the printer (or cancels it after 30 s). */
  async write(bytes: Uint8Array, jobName = JOB_PREFIX) {
    await invoke()('print_raw', { printer: this.name, docName: jobName, data: Array.from(bytes) });
  }
  async purgeLeftovers(): Promise<string[]> {
    return (await invoke()('purge_jobs', { printer: this.name, prefix: JOB_PREFIX })) as string[];
  }
}
