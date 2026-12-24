// CloudStudio IDE — Rust backend (axum + yrs).
//
// A drop-in replacement for the Node server: same wire protocol (binary
// CRDT frames + JSON control messages, same HTTP API), same room
// persistence (data/rooms/*.jsonl), plus hardening: per-IP rate limiting,
// 1 MB request cap, sandboxed subprocess runner with process-group kill,
// HMAC-signed restart-surviving sessions and graceful shutdown.
//
// Layout:
//   api.rs      HTTP routes          hub.rs     WebSocket session
//   room.rs     CRDT room state      agents.rs  multi-agent engine + tools
//   ai.rs       provider hub         runner.rs  sandboxed code execution
//   terminal.rs virtual shell         demo.rs    simulated peers
//   auth.rs     accounts + sessions   aw.rs      awareness glue
//   state.rs    global state          util.rs    helpers

mod agents;
mod ai;
mod api;
mod auth;
mod aw;
mod demo;
mod hub;
mod room;
mod runner;
mod state;
mod terminal;
mod util;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let root = std::env::var("CS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::current_dir().expect("cannot determine working directory")
        });
    let data_dir = std::env::var("CS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("data"));
    let out_dir = std::env::var("CS_OUT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("out"));
    let bind_host = std::env::var("CS_BIND")
        .ok()
        .filter(|h| !h.trim().is_empty())
        // Loopback only by default; set CS_BIND=0.0.0.0 explicitly for LAN access.
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);

    let app = state::AppState::new(data_dir, out_dir.clone(), root.clone());
    if !out_dir.join("index.html").exists() {
        tracing::warn!(
            "static frontend ({}) is missing — run `npm run build` to produce it",
            out_dir.display()
        );
    }

    let serve_dir = tower_http::services::ServeDir::new(&out_dir)
        .append_index_html_on_directories(true);

    let router = axum::Router::new()
        .merge(api::router())
        .route("/ws", axum::routing::get(hub::ws_route))
        .fallback_service(serve_dir)
        .layer(axum::extract::DefaultBodyLimit::max(1_000_000))
        .layer(axum::middleware::from_fn(origin_guard_mw))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            rate_limit_mw,
        ))
        .layer(axum::middleware::from_fn(security_headers_mw))
        .with_state(app.clone());

    let listener = tokio::net::TcpListener::bind((bind_host.as_str(), port))
        .await
        .unwrap_or_else(|e| panic!("cannot bind {}:{}: {}", bind_host, port, e));
    tracing::info!(
        "CloudStudio Rust backend v{} listening on {}:{} (frontend: {})",
        env!("CARGO_PKG_VERSION"),
        bind_host,
        port,
        if out_dir.join("index.html").exists() { "static export" } else { "MISSING" }
    );

    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .expect("server error");
}

/// Reject cross-site state-changing requests (CSRF / DNS-rebinding guard).
async fn origin_guard_mw(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    if matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return next.run(req).await;
    }
    if !api::origin_allowed(req.headers()) {
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({ "ok": false, "error": "forbidden origin" })),
        )
            .into_response();
    }
    next.run(req).await
}

/// Baseline hardening headers on every response (API + static frontend).
async fn security_headers_mw(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers
        .entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert(HeaderValue::from_static("nosniff"));
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert(HeaderValue::from_static("no-referrer"));
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert(HeaderValue::from_static("DENY"));
    if !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("frame-ancestors 'none'"),
        );
    }
    res
}

/// Per-IP rate limit on every request (API + websocket upgrades).
async fn rate_limit_mw(
    State(app): State<Arc<state::AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    if !app.check_rate(addr.ip()) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            axum::Json(serde_json::json!({ "error": "rate limited" })),
        )
            .into_response();
    }
    next.run(req).await
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received — closing");
}
