//! A Google sign-in for an Antigravity profile, run from the desktop app.
//!
//! `agy login --no-browser` prints the Google authorization URL and waits for an authorization
//! code on stdin. Google blocks embedded webviews for account sign-in, so the desktop app opens
//! that URL in Google Chrome (with the profile's route as Chrome's proxy) and the person pastes
//! the code or callback URL back into the profile dialog. The CLI writes its unified token file
//! into an isolated `HOME`; the profile stores that file (the same shape the CLI's file token
//! store uses) and Happy later seeds a managed Gemini directory from it on whichever machine runs
//! the session.
//!
//! The route is the same guarantee as the Codex sign-in: the Chrome page and the token exchange
//! must leave the machine through the profile's selected route, never a mixed egress.

use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const LOGIN_DIR: &str = "agy-login";
const WAIT_FOR_URL: Duration = Duration::from_secs(30);
const ROUTE_CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const TOKEN_FILE: &str = "antigravity-oauth-token-unified";

/// The one Antigravity sign-in this app may have in flight.
#[derive(Default)]
pub struct AgyLogin(Mutex<Option<ActiveLogin>>);

struct ActiveLogin {
    child: Child,
    stdin: Option<ChildStdin>,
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
    pub proxy_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub token_json: String,
    pub saved_at: u64,
    pub email: Option<String>,
    pub tier: Option<String>,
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

/// The Chrome binary this app opens the Google sign-in page with.
///
/// Google rejects account sign-in from embedded webviews, so the OAuth page must run in a real
/// Chrome window. A dedicated user-data-dir (chosen per route) keeps the login Chrome separate
/// from the person's normal browser while retaining its Google session across sign-ins.
fn find_chrome() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("HAPPY_CHROME_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if is_executable(&path) {
                return Ok(path);
            }
            return Err(format!("HAPPY_CHROME_BIN points at {}, which is not an executable file", path.display()));
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string(),
        format!("{home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        "/usr/bin/google-chrome".to_string(),
        "/usr/bin/google-chrome-stable".to_string(),
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe".to_string(),
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe".to_string(),
    ];
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if is_executable(&path) {
            return Ok(path);
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':').filter(|dir| !dir.is_empty()) {
            for name in ["google-chrome", "google-chrome-stable", "chrome"] {
                let candidate = Path::new(dir).join(name);
                if is_executable(&candidate) {
                    return Ok(candidate);
                }
            }
        }
    }
    Err("Google Chrome not found. Install Chrome or set HAPPY_CHROME_BIN.".to_string())
}

/// The Antigravity CLI this app runs. A GUI process does not inherit a login shell's PATH, so
/// the known install locations are tried before PATH is believed.
fn find_agy() -> Result<PathBuf, String> {
    for key in ["HAPPY_AGY_BIN", "ANTIGRAVITY_CLI_PATH"] {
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
        format!("{home}/.local/bin/agy"),
        "/opt/homebrew/bin/agy".to_string(),
        "/usr/local/bin/agy".to_string(),
    ];
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if is_executable(&path) {
            return Ok(path);
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':').filter(|dir| !dir.is_empty()) {
            let candidate = Path::new(dir).join("agy");
            if is_executable(&candidate) {
                return Ok(candidate);
            }
        }
    }
    Err("Antigravity CLI not found. Install it from https://antigravity.google/cli/install.sh or set HAPPY_AGY_BIN.".to_string())
}

/// The port a route entry in `proxy-routes.json` points at.
///
/// The daemon accepts both a bare port and the scoped object shape
/// `{ "port": 57316, "only": ["api.example.com"] }`; OAuth uses the same file and must accept the
/// same entries, while still dropping malformed specs the daemon would not listen on.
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
        .filter(|port| (1..=65535).contains(port))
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

fn tail(output: &Arc<Mutex<String>>, lines: usize) -> String {
    let text = output.lock().map(|value| value.clone()).unwrap_or_default();
    let text = strip_ansi(&text);
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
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

fn trim_token(token: &str) -> &str {
    token.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '(' | ')' | '<' | '>' | ',' | ';' | '.' | '[' | ']' | ':')
    })
}

/// The Google authorization URL printed by `agy login --no-browser`.
fn parse_login_output(text: &str) -> Option<String> {
    let text = strip_ansi(text);
    for token in text.split_whitespace() {
        let token = trim_token(token);
        if token.starts_with("https://")
            && (token.contains("accounts.google.com") || token.contains("antigravity.google/oauth"))
        {
            return Some(token.to_string());
        }
    }
    None
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let query = url.split_once('?')?.1.split('#').next()?;
    for pair in query.split('&') {
        if let Some((name, value)) = pair.split_once('=') {
            if name == key {
                return Some(percent_decode(value));
            }
        }
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
enum OAuthRedirect {
    Code(String),
    Denied(String),
}

/// Recognises the OAuth redirect to Antigravity's callback page and extracts its result.
fn parse_oauth_redirect(url: &str) -> Option<OAuthRedirect> {
    let rest = url.strip_prefix("https://")?;
    let authority_and_path = rest.split('?').next().unwrap_or(rest);
    if !authority_and_path.eq_ignore_ascii_case("antigravity.google/oauth-callback") {
        return None;
    }
    if let Some(error) = query_param(url, "error").filter(|value| !value.is_empty()) {
        return Some(OAuthRedirect::Denied(error));
    }
    if let Some(code) = query_param(url, "code").filter(|value| !value.is_empty()) {
        return Some(OAuthRedirect::Code(code));
    }
    Some(OAuthRedirect::Denied("the sign-in callback carried no authorization code".to_string()))
}

/// Accepts either the raw authorization code or the full callback URL a person copied.
fn normalize_code_input(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("enter the authorization code".to_string());
    }
    if trimmed.contains("://") || trimmed.contains("code=") {
        return match parse_oauth_redirect(trimmed) {
            Some(OAuthRedirect::Code(code)) => Ok(code),
            Some(OAuthRedirect::Denied(error)) => Err(format!("sign-in failed: {error}")),
            None => Err("that URL is not an Antigravity sign-in callback".to_string()),
        };
    }
    Ok(trimmed.to_string())
}

fn is_usable_token(value: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) else {
        return false;
    };
    let access = parsed
        .pointer("/token/access_token")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.is_empty());
    let refresh = parsed
        .pointer("/token/refresh_token")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.is_empty());
    access || refresh
}

fn token_metadata(value: &str) -> (Option<String>, Option<String>) {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) else {
        return (None, None);
    };
    let email = parsed
        .get("id_token_email")
        .or_else(|| parsed.get("email"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let tier = parsed
        .get("tier_display_name")
        .or_else(|| parsed.get("user_tier"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    (email, tier)
}

fn submit_to_active(app: &AppHandle, code: &str) -> bool {
    let state = app.state::<AgyLogin>();
    let Ok(mut slot) = state.0.lock() else {
        return false;
    };
    let Some(active) = slot.as_mut() else {
        return false;
    };
    let Some(stdin) = active.stdin.as_mut() else {
        return false;
    };
    if stdin.write_all(format!("{code}\n").as_bytes()).is_err() {
        return false;
    }
    let _ = stdin.flush();
    true
}

#[tauri::command]
pub fn agy_login_preflight(route: String) -> LoginPreflight {
    for result in [find_agy(), find_chrome()] {
        if let Err(error) = result {
            return LoginPreflight { ok: false, proxy_url: None, error: Some(error) };
        }
    }
    match route_proxy(&route) {
        Ok(proxy_url) => LoginPreflight { ok: true, proxy_url, error: None },
        Err(error) => LoginPreflight { ok: false, proxy_url: None, error: Some(error) },
    }
}

#[tauri::command]
pub async fn agy_login_start(app: AppHandle, route: String) -> Result<LoginStarted, String> {
    tauri::async_runtime::spawn_blocking(move || start_blocking(&app, route))
        .await
        .map_err(|error| format!("sign-in task failed: {error}"))?
}

fn start_blocking(app: &AppHandle, route: String) -> Result<LoginStarted, String> {
    let state = app.state::<AgyLogin>();
    {
        let slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        if slot.is_some() {
            return Err("a sign-in is already in progress".to_string());
        }
    }

    let agy = find_agy()?;
    find_chrome()?;
    let direct = route.trim() == "direct";
    let proxy_url = route_proxy(&route)?;
    let dir = login_dir()?;

    let mut command = Command::new(&agy);
    command
        .arg("login")
        .arg("--no-browser")
        .env("HOME", &dir)
        .env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1")
        .env_remove("GEMINI_API_KEY")
        .env_remove("AGY_ADC_AUTH")
        .stdin(Stdio::piped())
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
            return Err(format!("could not start {}: {error}", agy.display()));
        }
    };
    let stdin = child.stdin.take();

    let output = Arc::new(Mutex::new(String::new()));
    spawn_reader(child.stdout.take(), output.clone());
    spawn_reader(child.stderr.take(), output.clone());

    let deadline = Instant::now() + WAIT_FOR_URL;
    let url = loop {
        if let Ok(text) = output.lock().map(|value| value.clone()) {
            if let Some(found) = parse_login_output(&text) {
                break found;
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let _ = fs::remove_dir_all(&dir);
            return Err(format!(
                "agy login exited ({status}) before printing a sign-in URL:\n{}",
                tail(&output, 8)
            ));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_dir_all(&dir);
            return Err(format!(
                "agy login did not print a sign-in URL within {}s:\n{}",
                WAIT_FOR_URL.as_secs(),
                tail(&output, 8)
            ));
        }
        std::thread::sleep(Duration::from_millis(120));
    };
    {
        let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        *slot = Some(ActiveLogin { child, stdin, dir, output });
    }
    Ok(LoginStarted { url, proxy_url })
}

#[tauri::command]
pub async fn agy_login_finish(app: AppHandle) -> Result<LoginResult, String> {
    tauri::async_runtime::spawn_blocking(move || finish_blocking(&app))
        .await
        .map_err(|error| format!("sign-in task failed: {error}"))?
}

fn finish_blocking(app: &AppHandle) -> Result<LoginResult, String> {
    let state = app.state::<AgyLogin>();
    {
        let slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
        if slot.is_none() {
            return Err("no sign-in is in progress".to_string());
        }
    }

    loop {
        let exited = {
            let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
            let Some(active) = slot.as_mut() else {
                return Err("sign-in was cancelled".to_string());
            };
            match active.child.try_wait() {
                Ok(Some(status)) => Some(status),
                Ok(None) => None,
                Err(error) => return Err(format!("could not wait for agy login: {error}")),
            }
        };
        if let Some(status) = exited {
            let mut slot = state.0.lock().map_err(|_| "sign-in state is poisoned".to_string())?;
            let Some(active) = slot.take() else {
                return Err("sign-in was cancelled".to_string());
            };
            let dir = active.dir.clone();
            let result = if status.success() {
                let path = dir
                    .join(".gemini")
                    .join("antigravity-cli")
                    .join(TOKEN_FILE);
                match fs::read_to_string(&path) {
                    Ok(token_json) if is_usable_token(&token_json) => {
                        let (email, tier) = token_metadata(&token_json);
                        Ok(LoginResult { token_json, saved_at: now_ms(), email, tier })
                    }
                    Ok(_) => Err("agy login succeeded but the token file is not a usable credential".to_string()),
                    Err(error) => Err(format!("agy login succeeded but the token file could not be read: {error}")),
                }
            } else {
                Err(format!("agy login exited ({status}):\n{}", tail(&active.output, 8)))
            };
            drop(slot);
            let _ = fs::remove_dir_all(&dir);
            return result;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[tauri::command]
pub fn agy_login_submit_code(app: AppHandle, code: String) -> Result<(), String> {
    let code = normalize_code_input(&code)?;
    if submit_to_active(&app, &code) {
        Ok(())
    } else {
        Err("no sign-in is in progress".to_string())
    }
}

#[tauri::command]
pub async fn agy_login_cancel(app: AppHandle) -> Result<(), String> {
    let active = {
        let state = app.state::<AgyLogin>();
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

/// Opens the Google authorization page in Google Chrome, using a dedicated profile directory
/// keyed by the route so the profile window's proxy matches the route the CLI uses.
#[tauri::command]
pub fn agy_login_open_window(
    _app: AppHandle,
    url: String,
    proxy_url: Option<String>,
) -> Result<(), String> {
    let target = tauri::Url::parse(&url).map_err(|error| format!("invalid sign-in URL: {error}"))?;
    if target.scheme() != "https" {
        return Err("the sign-in URL must use https".to_string());
    }
    let chrome = find_chrome()?;

    let proxy = proxy_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let profile_key = match proxy {
        Some(proxy) => proxy
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect::<String>(),
        None => "direct".to_string(),
    };
    let profile_dir = happy_home().join("chrome-login").join(profile_key);
    fs::create_dir_all(&profile_dir)
        .map_err(|error| format!("could not create {}: {error}", profile_dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&profile_dir, fs::Permissions::from_mode(0o700));
    }

    let mut command = Command::new(&chrome);
    command
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--new-window");
    if let Some(proxy) = proxy {
        command.arg(format!("--proxy-server={proxy}"));
    }
    command
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not open Google Chrome: {error}"))?;
    // Chrome outlives this command (and may stay open for the whole sign-in), so reap it on a
    // background thread instead of blocking the command or leaving a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Chrome is an external browser, so there is no app window to close. Kept as a command because
/// the profile editor calls it uniformly for both sign-in flows.
#[tauri::command]
pub fn agy_login_window_close(_app: AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_google_url_printed_by_agy() {
        let text = "\nOpen this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=y\n\nPaste the authorization code (or full callback URL) and press Enter:\n";
        let url = parse_login_output(text).expect("url");
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/auth?"));
    }

    #[test]
    fn reads_the_code_and_error_from_the_callback() {
        assert_eq!(
            parse_oauth_redirect("https://antigravity.google/oauth-callback?state=s&code=abc%2F123&scope=x"),
            Some(OAuthRedirect::Code("abc/123".to_string()))
        );
        assert_eq!(
            parse_oauth_redirect("https://antigravity.google/oauth-callback?error=access_denied"),
            Some(OAuthRedirect::Denied("access_denied".to_string()))
        );
        assert_eq!(parse_oauth_redirect("https://accounts.google.com/o/oauth2/auth?code=abc"), None);
        assert_eq!(parse_oauth_redirect("http://antigravity.google/oauth-callback?code=abc"), None);
    }

    #[test]
    fn normalizes_pasted_codes_and_callback_urls() {
        assert_eq!(normalize_code_input("  4/0AbC-123  ").unwrap(), "4/0AbC-123");
        assert_eq!(
            normalize_code_input("https://antigravity.google/oauth-callback?code=abc%2F123").unwrap(),
            "abc/123"
        );
        assert!(normalize_code_input("").is_err());
        assert!(normalize_code_input("https://example.com/callback?code=abc").is_err());
    }

    #[test]
    fn rejects_unusable_tokens_and_reads_display_metadata() {
        assert!(!is_usable_token("{}"));
        assert!(!is_usable_token("not json"));
        assert!(is_usable_token(r#"{"token":{"access_token":"a","refresh_token":"r"}}"#));
        assert!(is_usable_token(r#"{"token":{"refresh_token":"r"}}"#));
        let (email, tier) = token_metadata(
            r#"{"token":{"access_token":"a"},"id_token_email":"me@example.com","tier_display_name":"Pro"}"#,
        );
        assert_eq!(email.as_deref(), Some("me@example.com"));
        assert_eq!(tier.as_deref(), Some("Pro"));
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
}
