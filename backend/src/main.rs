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
//   rag.rs      BM25 retrieval-augmented context for the AI paths

mod agents;
mod ai;
mod api;
mod auth;
mod aw;
mod demo;
mod hub;
mod room;
mod rag;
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

    let app = state::AppState::new(data_dir, root.clone());

    // Group-commit flusher: every room stages its log lines in memory and
    // this thread coalesces each window's events into one append write
    // (instead of a write syscall per CRDT update). Checkpoints, workspace
    // materialisation and room eviction force-flush on their own.
    {
        let state = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(
                room::LOG_FLUSH_WINDOW_MS,
            ));
            let rooms = state.rooms.read().unwrap();
            for r in rooms.values() {
                r.flush_log();
            }
        });
    }

    if !out_dir.join("index.html").exists() {
        tracing::warn!(
            "static frontend ({}) is missing — run `npm run build` to produce it",
            out_dir.display()
        );
    }

    // Static-asset fast path (three big wins for repeat visits):
    // 1. gzip/brotli compression — the Next.js static export ships hundreds of
    //    KB of JS/CSS; with Accept-Encoding the transfer drops ~70–80%.
    //    Scoped to the static service only, so WebSocket upgrades and the
    //    /api JSON routes are untouched.
    // 2. Precompressed variants (`export-build.mjs` writes file.br/file.gz
    //    next to every compressible asset at build time): with an
    //    Accept-Encoding match, ServeDir streams the stored .br/.gz bytes
    //    directly instead of re-compressing per request (the nginx
    //    gzip_static design). Compression CPU per static request drops from
    //    ~7-8 ms (330 KB chunk, brotli q5) to ~0, and build-time brotli q9
    //    is also smaller on the wire than the on-the-fly default.
    //    CompressionLayer still covers anything without a variant and skips
    //    responses that already carry Content-Encoding.
    // 3. `/_next/static/**` filenames are content-hashed by Next.js, so they
    //    are immutable forever — `max-age=31536000, immutable` lets returning
    //    clients skip revalidation entirely (also set by Node/next dev).
    let serve_dir = tower_http::services::ServeDir::new(&out_dir)
        .append_index_html_on_directories(true)
        .precompressed_br()
        .precompressed_gzip();
    let static_stack = tower::ServiceBuilder::new()
        .layer(tower_http::compression::CompressionLayer::new())
        .service(serve_dir);

    let router = axum::Router::new()
        .merge(api::router())
        .route("/ws", axum::routing::get(hub::ws_route))
        .fallback_service(static_stack)
        .layer(axum::extract::DefaultBodyLimit::max(1_000_000))
        .layer(axum::middleware::from_fn(origin_guard_mw))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            rate_limit_mw,
        ))
        .layer(axum::middleware::from_fn(security_headers_mw))
        .layer(axum::middleware::from_fn(static_cache_mw))
        .layer(axum::middleware::from_fn(static_vary_mw))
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

    // graceful shutdown: keep every staged log line before the process ends,
    // and leave a doc snapshot per room so the next cold load restores from
    // it instead of replaying the whole history
    for room in app.rooms.read().unwrap().values() {
        room.flush_log();
        room.write_snapshot();
    }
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

/// Immutable caching for the hashed static export under `/_next/static/` —
/// those names embed a build hash, so a returning client can use its cached
/// copy for a year instead of revalidating on every visit. Only GET/HEAD
/// responses for that prefix get the header.
async fn static_cache_mw(req: Request, next: Next) -> Response {
    let is_static_asset = req.method() == Method::GET
        && req.uri().path().starts_with("/_next/static/");
    let mut res = next.run(req).await;
    if is_static_asset && res.status().is_success() {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    res
}

/// Content negotiation: every static response can depend on the request's
/// Accept-Encoding (CompressionLayer + precompressed .br/.gz variants), so
/// caches between us and the client must key on that header. tower-http
/// appends `Vary: Accept-Encoding` when IT compresses a response but not
/// when ServeDir streams a precompressed variant, so set it here for
/// non-API responses when absent.
async fn static_vary_mw(req: Request, next: Next) -> Response {
    let is_static = matches!(req.method(), &Method::GET | &Method::HEAD)
        && !req.uri().path().starts_with("/api/")
        && req.uri().path() != "/ws";
    let mut res = next.run(req).await;
    if is_static && res.status().is_success() {
        res.headers_mut()
            .entry(header::VARY)
            .or_insert(HeaderValue::from_static("Accept-Encoding"));
    }
    res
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
