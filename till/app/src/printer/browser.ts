import { ticketLines, type TicketPrintData } from './escpos';
import type { PrinterPort, PrinterStatus } from './PrinterPort';

/**
 * The web till's printer: the browser's own print dialog, sent to the 80 mm receipt printer installed
 * on the manager's computer (its normal Windows driver). Each ticket is its own page, sized to the
 * ticket, so the printer cuts between tickets. Works with no internet: nothing leaves the computer.
 *
 * The browser can't tell whether the dialog was cancelled or the paper ran out, so the till asks the
 * operator afterwards (asksOperator).
 */

const ROOT_ID = 'print-root';
const STYLE_ID = 'print-page-size';
const MM_PER_PX = 25.4 / 96;

export const PRINT_CSS = `
#${ROOT_ID} { position: absolute; left: -10000px; top: 0; }
#${ROOT_ID} .tk { width: 72mm; padding: 2mm 4mm 6mm; box-sizing: content-box; color: #000; background: #fff;
  font: 9pt/1.3 Arial, Helvetica, sans-serif; break-after: page; page-break-after: always; }
#${ROOT_ID} .tk:last-child { break-after: auto; page-break-after: auto; }
#${ROOT_ID} .tk img { display: block; width: 46mm; margin: 0 auto 1mm; }
#${ROOT_ID} .tk p { margin: 0; white-space: pre-wrap; word-break: break-word; }
#${ROOT_ID} .tk .c { text-align: center; }
#${ROOT_ID} .tk .b { font-weight: 700; }
#${ROOT_ID} .tk .big { font-size: 17pt; line-height: 1.2; margin: 1mm 0; }
#${ROOT_ID} .tk .tall { font-size: 12pt; }
#${ROOT_ID} .tk hr { border: 0; border-top: 1px dashed #000; margin: 1mm 0; }
@media print {
  body > *:not(#${ROOT_ID}) { display: none !important; }
  #${ROOT_ID} { position: static; }
}
`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** One ticket as HTML, from the same lines the receipt printer encoder uses. */
export function ticketHtml(d: TicketPrintData, logoUrl?: string): string {
  const body = ticketLines(d).map((l) => {
    if (/^-+$/.test(l.s)) return '<hr>';
    const cls = [l.center && 'c', l.bold && 'b', l.big && 'big', l.tall && 'tall'].filter(Boolean).join(' ');
    return `<p class="${cls}">${esc(l.s) || '&nbsp;'}</p>`;
  }).join('');
  const logo = d.logo && logoUrl ? `<img src="${esc(logoUrl)}" alt="">` : '';
  return `<section class="tk">${logo}${body}</section>`;
}

export class BrowserPrinter implements PrinterPort {
  readonly name = 'receipt printer';
  readonly asksOperator = true;
  constructor(private logoUrl: string) {}
  async open() {
    if (document.getElementById(`${STYLE_ID}-base`)) return;
    const s = document.createElement('style');
    s.id = `${STYLE_ID}-base`;
    s.textContent = PRINT_CSS;
    document.head.appendChild(s);
  }
  async close() {}
  async status(): Promise<PrinterStatus> {
    return { canReport: false, ready: true, detail: 'The browser cannot see the printer' };
  }
  async write(): Promise<void> {
    throw new Error('The browser prints whole orders (printBatch)');
  }

  async printBatch(tickets: TicketPrintData[]) {
    await this.open();
    document.getElementById(ROOT_ID)?.remove();
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.innerHTML = tickets.map((t) => ticketHtml(t, this.logoUrl)).join('');
    document.body.appendChild(root);
    try {
      // The logo must be loaded (from the offline cache when there's no internet) before printing.
      await Promise.all(Array.from(root.querySelectorAll('img'), (img) => img.decode().catch(() => img.remove())));
      // Each page is exactly as tall as the longest ticket, so the printer cuts right after it.
      const tallest = Math.max(...Array.from(root.querySelectorAll<HTMLElement>('.tk'), (el) => el.offsetHeight), 0);
      const heightMm = Math.ceil(tallest * MM_PER_PX) + 2;
      let page = document.getElementById(STYLE_ID);
      if (!page) { page = document.createElement('style'); page.id = STYLE_ID; document.head.appendChild(page); }
      page.textContent = `@page { size: 80mm ${heightMm}mm; margin: 0; }`;
      await printDialog();
    } finally {
      root.remove();
    }
  }
}

/** window.print() blocks in Chrome and Edge until the dialog closes; afterprint covers the rest. */
function printDialog(): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const done = () => { if (finished) return; finished = true; window.removeEventListener('afterprint', done); resolve(); };
    window.addEventListener('afterprint', done);
    window.print();
    window.setTimeout(done, 1000);
  });
}
