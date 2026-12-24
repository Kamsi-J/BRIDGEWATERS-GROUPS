import type { PrinterPort } from './PrinterPort';
import { SimulatedPrinter } from './simulated';
import { SpoolerPrinter, isTauri } from './spooler';

export type { PrinterPort } from './PrinterPort';

/** In the desktop app: the Windows spooler. In a plain browser: the simulator. */
export const simulated = new SimulatedPrinter();
export const printer: PrinterPort = isTauri() ? new SpoolerPrinter('VEEDA R7S') : simulated;
export const usingSimulator = printer === simulated;
