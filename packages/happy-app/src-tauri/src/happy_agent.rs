//! A direct path to the Happy Agent daemon's local `/v0` API.
//!
//! The daemon serves HTTP over a Unix socket (`paths.socketPath`, `~/.happy/agent/server.sock`
//! for a default installation) with a bearer token from the file beside it. A WebView cannot open
//! a Unix socket, so this module is the smallest bridge that can: it owns the token and the
//! socket, and the frontend asks for paths. Nothing here is part of the App's channel stack; this
//! is the exploration surface for what Happy Agent itself can do.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HappyAgentLocalStatus {
    pub available: bool,
    pub socket_path: String,
    pub token_present: bool,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
}

fn agent_home() -> PathBuf {
    if let Some(configured) = std::env::var_os("HAPPY_AGENT_HOME") {
        return PathBuf::from(configured);
    }
    home_dir()
        .unwrap_or_default()
        .join(".happy")
        .join("agent")
}

fn socket_path() -> PathBuf {
    if let Some(configured) = std::env::var_os("HAPPY_AGENT_SOCKET") {
        return PathBuf::from(configured);
    }
    agent_home().join("server.sock")
}

fn token_path() -> PathBuf {
    if let Some(configured) = std::env::var_os("HAPPY_AGENT_TOKEN_FILE") {
        return PathBuf::from(configured);
    }
    agent_home().join("token")
}

fn status() -> HappyAgentLocalStatus {
    let socket = socket_path();
    let token = token_path();
    HappyAgentLocalStatus {
        available: socket.exists() && token.exists(),
        socket_path: socket.to_string_lossy().into_owned(),
        token_present: token.exists(),
    }
}

#[tauri::command]
pub fn happy_agent_local_status() -> HappyAgentLocalStatus {
    if !cfg!(debug_assertions) {
        return HappyAgentLocalStatus {
            available: false,
            socket_path: String::new(),
            token_present: false,
        };
    }
    status()
}

/// One request to the daemon. The frontend names a `/v0/...` path; the token never leaves Rust.
#[tauri::command]
pub async fn happy_agent_local_request(
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    if !cfg!(debug_assertions) {
        return Err("The direct Happy Agent path is a development surface".to_string());
    }
    if !path.starts_with("/v0/") || path.contains('\r') || path.contains('\n') {
        return Err("Happy Agent requests must name a /v0/ path".to_string());
    }

    let token = std::fs::read_to_string(token_path())
        .map_err(|error| format!("Happy Agent token is unreadable: {error}"))?
        .trim()
        .to_string();
    if token.is_empty() {
        return Err("Happy Agent token is empty".to_string());
    }

    #[cfg(unix)]
    {
        let method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
            .map_err(|error| format!("Unsupported method: {error}"))?;
        let client = reqwest::Client::builder()
            .unix_socket(socket_path())
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|error| format!("Could not open the Happy Agent client: {error}"))?;
        let mut request = client
            .request(method, format!("http://localhost{path}"))
            .bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| format!("Happy Agent did not answer: {error}"))?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|error| format!("Happy Agent response did not finish: {error}"))?;
        let parsed = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "text": text }));
        Ok(json!({ "status": status, "body": parsed }))
    }

    #[cfg(not(unix))]
    {
        let _ = (method, body);
        Err("The direct Happy Agent path needs a Unix domain socket".to_string())
    }
}
