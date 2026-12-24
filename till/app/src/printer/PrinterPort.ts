/**
 * The only way the app reaches a printer (PRD: "The abstraction layer").
 * Nothing above this interface knows whether bytes go to the Windows spooler, a simulator, or anything else.
 */
export const JOB_PREFIX = 'Oakland ticket';

export interface PrinterStatus {
  /** false when this printer can't report status at all (the VEEDA R7S through the spooler). */
  canReport: boolean;
  ready: boolean;
  detail: string;
}

export interface PrinterPort {
  readonly name: string;
  open(): Promise<void>;
  status(): Promise<PrinterStatus>;
  /**
   * Send exactly one ticket. Resolves once the ticket has left the print queue for the printer, so
   * a power cut can't strand tickets the till already counts as printed. `jobName` names the job in
   * the Windows queue; it starts with JOB_PREFIX so leftovers can be found at startup.
   */
  write(bytes: Uint8Array, jobName?: string): Promise<void>;
  /** Cancel this till's jobs still sitting in the print queue (startup after a crash or power cut). */
  purgeLeftovers?(): Promise<string[]>;
  close(): Promise<void>;
}
