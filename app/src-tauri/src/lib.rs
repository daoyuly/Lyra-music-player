pub mod audio;
pub mod audio_features;
pub mod data_export;
pub mod dynamic_volume;
mod legacy_v14;
mod library_upgrade;
pub mod library_scan;
pub mod lyrics;
pub mod secrets;
pub mod tray;
pub mod tts;
pub mod weekly;

#[cfg(any(target_os = "macos", target_os = "ios"))]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tray::{TrayController, TrayState};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct AppState {
    pub audio: Arc<audio::AudioPlayer>,
    pub dynamic_volume: Arc<dynamic_volume::DynamicVolumeController>,
    pub tts: Arc<tts::Tts>,
}

#[tauri::command]
async fn audio_play(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    path: String,
    duration_ms: Option<u64>,
) -> Result<u64, String> {
    let app_for_emit = app.clone();
    state
        .audio
        .play_file(std::path::Path::new(&path), duration_ms, move |id| {
            // Emit to the frontend so the Orchestrator can advance to the
            // next turn. If the app is shutting down and the emit fails,
            // there's nothing meaningful to do — just drop it.
            let _ = app_for_emit.emit("audio-complete", id);
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn audio_stop(state: State<'_, AppState>) -> Result<(), String> {
    state.audio.stop();
    Ok(())
}

#[tauri::command]
async fn audio_is_playing(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.audio.is_playing())
}

#[tauri::command]
async fn audio_pause(state: State<'_, AppState>) -> Result<(), String> {
    state.audio.pause();
    Ok(())
}

#[tauri::command]
async fn audio_resume(state: State<'_, AppState>) -> Result<(), String> {
    state.audio.resume();
    Ok(())
}

#[tauri::command]
async fn audio_is_paused(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.audio.is_paused())
}

#[tauri::command]
fn audio_progress(state: State<'_, AppState>) -> Option<audio::PlaybackProgress> {
    state.audio.progress()
}

#[tauri::command]
async fn audio_spectrum(state: State<'_, AppState>) -> Result<audio::PlaybackSpectrum, String> {
    Ok(state.audio.spectrum())
}

#[tauri::command]
async fn audio_set_volume(state: State<'_, AppState>, volume: f32) -> Result<(), String> {
    state.audio.set_volume(volume);
    Ok(())
}

#[tauri::command]
async fn tts_speak(
    state: State<'_, AppState>,
    lines: Vec<tts::TtsLine>,
    permit: u64,
) -> Result<(), String> {
    Arc::clone(&state.tts).speak(lines, permit).await
}

#[tauri::command]
fn tts_cancel(state: State<'_, AppState>) {
    state.tts.cancel();
}

/// 打开动态音量。首次调用会请求 macOS 辅助功能权限;权限未给时监听线程静默退出,
/// 音量保持 1.0(相当于无操作)。用户后续在系统设置里授权后需要重启 Lyra。
#[tauri::command]
async fn dynamic_volume_enable(state: State<'_, AppState>) -> Result<(), String> {
    let audio = state.audio.clone();
    state.dynamic_volume.enable(move |mult| {
        audio.set_volume(mult);
    });
    Ok(())
}

#[tauri::command]
async fn dynamic_volume_disable(state: State<'_, AppState>) -> Result<(), String> {
    state.dynamic_volume.disable();
    Ok(())
}

#[tauri::command]
async fn secret_set(key: String, value: String) -> Result<(), String> {
    secrets::set_secret(&key, &value).map_err(|e| e.to_string())
}

#[tauri::command]
async fn secret_get(key: String) -> Result<Option<String>, String> {
    secrets::get_secret(&key).map_err(|e| e.to_string())
}

#[tauri::command]
async fn secret_delete(key: String) -> Result<(), String> {
    secrets::delete_secret(&key).map_err(|e| e.to_string())
}

#[tauri::command]
async fn library_scan(path: String) -> Result<library_scan::ScanReport, String> {
    library_scan::scan_for_import(path).await
}

#[tauri::command]
async fn app_data_dir(app_handle: tauri::AppHandle) -> Result<String, String> {
    app_handle
        .path()
        .app_data_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn memory_file_read(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = dir.join("memory.md");
    match tokio::fs::read_to_string(&path).await {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
async fn memory_file_write(app: tauri::AppHandle, content: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
    let path = dir.join("memory.md");
    tokio::fs::write(&path, content).await.map_err(|e| e.to_string())
}

/// Returns true if `<app_data_dir>/PANIC` exists.
/// When present, EngineerAgent.runDailyLoop() short-circuits immediately —
/// no LLM call, no roadmap insertions.
#[tauri::command]
async fn check_panic_file(app: tauri::AppHandle) -> Result<bool, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let panic_path = dir.join("PANIC");
    Ok(panic_path.exists())
}

/// Bridge frontend diagnostics into the `tauri dev` terminal.
/// WebView `console.*` stays in DevTools; this prints to Rust stderr so
/// turn/provider failures are greppable from the shell that launched Lyra.
#[tauri::command]
fn frontend_log(level: String, scope: String, message: String) -> Result<(), String> {
    match level.as_str() {
        "warn" => eprintln!("[lyra:{scope}] {message}"),
        "info" => eprintln!("[lyra:{scope}] {message}"),
        _ => eprintln!("[lyra:{scope}] {message}"),
    }
    Ok(())
}

#[derive(serde::Serialize)]
struct HttpFetchResponse {
    status: u16,
    body: String,
}

/// Outbound HTTP from Rust — bypasses WKWebView `fetch` / CSP / CORS quirks
/// that surface as the opaque TypeError "Load failed" in the UI.
#[tauri::command]
async fn http_fetch(
    method: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    body: Option<String>,
) -> Result<HttpFetchResponse, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| format!("http_fetch client: {e}"))?;

    let mut req = match method.to_uppercase().as_str() {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        "PATCH" => client.patch(&url),
        other => return Err(format!("http_fetch unsupported method: {other}")),
    };

    for (k, v) in headers {
        req = req.header(k, v);
    }
    if let Some(b) = body {
        req = req.body(b);
    }

    let res = req.send().await.map_err(|e| {
        eprintln!("[lyra:http_fetch] request error url={url}: {e}");
        format!("http_fetch network error: {e}")
    })?;

    let status = res.status().as_u16();
    let body = res.text().await.map_err(|e| format!("http_fetch body: {e}"))?;
    if status >= 400 {
        eprintln!(
            "[lyra:http_fetch] HTTP {status} url={url} body={}",
            body.chars().take(300).collect::<String>()
        );
    }
    Ok(HttpFetchResponse { status, body })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Do not start a webview (or its background queries) on an unverified schema.
    let mut context = tauri::generate_context!();
    let windows = std::mem::take(&mut context.config_mut().app.windows);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .setup(move |app| {
            let dir = app.path().app_config_dir()?;
            if let Err(error) = tauri::async_runtime::block_on(library_upgrade::prepare(&dir)) {
                let handle = app.handle().clone();
                app.dialog()
                    .message(format!(
                        "Lyra 未打开曲库。请保留 lyra.db 和备份，检查磁盘空间并关闭其他 Lyra 实例后重试。若仍失败，请按恢复指南使用匹配版本。\n\n数据库目录：{}\n备份目录：upgrade-backups（如已完成备份）\n\n{error}",
                        dir.display()
                    ))
                    .title("曲库检查或升级失败")
                    .kind(MessageDialogKind::Error)
                    .show(move |_| handle.exit(1));
                return Ok(());
            }
            let player = match audio::AudioPlayer::new() {
                Ok(player) => Arc::new(player),
                Err(error) => {
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(format!(
                            "请检查耳机或扬声器，在系统设置中选择可用的默认输出设备，然后重新打开 Lyra。\n\n{error}"
                        ))
                        .title("无法打开音频设备")
                        .kind(MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            let tts = Arc::new(tts::Tts::new(Arc::clone(&player)));
            app.manage(AppState {
                audio: player,
                dynamic_volume: Arc::new(dynamic_volume::DynamicVolumeController::new()),
                tts,
            });
            let tray_ctrl = TrayController::new(&app.handle()).expect("tray init");
            app.manage(TrayState(tray_ctrl));
            for config in windows.iter().filter(|window| window.create) {
                tauri::WebviewWindowBuilder::from_config(app, config)?.build()?;
            }
            Ok(())
        })
        // Keep the app alive when the user closes the window — the tray
        // icon remains, and the DreamScheduler keeps ticking so scheduled
        // reflect/weekly runs still happen. Clicking the tray icon re-shows
        // the window. Full quit is done from the OS menu / Cmd+Q.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            audio_play,
            audio_stop,
            audio_is_playing,
            audio_pause,
            audio_resume,
            audio_is_paused,
            audio_progress,
            audio_spectrum,
            audio_set_volume,
            dynamic_volume_enable,
            dynamic_volume_disable,
            tts::tts_set_allowed,
            tts_speak,
            tts_cancel,
            secret_set,
            secret_get,
            secret_delete,
            library_scan,
            library_scan::library_confirm_missing,
            library_scan::library_content_stamps,
            library_scan::library_content_hashes,
            app_data_dir,
            memory_file_read,
            memory_file_write,
            check_panic_file,
            frontend_log,
            http_fetch,
            tray::tray_set_breathing,
            audio_features::audio_extract_features,
            lyrics::lyrics_extract,
            weekly::write_weekly_html,
            weekly::open_weekly_html,
            weekly::path_exists,
            weekly::read_weekly_html,
            data_export::data_export,
            data_export::data_wipe,
        ]);

    // WKWebView content process can be killed without a host .ips. Reload so
    // the window does not stay blank; cap retries to avoid a crash loop.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(|webview| {
        static LAST_MS: AtomicU64 = AtomicU64::new(0);
        static COUNT: AtomicU64 = AtomicU64::new(0);
        let now = now_ms();
        let last = LAST_MS.load(Ordering::SeqCst);
        if now.saturating_sub(last) > 10_000 {
            COUNT.store(0, Ordering::SeqCst);
        }
        LAST_MS.store(now, Ordering::SeqCst);
        let n = COUNT.fetch_add(1, Ordering::SeqCst) + 1;
        eprintln!("[lyra:webview] content process terminated · reload={n}");
        if n <= 3 {
            let _ = webview.reload();
        }
    });

    builder
        .run(context)
        .expect("error while running tauri application");
}
