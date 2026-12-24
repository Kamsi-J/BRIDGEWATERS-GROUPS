import { PAPER_CHARS } from './escpos';

/** Turn the ESC/POS bytes we send back into plain lines, for the simulator's paper tray. */
export function decodeEscPos(b: Uint8Array, width = PAPER_CHARS): string[] {
  const lines: string[] = [];
  let align = 0;
  let lineAlign = 0;
  let cur = '';
  const push = () => {
    const pad = lineAlign === 1 ? Math.max(0, Math.floor((width - cur.length) / 2)) : lineAlign === 2 ? Math.max(0, width - cur.length) : 0;
    lines.push(' '.repeat(pad) + cur);
    cur = '';
    lineAlign = align;
  };
  for (let i = 0; i < b.length; ) {
    const c = b[i];
    if (c === 0x1b) {
      const cmd = b[i + 1];
      if (cmd === 0x40) { i += 2; continue; }               // ESC @
      if (cmd === 0x61) { align = b[i + 2]; if (!cur) lineAlign = align; }   // ESC a n
      if (cmd === 0x64) { for (let k = 0; k < b[i + 2]; k++) push(); }        // ESC d n
      i += 3; continue;                                      // ESC E n, ESC a n, ESC d n
    }
    if (c === 0x1d) {
      if (b[i + 1] === 0x76 && b[i + 2] === 0x30) {          // GS v 0: raster image (the logo)
        const wBytes = b[i + 4] | (b[i + 5] << 8), h = b[i + 6] | (b[i + 7] << 8);
        if (cur) push();
        const s = '[ The Oaklands logo ]';
        lines.push(' '.repeat(Math.max(0, Math.floor((width - s.length) / 2))) + s);
        i += 8 + wBytes * h; continue;
      }
      if (b[i + 1] === 0x56) { i += b[i + 2] === 0x41 || b[i + 2] === 0x42 ? 4 : 3; continue; } // GS V
      i += 3; continue;                                      // GS ! n
    }
    if (c === 0x0a) { push(); i++; continue; }
    cur += String.fromCharCode(c);
    i++;
  }
  if (cur) push();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}
