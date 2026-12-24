# Oakland till

The offline ticket till for Oakland Amusement Park (PRD phase 2). It's a web UI that runs in a browser for development and inside a Tauri desktop app on the till, where it prints to the VEEDA R7S through the Windows print queue.

## Run it in a browser (simulated printer)

```powershell
npm install
npm run dev
```

Open http://localhost:5180. A **Printer simulator** panel in the bottom-left corner stands in for the VEEDA R7S. Its switches recreate:

- **Paper out:** tickets are accepted and held, then printed when paper returns. This is what the real printer did during the 23 Dec spike.
- **Printer off:** every print fails.
- **Jam next ticket:** the next print fails once.

Reload the page to simulate the till restarting after a power cut. Any order that didn't finish printing comes back.

## Test

```powershell
npm test
```

The tests cover the ESC/POS encoder, the write-before-print sale, and the per-ticket print state machine: a jam mid-order, power lost during a print, "Problem with tickets" reprints, and refusing to print the same order twice at once.

## How a sale works

1. **Pay.** The sale, its lines and one row per ticket (each with a Ticket No such as `100123`; till 1 counts from 100001, till 2 from 200001, clear of the old system's numbers) are committed to IndexedDB in one transaction **before** anything prints.
2. **Print.** Each ticket goes to the printer on its own, and only counts as printed once Windows has passed its job from the print queue to the printer. A job stuck in the queue (printer off or unplugged) is cancelled after a few seconds so it can't come out later. Its state (`printing`, then `printed` or `failed`) is on disk before the next one starts. A failure stops the run, and **Try again** prints only what's missing.
3. **Restart.** Any till jobs still in the Windows print queue are cancelled first (after a power cut Windows would otherwise print them by itself). A ticket left `printing` becomes `uncertain`, and the operator is asked whether it came out. Any order not fully printed reopens on startup.
4. **Tickets didn't come out?** The VEEDA can't report status, so the operator reloads paper and waits first, then taps the last serial that came out. Everything after it reprints, marked `REPRINT`, and the reprint is written to the audit log.

## Desktop app (Tauri)

The till window is locked: full screen, no window buttons, Alt+F4 ignored, no right-click menu, and the app starts when Windows starts (release builds only). To close it, hold **Till 1** in the top bar for 3 seconds (or press Ctrl+Shift+Q) and enter the supervisor PIN. The PIN is a placeholder in `src/ui/SupervisorExit.tsx` until sign-in arrives in phase 3.

The ticket copies the park's current ticket: logo, address, NO REFUND line, Date Entered, Cashier (the till's name until sign-in), Ticket No, ride, Amount, VALID FOR ONE VISIT ONLY. The logo is a 1-bit raster made by `python scripts/make-logo.py`; if the VEEDA prints garbage for it, set `PRINT_LOGO = false` in `src/printer/escpos.ts`.

`src-tauri/` holds the desktop shell. Its one native command, `print_raw`, sends a ticket's bytes to a Windows printer in RAW mode, the same way `till/spike/raw-print-test.ps1` did at Oakland. The printer name is `VEEDA R7S` (`src/printer/index.ts`).

To build it, you need Rust (MSVC toolchain, from https://rustup.rs) and Visual Studio 2022 Build Tools with the C++ tools and the Windows SDK. Both are installed on the dev laptop.

```powershell
npx tauri dev      # desktop window against the dev server
npx tauri build    # installer: src-tauri\target\release\bundle\nsis\Oakland Till_0.1.0_x64-setup.exe
```

The icons are placeholders ("OT" on navy). To replace them, run `npx tauri icon path\to\oakland-logo.png`, then delete `icons/android` and `icons/ios`.

### Printing test on the till

On the Oakland laptop, with the repo and Rust present:

```powershell
cd till\app\src-tauri
$env:OAKLAND_TEST_PRINTER = "VEEDA R7S"; cargo test -- --ignored real_printer
```

Without Rust, install the app and make a sale. If the printer can't be reached, the app shows Windows' error under "Printing stopped".

## Not in this phase

- Sign-in, shifts, cash-up and voids (phase 3)

## Releasing an update

Tills update themselves from `https://oakland-till-updates.pages.dev/latest.json` (Cloudflare Pages). They check at startup and every 2 hours, and only install when idle: no order on screen and nothing unfinished. Before installing they show a 20-second countdown with a **Not now** button.

```powershell
.\scripts\release.ps1 -Version 0.2.1 -Notes "What changed" -Deploy
```

The script bumps the version, builds, signs with `%USERPROFILE%\.tauri\oakland-till.key`, writes `till/releases/site` and publishes it with Wrangler. Run `npx wrangler@4 login` once first. Each version must be higher than the last. **Back up the signing key**: without it, installed tills refuse every future update and must be reinstalled by hand. A till still on 0.1.0 has no updater, so install 0.2.0 by hand once (`till\Oakland-Till-Setup.exe`).

## Connecting to the office (phase 4)

Sales upload to the Bridge Waters Supabase project and ride prices come down from it. Selling never waits for this.

1. Run `migration_park_till.sql` (repo root) once in the Supabase SQL Editor.
2. In the portal, Admin adds a staff member with the role **Park till** (one account per till).
3. On the till: hold **Till 1** for 3 seconds, enter the supervisor PIN, **Connect to the office**, and enter that account's email and password and the till number.
4. In the portal, Admin or MD approves the till on **Approved phones**. Until then the till shows "Waiting for approval" and uploads nothing.
5. Prices: **Amusement park** page in the portal (Admin and MD). Tickets print SAMPLE until someone presses "Prices are right, make them final". MD also sees takings there.

The till syncs at start, every 30 seconds and when the internet comes back. A sale is uploaded again if it changes later (a reprint). `src/sync/` holds the logic; `src/test/sql.test.ts` runs the real migration in an in-memory Postgres.
