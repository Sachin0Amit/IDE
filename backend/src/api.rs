// HTTP API: wire-compatible port of the Node `api.mjs` — same routes,
// same request/response shapes, same status codes.

use crate::agents::{self, SpawnOpts};
use crate::auth::cookie_from_headers;
use crate::runner::{check_syntax, language_for, run_code};
use crate::state::AppState;
use crate::terminal;
use crate::util::truncate_chars;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

pub fn router() -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route("/api/health", get(health))
        .route("/api/room", get(api_room))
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

// ---------- core ----------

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
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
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

async fn api_run(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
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
    let result = run_code(language, &path, &snapshot).await;
    let actor = {
        let name = s(&b, "name");
        if name.is_empty() { "user".into() } else { name }
    };
    let exec = room.broadcast_exec(&actor, &path, &result);
    room.broadcast_json(&exec, None);
    Json(result).into_response()
}

async fn api_agent(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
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
            let msg = room_for_task.agent_chat(
                "AI Agent",
                &format!("Agent error: {}", e),
            );
            room_for_task.broadcast_json(&msg, None);
            room_for_task.broadcast_json(&json!({ "t": "agent-done" }), None);
        }
    });
    (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response()
}

async fn api_terminal(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let cmd = s(&b, "cmd");
    let actor = {
        let n = s(&b, "name");
        if n.trim().is_empty() { "user".to_string() } else { truncate_chars(n.trim(), 24) }
    };
    let mut result = terminal::run_terminal_command(&room, &cmd).await;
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

async fn api_check(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let path = s(&b, "path");
    if !room.file_paths().contains(&path) {
        return err_json(StatusCode::NOT_FOUND, "file not found");
    }
    let snapshot = room.files_snapshot();
    let result = check_syntax(&path, &snapshot).await;
    Json(result).into_response()
}

async fn api_check_all(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let files: Vec<String> = room
        .file_paths()
        .into_iter()
        .filter(|p| {
            p.rsplit('.').next().map(|ext| {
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
    let mut problems = Vec::new();
    for p in &files {
        let r = check_syntax(p, &snapshot).await;
        if let Some(list) = r.get("problems").and_then(|x| x.as_array()) {
            problems.extend(list.iter().cloned());
        }
    }
    Json(json!({ "problems": problems, "checked": files.len() })).into_response()
}

async fn api_checkpoint(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let label = {
        let l = s(&b, "label");
        if l.is_empty() { "checkpoint".into() } else { truncate_chars(&l, 60) }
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
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    Json(json!({ "checkpoints": room.checkpoints() })).into_response()
}

async fn api_replay(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    Json(json!({ "events": room.replay_events(), "count": room.log_len() })).into_response()
}

async fn api_replay_state(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    let index = q
        .get("index")
        .and_then(|i| i.parse::<u64>().ok())
        .unwrap_or(0);
    Json(json!({ "files": room.state_at_index(index) })).into_response()
}

async fn api_preview(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    let path = {
        let p = q.get("path").cloned().unwrap_or_default();
        if p.is_empty() { "index.html".into() } else { p }
    };
    let html = if room.file_paths().contains(&path) {
        room.file_text(&path)
    } else {
        "<h1>no preview</h1>".to_string()
    };
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        html,
    )
        .into_response()
}

// ---------- auth ----------

async fn auth_me(State(app): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    let cookie = cookie_from_headers(&headers, crate::auth::SESSION_COOKIE);
    let user = app.auth.user_for_cookie(cookie.as_deref());
    Json(json!({ "user": user })).into_response()
}

async fn auth_register(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let username = s(&b, "username");
    let password = s(&b, "password");
    let app_for_task = app.clone();
    let res = tokio::task::spawn_blocking(move || app_for_task.auth.register(&username, &password)).await;
    match res {
        Ok(Ok(user)) => {
            let name = user["username"].as_str().unwrap_or("").to_string();
            with_cookie(json!({ "ok": true, "user": user }), app.auth.session_cookie(&name))
        }
        Ok(Err(error)) => Json(json!({ "ok": false, "error": error })).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "auth worker failed"),
    }
}

async fn auth_login(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let username = s(&b, "username");
    let password = s(&b, "password");
    let app_for_task = app.clone();
    let res = tokio::task::spawn_blocking(move || app_for_task.auth.login(&username, &password)).await;
    match res {
        Ok(Ok(user)) => {
            let name = user["username"].as_str().unwrap_or("").to_string();
            with_cookie(json!({ "ok": true, "user": user }), app.auth.session_cookie(&name))
        }
        Ok(Err(error)) => Json(json!({ "ok": false, "error": error })).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "auth worker failed"),
    }
}

async fn auth_logout(State(app): State<Arc<AppState>>) -> Response {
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

async fn ai_providers_post(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    if let Some(active) = b.get("active") {
        let provider = active.get("provider").and_then(|p| p.as_str()).unwrap_or("");
        let model = active.get("model").and_then(|m| m.as_str()).unwrap_or("");
        if !provider.is_empty() {
            app.ai.set_active(provider, model);
        }
    }
    if let (Some(provider), Some(patch)) = (b.get("provider").and_then(|p| p.as_str()), b.get("patch")) {
        app.ai.set_provider(provider, patch);
    }
    let mut config = app.ai.public_config();
    if let Some(o) = config.as_object_mut() {
        o.insert("ok".into(), json!(true));
    }
    Json(config).into_response()
}

async fn ai_test(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let provider = s(&b, "provider");
    match app.ai.test_provider(&provider).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => Json(json!({ "ok": false, "error": e })).into_response(),
    }
}

async fn ai_chat(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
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
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    Json(json!({ "agents": agents::agent_roster(&room), "bridge": room.bridge_connected() }))
        .into_response()
}

async fn ai_agents_post(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let task = s(&b, "task").trim().to_string();
    if task.is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "task required");
    }
    let agent = agents::spawn_agent(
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
    );
    Json(json!({ "ok": true, "agent": agent })).into_response()
}

fn non_empty(v: String) -> Option<String> {
    if v.trim().is_empty() { None } else { Some(v) }
}

async fn ai_agents_stop(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    if b.get("all").and_then(|a| a.as_bool()).unwrap_or(false) {
        agents::stop_all_agents(&room);
    } else {
        agents::stop_agent(&room, &s(&b, "id"));
    }
    Json(json!({ "ok": true, "agents": agents::agent_roster(&room) })).into_response()
}

async fn ai_policy(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room_name = s(&b, "room");
    let room = app.get_room(if room_name.is_empty() { "studio" } else { &room_name });
    let auto = s(&b, "policy") == "auto";
    room.policy_auto
        .store(auto, std::sync::atomic::Ordering::SeqCst);
    Json(json!({ "ok": true, "policy": if auto { "auto" } else { "ask" } })).into_response()
}

async fn ai_approval(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
    let ok = b.get("ok").map(|v| *v != json!(false)).unwrap_or(true);
    let resolved = room.resolve_approval(&s(&b, "id"), ok);
    Json(json!({ "ok": resolved })).into_response()
}

async fn ai_bridge(
    State(app): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    Json(json!({ "connected": room.bridge_connected() })).into_response()
}

// ---------- demo bots ----------

async fn demo_post(State(app): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let room = app.get_room(&s(&b, "room"));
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
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    let bots: Vec<String> = room.bots.lock().unwrap().keys().cloned().collect();
    Json(json!({ "active": !bots.is_empty(), "bots": bots })).into_response()
}
