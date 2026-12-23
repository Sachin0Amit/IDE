// Room state: authoritative Y.Doc per room, event log (JSONL, same format
// as the Node server so existing rooms keep their history), checkpoints,
// approvals, annotations, the local-bridge RPC channel, WebRTC voice
// roster and the server-side awareness mirror used for presence and
// agent/bot cursor injection.

use crate::agents::AgentShared;
use crate::aw::{
    aw_apply_frame, aw_encode, aw_remove_broadcast, aw_set_field, aw_snapshot, cursor_json,
    live_states, presence_from_state,
};
use crate::demo::BotHandle;
use crate::util::*;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::oneshot;
use yrs::sync::awareness::Awareness;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, Map as _, ReadTxn, StateVector, Text, Transact, Update, WriteTxn};
use yrs::updates::encoder::Encode;

pub const PREFIX_Y: u8 = 0;
pub const PREFIX_AWARENESS: u8 = 1;
pub const PREFIX_SYNC_VECTOR: u8 = 2;
pub const PREFIX_SYNC_DIFF: u8 = 3;

/// Message sent from the room to a socket task, which forwards it to the
/// browser. `Close` asks the task to shut the socket down (bridge takeover).
pub enum OutMsg {
    Bin(Vec<u8>),
    Txt(String),
    Close,
}

#[derive(Clone)]
pub struct ConnInfo {
    pub conn_id: u64,
    pub name: String,
    pub color: String,
    pub client_id: Option<u64>,
    pub tx: UnboundedSender<OutMsg>,
}

pub struct BridgeHandle {
    pub conn_id: u64,
    pub tx: UnboundedSender<OutMsg>,
}

pub struct Approval {
    pub agent_id: String,
    pub action: Value,
    pub name: String,
    pub color: String,
    pub tx: oneshot::Sender<bool>,
}

pub struct Room {
    pub name: String,
    pub doc: Mutex<Doc>,
    pub doc_client_id: u64,
    pub aw: Awareness,
    pub aw_self: u64,
    log: Mutex<Vec<Value>>,
    next_id: AtomicU64,
    log_file: Mutex<std::fs::File>,
    conns: Mutex<HashMap<u64, ConnInfo>>,
    known: Mutex<HashSet<u64>>,
    pub bots: Mutex<HashMap<String, BotHandle>>,
    pub agents: Mutex<HashMap<String, std::sync::Arc<AgentShared>>>,
    approvals: Mutex<HashMap<String, Approval>>,
    voice: Mutex<BTreeMap<u64, (String, String)>>,
    bridge: Mutex<Option<BridgeHandle>>,
    bridge_pending: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    pub epoch: String,
    pub policy_auto: AtomicBool,
    pub last_active_file: Mutex<Option<String>>,
    ai_gen: AtomicU64,
    pub workspace: PathBuf,
}

const DEMO_FILES: &[(&str, &str)] = &[
    (
        "hello.py",
        r#"# Welcome to CloudStudio — a real-time collaborative code editor
# Open this same URL in another tab (or on your phone) and watch the cursors.
#
# Ask the AI peer to change this file from the Agent panel on the right.

def greet(name: str) -> str:
    return f"Hello, {name}! Welcome to the collaborative sandbox."


def fib(n: int) -> int:
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a


if __name__ == "__main__":
    print(greet("builder"))
    print("fib(10) =", fib(10))
"#,
    ),
    (
        "app.js",
        r#"// A tiny playground. Press "Run" in the toolbar to execute it.
const numbers = [3, 1, 4, 1, 5, 9, 2, 6];

const total = numbers.reduce((a, b) => a + b, 0);
const evens = numbers.filter((n) => n % 2 === 0);

console.log("numbers:", numbers.join(", "));
console.log("sum:", total);
console.log("evens:", evens.join(", "));
console.log("sorted:", [...numbers].sort((a, b) => a - b).join(", "));
"#,
    ),
    (
        "index.html",
        r#"<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>CloudStudio preview</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #0b0e14; color: #e6e9ef;
             display: grid; place-items: center; height: 100vh; margin: 0; }
      .card { padding: 2rem 3rem; border: 1px solid #2a3140; border-radius: 12px; }
      h1 { margin: 0 0 .5rem; font-size: 1.4rem; }
      p { margin: 0; color: #8b93a7; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>It renders.</h1>
      <p>Edit this file and press Preview.</p>
    </div>
  </body>
</html>
"#,
    ),
    (
        "README.md",
        r#"# CloudStudio workspace

- **Edit together**: every cursor you see is a live peer.
- **Run code**: the Run button executes in an isolated subprocess sandbox (10s timeout).
- **Ask the AI**: the Agent panel is an AI peer with its own cursor — it edits files live.
- **Replay**: the Replay tab scrubs through the full session history.
- **Diff**: save a checkpoint, then diff your live workspace against it.
"#,
    ),
];

impl Room {
    pub fn create(name: &str, data_dir: &PathBuf) -> std::sync::Arc<Room> {
        let rooms_dir = data_dir.join("rooms");
        let _ = std::fs::create_dir_all(&rooms_dir);
        let log_path = rooms_dir.join(format!("{}.jsonl", name));

        let doc = Doc::with_client_id(rand_doc_client_id());
        let doc_client_id = doc.client_id();
        let aw = Awareness::new(Doc::with_client_id(rand_doc_client_id()));
        let aw_self = aw.client_id();

        let log_file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .unwrap_or_else(|_| {
                panic!("cannot open room log {}", log_path.display())
            });

        let mut next_id: u64 = 0;
        let mut log: Vec<Value> = Vec::new();
        if let Ok(text) = std::fs::read_to_string(&log_path) {
            for line in text.lines() {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(mut e) = serde_json::from_str::<Value>(line) {
                    next_id += 1;
                    if let Some(o) = e.as_object_mut() {
                        o.insert("id".into(), json!(next_id));
                    }
                    if e.get("type").and_then(|t| t.as_str()) == Some("y") {
                        if let Some(u) = e.get("u").and_then(|u| u.as_str()) {
                            if let Some(bytes) = b64_decode(u) {
                                if let Ok(update) = Update::decode_v1(&bytes) {
                                    let mut txn = doc.transact_mut();
                                    let _ = txn.apply_update(update);
                                }
                            }
                        }
                    }
                    log.push(e);
                }
            }
        }

        let mut known = HashSet::new();
        known.insert(doc_client_id);

        let room = Room {
            name: name.to_string(),
            doc: Mutex::new(doc),
            doc_client_id,
            aw,
            aw_self,
            log: Mutex::new(log),
            next_id: AtomicU64::new(next_id + 1),
            log_file: Mutex::new(log_file),
            conns: Mutex::new(HashMap::new()),
            known: Mutex::new(known),
            bots: Mutex::new(HashMap::new()),
            agents: Mutex::new(HashMap::new()),
            approvals: Mutex::new(HashMap::new()),
            voice: Mutex::new(BTreeMap::new()),
            bridge: Mutex::new(None),
            bridge_pending: Mutex::new(HashMap::new()),
            epoch: rand_frag(8),
            policy_auto: AtomicBool::new(false),
            last_active_file: Mutex::new(None),
            ai_gen: AtomicU64::new(0),
            workspace: data_dir.join("workspaces").join(name),
        };

        let room = std::sync::Arc::new(room);
        room.seed_if_needed();
        tracing::info!(room = %name, files = room.file_paths().len(), "room ready");
        room
    }

    fn seed_if_needed(&self) {
        let existing = self.file_paths();
        if !existing.is_empty() {
            return;
        }
        self.mutate_local("system", |txn| {
            let map = txn.get_or_insert_map("files");
            for (path, content) in DEMO_FILES {
                map.insert(txn, *path, 1);
                txn.get_or_insert_text(format!("file:{}", path)).insert(txn, 0, content);
            }
        });
        self.append_log(json!({ "type": "system", "text": "workspace seeded" }));
    }

    // ---------- files ----------

    pub fn file_paths(&self) -> Vec<String> {
        let doc = self.doc.lock().unwrap();
        let map = doc.get_or_insert_map("files");
        let txn = doc.transact();
        let mut paths: Vec<String> = map.keys(&txn).map(|k| k.to_string()).collect();
        drop(txn);
        paths.sort();
        paths
    }

    pub fn file_text(&self, path: &str) -> String {
        let doc = self.doc.lock().unwrap();
        let text = doc.get_or_insert_text(format!("file:{}", path));
        let txn = doc.transact();
        text.get_string(&txn)
    }

    pub fn files_snapshot(&self) -> BTreeMap<String, String> {
        let doc = self.doc.lock().unwrap();
        let map = doc.get_or_insert_map("files");
        let paths: Vec<String> = {
            let txn = doc.transact();
            map.keys(&txn).map(|k| k.to_string()).collect()
        };
        let mut out = BTreeMap::new();
        for path in paths {
            let text = doc.get_or_insert_text(format!("file:{}", path));
            let txn = doc.transact();
            out.insert(path, text.get_string(&txn));
        }
        out
    }

    pub fn create_file(&self, raw: &str) -> Result<String, String> {
        let p = raw.trim().trim_start_matches('/').to_string();
        if p.is_empty() || p.contains("..") || p.len() > 120 {
            return Err("invalid file name".into());
        }
        self.mutate_local("user", |txn| {
            let map = txn.get_or_insert_map("files");
            map.insert(txn, p.clone(), 1);
            txn.get_or_insert_text(format!("file:{}", p));
        });
        Ok(p)
    }

    pub fn delete_file(&self, path: &str) {
        self.mutate_local("user", |txn| {
            let map = txn.get_or_insert_map("files");
            map.remove(txn, path);
            let text = txn.get_or_insert_text(format!("file:{}", path));
            let len = text.len(&*txn);
            if len > 0 {
                text.remove_range(txn, 0, len);
            }
        });
    }

    // ---------- doc mutations ----------

    /// Apply an update authored by this server (seed, file ops) inside one
    /// transaction, then log + broadcast it like the Node update handler did.
    pub fn mutate_local<F>(&self, actor: &str, f: F)
    where
        F: FnOnce(&mut yrs::TransactionMut),
    {
        let bytes = {
            let doc = self.doc.lock().unwrap();
            let mut txn = doc.transact_mut();
            f(&mut txn);
            txn.encode_update_v1()
        };
        self.adopt_known(&bytes);
        self.log_y(actor, &bytes);
        self.broadcast_raw(PREFIX_Y, &bytes, None);
    }

    /// CRDT update from a browser socket. Foreign-struct guard: every struct
    /// owner must be a client this room incarnation already knows.
    pub fn apply_client_update(&self, conn_id: u64, conn_name: &str, bytes: &[u8]) {
        let update = match Update::decode_v1(bytes) {
            Ok(u) => u,
            Err(_) => return,
        };
        {
            let known = self.known.lock().unwrap();
            for (client, _) in update.state_vector().iter() {
                if !known.contains(client) {
                    tracing::debug!(
                        room = %self.name,
                        client,
                        "dropping update from unknown client (stale page guard)"
                    );
                    return;
                }
            }
        }
        {
            let doc = self.doc.lock().unwrap();
            let mut txn = doc.transact_mut();
            if txn.apply_update(update).is_err() {
                return;
            }
        }
        self.adopt_known(bytes);
        self.log_y(conn_name, bytes);
        self.broadcast_raw(PREFIX_Y, bytes, Some(conn_id));
    }

    /// Apply an update authored by an in-process peer (agent or demo bot).
    /// Their client ids are adopted first so they never trip the guard.
    pub fn apply_external_update(&self, bytes: &[u8], source_name: &str, _source_color: &str) {
        let update = match Update::decode_v1(bytes) {
            Ok(u) => u,
            Err(_) => return,
        };
        {
            let doc = self.doc.lock().unwrap();
            let mut txn = doc.transact_mut();
            if txn.apply_update(update).is_err() {
                return;
            }
        }
        self.adopt_known(bytes);
        self.log_y(source_name, bytes);
        self.broadcast_raw(PREFIX_Y, bytes, None);
    }

    fn adopt_known(&self, update_bytes: &[u8]) {
        if let Ok(update) = Update::decode_v1(update_bytes) {
            let mut known = self.known.lock().unwrap();
            for (client, _) in update.state_vector().iter() {
                known.insert(*client);
            }
        }
    }

    pub fn register_client(&self, client_id: u64) {
        self.known.lock().unwrap().insert(client_id);
    }

    fn log_y(&self, actor: &str, bytes: &[u8]) {
        self.append_log(json!({
            "type": "y",
            "actor": actor,
            "u": b64_encode(bytes),
        }));
    }

    // ---------- event log ----------

    pub fn append_log(&self, mut entry: Value) -> Value {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let ts = now_ms();
        if let Some(o) = entry.as_object_mut() {
            o.insert("id".into(), json!(id));
            o.insert("ts".into(), json!(ts));
        }
        let mut log = self.log.lock().unwrap();
        log.push(entry.clone());
        drop(log);
        if let Ok(mut file) = self.log_file.lock() {
            use std::io::Write;
            let _ = writeln!(file, "{}", entry);
        }
        entry
    }

    pub fn log_len(&self) -> usize {
        self.log.lock().unwrap().len()
    }

    fn chat_event(&self, e: &Value) -> Value {
        let mut o = Map::new();
        for k in ["id", "ts", "type", "role", "author", "text"] {
            o.insert(k.into(), e.get(k).cloned().unwrap_or(Value::Null));
        }
        Value::Object(o)
    }

    fn exec_event(&self, e: &Value) -> Value {
        let mut o = Map::new();
        for k in ["id", "ts", "type", "path", "ok", "output", "durationMs"] {
            o.insert(k.into(), e.get(k).cloned().unwrap_or(Value::Null));
        }
        Value::Object(o)
    }

    pub fn chat_history(&self, limit: usize) -> Vec<Value> {
        let mut selected: Vec<Value> = self
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                matches!(
                    e.get("type").and_then(|t| t.as_str()),
                    Some("chat") | Some("agent-status") | Some("exec")
                )
            })
            .map(|e| match e.get("type").and_then(|t| t.as_str()) {
                Some("chat") => self.chat_event(e),
                Some("exec") => self.exec_event(e),
                _ => json!({
                    "id": e.get("id").cloned().unwrap_or(Value::Null),
                    "ts": e.get("ts").cloned().unwrap_or(Value::Null),
                    "type": e.get("type").cloned().unwrap_or(Value::Null),
                }),
            })
            .collect();
        if selected.len() > limit {
            selected = selected.split_off(selected.len() - limit);
        }
        selected
    }

    pub fn checkpoints(&self) -> Vec<Value> {
        let mut selected: Vec<Value> = self
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.get("type").and_then(|t| t.as_str()) == Some("checkpoint"))
            .map(|e| {
                json!({
                    "id": e.get("id").cloned().unwrap_or(Value::Null),
                    "ts": e.get("ts").cloned().unwrap_or(Value::Null),
                    "label": e.get("label").cloned().unwrap_or(Value::Null),
                    "files": e.get("files").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        if selected.len() > 30 {
            selected = selected.split_off(selected.len() - 30);
        }
        selected
    }

    pub fn save_checkpoint(&self, label: &str) -> Value {
        let snapshot: Map<String, Value> = self
            .files_snapshot()
            .into_iter()
            .map(|(k, v)| (k, json!(v)))
            .collect();
        let e = self.append_log(json!({
            "type": "checkpoint",
            "label": label,
            "files": Value::Object(snapshot),
        }));
        self.broadcast_json(&json!({ "t": "checkpoints", "checkpoints": self.checkpoints() }), None);
        e
    }

    pub fn replay_events(&self) -> Vec<Value> {
        let log = self.log.lock().unwrap();
        log.iter()
            .map(|e| {
                let ty = e.get("type").and_then(|t| t.as_str()).unwrap_or("");
                json!({
                    "id": e.get("id").cloned().unwrap_or(Value::Null),
                    "ts": e.get("ts").cloned().unwrap_or(Value::Null),
                    "type": e.get("type").cloned().unwrap_or(Value::Null),
                    "actor": e.get("actor").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                    "label": e.get("label").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                    "text": if ty == "chat" { e.get("text").cloned().unwrap_or(Value::Null) } else { Value::Null },
                    "role": e.get("role").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                    "path": e.get("path").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                    "tool": e.get("tool").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
                })
            })
            .collect()
    }

    pub fn state_at_index(&self, index: u64) -> Value {
        let doc = Doc::with_client_id(rand_doc_client_id());
        {
            let log = self.log.lock().unwrap();
            for e in log.iter() {
                if e.get("id").and_then(|i| i.as_u64()).unwrap_or(0) > index {
                    break;
                }
                if e.get("type").and_then(|t| t.as_str()) == Some("y") {
                    if let Some(u) = e.get("u").and_then(|u| u.as_str()) {
                        if let Some(bytes) = b64_decode(u) {
                            if let Ok(update) = Update::decode_v1(&bytes) {
                                let mut txn = doc.transact_mut();
                                let _ = txn.apply_update(update);
                            }
                        }
                    }
                }
            }
        }
        let map = doc.get_or_insert_map("files");
        let paths: Vec<String> = {
            let txn = doc.transact();
            map.keys(&txn).map(|k| k.to_string()).collect()
        };
        let mut out = Map::new();
        for path in paths {
            let text = doc.get_or_insert_text(format!("file:{}", path));
            let txn = doc.transact();
            out.insert(path, json!(text.get_string(&txn)));
        }
        Value::Object(out)
    }

    // ---------- transport ----------

    pub fn broadcast_json(&self, value: &Value, except: Option<u64>) {
        let text = value.to_string();
        let conns: Vec<UnboundedSender<OutMsg>> = {
            let conns = self.conns.lock().unwrap();
            conns
                .values()
                .filter(|c| Some(c.conn_id) != except)
                .map(|c| c.tx.clone())
                .collect()
        };
        for tx in conns {
            let _ = tx.send(OutMsg::Txt(text.clone()));
        }
    }

    pub fn broadcast_raw(&self, prefix: u8, payload: &[u8], except: Option<u64>) {
        let mut msg = Vec::with_capacity(payload.len() + 1);
        msg.push(prefix);
        msg.extend_from_slice(payload);
        let conns: Vec<UnboundedSender<OutMsg>> = {
            let conns = self.conns.lock().unwrap();
            conns
                .values()
                .filter(|c| Some(c.conn_id) != except)
                .map(|c| c.tx.clone())
                .collect()
        };
        for tx in conns {
            let _ = tx.send(OutMsg::Bin(msg.clone()));
        }
    }

    fn send_to_conn(&self, conn_id: u64, msg: OutMsg) {
        let conns = self.conns.lock().unwrap();
        if let Some(conn) = conns.get(&conn_id) {
            let _ = conn.tx.send(msg);
        }
    }

    pub fn add_conn(&self, conn: ConnInfo) {
        let conn_id = conn.conn_id;
        // awareness snapshot first, like the Node server
        if let Some(snapshot) = aw_snapshot(&self.aw) {
            self.send_to_conn(conn_id, OutMsg::Bin(snapshot));
        }
        let hello = json!({
            "t": "hello",
            "room": self.name,
            "epoch": self.epoch,
            "fresh": self.log_len() <= 2,
            "chat": self.chat_history(80),
            "checkpoints": self.checkpoints(),
            "annotations": self.annotations(40),
            "approvals": self.pending_approvals_list(),
            "eventCount": self.log_len(),
        });
        self.conns.lock().unwrap().insert(conn_id, conn);
        self.send_to_conn(conn_id, OutMsg::Txt(hello.to_string()));
        self.send_presence();
    }

    pub fn set_conn_client(&self, conn_id: u64, client_id: Option<u64>) {
        let mut conns = self.conns.lock().unwrap();
        if let Some(c) = conns.get_mut(&conn_id) {
            c.client_id = client_id;
        }
    }

    pub fn conn_client_id(&self, conn_id: u64) -> Option<u64> {
        self.conns.lock().unwrap().get(&conn_id).and_then(|c| c.client_id)
    }

    pub fn conn_meta(&self, conn_id: u64) -> Option<(String, String)> {
        self.conns
            .lock()
            .unwrap()
            .get(&conn_id)
            .map(|c| (c.name.clone(), c.color.clone()))
    }

    /// Sync step: the client told us what it has; answer with what it misses
    /// plus our own state vector so it can send back only what we miss.
    pub fn handle_sync_vector(&self, conn_id: u64, vector: &[u8]) {
        let (diff, our_vector) = {
            let doc = self.doc.lock().unwrap();
            let txn = doc.transact();
            let sv = StateVector::decode_v1(vector).unwrap_or_default();
            let diff = txn.encode_state_as_update_v1(&sv);
            let our_vector = txn.state_vector().encode_v1();
            (diff, our_vector)
        };
        let mut m1 = Vec::with_capacity(our_vector.len() + 1);
        m1.push(PREFIX_SYNC_VECTOR);
        m1.extend_from_slice(&our_vector);
        let mut m2 = Vec::with_capacity(diff.len() + 1);
        m2.push(PREFIX_SYNC_DIFF);
        m2.extend_from_slice(&diff);
        self.send_to_conn(conn_id, OutMsg::Bin(m1));
        self.send_to_conn(conn_id, OutMsg::Bin(m2));
    }

    pub fn remove_conn(&self, conn_id: u64, client_id: Option<u64>) {
        self.conns.lock().unwrap().remove(&conn_id);
        if let Some(cid) = client_id {
            if let Some(bytes) = aw_remove_broadcast(&self.aw, cid) {
                self.broadcast_raw(PREFIX_AWARENESS, &bytes, None);
            }
        }
        self.send_presence();
    }

    /// Awareness frame from a browser: apply, relay the original bytes to
    /// the others, then refresh presence.
    pub fn client_awareness(&self, conn_id: u64, bytes: &[u8]) {
        aw_apply_frame(&self.aw, bytes);
        self.broadcast_raw(PREFIX_AWARENESS, bytes, Some(conn_id));
        self.send_presence();
    }

    /// Broadcast an agent/bot's own awareness change (file/cursor update).
    pub fn broadcast_peer_awareness(&self, aw: &Awareness, client_id: u64) {
        if let Some(bytes) = aw_encode(aw, &[client_id]) {
            self.broadcast_raw(PREFIX_AWARENESS, &bytes, None);
        }
    }

    pub fn remove_peer_awareness(&self, aw: &Awareness, client_id: u64) {
        if let Some(bytes) = aw_remove_broadcast(aw, client_id) {
            self.broadcast_raw(PREFIX_AWARENESS, &bytes, None);
        }
        self.send_presence();
    }

    pub fn send_presence(&self) {
        let mut peers = Vec::new();
        let mut push_states = |aw: &Awareness| {
            for (cid, state) in live_states(aw) {
                if let Some(mut entry) = presence_from_state(&state, self.doc_client_id) {
                    if let Some(o) = entry.as_object_mut() {
                        o.insert("clientId".into(), json!(cid));
                    }
                    peers.push(entry);
                }
            }
        };
        push_states(&self.aw);
        {
            let bots = self.bots.lock().unwrap();
            for bot in bots.values() {
                push_states(&bot.aw);
            }
        }
        {
            let agents = self.agents.lock().unwrap();
            for agent in agents.values() {
                push_states(&agent.aw);
            }
        }
        self.broadcast_json(&json!({ "t": "presence", "peers": peers }), None);
    }

    // ---------- chat ----------

    pub fn chat_from(&self, author: &str, text: &str) -> Value {
        let e = self.append_log(json!({
            "type": "chat",
            "role": "user",
            "author": author,
            "text": text,
        }));
        json!({
            "t": "chat",
            "msg": {
                "id": e["id"], "ts": e["ts"], "type": "chat",
                "role": "user", "author": author, "text": text,
            }
        })
    }

    pub fn agent_chat(&self, author: &str, text: &str) -> Value {
        let e = self.append_log(json!({
            "type": "chat",
            "role": "ai",
            "author": author,
            "text": text,
        }));
        json!({
            "t": "chat",
            "msg": {
                "id": e["id"], "ts": e["ts"], "type": "chat",
                "role": "ai", "author": author, "text": text,
            }
        })
    }

    pub fn broadcast_exec(&self, actor: &str, path: &str, result: &Value) -> Value {
        let output = result
            .get("output")
            .and_then(|o| o.as_str())
            .unwrap_or("")
            .to_string();
        let e = self.append_log(json!({
            "type": "exec",
            "actor": actor,
            "path": path,
            "ok": result.get("ok").cloned().unwrap_or(json!(false)),
            "output": truncate_chars(&output, 8000),
            "durationMs": result.get("durationMs").cloned().unwrap_or(json!(0)),
        }));
        json!({
            "t": "exec",
            "msg": {
                "id": e["id"], "ts": e["ts"], "type": "exec",
                "actor": actor, "path": path,
                "ok": e["ok"], "output": e["output"], "durationMs": e["durationMs"],
            }
        })
    }

    // ---------- approvals ----------

    pub async fn request_approval(&self, agent_id: &str, name: &str, color: &str, action: Value) -> bool {
        if self.policy_auto.load(Ordering::SeqCst) {
            return true;
        }
        let id = rand_id36();
        let (tx, rx) = oneshot::channel::<bool>();
        {
            let mut approvals = self.approvals.lock().unwrap();
            approvals.insert(
                id.clone(),
                Approval {
                    agent_id: agent_id.to_string(),
                    action: action.clone(),
                    name: name.to_string(),
                    color: color.to_string(),
                    tx,
                },
            );
        }
        self.broadcast_json(
            &json!({
                "t": "approval", "id": id, "agentId": agent_id,
                "name": name, "color": color, "action": action,
            }),
            None,
        );
        match tokio::time::timeout(std::time::Duration::from_secs(180), rx).await {
            Ok(Ok(v)) => v,
            _ => {
                self.approvals.lock().unwrap().remove(&id);
                // improvement over the Node server: also tell clients the
                // card is dead when it times out
                self.broadcast_json(&json!({ "t": "approval-resolved", "id": id, "ok": false }), None);
                false
            }
        }
    }

    pub fn resolve_approval(&self, id: &str, ok: bool) -> bool {
        let approval = self.approvals.lock().unwrap().remove(id);
        match approval {
            Some(a) => {
                let _ = a.tx.send(ok);
                self.broadcast_json(&json!({ "t": "approval-resolved", "id": id, "ok": ok }), None);
                true
            }
            None => false,
        }
    }

    pub fn pending_approvals_list(&self) -> Vec<Value> {
        let approvals = self.approvals.lock().unwrap();
        approvals
            .iter()
            .map(|(id, a)| {
                json!({
                    "id": id,
                    "agentId": a.agent_id,
                    "name": a.name,
                    "color": a.color,
                    "action": a.action,
                })
            })
            .collect()
    }

    // ---------- annotations ----------

    pub fn annotate(&self, agent_id: &str, name: &str, color: &str, path: &str, line: u64, text: &str) {
        let e = self.append_log(json!({
            "type": "annotation",
            "agentId": agent_id,
            "name": name,
            "color": color,
            "path": path,
            "line": line,
            "text": text,
        }));
        self.broadcast_json(&json!({
            "t": "annotation",
            "id": e["id"], "ts": e["ts"], "agentId": agent_id, "name": name,
            "color": color, "path": path, "line": line, "text": text,
        }), None);
    }

    pub fn annotations(&self, limit: usize) -> Vec<Value> {
        let mut selected: Vec<Value> = self
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.get("type").and_then(|t| t.as_str()) == Some("annotation"))
            .map(|e| {
                json!({
                    "id": e.get("id").cloned().unwrap_or(Value::Null),
                    "ts": e.get("ts").cloned().unwrap_or(Value::Null),
                    "agentId": e.get("agentId").cloned().unwrap_or(Value::Null),
                    "name": e.get("name").cloned().unwrap_or(Value::Null),
                    "color": e.get("color").cloned().unwrap_or(Value::Null),
                    "path": e.get("path").cloned().unwrap_or(Value::Null),
                    "line": e.get("line").cloned().unwrap_or(Value::Null),
                    "text": e.get("text").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        if selected.len() > limit {
            selected = selected.split_off(selected.len() - limit);
        }
        selected
    }

    // ---------- bridge ----------

    pub fn attach_bridge(&self, conn_id: u64) {
        let tx = {
            let conns = self.conns.lock().unwrap();
            conns
                .get(&conn_id)
                .map(|c| c.tx.clone())
                .expect("bridge conn must be registered first")
        };
        let old = {
            let mut bridge = self.bridge.lock().unwrap();
            bridge.replace(BridgeHandle { conn_id, tx })
        };
        if let Some(old) = old {
            let _ = old.tx.send(OutMsg::Close);
        }
        self.broadcast_json(&json!({ "t": "bridge", "connected": true }), None);
        self.send_presence();
    }

    pub fn detach_bridge(&self, conn_id: u64) {
        let mut bridge = self.bridge.lock().unwrap();
        if bridge.as_ref().map(|b| b.conn_id) == Some(conn_id) {
            *bridge = None;
            drop(bridge);
            {
                let mut pending = self.bridge_pending.lock().unwrap();
                pending.clear();
            }
            self.broadcast_json(&json!({ "t": "bridge", "connected": false }), None);
            self.send_presence();
        }
    }

    pub fn bridge_connected(&self) -> bool {
        self.bridge.lock().unwrap().is_some()
    }

    pub fn send_to_bridge(&self, value: &Value) -> Result<(), String> {
        let bridge = self.bridge.lock().unwrap();
        match bridge.as_ref() {
            Some(b) => {
                let _ = b.tx.send(OutMsg::Txt(value.to_string()));
                Ok(())
            }
            None => Err("no local bridge connected".into()),
        }
    }

    pub fn register_bridge_pending(&self, id: &str) -> oneshot::Receiver<Value> {
        let (tx, rx) = oneshot::channel::<Value>();
        self.bridge_pending
            .lock()
            .unwrap()
            .insert(id.to_string(), tx);
        rx
    }

    pub fn take_bridge_pending(&self, id: &str) -> Option<oneshot::Sender<Value>> {
        self.bridge_pending.lock().unwrap().remove(id)
    }

    // ---------- voice conference ----------

    pub fn send_to_client(&self, client_id: u64, value: &Value) -> bool {
        let conns = self.conns.lock().unwrap();
        for conn in conns.values() {
            if conn.client_id == Some(client_id) {
                let _ = conn.tx.send(OutMsg::Txt(value.to_string()));
                return true;
            }
        }
        false
    }

    pub fn voice_members(&self) -> Vec<Value> {
        let voice = self.voice.lock().unwrap();
        voice
            .iter()
            .map(|(cid, (name, color))| {
                json!({ "clientId": cid, "name": name, "color": color })
            })
            .collect()
    }

    pub fn voice_join(&self, client_id: u64, name: &str, color: &str) {
        self.voice
            .lock()
            .unwrap()
            .insert(client_id, (name.to_string(), color.to_string()));
    }

    pub fn voice_leave(&self, client_id: u64) {
        let was = self.voice.lock().unwrap().remove(&client_id);
        if was.is_some() {
            self.broadcast_json(&json!({ "t": "voice", "kind": "leave", "clientId": client_id }), None);
        }
    }

    // ---------- workspace ----------

    pub fn workspace_dir(&self) -> PathBuf {
        let dir = self.workspace.clone();
        let _ = std::fs::create_dir_all(&dir);
        for (path, content) in self.files_snapshot() {
            if let Some(full) = safe_join(&dir, &path) {
                if let Some(parent) = full.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(full, content);
            }
        }
        dir
    }

    // ---------- legacy AI peer cursor ----------

    /// Gold "AI Agent" cursor injected into the room awareness (used by the
    /// legacy single-agent path). Expires after 12s of inactivity.
    pub fn set_ai_cursor(self: &std::sync::Arc<Self>, file: &str, index: u32) {
        let gen = self.ai_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let pos = cursor_json(&self.aw, file, index);
        aw_set_field(
            &self.aw,
            "user",
            json!({ "name": "AI Agent", "color": "#f5a524", "ai": true }),
        );
        aw_set_field(&self.aw, "file", json!(file));
        aw_set_field(&self.aw, "cursor", json!({ "anchor": pos, "head": pos }));
        self.broadcast_peer_awareness(&self.aw, self.aw_self);
        self.send_presence();

        let room = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(12)).await;
            if room.ai_gen.load(Ordering::SeqCst) == gen {
                room.remove_peer_awareness(&room.aw, room.aw_self);
            }
        });
    }

    pub fn agents_roster(&self) -> Vec<Value> {
        let agents = self.agents.lock().unwrap();
        agents
            .values()
            .map(|a| a.roster_entry())
            .collect()
    }

    pub fn on_agent_finished(&self) {
        self.broadcast_json(&json!({ "t": "agents", "agents": self.agents_roster() }), None);
    }
}
