// WebSocket hub: CRDT relay + awareness relay + chat + approvals + WebRTC
// signalling + bridge RPC, all over one socket per client (binary frames
// prefixed 0/1/2/3, JSON text frames for control messages) — a byte-level
// port of the Node `ws.mjs`.
//
// Access control:
// - Reads/presence (awareness, sync vectors, register) are open to guests.
// - Yjs updates, chat, voice and other state-changing frames require a
//   valid signed session cookie; unauthenticated sockets are read-only.
// - Bridge sockets must present BRIDGE_TOKEN (Authorization: Bearer or
//   `?token=`) unless CS_ALLOW_OPEN_BRIDGE=1 is set explicitly, and are
//   restricted to bridge-result replies only.
// - Origin/Host consistency is enforced on the upgrade request.

use crate::api::origin_allowed;
use crate::auth::cookie_from_headers;
use crate::room::{ConnInfo, OutMsg, PREFIX_AWARENESS, PREFIX_SYNC_VECTOR, PREFIX_Y, Room};
use crate::state::AppState;
use crate::util::truncate_chars;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::sync::Notify;

fn bridge_token(headers: &HeaderMap, q: &HashMap<String, String>) -> String {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        let trimmed = auth.trim();
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            return trimmed[7..].trim().to_string();
        }
    }
    q.get("token").cloned().unwrap_or_default()
}

pub async fn ws_route(
    State(app): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if !origin_allowed(&headers) {
        return (StatusCode::FORBIDDEN, "forbidden origin").into_response();
    }
    let is_bridge = q.get("bridge").map(|v| v == "1").unwrap_or(false);
    if is_bridge {
        let allow_open = std::env::var("CS_ALLOW_OPEN_BRIDGE")
            .map(|v| v == "1")
            .unwrap_or(false);
        match std::env::var("BRIDGE_TOKEN").ok().filter(|s| !s.is_empty()) {
            Some(expected) => {
                let got = bridge_token(&headers, &q);
                if !crate::util::constant_time_eq(got.as_bytes(), expected.as_bytes()) {
                    return (StatusCode::FORBIDDEN, "invalid bridge token").into_response();
                }
            }
            None if !allow_open => {
                return (
                    StatusCode::FORBIDDEN,
                    "bridge disabled (set BRIDGE_TOKEN or CS_ALLOW_OPEN_BRIDGE=1)",
                )
                    .into_response();
            }
            None => {}
        }
    }
    let slot_guard = match app.acquire_ws_slot(addr.ip()) {
        Some(g) => g,
        None => {
            return (StatusCode::TOO_MANY_REQUESTS, "too many sockets from this address").into_response();
        }
    };
    let room = match app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio")) {
        Ok(r) => r,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    let cookie = cookie_from_headers(&headers, crate::auth::SESSION_COOKIE);
    let authenticated = app.auth.user_for_cookie(cookie.as_deref()).is_some();
    let raw_name = q.get("name").cloned().unwrap_or_else(|| "Guest".into());
    let trimmed_name = raw_name.trim();
    let name = if trimmed_name.is_empty() {
        "Guest".to_string()
    } else {
        truncate_chars(trimmed_name, 24)
    };
    let raw_color = q.get("color").map(|s| s.trim()).unwrap_or("");
    let color = if crate::util::is_valid_hex_color(raw_color) {
        raw_color.to_string()
    } else {
        "#4f8cff".to_string()
    };
    ws.max_message_size(1_000_000)
        .max_frame_size(1_000_000)
        .on_upgrade(move |socket| async move {
            let _guard = slot_guard;
            let can_write = authenticated || is_bridge;
            run_socket(app.clone(), socket, room, name, color, is_bridge, can_write).await;
        })
}

async fn send_ws(
    ws_tx: &mut futures::stream::SplitSink<WebSocket, Message>,
    msg: Message,
) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(10), ws_tx.send(msg)).await,
        Ok(Ok(()))
    )
}

#[allow(clippy::too_many_arguments)]
async fn run_socket(
    app: Arc<AppState>,
    socket: WebSocket,
    room: Arc<Room>,
    name: String,
    color: String,
    is_bridge: bool,
    can_write: bool,
) {
    // outbound queue per socket. 1024 (was 256): a fast writer bursting
    // hundreds of small CRDT updates while a client momentarily stalls
    // (GC, slow rendering, constrained network) no longer disconnects the
    // slow consumer — the Node backend buffers through TCP backpressure
    // instead, so this keeps the two backends behaviorally closer. Still
    // bounded, so a deliberately stalling peer cannot grow memory without
    // limit (ping-timeout + disconnect guard that).
    let (tx, mut rx) = mpsc::channel::<OutMsg>(1024);
    let disconnect = Arc::new(Notify::new());
    let conn_id = app.next_conn_id();
    room.add_conn(ConnInfo {
        conn_id,
        name: name.clone(),
        color: color.clone(),
        client_id: None,
        tx: tx.clone(),
        disconnect: disconnect.clone(),
    });
    if is_bridge {
        room.attach_bridge(conn_id);
        let _ = tx.try_send(OutMsg::Txt(json!({ "t": "bridge-ack", "room": room.name }).to_string()));
    }

    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_pong = Instant::now();

    loop {
        tokio::select! {
            _ = disconnect.notified() => {
                let _ = send_ws(&mut ws_tx, Message::Close(None)).await;
                break;
            }
            out = rx.recv() => {
                match out {
                    Some(OutMsg::Bin(b)) => { if !send_ws(&mut ws_tx, Message::Binary(b)).await { break } }
                    Some(OutMsg::Txt(t)) => { if !send_ws(&mut ws_tx, Message::Text(t)).await { break } }
                    Some(OutMsg::Close) => { let _ = send_ws(&mut ws_tx, Message::Close(None)).await; break }
                    None => break,
                }
            }
            frame = ws_rx.next() => {
                match frame {
                    None => break,
                    Some(Ok(Message::Text(text))) => {
                        if handle_text(&room, conn_id, &text, is_bridge, can_write) { break }
                    }
                    Some(Ok(Message::Binary(bytes))) => handle_binary(&room, conn_id, &bytes, is_bridge, can_write),
                    Some(Ok(Message::Pong(_))) => { last_pong = Instant::now(); }
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => {}
                    Some(Err(_e)) => break,
                }
            }
            _ = ping.tick() => {
                if last_pong.elapsed() > Duration::from_secs(65) {
                    let _ = send_ws(&mut ws_tx, Message::Close(None)).await;
                    break;
                }
                if !send_ws(&mut ws_tx, Message::Ping(vec![9])).await { break }
            }
        }
    }

    // ---- cleanup (mirror Node's close handler) ----
    let client_id = room.conn_client_id(conn_id);
    if is_bridge {
        room.detach_bridge(conn_id);
    }
    if let Some(cid) = client_id {
        room.voice_leave(cid);
    }
    room.remove_conn(conn_id, client_id);
    tracing::info!(room = %room.name, conn = conn_id, "socket closed");
}

fn handle_binary(room: &Arc<Room>, conn_id: u64, bytes: &[u8], is_bridge: bool, can_write: bool) {
    if bytes.is_empty() || is_bridge {
        return;
    }
    let payload = &bytes[1..];
    match bytes[0] {
        PREFIX_Y => {
            // Yjs updates mutate the shared document: never allow guests.
            if !can_write {
                return;
            }
            let name = room
                .conn_meta(conn_id)
                .map(|(n, _)| n)
                .unwrap_or_else(|| "user".into());
            room.apply_client_update(conn_id, &name, payload);
        }
        PREFIX_AWARENESS => {
            room.client_awareness(conn_id, payload);
        }
        PREFIX_SYNC_VECTOR => {
            room.handle_sync_vector(conn_id, payload);
        }
        _ => {}
    }
}

/// Returns true when the socket should be closed by the caller.
fn handle_text(room: &Arc<Room>, conn_id: u64, text: &str, is_bridge: bool, can_write: bool) -> bool {
    let msg: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let t = msg.get("t").and_then(|v| v.as_str()).unwrap_or("");

    if is_bridge {
        if t == "bridge-result" {
            if !room.is_active_bridge(conn_id) {
                return false;
            }
            let id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(reply) = room.take_bridge_pending(id) {
                // Node parity: ok defaults to true unless explicitly false
                let ok = !matches!(msg.get("ok"), Some(Value::Bool(false)));
                let _ = reply.send(json!({
                    "ok": ok,
                    "output": msg.get("output").and_then(|o| o.as_str()).unwrap_or(""),
                    "error": msg.get("error").cloned().unwrap_or(Value::Null),
                }));
            }
        }
        // Bridge sockets are RPC-only; never let them drive chat/voice/CRDT.
        return false;
    }

    match t {
        "register" => {
            if let Some(cid) = msg.get("clientId").and_then(|v| v.as_u64()) {
                if room.try_register_conn_client(conn_id, cid) {
                    room.send_presence();
                }
            }
        }
        "chat" => {
            if !can_write {
                return false;
            }
            let text = truncate_chars(
                msg.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                4000,
            );
            if !text.trim().is_empty() {
                let author = room
                    .conn_meta(conn_id)
                    .map(|(n, _)| n)
                    .unwrap_or_else(|| "Guest".into());
                let broadcast = room.chat_from(&author, &text);
                room.broadcast_json(&broadcast, None);
            }
        }
        "voice" => {
            if !can_write {
                return false;
            }
            let from = match room.conn_client_id(conn_id) {
                Some(f) => f,
                None => return false,
            };
            let kind = msg.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let (name, color) = room
                .conn_meta(conn_id)
                .unwrap_or_else(|| ("Guest".into(), "#4f8cff".into()));
            match kind {
                "join" => {
                    let members: Vec<Value> = room
                        .voice_members()
                        .into_iter()
                        .filter(|m| m.get("clientId").and_then(|v| v.as_u64()) != Some(from))
                        .collect();
                    room.send_to_conn(
                        conn_id,
                        OutMsg::Txt(
                            json!({ "t": "voice", "kind": "members", "members": members })
                                .to_string(),
                        ),
                    );
                    room.voice_join(from, &name, &color);
                    room.broadcast_json(
                        &json!({ "t": "voice", "kind": "join", "clientId": from, "name": name, "color": color }),
                        Some(conn_id),
                    );
                }
                "leave" => {
                    room.voice_leave(from);
                }
                "offer" | "answer" | "ice" => {
                    if let Some(to) = msg.get("to").and_then(|v| v.as_u64()) {
                        room.send_to_client(
                            to,
                            &json!({
                                "t": "voice", "kind": kind, "from": from,
                                "payload": msg.get("payload").cloned().unwrap_or(Value::Null),
                            }),
                        );
                    }
                }
                _ => {}
            }
        }
        "leave" => return true,
        _ => {}
    }
    false
}
