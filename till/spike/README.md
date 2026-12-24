# Oakland printer spike

One page that tells us, in under an hour at the park, whether the till can drive the ticket printer straight from Chrome. Nothing in the till build is scheduled until this has run. See "Pre-build printer spike" in the PRD.

## What to bring
- The till laptop (Windows, current Chrome or Edge) and the ticket printer with its USB cable
- A ticket printed by the current system, to compare against
- This `spike` folder on a USB stick or copied to the laptop

## On site
1. Plug the printer into the laptop and switch it on.
2. Open **Device Manager**, then **Ports (COM & LPT)**. Note whether the printer appears as a COM port.
3. Double-click `index.html` so it opens in Chrome or Edge.
   If the page says the browser can't open serial ports, serve it locally instead. In PowerShell, inside this folder:
   ```
   python -m http.server 8000
   ```
   Then open http://localhost:8000.
4. Work through checks 1 to 4 on the page:
   - **Check 1:** connect to the printer's port.
   - **Check 2:** send a test print.
   - **Check 3:** ask for status. Ask once normally, then again with the cover open and again with the paper out.
   - **Check 4:** print a sample ticket and compare it with the current one.
5. Press **Copy report** and paste the report into the PRD's open questions, or send it to Kamsi.

## If something goes wrong
- **Printer missing from the Chrome port list:** close the current sales software first, because it may be holding the port. If it is still missing, it has no COM port, and the verdict is "Stop and re-scope".
- **Garbage on paper:** disconnect, pick another baud rate (9600 and 19200 are common), reconnect, and print again before deciding.
- **Prints, but nothing comes back to "Ask for status":** that's fine. The plan falls back to operator confirmation, with no change to the schedule.
