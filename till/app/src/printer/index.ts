import type { PrinterPort } from './PrinterPort';
import { SimulatedPrinter } from './simulated';
import { SpoolerPrinter, isTauri } from './spooler';
import { BrowserPrinter } from './browser';
import { WEB } from '../web';

export type { PrinterPort } from './PrinterPort';

/** Desktop app: the Windows spooler. Web till: the browser's print dialog. Browser dev: the simulator. */
export const simulated = new SimulatedPrinter();
export const printer: PrinterPort = WEB
  ? new BrowserPrinter(`${import.meta.env.BASE_URL}brand/oaklands-logo.jpg`)
  : isTauri() ? new SpoolerPrinter('VEEDA R7S') : simulated;
export const usingSimulator = printer === simulated;
