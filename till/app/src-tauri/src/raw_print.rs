//! Windows spooler, RAW datatype: OpenPrinter → StartDocPrinter("RAW") → WritePrinter → close,
//! then WAIT until Windows has passed the job on to the printer.
//!
//! Why wait: on 24 Dec 2026 a 15-ticket sale was handed to the spooler in milliseconds, so the till
//! marked every ticket printed while most were still queued. If the power had gone then, the till
//! would have believed tickets came out that never did. Now a ticket only counts as printed once
//! its job has left the queue (or is marked printed/complete), so the till's record keeps pace
//! with the paper.

use std::time::Duration;

/// How long one ticket may sit in the queue before we give up and cancel it.
pub const JOB_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the queue may report a printer problem (offline, error) before we cancel the ticket.
pub const PROBLEM_GRACE: Duration = Duration::from_secs(6);

#[cfg(windows)]
mod win {
    use super::{JOB_TIMEOUT, PROBLEM_GRACE};
    use std::time::{Duration, Instant};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Graphics::Printing::*;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn pwstr_to_string(p: PWSTR) -> String {
        if p.is_null() { String::new() } else { p.to_string().unwrap_or_default() }
    }

    struct Printer(HANDLE);
    impl Drop for Printer {
        fn drop(&mut self) {
            unsafe { let _ = ClosePrinter(self.0); }
        }
    }

    fn open(printer: &str) -> Result<Printer, String> {
        let name = wide(printer);
        let mut handle = HANDLE::default();
        unsafe { OpenPrinterW(PCWSTR(name.as_ptr()), &mut handle, None) }
            .map_err(|e| format!("Printer '{printer}' not found or not reachable: {e}"))?;
        Ok(Printer(handle))
    }

    /// The job's status flags and status text, or None once the job has left the queue.
    unsafe fn job_status(p: &Printer, job_id: u32) -> Option<(u32, String)> {
        let mut needed = 0u32;
        let _ = GetJobW(p.0, job_id, 1, None, &mut needed);
        if needed == 0 {
            return None; // GetJob fails with "invalid parameter" for a job that's gone
        }
        // u64 storage keeps the JOB_INFO_1W header aligned.
        let mut buf = vec![0u64; (needed as usize + 7) / 8];
        let bytes = std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, needed as usize);
        if !GetJobW(p.0, job_id, 1, Some(bytes), &mut needed).as_bool() {
            return None;
        }
        let info = &*(buf.as_ptr() as *const JOB_INFO_1W);
        Some((info.Status, pwstr_to_string(info.pStatus)))
    }

    unsafe fn delete_job(p: &Printer, job_id: u32) -> bool {
        SetJobW(p.0, job_id, 0, None, JOB_CONTROL_DELETE).as_bool()
    }

    fn describe(status: u32, text: &str) -> String {
        if !text.is_empty() { return text.to_string(); }
        let mut parts = vec![];
        if status & JOB_STATUS_OFFLINE != 0 { parts.push("printer offline"); }
        if status & JOB_STATUS_PAPEROUT != 0 { parts.push("out of paper"); }
        if status & JOB_STATUS_ERROR != 0 { parts.push("printer error"); }
        if status & JOB_STATUS_USER_INTERVENTION != 0 { parts.push("printer needs attention"); }
        if status & JOB_STATUS_BLOCKED_DEVQ != 0 { parts.push("printer queue blocked"); }
        if parts.is_empty() { "still waiting in the print queue".into() } else { parts.join(", ") }
    }

    /// Wait until Windows has sent the job to the printer. On timeout or a lasting printer problem,
    /// cancel the job so it can't come out later behind the operator's back.
    unsafe fn wait_for_job(p: &Printer, job_id: u32, timeout: Duration, grace: Duration) -> Result<(), String> {
        const PROBLEM: u32 = JOB_STATUS_ERROR | JOB_STATUS_OFFLINE | JOB_STATUS_PAPEROUT
            | JOB_STATUS_USER_INTERVENTION | JOB_STATUS_BLOCKED_DEVQ;
        let start = Instant::now();
        let mut problem_since: Option<Instant> = None;
        loop {
            let Some((status, text)) = job_status(p, job_id) else { return Ok(()) };
            if status & (JOB_STATUS_PRINTED | JOB_STATUS_COMPLETE) != 0 {
                return Ok(());
            }
            if status & (JOB_STATUS_DELETED | JOB_STATUS_DELETING) != 0 {
                return Err("The ticket was cancelled in the print queue, so it did not print".into());
            }
            let why = describe(status, &text);
            let gave_up = if status & PROBLEM != 0 {
                let since = *problem_since.get_or_insert_with(Instant::now);
                since.elapsed() >= grace
            } else {
                problem_since = None;
                false
            } || start.elapsed() >= timeout;
            if gave_up {
                return Err(if delete_job(p, job_id) {
                    format!("The printer did not take the ticket ({why}). It was cancelled in the print queue, so it will not come out later.")
                } else {
                    format!("The printer did not take the ticket ({why}), and it could not be cancelled. It may still come out: check before reprinting.")
                });
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn send(printer: &str, doc_name: &str, data: &[u8]) -> Result<(), String> {
        send_with(printer, doc_name, data, JOB_TIMEOUT, PROBLEM_GRACE)
    }

    pub fn send_with(printer: &str, doc_name: &str, data: &[u8], timeout: Duration, grace: Duration) -> Result<(), String> {
        let p = open(printer)?;
        let mut doc = wide(doc_name);
        let mut datatype = wide("RAW");
        unsafe {
            let info = DOC_INFO_1W {
                pDocName: PWSTR(doc.as_mut_ptr()),
                pOutputFile: PWSTR::null(),
                pDatatype: PWSTR(datatype.as_mut_ptr()),
            };
            let job_id = StartDocPrinterW(p.0, 1, &info);
            if job_id == 0 {
                return Err("The print queue refused the job".to_string());
            }
            let page_ok = StartPagePrinter(p.0).as_bool();
            let mut written: u32 = 0;
            let write_ok = page_ok
                && WritePrinter(p.0, data.as_ptr() as *const _, data.len() as u32, &mut written).as_bool();
            if page_ok {
                let _ = EndPagePrinter(p.0);
            }
            if !write_ok || written as usize != data.len() {
                // Half a ticket must not print: throw the job away before it's released.
                delete_job(&p, job_id);
                let _ = EndDocPrinter(p.0);
                return Err(if !write_ok {
                    "Writing to the print queue failed".to_string()
                } else {
                    format!("Only {written} of {} bytes reached the print queue", data.len())
                });
            }
            if !EndDocPrinter(p.0).as_bool() {
                return Err("The print queue did not accept the end of the ticket".to_string());
            }
            wait_for_job(&p, job_id, timeout, grace)
        }
    }

    /// Cancel every job on this printer whose document name starts with `prefix`, and return their names.
    /// Run at startup: after a power cut Windows resumes queued jobs on its own, and the till has
    /// already marked those tickets "uncertain" to ask the operator.
    pub fn purge(printer: &str, prefix: &str) -> Result<Vec<String>, String> {
        let p = open(printer)?;
        unsafe {
            let (mut needed, mut count) = (0u32, 0u32);
            let _ = EnumJobsW(p.0, 0, 999, 1, None, &mut needed, &mut count);
            if needed == 0 {
                return Ok(vec![]);
            }
            let mut buf = vec![0u64; (needed as usize + 7) / 8];
            let bytes = std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, needed as usize);
            EnumJobsW(p.0, 0, 999, 1, Some(bytes), &mut needed, &mut count)
                .map_err(|e| format!("Could not read the print queue: {e}"))?;
            let jobs = std::slice::from_raw_parts(buf.as_ptr() as *const JOB_INFO_1W, count as usize);
            let mut purged = vec![];
            for j in jobs {
                let name = pwstr_to_string(j.pDocument);
                if name.starts_with(prefix) && delete_job(&p, j.JobId) {
                    purged.push(name);
                }
            }
            Ok(purged)
        }
    }
}

#[cfg(windows)]
pub use win::{purge, send};

#[cfg(not(windows))]
pub fn send(_printer: &str, _doc_name: &str, _data: &[u8]) -> Result<(), String> {
    Err("RAW printing is only implemented for Windows".to_string())
}

#[cfg(not(windows))]
pub fn purge(_printer: &str, _prefix: &str) -> Result<Vec<String>, String> {
    Ok(vec![])
}

#[cfg(all(test, windows))]
mod tests {
    use super::{purge, send};

    #[test]
    fn unknown_printer_gives_a_readable_error() {
        let err = send("No Such Printer 12345", "test", b"\x1b@hello\n").unwrap_err();
        assert!(err.contains("No Such Printer 12345"), "{err}");
        assert!(purge("No Such Printer 12345", "Oakland").is_err());
    }

    /// Real print, only on a till: set OAKLAND_TEST_PRINTER="VEEDA R7S" and run
    /// `cargo test -- --ignored real_printer`. Returns only once Windows has sent the job on.
    #[test]
    #[ignore]
    fn real_printer() {
        let name = std::env::var("OAKLAND_TEST_PRINTER").expect("set OAKLAND_TEST_PRINTER");
        let mut b = vec![0x1b, 0x40, 0x1b, 0x61, 0x01, 0x1b, 0x45, 0x01];
        b.extend_from_slice(b"OAKLAND TILL APP TEST\n");
        b.extend_from_slice(&[0x1b, 0x45, 0x00]);
        b.extend_from_slice(b"Printed by the desktop app\n");
        b.extend_from_slice(&[0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00]);
        let t = std::time::Instant::now();
        send(&name, "Oakland till test", &b).unwrap();
        eprintln!("left the queue after {:?}", t.elapsed());
    }

    /// With the printer switched off or unplugged: the ticket must be cancelled, not left queued.
    #[test]
    #[ignore]
    fn real_printer_off_cancels_the_job() {
        let name = std::env::var("OAKLAND_TEST_PRINTER").expect("set OAKLAND_TEST_PRINTER");
        let err = super::win::send_with(&name, "Oakland till off test", b"\x1b@OFF TEST\n\x1dVB\x00",
            std::time::Duration::from_secs(10), std::time::Duration::from_secs(3)).unwrap_err();
        eprintln!("{err}");
        assert!(purge(&name, "Oakland till off test").unwrap().is_empty(), "job was left in the queue");
    }
}
