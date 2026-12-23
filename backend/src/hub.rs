// WebSocket hub: CRDT relay + awareness relay + chat + approvals + WebRTC
// signalling + bridge RPC, all over one socket per client (binary frames
// prefixed 0/1/2/3, JSON text frames for control messages) — a byte-level
// port of the Node `ws.mjs`.

use crate::room::{ConnInfo, OutMsg, PREFIX_AWARENESS, PREFIX_SYNC_VECTOR, PREFIX_Y, Room};
use crate::state::AppState;
use crate::util::truncate_chars;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

pub async fn ws_route(
    State(app): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if !app.ws_slot_available(addr.ip()) {
        return (StatusCode::TOO_MANY_REQUESTS, "too many sockets from this address").into_response();
    }
    let room = app.get_room(q.get("room").map(|s| s.as_str()).unwrap_or("studio"));
    let raw_name = q.get("name").cloned().unwrap_or_else(|| "Guest".into());
    let name = truncate_chars(raw_name.trim(), 24);
    let color = q.get("color").cloned().unwrap_or_else(|| "#4f8cff".into());
    let is_bridge = q.get("bridge").map(|v| v == "1").unwrap_or(false);
    ws.on_upgrade(move |socket| async move {
        run_socket(app.clone(), socket, room, name, color, is_bridge).await;
        app.release_ws_slot(addr.ip());
    })
}

async fn run_socket(
    app: Arc<AppState>,
    socket: WebSocket,
    room: Arc<Room>,
    name: String,
    color: String,
    is_bridge: bool,
) {
    let (tx, mut rx): (UnboundedSender<OutMsg>, UnboundedReceiver<OutMsg>) = unbounded_channel();
    let conn_id = app.next_conn_id();
    room.add_conn(ConnInfo {
        conn_id,
        name: name.clone(),
        color: color.clone(),
        client_id: None,
        tx: tx.clone(),
    });
    if is_bridge {
        room.attach_bridge(conn_id);
        let _ = tx.send(OutMsg::Txt(json!({ "t": "bridge-ack", "room": room.name }).to_string()));
    }

    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            out = rx.recv() => {
                match out {
                    Some(OutMsg::Bin(b)) => { if ws_tx.send(Message::Binary(b)).await.is_err() { break } }
                    Some(OutMsg::Txt(t)) => { if ws_tx.send(Message::Text(t)).await.is_err() { break } }
                    Some(OutMsg::Close) => { let _ = ws_tx.send(Message::Close(None)).await; break }
                    None => break,
                }
            }
            frame = ws_rx.next() => {
                match frame {
                    None => break,
                    Some(Ok(Message::Text(text))) => { if handle_text(&room, conn_id, &text, is_bridge) { break } }
                    Some(Ok(Message::Binary(bytes))) => handle_binary(&room, conn_id, &bytes),
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => {}
                    Some(Err(_e)) => break,
                }
            }
            _ = ping.tick() => {
                if ws_tx.send(Message::Ping(vec![9])).await.is_err() { break }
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

fn handle_binary(room: &Arc<Room>, conn_id: u64, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let payload = &bytes[1..];
    match bytes[0] {
        PREFIX_Y => {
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
fn handle_text(room: &Arc<Room>, conn_id: u64, text: &str, is_bridge: bool) -> bool {
    let msg: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let t = msg.get("t").and_then(|v| v.as_str()).unwrap_or("");

    if is_bridge && t == "bridge-result" {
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
        return false;
    }

    match t {
        "register" => {
            if let Some(cid) = msg.get("clientId").and_then(|v| v.as_u64()) {
                room.set_conn_client(conn_id, Some(cid));
                room.register_client(cid);
                room.send_presence();
            }
        }
        "chat" => {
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
                    room.send_to_client(
                        from,
                        &json!({ "t": "voice", "kind": "members", "members": room.voice_members() }),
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
