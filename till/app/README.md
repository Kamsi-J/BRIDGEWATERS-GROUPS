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

The till window is locked: full screen, no window buttons, Alt+F4 ignored, no right-click menu, and the app starts when Windows starts (release builds only). To close it, hold **Till 1** in the top bar for 3 seconds (or press Ctrl+Shift+Q) and an Admin (or the MD) unlocks the supervisor screen with their portal email and password. Without internet, only an Admin who has unlocked this till before can. Behind it: the till number, and **Close the till**.

The ticket copies the park's current ticket: logo, address, NO REFUND line, Date Entered, Cashier (the signed-in sales person's first name; older sales print the till's name), Ticket No, ride, Amount, VALID FOR ONE VISIT ONLY. The logo is a 1-bit raster made by `python scripts/make-logo.py`; if the VEEDA prints garbage for it, set `PRINT_LOGO = false` in `src/printer/escpos.ts`.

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

- Shifts, cash-up and voids (phase 3)

## Releasing an update

Push a change under `till/app/` to `master`. The GitHub Actions workflow `.github/workflows/till-release.yml` runs the tests, builds version `0.4.<run number>`, signs it and publishes it to the release [`till-latest`](https://github.com/Kamsi-J/BRIDGEWATERS-GROUPS/releases/tag/till-latest). The commit message becomes the update note. If the tests fail, nothing is published.

Tills read `https://github.com/Kamsi-J/BRIDGEWATERS-GROUPS/releases/download/till-latest/latest.json`. They check at startup and every 2 hours, and only install when idle: no order on screen and nothing unfinished. Before installing they show a 20-second countdown with a **Not now** button.

The workflow signs with the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`: the contents of `%USERPROFILE%\.tauri\oakland-till.key` (empty password). **Back up that key**: without it, installed tills refuse every future update and must be reinstalled by hand. Never commit it.

To install by hand (a new laptop, or a till on 0.3.0 or older, which still looks for updates on the old Cloudflare address), download `Oakland-Till-Setup.exe` from the `till-latest` release. For a till with no internet, `.\scripts\release.ps1 -Version 0.3.1` builds and signs an installer locally; hand builds stay below 0.4.0 so they never block the automatic ones.

## Connecting to the office (phase 4)

Sales upload to the Bridge Waters Supabase project and ride prices come down from it. Selling never waits for this.

1. Run `migration_park_till.sql`, then `migration_till_roles.sql` (repo root), once each in the Supabase SQL Editor.
2. In the portal, Admin adds each seller as a staff member with the role **Sales person**.
3. The till opens on a sign-in screen. Each sales person signs in with their portal email and password (at least 8 characters). Their name shows in the top bar and prints on every ticket; **Sign out** at the end of a shift. To set the till number, use the supervisor screen.
4. The first time anyone signs in on a laptop, Admin or MD approves it on **Approved phones**. Until then the till shows "Waiting for approval" and uploads nothing (selling still works). After that, other sales people signing in on the same laptop are approved automatically.

Without internet, only someone who has signed in on this till before can sign in, with the password they used then. The till keeps a salted hash of it (`src/auth/`), never the password. When the internet comes back it signs in to Supabase with the password held in memory; a password changed in the portal, or an account that is no longer a Sales person, signs the person out at that point.
5. Prices: **Amusement park** page in the portal (Admin and MD). Tickets print SAMPLE until someone presses "Prices are right, make them final". MD also sees takings there.

The till syncs at start, every 30 seconds and when the internet comes back. A sale is uploaded again if it changes later (a reprint). `src/sync/` holds the logic; `src/test/sql.test.ts` runs the real migration in an in-memory Postgres.
