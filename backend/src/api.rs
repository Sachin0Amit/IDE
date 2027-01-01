// HTTP API: wire-compatible port of the Node `api.mjs` — same routes,
// same request/response shapes, same status codes.
//
// Security model (mirrors the Node server):
// - Sign-in is an optional identity, not a gate: every route — GET and
//   POST, including run, terminal, agents, checkpoints and AI — works for
//   guests. A signed session cookie only attributes exec/terminal events
//   to the account; guests fall back to their client-declared name.
// - Origin/Host checks for state-changing requests live in the server
//   middleware (`origin_allowed`, called from `main.rs` and `hub.rs`).
// - `/api/preview` only serves `.html`/`.htm` files under a sandbox CSP.

use crate::agents::{self, SpawnOpts};
use crate::auth::cookie_from_headers;
use crate::room::{template_list, Room};
use crate::runner::{check_syntax, language_for, run_code};
use crate::state::AppState;
use crate::terminal;
use crate::util::truncate_chars;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

pub fn router() -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route("/api/health", get(health))
        .route("/api/room", get(api_room))
        .route("/api/templates", get(api_templates))
        .route("/api/run", post(api_run))
        .route("/api/agent", post(api_agent))
        .route("/api/terminal", post(api_terminal))
        .route("/api/check", post(api_check))
        .route("/api/check-all", post(api_check_all))
        .route("/api/checkpoint", post(api_checkpoint))
        .route("/api/checkpoints", get(api_checkpoints))
        .route("/api/replay", get(api_replay))
        .route("/api/replay/state", get(api_replay_state))
        .route("/api/preview", get(api_preview))
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/register", post(auth_register))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/ai/providers", get(ai_providers_get).post(ai_providers_post))
        .route("/api/ai/test", post(ai_test))
        .route("/api/ai/chat", post(ai_chat))
        .route("/api/ai/agents", get(ai_agents_get).post(ai_agents_post))
        .route("/api/ai/agents/stop", post(ai_agents_stop))
        .route("/api/ai/policy", post(ai_policy))
        .route("/api/ai/approval", post(ai_approval))
        .route("/api/ai/bridge", get(ai_bridge))
        .route("/api/ai/rag", get(ai_rag_get))
        .route("/api/demo", get(demo_get).post(demo_post))
}

// ---------- helpers ----------

fn parse_body(b: &Bytes) -> Value {
    serde_json::from_slice(b).unwrap_or_else(|_| json!({}))
}

fn s(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn with_cookie(value: Value, cookie: String) -> Response {
    let mut res = Json(value).into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        res.headers_mut().append(header::SET_COOKIE, hv);
    }
    res
}

fn err_json(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "error": error }))).into_response()
}

async fn room_for(app: &Arc<AppState>, raw: &str) -> Result<Arc<Room>, Response> {
    app.get_room_async(raw).await.map_err(|e| {
        let status = if e.contains("too many") {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        (status, Json(json!({ "error": e }))).into_response()
    })
}

macro_rules! room_or {
    ($app:expr, $name:expr) => {
        match room_for(&$app, $name).await {
            Ok(room) => room,
            Err(resp) => return resp,
        }
    };
}

fn user_from_headers(app: &AppState, headers: &HeaderMap) -> Option<Value> {
    let cookie = cookie_from_headers(headers, crate::auth::SESSION_COOKIE);
    app.auth.user_for_cookie(cookie.as_deref())
}

/// Attribution for an action: a signed-in account wins; otherwise the
/// client-declared name, otherwise "guest". Sign-in is an optional
/// identity, not a feature gate (parity with server/api.mjs guestName).
fn actor_name(user: Option<&Value>, fallback: &str) -> String {
    if let Some(u) = user {
        return username_of(u);
    }
    let n = fallback.trim();
    if n.is_empty() {
        "guest".to_string()
    } else {
        truncate_chars(n, 24)
    }
}

fn username_of(user: &Value) -> String {
    user.get("username")
        .and_then(|u| u.as_str())
        .filter(|u| !u.is_empty())
        .unwrap_or("user")
        .to_string()
}

/// True when a request's `Host`, `Origin` and `Sec-Fetch-Site` headers are
/// consistent for a state-changing request. Non-browser clients that omit
/// `Origin` (curl, smoke tests) pass; browser cross-site requests and opaque
/// (`Origin: null`) origins are rejected.
pub fn origin_allowed(headers: &HeaderMap) -> bool {
    let host = match headers.get(header::HOST).and_then(|h| h.to_str().ok()) {
        Some(h) => h.trim().to_ascii_lowercase(),
        None => return false,
    };
    if host.is_empty() || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if let Some(origin_raw) = headers.get(header::ORIGIN) {
        let origin = match origin_raw.to_str().ok() {
            Some(o) => o.trim(),
            None => return false,
        };
        if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
            return false;
        }
        let origin_trimmed = origin.trim_end_matches('/');
        if let Ok(list) = std::env::var("CS_ALLOWED_ORIGINS") {
            for entry in list.split(',') {
                let entry = entry.trim().trim_end_matches('/');
                if !entry.is_empty() && entry.eq_ignore_ascii_case(origin_trimmed) {
                    return true;
                }
            }
        }
        let url = match reqwest::Url::parse(origin) {
            Ok(u) => u,
            Err(_) => return false,
        };
        if url.scheme() != "http" && url.scheme() != "https" {
            return false;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        let origin_host = match url.host_str() {
            Some(h) => h.to_ascii_lowercase(),
            None => return false,
        };
        let origin_host = match url.port() {
            Some(p) => format!("{}:{}", origin_host, p),
            None => origin_host,
        };
        if origin_host != host {
            return false;
        }
    }
    if let Some(site) = headers.get("sec-fetch-site").and_then(|h| h.to_str().ok()) {
        let site = site.trim().to_ascii_lowercase();
        if !site.is_empty() && site != "same-origin" && site != "none" {
            return false;
        }
    }
    true
}

// ---------- core ----------

async fn api_templates() -> Response {
    // public read: id/label/description/file list only (no file contents) —
    // metadata parity with the Node backend's /api/templates
    Json(json!({ "templates": template_list() })).into_response()
}

async fn health(State(app): State<Arc<AppState>>) -> Response {
    Json(json!({
        "ok": true,
        "server": "rust",
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeMs": app.started.elapsed().as_millis() as u64,
        "rooms": app.room_count(),
    }))
    .into_response()
}

async fn api_room(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let files: Vec<Value> = room
        .file_paths()
        .into_iter()
        .map(|p| {
            json!({
                "path": p,
                "language": language_for(&p).map(|l| json!(l)).unwrap_or(Value::Null),
            })
        })
        .collect();
    Json(json!({
        "room": room.name,
        "files": files,
        "checkpoints": room.checkpoints(),
        "chat": room.chat_history(80),
        "eventCount": room.log_len(),
    }))
    .into_response()
}

async fn api_run(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    // Optional identity: guests may run code too — sign-in is not a gate;
    // the session cookie only attributes the exec event to the account.
    let user = user_from_headers(&app, &headers);
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let path = s(&b, "path");
    if !room.file_paths().contains(&path) {
        return err_json(StatusCode::BAD_REQUEST, "file not found");
    }
    let language = match language_for(&path) {
        Some(l) if l != "html" => l,
        _ => {
            return err_json(
                StatusCode::BAD_REQUEST,
                "only javascript, python, c, c++, perl or rust files can run",
            )
        }
    };
    let snapshot = room.files_snapshot();
    let _permit = match app.run_sem.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "runner busy"),
    };
    let result = run_code(language, &path, &snapshot).await;
    drop(_permit);
    let actor = actor_name(user.as_ref(), &s(&b, "name"));
    let exec = room.broadcast_exec(&actor, &path, &result);
    room.broadcast_json(&exec, None);
    Json(result).into_response()
}

async fn api_agent(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let message = truncate_chars(&s(&b, "message"), 4000);
    if message.trim().is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "message required");
    }
    let active_file = s(&b, "activeFile");
    if !active_file.is_empty() {
        *room.last_active_file.lock().unwrap() = Some(active_file);
    }
    let mode = if s(&b, "mode") == "ask" { "ask" } else { "agent" }.to_string();
    let hub = app.ai_ref().clone();
    let room_for_task = room.clone();
    tokio::spawn(async move {
        if let Err(e) = agents::legacy_agent_turn(room_for_task.clone(), hub, message, mode).await {
            tracing::error!("agent error: {}", e);
            let msg = room_for_task.agent_chat("AI Agent", &format!("Agent error: {}", e));
            room_for_task.broadcast_json(&msg, None);
            room_for_task.broadcast_json(&json!({ "t": "agent-done" }), None);
        }
    });
    (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response()
}

async fn api_terminal(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    // Optional identity (see api_run): the session cookie attributes the
    // terminal entry; guests fall back to their declared name.
    let user = user_from_headers(&app, &headers);
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let cmd = s(&b, "cmd");
    let actor = actor_name(user.as_ref(), &s(&b, "name"));
    let first = cmd.trim().split_whitespace().next().unwrap_or("");
    let _permit = if matches!(first, "run" | "python" | "node") {
        match app.run_sem.clone().acquire_owned().await {
            Ok(p) => Some(p),
            Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "runner busy"),
        }
    } else {
        None
    };
    let mut result = terminal::run_terminal_command(&room, &cmd).await;
    drop(_permit);
    if !cmd.trim().is_empty() {
        let output = result.get("output").and_then(|o| o.as_str()).unwrap_or("");
        let clear = result.get("clear").and_then(|c| c.as_bool()).unwrap_or(false);
        let entry = room.record_terminal(&actor, cmd.trim(), output, clear);
        if let Some(o) = result.as_object_mut() {
            o.insert("entry".into(), entry);
        }
    }
    Json(result).into_response()
}

async fn api_check(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let path = s(&b, "path");
    if !room.file_paths().contains(&path) {
        return err_json(StatusCode::NOT_FOUND, "file not found");
    }
    let snapshot = room.files_snapshot();
    let fresh = b.get("fresh").and_then(|v| v.as_bool()).unwrap_or(false);
    let _permit = match app.run_sem.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "runner busy"),
    };
    let result = check_syntax(&path, &snapshot, fresh).await;
    drop(_permit);
    Json(result).into_response()
}

async fn api_check_all(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let files: Vec<String> = room
        .file_paths()
        .into_iter()
        .filter(|p| {
            p.rsplit_once('.')
                .map(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "js" | "mjs" | "cjs" | "py" | "rs"
                    )
                })
                .unwrap_or(false)
        })
        .take(30)
        .collect();
    let snapshot = room.files_snapshot();
    let fresh = b.get("fresh").and_then(|v| v.as_bool()).unwrap_or(false);
    let _permit = match app.run_sem.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "runner busy"),
    };
    let mut problems = Vec::new();
    let mut cached_count = 0u32;
    for p in &files {
        let r = check_syntax(p, &snapshot, fresh).await;
        if r.get("cached").and_then(|x| x.as_bool()).unwrap_or(false) {
            cached_count += 1;
        }
        if let Some(list) = r.get("problems").and_then(|x| x.as_array()) {
            problems.extend(list.iter().cloned());
        }
    }
    drop(_permit);
    Json(json!({ "problems": problems, "checked": files.len(), "cachedCount": cached_count })).into_response()
}

async fn api_checkpoint(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let raw_label = s(&b, "label");
    let label = if raw_label.is_empty() {
        "checkpoint".to_string()
    } else {
        truncate_chars(&raw_label, 60)
    };
    let e = room.save_checkpoint(&label);
    Json(json!({
        "ok": true,
        "id": e.get("id").cloned().unwrap_or(Value::Null),
        "checkpoints": room.checkpoints(),
    }))
    .into_response()
}

async fn api_checkpoints(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    Json(json!({ "checkpoints": room.checkpoints() })).into_response()
}

async fn api_replay(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let (body, hit) = room.replay_response();
    let cache_hdr = if hit { "hit" } else { "miss" };
    (
        [
            (header::CONTENT_TYPE, "application/json"),
            (HeaderName::from_static("x-replay-cache"), cache_hdr),
        ],
        body,
    )
        .into_response()
}

async fn api_replay_state(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let index = q
        .get("index")
        .and_then(|i| i.parse::<u64>().ok())
        .unwrap_or(0);
    let room_for_task = room.clone();
    let (files, hit) = match tokio::task::spawn_blocking(move || room_for_task.state_at_index(index))
        .await
    {
        Ok(f) => f,
        Err(_) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, "replay worker failed"),
    };
    let cache_hdr = if hit { "hit" } else { "miss" };
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/json")),
            (HeaderName::from_static("x-replay-state-cache"), HeaderValue::from_static(cache_hdr)),
        ],
        Json(json!({ "files": files })),
    )
        .into_response()
}

fn preview_headers() -> [(HeaderName, HeaderValue); 5] {
    [
        (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
        (
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox allow-scripts"),
        ),
        (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
        (header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")),
        (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
    ]
}

async fn api_preview(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let path = {
        let p = q.get("path").cloned().unwrap_or_default();
        if p.is_empty() {
            "index.html".to_string()
        } else {
            p
        }
    };
    let lower = path.to_ascii_lowercase();
    let (status, body) = if !(lower.ends_with(".html") || lower.ends_with(".htm")) {
        (
            StatusCode::BAD_REQUEST,
            "<h1>only html files can be previewed</h1>".to_string(),
        )
    } else if !room.file_paths().contains(&path) {
        (StatusCode::NOT_FOUND, "<h1>no preview</h1>".to_string())
    } else {
        (StatusCode::OK, room.file_text(&path))
    };
    let mut res = (status, body).into_response();
    for (name, value) in preview_headers() {
        res.headers_mut().insert(name, value);
    }
    res
}

// ---------- auth ----------

async fn auth_me(State(app): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = user_from_headers(&app, &headers);
    Json(json!({ "user": user })).into_response()
}

async fn auth_register(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let username = s(&b, "username");
    let password = s(&b, "password");
    let app_for_task = app.clone();
    // Bound concurrent scrypt work (each hash is memory-hard).
    let permit = match app.scrypt_sem.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "auth worker busy"),
    };
    let res = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        app_for_task.auth.register(&username, &password)
    })
    .await;
    match res {
        Ok(Ok(user)) => {
            let name = user["username"].as_str().unwrap_or("").to_string();
            with_cookie(json!({ "ok": true, "user": user }), app.auth.session_cookie(&name))
        }
        Ok(Err(error)) => Json(json!({ "ok": false, "error": error })).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "auth worker failed"),
    }
}

async fn auth_login(
    State(app): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let username = s(&b, "username");
    let password = s(&b, "password");
    let ip = addr.ip();
    let app_for_task = app.clone();
    let permit = match app.scrypt_sem.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => return err_json(StatusCode::SERVICE_UNAVAILABLE, "auth worker busy"),
    };
    let res = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        app_for_task
            .auth
            .login(&username, &password, Some(ip))
    })
    .await;
    match res {
        Ok(Ok(user)) => {
            let name = user["username"].as_str().unwrap_or("").to_string();
            with_cookie(json!({ "ok": true, "user": user }), app.auth.session_cookie(&name))
        }
        Ok(Err(error)) => Json(json!({ "ok": false, "error": error })).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "auth worker failed"),
    }
}

async fn auth_logout(State(app): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let cookie = cookie_from_headers(&headers, crate::auth::SESSION_COOKIE);
    app.auth.revoke_cookie(cookie.as_deref());
    with_cookie(json!({ "ok": true }), app.auth.clear_cookie())
}

// ---------- AI hub ----------

async fn ai_providers_get(State(app): State<Arc<AppState>>) -> Response {
    let mut config = app.ai.public_config();
    let known: Vec<&str> = crate::ai::PROVIDERS.iter().map(|p| p.id).collect();
    if let Some(o) = config.as_object_mut() {
        o.insert("known".into(), json!(known));
    }
    Json(config).into_response()
}

async fn ai_providers_post(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    if let Some(active) = b.get("active") {
        if active.is_object() {
            let provider = active.get("provider").and_then(|p| p.as_str()).unwrap_or("");
            let model = active.get("model").and_then(|m| m.as_str()).unwrap_or("");
            if !provider.is_empty() {
                if let Err(e) = app.ai.set_active(provider, model) {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "ok": false, "error": e })),
                    )
                        .into_response();
                }
            }
        }
    }
    if let (Some(provider), Some(patch)) = (b.get("provider").and_then(|p| p.as_str()), b.get("patch")) {
        if let Err(e) = app.ai.set_provider(provider, patch) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": e })),
            )
                .into_response();
        }
    }
    let mut config = app.ai.public_config();
    if let Some(o) = config.as_object_mut() {
        o.insert("ok".into(), json!(true));
    }
    Json(config).into_response()
}

async fn ai_test(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let provider = s(&b, "provider");
    match app.ai.test_provider(&provider).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => Json(json!({ "ok": false, "error": e })).into_response(),
    }
}

async fn ai_chat(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let messages = b.get("messages").cloned().unwrap_or(json!([]));
    match app
        .ai
        .chat_completion(
            &s(&b, "provider"),
            &s(&b, "model"),
            &messages,
            None,
            None,
            120_000,
        )
        .await
    {
        Ok(text) => Json(json!({ "ok": true, "text": text })).into_response(),
        Err(e) => Json(json!({ "ok": false, "error": e })).into_response(),
    }
}

// ---------- agents ----------

async fn ai_agents_get(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    Json(json!({ "agents": agents::agent_roster(&room), "bridge": room.bridge_connected() }))
        .into_response()
}

async fn ai_agents_post(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let task = s(&b, "task").trim().to_string();
    if task.is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "task required");
    }
    match agents::spawn_agent(
        &room,
        app.ai_ref(),
        SpawnOpts {
            task: truncate_chars(&task, 4000),
            provider: non_empty(s(&b, "provider")),
            model: non_empty(s(&b, "model")),
            name: non_empty(s(&b, "name")),
            color: non_empty(s(&b, "color")),
            mode: if s(&b, "mode") == "ask" { "ask" } else { "agent" }.to_string(),
            speed: non_empty(s(&b, "speed")),
        },
    ) {
        Ok(agent) => Json(json!({ "ok": true, "agent": agent })).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e })),
        )
            .into_response(),
    }
}

fn non_empty(v: String) -> Option<String> {
    if v.trim().is_empty() { None } else { Some(v) }
}

async fn ai_agents_stop(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    if b.get("all").and_then(|a| a.as_bool()).unwrap_or(false) {
        agents::stop_all_agents(&room);
    } else {
        agents::stop_agent(&room, &s(&b, "id"));
    }
    Json(json!({ "ok": true, "agents": agents::agent_roster(&room) })).into_response()
}

async fn ai_policy(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room_name = s(&b, "room");
    let room = room_or!(
        app,
        if room_name.is_empty() { "studio" } else { room_name.as_str() }
    );
    let auto = s(&b, "policy") == "auto";
    room.policy_auto
        .store(auto, std::sync::atomic::Ordering::SeqCst);
    Json(json!({ "ok": true, "policy": if auto { "auto" } else { "ask" } })).into_response()
}

async fn ai_approval(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let ok = b.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let resolved = room.resolve_approval(&s(&b, "id"), ok);
    Json(json!({ "ok": resolved })).into_response()
}

async fn ai_bridge(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    Json(json!({ "connected": room.bridge_connected() })).into_response()
}

// GET /api/ai/rag — BM25 retrieval over the room workspace (RAG context).
// Returns the ranked chunks plus the exact context the AI prompt would
// carry, so retrieval quality is observable — and parity-checkable against
// the Node backend — without an LLM. Guests can call it (sign-in is an
// identity, not a gate).
async fn ai_rag_get(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let query = q.get("q").cloned().unwrap_or_default();
    let active = q.get("activeFile").cloned().unwrap_or_default();
    let top_k = q
        .get("topK")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|k| *k >= 1);
    let pipeline = q
        .get("pipeline")
        .map(|v| v.as_str())
        .unwrap_or("hyper")
        .to_string();
    let rag = crate::rag::compose_context(
        &room.files_snapshot(),
        &query,
        if active.is_empty() { None } else { Some(active.as_str()) },
        top_k,
        &pipeline,
        q.get("fresh").map(|v| v == "1" || v == "true").unwrap_or(false),
    );
    let chunks: Vec<Value> = rag
        .chunks
        .iter()
        .map(|h| {
            json!({
                "path": h.path,
                "startLine": h.start_line,
                "endLine": h.end_line,
                "score": h.score,
                "chars": h.chars,
                "compressed": h.compressed,
                "text": h.text,
            })
        })
        .collect();
    Json(json!({
        "ok": true,
        "room": room.name,
        "query": query,
        "small": rag.small,
        "stats": {
            "files": rag.stats.files,
            "indexed": rag.stats.indexed,
            "retrieved": rag.stats.retrieved,
            "cached": rag.stats.cached,
            "ms": rag.stats.ms,
            "pipeline": rag.stats.pipeline,
            "coverage": rag.stats.coverage,
            "confidence": rag.stats.confidence,
            "expandedTerms": rag.stats.expanded_terms,
            "stages": rag.stats.stages.iter().map(|s| json!({
                "name": s.name,
                "ms": s.ms,
                "detail": s.detail,
            })).collect::<Vec<_>>(),
        },
        "chunks": chunks,
        "contextPreview": rag.context,
    }))
    .into_response()
}

// ---------- demo bots ----------

async fn demo_post(
    State(app): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = parse_body(&body);
    let room = room_or!(app, &s(&b, "room"));
    let on = b.get("on").map(|v| *v != json!(false)).unwrap_or(true);
    if on {
        let count = b.get("count").and_then(|c| c.as_u64());
        let bots = crate::demo::start_demo(&room, count);
        Json(json!({ "ok": true, "active": true, "bots": bots })).into_response()
    } else {
        crate::demo::stop_demo(&room);
        Json(json!({ "ok": true, "active": false, "bots": [] })).into_response()
    }
}

async fn demo_get(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = room_or!(
        app,
        q.get("room").map(|v| v.as_str()).unwrap_or("studio")
    );
    let bots: Vec<String> = room.bots.lock().unwrap().keys().cloned().collect();
    Json(json!({ "active": !bots.is_empty(), "bots": bots })).into_response()
}
