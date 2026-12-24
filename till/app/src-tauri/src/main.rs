// Oakland till: desktop shell. The web UI does everything; this side reaches the printer and keeps
// the till locked: full screen, no window buttons, Alt+F4 ignored, starts when Windows starts.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod raw_print;

use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_updater::{Update, UpdaterExt};

/// An update found by check_update, waiting for the till to be idle before it's installed.
#[derive(Default)]
struct PendingUpdate(Mutex<Option<Update>>);

/// One ticket's ESC/POS bytes to a Windows printer, RAW, bypassing the driver.
/// Returns only once Windows has passed the job to the printer (see raw_print.rs), so it runs off
/// the UI thread.
#[tauri::command]
async fn print_raw(printer: String, doc_name: String, data: Vec<u8>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || raw_print::send(&printer, &doc_name, &data))
        .await
        .map_err(|e| format!("Print task failed: {e}"))?
}

/// Cancel leftover till jobs in the print queue (startup, after a crash or power cut).
#[tauri::command]
async fn purge_jobs(printer: String, prefix: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || raw_print::purge(&printer, &prefix))
        .await
        .map_err(|e| format!("Queue task failed: {e}"))?
}

/// Ask the update site whether a newer till version exists. Returns its version, or None.
/// No internet is normal at the park, so any failure is just "no update" to the UI.
#[tauri::command]
async fn check_update(app: tauri::AppHandle, pending: tauri::State<'_, PendingUpdate>) -> Result<Option<String>, String> {
    let updater = app.updater_builder().timeout(Duration::from_secs(15)).build().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string())?;
    let version = found.as_ref().map(|u| u.version.clone());
    *pending.0.lock().unwrap() = found;
    Ok(version)
}

/// Download, check the signature, and run the installer. On Windows the installer closes the till
/// and opens the new version when it's done. Only called when no order is printing.
#[tauri::command]
async fn install_update(pending: tauri::State<'_, PendingUpdate>) -> Result<(), String> {
    let update = pending.0.lock().unwrap().take().ok_or("No update waiting")?;
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())
}

/// The only way out of the till. The web UI asks for the supervisor PIN first.
#[tauri::command]
fn quit_till(app: tauri::AppHandle) {
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(PendingUpdate::default())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .setup(|app| {
            // Start with Windows, so after a power cut the till comes back by itself. Debug builds
            // (npx tauri dev) leave the dev laptop alone.
            #[cfg(not(debug_assertions))]
            {
                use tauri_plugin_autostart::ManagerExt;
                let _ = app.autolaunch().enable();
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
            Ok(())
        })
        .on_window_event(|_window, event| {
            // Alt+F4 and the taskbar's "Close window" end up here. Ignore them: quit_till is the way out.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![print_raw, purge_jobs, quit_till, check_update, install_update])
        .run(tauri::generate_context!())
        .expect("error while running the Oakland till");
}
