//! A Grok device-code sign-in, run for a profile from the desktop app.
//!
//! The official Grok CLI runs RFC 8628 device authorization: `grok login --device-auth` prints a
//! verification URL and one-time user code, polls until approval, then writes `$GROK_HOME/auth.json`.
//! There is no localhost callback, so the verification page can be shown in a webview while the
//! CLI runs behind it — and both must leave through the profile's selected route proxy.
//!
//! The route is the same fail-closed contract as the Codex sign-in: CLI polling and the page use
//! the same loopback proxy, and a named route the machine cannot serve refuses to start.

use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const LOGIN_WINDOW: &str = "grok-login";
const LOGIN_DIR: &str = "grok-login";
const GROK_OAUTH_SCOPE: &str = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";
const WAIT_FOR_URL: Duration = Duration::from_secs(30);
const ROUTE_CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const MIN_GROK_VERSION: (u64, u64, u64) = (0, 2, 0);

/// The one Grok sign-in this app may have in flight.
#[derive(Default)]
pub struct GrokLogin(Mutex<Option<ActiveLogin>>);

struct ActiveLogin {
    child: Child,
    dir: PathBuf,
    output: Arc<Mutex<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginPreflight {
    pub ok: bool,
    pub proxy_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStarted {
    pub url: String,
    pub code: Option<String>,
    pub proxy_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub auth_json: String,
    pub saved_at: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn happy_home() -> PathBuf {
    std::env::var("HAPPY_HOME_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".happy")
        })
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return meta.permissions().mode() & 0o111 != 0;
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// The official Grok CLI this app runs. A GUI process does not inherit a login shell's PATH, so
/// the known install locations are tried before PATH is believed.
fn find_grok() -> Result<PathBuf, String> {
    for key in ["HAPPY_GROK_BIN", "GROK_CLI_PATH"] {
        if let Ok(explicit) = std::env::var(key) {
            let trimmed = explicit.trim();
            if trimmed.is_empty() {
                continue;
            }
            let path = PathBuf::from(trimmed);
            if is_executable(&path) {
                return Ok(path);
            }
            return Err(format!("{key} points at {}, which is not an executable file", path.display()));
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        format!("{home}/.local/bin/grok"),
        "/opt/homebrew/bin/grok".to_string(),
        "/usr/local/bin/grok".to_string(),
        format!("{home}/.bun/bin/grok"),
        "/usr/bin/grok".to_string(),
    ];
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if is_executable(&path) {
            return Ok(path);
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':').filter(|dir| !dir.is_empty()) {
            let candidate = Path::new(dir).join("grok");
            if is_executable(&candidate) {
                return Ok(candidate);
            }
        }
    }
    Err("Grok CLI not found. Install the official Grok Build CLI (installer writes ~/.local/bin/grok) or set HAPPY_GROK_BIN.".to_string())
}

fn parse_grok_version(text: &str) -> Option<(u64, u64, u64)> {
    let mut digits = String::new();
    let mut parts: Vec<u64> = Vec::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if !digits.is_empty() {
            parts.push(digits.parse().ok()?);
            digits.clear();
            if parts.len() == 3 {
                break;
            }
        }
    }
    if !digits.is_empty() && parts.len() < 3 {
        parts.push(digits.parse().ok()?);
    }
    if parts.len() >= 2 {
        Some((parts[0], parts[1], parts.get(2).copied().unwrap_or(0)))
    } else {
        None
    }
}

fn check_grok_version(path: &Path) -> Result<(), String> {
    let output = Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .output();
    let Ok(output) = output else {
        return Ok(());
    };
    if !output.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    if let Some(version) = parse_grok_version(&text) {
        if version < MIN_GROK_VERSION {
            return Err(format!(
                "Grok CLI {}.{}.{} is older than {}.{}.{}; update it and try again.",
                version.0, version.1, version.2,
                MIN_GROK_VERSION.0, MIN_GROK_VERSION.1, MIN_GROK_VERSION.2
            ));
        }
    }
    Ok(())
}

/// The port a route entry in `proxy-routes.json` points at (bare port or `{port, only}` object).
fn route_port(value: &serde_json::Value) -> Option<u64> {
    let port = if let Some(port) = value.as_u64() {
        port
    } else {
        let spec = value.as_object()?;
        if let Some(only) = spec.get("only") {
            let hosts = only.as_array()?;
            if hosts.iter().any(|host| host.as_str().map(|value| value.trim().is_empty()).unwrap_or(true)) {
                return None;
            }
        }
        spec.get("port")?.as_u64()?
    };
    (1..=65535).contains(&port).then_some(port)
}

/// The loopback proxy a named route is served on, after proving something is listening.
/// Fail closed: an unresolvable or unreachable route never falls back to a direct connection.
fn route_proxy(route: &str) -> Result<Option<String>, String> {
    let name = route.trim();
    if name.is_empty() || name == "direct" {
        return Ok(None);
    }
    let table = happy_home().join("proxy-routes.json");
    let text = fs::read_to_string(&table)
        .map_err(|_| format!("route \"{name}\" was selected, but this machine has no route table ({})", table.display()))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&text).map_err(|error| format!("{} is not valid JSON: {error}", table.display()))?;
    let port = parsed
        .get(name)
        .and_then(route_port)
        .ok_or_else(|| format!("route \"{name}\" is not served by this machine"))?;
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port as u16));
    std::net::TcpStream::connect_timeout(&address, ROUTE_CONNECT_TIMEOUT).map_err(|_| {
        format!("route \"{name}\" is not reachable on 127.0.0.1:{port}; start the daemon that serves it")
    })?;
    Ok(Some(format!("http://127.0.0.1:{port}")))
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            while let Some(next) = chars.next() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
        } else {
            chars.next();
        }
    }
    out
}

fn trim_token(token: &str) -> &str {
    token.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '(' | ')' | '<' | '>' | ',' | ';' | '.' | '[' | ']' | ':')
    })
}

fn looks_like_grok_code(value: &str) -> bool {
    let compact: String = value.chars().filter(|c| *c != '-').collect();
    (4..=32).contains(&compact.len())
        && compact.chars().all(|c| c.is_ascii_alphanumeric())
        && (compact.chars().any(|c| c.is_ascii_digit()) || value.contains('-'))
        && !value.chars().all(|c| c.is_ascii_lowercase())
}

fn is_grok_url(value: &str) -> bool {
    if !value.starts_with("https://") {
        return false;
    }
    let host = value
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    host == "x.ai" || host.ends_with(".x.ai")
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let query = url.split_once('?').map(|(_, query)| query)?;
    for pair in query.split('&') {
        if let Some((name, value)) = pair.split_once('=') {
            if name == key && !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// The verification URL and user code from whatever `grok login --device-auth` printed.
fn parse_login_output(text: &str) -> Option<(String, Option<String>)> {
    let text = strip_ansi(text);
    let mut url: Option<String> = None;
    for token in text.split_whitespace() {
        let token = trim_token(token);
        if is_grok_url(token) && (token.contains("device") || token.contains("oauth")) {
            url = Some(token.to_string());
            break;
        }
    }
    if url.is_none() {
        for token in text.split_whitespace() {
            let token = trim_token(token);
            if is_grok_url(token) {
                url = Some(token.to_string());
                break;
            }
        }
    }
    let url = url?;

    let mut code = query_param(&url, "user_code").or_else(|| query_param(&url, "code"));
    if code.is_none() {
        let lines: Vec<&str> = text.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if !line.to_ascii_lowercase().contains("code") {
                continue;
            }
            let tokens: Vec<&str> = line.split_whitespace().collect();
            for (position, token) in tokens.iter().enumerate() {
                if !trim_token(token).eq_ignore_ascii_case("code") {
                    continue;
                }
                if let Some(next) = tokens.get(position + 1) {
                    let next = trim_token(next);
                    if looks_like_grok_code(next) {
                        code = Some(next.to_string());
                    }
                }
            }
            if code.is_some() {
                break;
            }
            for next in lines.iter().skip(index + 1) {
                let next = next.trim();
                if next.is_empty() {
                    continue;
                }
                let candidate = trim_token(next.split_whitespace().next().unwrap_or(""));
                if looks_like_grok_code(candidate) {
                    code = Some(candidate.to_string());
                }
                break;
            }
            if code.is_some() {
                break;
            }
        }
    }
    if code.is_none() {
        for token in text.split_whitespace() {
            let token = trim_token(token);
            if token.contains('-') && looks_like_grok_code(token) {
                code = Some(token.to_string());
                break;
            }
        }
    }
    Some((url, code))
}

fn with_user_code(url: &str, code: Option<&str>) -> String {
    let Some(code) = code.map(str::trim).filter(|value| !value.is_empty()) else {
        return url.to_string();
    };
    if query_param(url, "user_code").is_some() {
        return url.to_string();
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}user_code={code}")
}

fn is_usable_grok_auth(value: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) else {
        return false;
    };
    let Some(record) = parsed.get(GROK_OAUTH_SCOPE) else {
        return false;
    };
    if let Some(mode) = record.get("auth_mode").and_then(|value| value.as_str()) {
        if mode != "oidc" {
            return false;
        }
    }
    let non_empty = |pointer: &str| {
        record
            .pointer(pointer)
            .and_then(|value| value.as_str())
            .is_some_and(|value| !value.trim().is_empty())
    };
    non_empty("/key") || non_empty("/refresh_token")
}

fn tail(output: &Arc<Mutex<String>>, lines: usize) -> String {
    let text = output.lock().map(|value| value.clone()).unwrap_or_default();
    let text = strip_ansi(&text);
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

fn redact_output(text: &str) -> String {
    // Never surface anything resembling an access/refresh token from a failed sign-in log.
    let mut out = String::with_capacity(text.len());
    for token in text.split_whitespace() {
        if token.starts_with("eyJ") || token.contains("refresh_token") || token.starts_with("sk-") {
            out.push_str("[redacted]");
        } else {
            out.push_str(token);
        }
        out.push(' ');
    }
    out.trim_end().to_string()
}

fn spawn_reader<R: Read + Send + 'static>(reader: Option<R>, output: Arc<Mutex<String>>) {
    let Some(reader) = reader else {
        return;
    };
    std::thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Ok(mut output) = output.lock() {
                        output.push_str(&line);
                    }
                }
            }
        }
    });
}

fn login_dir() -> Result<PathBuf, String> {
    let dir = happy_home()
        .join("tmp")
        .join(LOGIN_DIR)
        .join(format!("{}-{}", std::process::id(), now_ms()));
    fs::create_dir_all(&dir).map_err(|error| format!("could not create {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// wry's per-webview proxy configuration is a macOS 14 API; older systems are refused rather
/// than risking an exception in the sign-in window.
fn webview_proxy_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("sw_vers").arg("-productVersion").output();
        let version = output
            .ok()
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
            .unwrap_or_default();
        let major = version.split('.').next().and_then(|value| value.parse::<u32>().ok()).unwrap_or(0);
        major >= 14
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[tauri::command]
pub fn grok_login_preflight(route: String) -> LoginPreflight {
    match find_grok() {
        Ok(path) => {
            if let Err(error) = check_grok_version(&path) {
                return LoginPreflight { ok: false, proxy_url: None, error: Some(error) };
            }
            match route_proxy(&route) {
                Ok(proxy_url) => {
                    if proxy_url.is_some() && !webview_proxy_supported() {
                        return LoginPreflight {
                            ok: false,
                            proxy_url: None,
                            error: Some(
                                "this system cannot route an app window through the selected route; sign in with `grok login --device-auth` in a terminal instead"
                                    .to_string(),
                            ),
                        };
                    }
                    LoginPreflight { ok: true, proxy_url, error: None }
                }
                Err(error) => LoginPreflight { ok: false, proxy_url: None, error: Some(error) },
            }
        }
        Err(error) => LoginPreflight { ok: false, proxy_url: None, error: Some(error) },
    }
}

#[tauri::command]
pub async fn grok_login_start(app: AppHandle, route: String) -> Result<LoginStarted, String> {
    tauri::async_runtime::spawn_blocking(move || start_blocking(&app, route))
        .await
        .map_err(|error| format!("sign-in task failed: {error}"))?
}

fn start_blocking(app: &AppHandle, route: String) -> Result<LoginStarted, String> {
    let state = app.state::<GrokLogin>();
    {
        let slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        if slot.is_some() {
            return Err("a sign-in is already in progress".to_string());
        }
    }

    let grok = find_grok()?;
    check_grok_version(&grok)?;
    let direct = route.trim() == "direct";
    let proxy_url = route_proxy(&route)?;
    let dir = login_dir()?;

    let mut command = Command::new(&grok);
    command
        .arg("login")
        .arg("--device-auth")
        .env("GROK_HOME", &dir)
        .env("GROK_DISABLE_AUTOUPDATER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(proxy) = proxy_url.as_deref() {
        for key in ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] {
            command.env(key, proxy);
        }
        for key in ["NO_PROXY", "no_proxy"] {
            command.env(key, "localhost,127.0.0.1,::1");
        }
    } else if direct {
        for key in ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] {
            command.env_remove(key);
        }
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::remove_dir_all(&dir);
            return Err(format!("could not start {}: {error}", grok.display()));
        }
    };

    let output = Arc::new(Mutex::new(String::new()));
    spawn_reader(child.stdout.take(), output.clone());
    spawn_reader(child.stderr.take(), output.clone());

    let deadline = Instant::now() + WAIT_FOR_URL;
    let (url, code) = loop {
        if let Ok(text) = output.lock().map(|value| value.clone()) {
            if let Some(found) = parse_login_output(&text) {
                break found;
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let _ = fs::remove_dir_all(&dir);
            return Err(format!(
                "grok login exited ({status}) before printing a sign-in URL:\n{}",
                redact_output(&tail(&output, 8))
            ));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_dir_all(&dir);
            return Err(format!(
                "grok login did not print a sign-in URL within {}s:\n{}",
                WAIT_FOR_URL.as_secs(),
                redact_output(&tail(&output, 8))
            ));
        }
        std::thread::sleep(Duration::from_millis(120));
    };
    let url = with_user_code(&url, code.as_deref());
    {
        let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        *slot = Some(ActiveLogin { child, dir, output });
    }
    Ok(LoginStarted { url, code, proxy_url })
}

#[tauri::command]
pub async fn grok_login_finish(app: AppHandle) -> Result<LoginResult, String> {
    let active = {
        let state = app.state::<GrokLogin>();
        let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        slot.take()
    };
    let Some(active) = active else {
        return Err("no sign-in is in progress".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || finish_active(active))
        .await
        .map_err(|error| format!("sign-in task failed: {error}"))?
}

fn finish_active(mut active: ActiveLogin) -> Result<LoginResult, String> {
    let status = active.child.wait();
    let result = match status {
        Ok(status) if status.success() => {
            let path = active.dir.join("auth.json");
            match fs::read_to_string(&path) {
                Ok(auth_json) if is_usable_grok_auth(&auth_json) => {
                    Ok(LoginResult { auth_json, saved_at: now_ms() })
                }
                Ok(_) => Err("grok login succeeded but auth.json does not contain a usable xAI OAuth session".to_string()),
                Err(error) => Err(format!("grok login succeeded but auth.json could not be read: {error}")),
            }
        }
        Ok(status) => Err(format!(
            "grok login exited ({status}):\n{}",
            redact_output(&tail(&active.output, 8))
        )),
        Err(error) => Err(format!("could not wait for grok login: {error}")),
    };
    let _ = fs::remove_dir_all(&active.dir);
    result
}

#[tauri::command]
pub async fn grok_login_cancel(app: AppHandle) -> Result<(), String> {
    let active = {
        let state = app.state::<GrokLogin>();
        let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        slot.take()
    };
    if let Some(mut active) = active {
        tauri::async_runtime::spawn_blocking(move || {
            let _ = active.child.kill();
            let _ = active.child.wait();
            let _ = fs::remove_dir_all(&active.dir);
        })
        .await
        .map_err(|error| format!("sign-in task failed: {error}"))?;
    }
    Ok(())
}

fn allowed_login_url(url: &tauri::Url) -> bool {
    url.scheme() == "https"
}

fn close_login_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = window.close();
    }
}

fn navigate_login_window(app: &AppHandle, url: tauri::Url) {
    if url.scheme() != "https" {
        return;
    }
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = window.navigate(url);
    }
}

/// Identity providers that refuse embedded webviews (or need a real browser) must leave for the
/// same proxied Chrome as the device page, so page and CLI egress stay on one route.
fn is_external_signin_url(url: &tauri::Url) -> bool {
    let Some(host) = url.host_str() else { return false; };
    let host = host.to_ascii_lowercase();
    host == "accounts.google.com"
        || host == "myaccount.google.com"
        || host == "accounts.googleusercontent.com"
        || host == "x.com"
        || host == "twitter.com"
        || host == "api.x.com"
        || host == "api.twitter.com"
        || host == "appleid.apple.com"
}

fn find_chrome() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("HAPPY_CHROME_BIN") {
        let path = PathBuf::from(explicit);
        if is_executable(&path) {
            return Some(path);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_default();
        for candidate in [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string(),
            format!("{home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            "/Applications/Chromium.app/Contents/MacOS/Chromium".to_string(),
        ] {
            let path = PathBuf::from(candidate);
            if is_executable(&path) {
                return Some(path);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for name in ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"] {
            if let Ok(path) = std::env::var("PATH") {
                for dir in path.split(':').filter(|dir| !dir.is_empty()) {
                    let candidate = Path::new(dir).join(name);
                    if is_executable(&candidate) {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let candidates = [
            std::env::var("PROGRAMFILES").map(|root| PathBuf::from(root).join("Google/Chrome/Application/chrome.exe")),
            std::env::var("PROGRAMFILES(X86)").map(|root| PathBuf::from(root).join("Google/Chrome/Application/chrome.exe")),
            std::env::var("LOCALAPPDATA").map(|root| PathBuf::from(root).join("Google/Chrome/Application/chrome.exe")),
        ];
        for path in candidates.into_iter().flatten() {
            if is_executable(&path) {
                return Some(path);
            }
        }
    }
    None
}

fn open_external_browser(url: &str, proxy_url: Option<&str>) -> Result<(), String> {
    if let Some(chrome) = find_chrome() {
        let profile = std::env::temp_dir().join(format!(
            "happy-grok-login-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&profile).map_err(|error| format!("could not create browser profile: {error}"))?;
        let mut command = Command::new(chrome);
        command
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--new-window");
        if let Some(proxy) = proxy_url.filter(|value| !value.trim().is_empty()) {
            command.arg(format!("--proxy-server={proxy}"));
        }
        command
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("could not open browser: {error}"))?;
        return Ok(());
    }
    if proxy_url.filter(|value| !value.trim().is_empty()).is_some() {
        return Err("Google Chrome not found; cannot route the external sign-in page through the selected route".to_string());
    }
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(url);
        command
    };
    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(url);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", "", url]);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("could not open browser: {error}"))?;
    Ok(())
}

fn leave_for_external_sign_in(app: &AppHandle, device_url: &str, proxy_url: Option<&str>) -> bool {
    if open_external_browser(device_url, proxy_url).is_ok() {
        close_login_window(app);
    }
    false
}

#[tauri::command]
pub fn grok_login_open_window(
    app: AppHandle,
    url: String,
    proxy_url: Option<String>,
    code: Option<String>,
) -> Result<(), String> {
    close_login_window(&app);
    let url = with_user_code(&url, code.as_deref());
    let target = tauri::Url::parse(&url).map_err(|error| format!("invalid sign-in URL: {error}"))?;
    if target.scheme() != "https" {
        return Err("the sign-in URL must use https".to_string());
    }
    let title = match code.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(code) => format!("Sign in to Grok — {code}"),
        None => "Sign in to Grok".to_string(),
    };
    let app_for_links = app.clone();
    let app_for_navigation = app.clone();
    let device_url_for_links = url.clone();
    let device_url_for_navigation = url.clone();
    let proxy_for_links = proxy_url.clone();
    let proxy_for_navigation = proxy_url.clone();
    let mut builder = tauri::WebviewWindowBuilder::new(&app, LOGIN_WINDOW, tauri::WebviewUrl::External(target))
        .title(title)
        .inner_size(520.0, 780.0)
        .min_inner_size(380.0, 520.0)
        .center()
        .incognito(true)
        .on_navigation(move |url| {
            if is_external_signin_url(url) {
                return leave_for_external_sign_in(
                    &app_for_navigation,
                    &device_url_for_navigation,
                    proxy_for_navigation.as_deref(),
                );
            }
            allowed_login_url(url)
        })
        .on_new_window(move |url, _features| {
            if is_external_signin_url(&url) {
                leave_for_external_sign_in(
                    &app_for_links,
                    &device_url_for_links,
                    proxy_for_links.as_deref(),
                );
                return tauri::webview::NewWindowResponse::Deny;
            }
            navigate_login_window(&app_for_links, url);
            tauri::webview::NewWindowResponse::Deny
        });
    if let Some(proxy) = proxy_url.as_deref().filter(|value| !value.is_empty()) {
        if !webview_proxy_supported() {
            return Err("this system cannot route an app window through a proxy".to_string());
        }
        let proxy = tauri::Url::parse(proxy).map_err(|error| format!("invalid proxy URL: {error}"))?;
        builder = builder.proxy_url(proxy);
    }
    builder
        .build()
        .map(|_| ())
        .map_err(|error| format!("could not open the sign-in window: {error}"))
}

#[tauri::command]
pub fn grok_login_window_close(app: AppHandle) {
    close_login_window(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_grok_device_banner() {
        let text = "\u{1b}[90mGrok Build\u{1b}[0m\n\
                    Confirm this code in your browser:\n   \
                    \u{1b}[94mhttps://accounts.x.ai/oauth2/device?user_code=ABCD-1234\u{1b}[0m\n\n\
                    Then enter this code:\n   ABCD-1234\n\n\
                    Waiting for authorization…\n";
        let (url, code) = parse_login_output(text).expect("url");
        assert_eq!(url, "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
        assert_eq!(code.as_deref(), Some("ABCD-1234"));
    }

    #[test]
    fn reads_a_code_from_the_prompt_line() {
        let text = "Open https://accounts.x.ai/oauth2/device and enter code WXYZ-9876 to continue\n";
        let (url, code) = parse_login_output(text).expect("url");
        assert_eq!(url, "https://accounts.x.ai/oauth2/device");
        assert_eq!(code.as_deref(), Some("WXYZ-9876"));
        assert_eq!(with_user_code(&url, code.as_deref()), "https://accounts.x.ai/oauth2/device?user_code=WXYZ-9876");
    }

    #[test]
    fn ignores_non_code_words() {
        let text = "Open https://accounts.x.ai/oauth2/device and enter the code shown above\n";
        let (_, code) = parse_login_output(text).expect("url");
        assert_eq!(code, None);
    }

    #[test]
    fn rejects_unusable_grok_auth() {
        assert!(!is_usable_grok_auth("{}"));
        assert!(!is_usable_grok_auth("not json"));
        assert!(!is_usable_grok_auth(r#"{"cursor::session":{"key":"x"}}"#));
        assert!(!is_usable_grok_auth(r#"{"https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828":{"auth_mode":"api_key","key":"x"}}"#));
        assert!(is_usable_grok_auth(
            r#"{"https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828":{"auth_mode":"oidc","key":"eyJ","refresh_token":"r","user_id":"u"}}"#
        ));
    }

    #[test]
    fn reads_bare_and_scoped_route_ports() {
        let parsed: serde_json::Value = serde_json::from_str(
            r#"{
                "personal": 57315,
                "scoped": {"port": 57316, "only": ["api.example.com", ".example.org"]},
                "bad-only": {"port": 57317, "only": "api.example.com"},
                "bad-port": {"port": 0}
            }"#,
        )
        .unwrap();
        assert_eq!(parsed.get("personal").and_then(route_port), Some(57315));
        assert_eq!(parsed.get("scoped").and_then(route_port), Some(57316));
        assert_eq!(parsed.get("bad-only").and_then(route_port), None);
        assert_eq!(parsed.get("bad-port").and_then(route_port), None);
    }

    #[test]
    fn detects_external_signin_hosts_only() {
        let google: tauri::Url = "https://accounts.google.com/o/oauth2/v2/auth?x=1".parse().unwrap();
        assert!(is_external_signin_url(&google));
        let x: tauri::Url = "https://x.com/i/oauth2/authorize".parse().unwrap();
        assert!(is_external_signin_url(&x));
        let grok: tauri::Url = "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234".parse().unwrap();
        assert!(!is_external_signin_url(&grok));
    }

    #[test]
    fn parses_grok_versions() {
        assert_eq!(parse_grok_version("grok 1.0.122\n"), Some((1, 0, 122)));
        assert_eq!(parse_grok_version("grok-cli 0.2.32"), Some((0, 2, 32)));
    }
}
