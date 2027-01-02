mod agy_login;
mod codex_login;
mod grok_login;
mod mdns;

#[tauri::command]
fn debug_log(msg: String) {
    eprintln!("[HAPPY-DEBUG] {}", msg);
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("Only http and https links can be opened externally".to_string());
    }

    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(&url).status();

    #[cfg(target_os = "linux")]
    let status = std::process::Command::new("xdg-open").arg(&url).status();

    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .status();

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let status: Result<std::process::ExitStatus, std::io::Error> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "opening external URLs is not supported on this platform",
    ));

    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("Failed to open URL: exit status {status}")),
        Err(error) => Err(format!("Failed to open URL: {error}")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[cfg(target_os = "linux")]
  {
    // Work around WebKitGTK dmabuf/GBM rendering issues on some Wayland setups.
    std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
  }

  let mut builder = tauri::Builder::default();

  builder = builder.plugin(tauri_plugin_pilot::init());

  builder
    .plugin(tauri_plugin_http::init())
    .plugin(tauri_plugin_websocket::init())
    .plugin(tauri_plugin_connector::init())
    .manage(codex_login::CodexLogin::default())
    .manage(agy_login::AgyLogin::default())
    .manage(grok_login::GrokLogin::default())
    .invoke_handler(tauri::generate_handler![
      debug_log,
      open_external_url,
      mdns::mdns_browse,
      codex_login::codex_login_preflight,
      codex_login::codex_login_start,
      codex_login::codex_login_finish,
      codex_login::codex_login_cancel,
      codex_login::codex_login_open_window,
      codex_login::codex_login_window_close,
      agy_login::agy_login_preflight,
      agy_login::agy_login_start,
      agy_login::agy_login_finish,
      agy_login::agy_login_cancel,
      agy_login::agy_login_submit_code,
      agy_login::agy_login_open_window,
      agy_login::agy_login_window_close,
      grok_login::grok_login_preflight,
      grok_login::grok_login_start,
      grok_login::grok_login_finish,
      grok_login::grok_login_cancel,
      grok_login::grok_login_open_window,
      grok_login::grok_login_window_close
    ])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      #[cfg(debug_assertions)]
      {
        use tauri::Manager;
        let window = app.get_webview_window("main").unwrap();
        window.open_devtools();
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
