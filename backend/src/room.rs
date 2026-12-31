// Room state: authoritative Y.Doc per room, event log (JSONL, same format
// as the Node server so existing rooms keep their history), checkpoints,
// approvals, annotations, the local-bridge RPC channel, WebRTC voice
// roster and the server-side awareness mirror used for presence and
// agent/bot cursor injection.

use crate::agents::AgentShared;
use crate::aw::{
    aw_apply_frame, aw_encode, aw_remove_broadcast, aw_set_field, aw_snapshot, cursor_json_for_doc,
    live_states, presence_from_state,
};
use crate::demo::BotHandle;
use crate::util::*;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::mpsc::Sender;
use tokio::sync::{oneshot, Notify};
use yrs::sync::awareness::Awareness;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, Map as _, ReadTxn, StateVector, Text, Transact, Update, WriteTxn};
use yrs::updates::encoder::Encode;

pub const PREFIX_Y: u8 = 0;
pub const PREFIX_AWARENESS: u8 = 1;
pub const PREFIX_SYNC_VECTOR: u8 = 2;
pub const PREFIX_SYNC_DIFF: u8 = 3;

/// Group-commit window for the room event log (ms): instead of one append
/// write per event, log lines are staged in memory and coalesced into a
/// single append write per window (the classic WAL/append-log trade-off —
/// the same idea behind PostgreSQL group commit and Redis AOF everysec).
/// Force-flushes at the durability moments (checkpoint, workspace
/// materialisation, room eviction) keep replay semantics intact.
pub const LOG_FLUSH_WINDOW_MS: u64 = 250;
/// Stage at most this many lines before an inline flush (bounds staged memory
/// under a burst).
const FLUSH_BATCH_MAX: usize = 64;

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
    pub tx: Sender<OutMsg>,
    pub disconnect: Arc<Notify>,
}

pub struct BridgeHandle {
    pub conn_id: u64,
    pub tx: Sender<OutMsg>,
    pub disconnect: Arc<Notify>,
}

fn send_or_disconnect(tx: &Sender<OutMsg>, disconnect: &Arc<Notify>, msg: OutMsg) {
    if let Err(TrySendError::Full(_)) = tx.try_send(msg) {
        disconnect.notify_one();
    }
}

pub struct Approval {
    pub agent_id: String,
    pub action: Value,
    pub name: String,
    pub color: String,
    pub tx: oneshot::Sender<bool>,
}

/// Replay-state cursor for /api/replay/state. The Replay panel scrubs by
/// event id, and every request used to replay the whole log from scratch
/// (O(total updates) per scrub step). The cursor keeps the LAST materialised
/// doc plus its files snapshot, so a forward request (index >= cursor index)
/// applies only the updates in between — the classic incremental-replay
/// optimisation, and what makes play-mode (index+1 every ~220 ms) linear
/// instead of quadratic. Backward requests and any log change rebuild from
/// scratch, and append_log drops the entry outright, so a stale state can
/// never be served (same exactness argument as the replay-body cache).
/// Memory: one doc per replayed room, released the moment the room changes.
struct StateCache {
    log_len: usize,
    index: u64,
    doc: Doc,
    files: Value,
}

/// The `{ path: text }` snapshot of a replayed doc — the response shape of
/// /api/replay/state on both backends.
fn files_of_doc(doc: &Doc) -> Value {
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

/// Decoded y-updates with `after < id <= upto` — the increment a forward
/// replay request applies on top of the cursor (ids are strictly ascending
/// in the log, so the scan stops at the first id past the window).
fn collect_updates(log: &[Value], after: u64, upto: u64) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for e in log {
        let id = e.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
        if id <= after {
            continue;
        }
        if id > upto {
            break;
        }
        if e.get("type").and_then(|t| t.as_str()) == Some("y") {
            if let Some(u) = e.get("u").and_then(|u| u.as_str()) {
                if let Some(bytes) = b64_decode(u) {
                    out.push(bytes);
                }
            }
        }
    }
    out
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
    log_path: PathBuf,
    pending: Mutex<Vec<String>>,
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
    pub legacy_lock: tokio::sync::Mutex<()>,
    ai_gen: AtomicU64,
    last_touch: AtomicU64,
    pub workspace: PathBuf,
    // Memoised /api/replay response body, keyed on the log length. Every
    // append_log invalidates and drops the entry, so a stale body can never
    // be served and the memory is released as soon as the room changes.
    replay_cache: Mutex<Option<(usize, axum::body::Bytes)>>,
    state_cache: Mutex<Option<StateCache>>,
}

/// Project templates, shared with the Node backend: both servers read the
/// exact same server/templates.json (this one embedded at compile time), so
/// the template gallery can never drift between backends.
fn templates() -> &'static Value {
    static TEMPLATES: OnceLock<Value> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        serde_json::from_str(include_str!("../../server/templates.json")).unwrap_or(Value::Null)
    })
}

/// Same rule as server/rooms.mjs: a room named exactly a template id, or
/// `<template id>-<token>` (token: 4+ chars of [A-Za-z0-9_]), seeds from
/// that template instead of the demo files.
fn template_for(name: &str) -> Option<(&'static str, &'static Value)> {
    let tpl = templates().as_object()?;
    for (id, def) in tpl {
        if name == id {
            return Some((id.as_str(), def));
        }
        if let Some(rest) = name.strip_prefix(&format!("{}-", id)) {
            if rest.len() >= 4 && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Some((id.as_str(), def));
            }
        }
    }
    None
}

/// Template list for GET /api/templates (metadata only — no file contents).
pub fn template_list() -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(tpl) = templates().as_object() {
        for (id, def) in tpl {
            let mut files: Vec<String> = def
                .get("files")
                .and_then(|f| f.as_object())
                .map(|f| f.keys().cloned().collect())
                .unwrap_or_default();
            files.sort();
            out.push(json!({
                "id": id,
                "label": def.get("label").and_then(|v| v.as_str()).unwrap_or(id.as_str()),
                "description": def.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "files": files,
            }));
        }
    }
    out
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
    pub fn create(name: &str, data_dir: &PathBuf) -> Result<Arc<Room>, String> {
        let rooms_dir = data_dir.join("rooms");
        std::fs::create_dir_all(&rooms_dir)
            .map_err(|e| format!("cannot create rooms dir: {}", e))?;
        let log_path = rooms_dir.join(format!("{}.jsonl", name));

        let doc = Doc::with_client_id(rand_doc_client_id());
        let doc_client_id = doc.client_id();
        let aw = Awareness::new(Doc::with_client_id(rand_doc_client_id()));
        let aw_self = aw.client_id();

        let log_file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| format!("cannot open room log {}: {}", log_path.display(), e))?;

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
                    log.push(e);
                }
            }
        }

        // Cold-load fast path: a valid doc snapshot (written at checkpoints
        // and graceful shutdown — see write_snapshot) replaces the per-update
        // replay of the log's covered prefix with one state-update apply, and
        // only the TAIL after the snapshot point is replayed. The snapshot is
        // trusted when its covered prefix is a prefix of this log: logs are
        // append-only (ids are assigned by position at load), so
        // logLen <= len pins the covered history exactly; a longer, foreign
        // or corrupt snapshot silently falls back to the full replay — the
        // slow path is always correct, the fast path is only ever taken when
        // provably current. Snapshots are portable yjs/yrs v1 state updates.
        if !log.is_empty() {
            let snap_path = rooms_dir.join(format!("{}.snap", name));
            let mut after: u64 = 0;
            if let Ok(text) = std::fs::read_to_string(&snap_path) {
                if let Ok(s) = serde_json::from_str::<Value>(&text) {
                    let snap_len = s.get("logLen").and_then(|n| n.as_u64()).unwrap_or(0);
                    if snap_len > 0 && snap_len <= log.len() as u64 {
                        if let Some(u) = s.get("u").and_then(|u| u.as_str()) {
                            if let Some(bytes) = b64_decode(u) {
                                if let Ok(update) = Update::decode_v1(&bytes) {
                                    let mut txn = doc.transact_mut();
                                    let _ = txn.apply_update(update);
                                    after = snap_len;
                                }
                            }
                        }
                    }
                }
            }
            for e in log.iter() {
                let id = e.get("id").and_then(|i| i.as_u64()).unwrap_or(0);
                if id <= after {
                    continue;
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
            log_path,
            pending: Mutex::new(Vec::new()),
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
            legacy_lock: tokio::sync::Mutex::new(()),
            ai_gen: AtomicU64::new(0),
            last_touch: AtomicU64::new(now_ms()),
            replay_cache: Mutex::new(None),
            state_cache: Mutex::new(None),
            workspace: data_dir.join("workspaces").join(name),
        };

        let room = Arc::new(room);
        room.seed_if_needed();
        tracing::info!(room = %name, files = room.file_paths().len(), "room ready");
        Ok(room)
    }

    pub fn touch(&self) {
        self.last_touch.store(now_ms(), Ordering::Relaxed);
    }

    pub fn last_touch(&self) -> u64 {
        self.last_touch.load(Ordering::Relaxed)
    }

    pub fn is_idle(&self) -> bool {
        if !self.conns.lock().unwrap().is_empty() {
            return false;
        }
        if !self.bots.lock().unwrap().is_empty() {
            return false;
        }
        if !self.agents.lock().unwrap().is_empty() {
            return false;
        }
        if !self.approvals.lock().unwrap().is_empty() {
            return false;
        }
        if self.bridge.lock().unwrap().is_some() {
            return false;
        }
        true
    }

    fn seed_if_needed(&self) {
        let existing = self.file_paths();
        if !existing.is_empty() {
            return;
        }
        let tpl = template_for(&self.name);
        let seeded_from = if let Some((id, def)) = tpl {
            self.mutate_local("system", |txn| {
                let map = txn.get_or_insert_map("files");
                if let Some(files) = def.get("files").and_then(|f| f.as_object()) {
                    for (path, content) in files {
                        let content = content.as_str().unwrap_or("");
                        map.insert(txn, path.as_str(), 1);
                        txn.get_or_insert_text(format!("file:{}", path))
                            .insert(txn, 0, content);
                    }
                }
            });
            Some(id)
        } else {
            self.mutate_local("system", |txn| {
                let map = txn.get_or_insert_map("files");
                for (path, content) in DEMO_FILES {
                    map.insert(txn, *path, 1);
                    txn.get_or_insert_text(format!("file:{}", path)).insert(txn, 0, *content);
                }
            });
            None
        };
        let text = match seeded_from {
            Some(id) => format!("workspace seeded from template \"{}\"", id),
            None => "workspace seeded".to_string(),
        };
        self.append_log(json!({ "type": "system", "text": text }));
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
        if !is_valid_rel_path(&p) || p.len() > 120 {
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

    pub fn rename_file(&self, from: &str, to_raw: &str) -> Result<String, String> {
        let to = to_raw.trim().trim_start_matches('/').to_string();
        if !is_valid_rel_path(&to) || to.len() > 120 {
            return Err("invalid file name".into());
        }
        let bytes = {
            let doc = self.doc.lock().unwrap();
            let mut txn = doc.transact_mut();
            let map = txn.get_or_insert_map("files");
            if map.get(&txn, from).is_none() {
                return Err("source file not found".into());
            }
            if map.get(&txn, to.as_str()).is_some() {
                return Err("destination already exists".into());
            }
            let old_text = txn.get_or_insert_text(format!("file:{}", from));
            let content = old_text.get_string(&txn);
            let old_len = old_text.len(&txn);
            if old_len > 0 {
                old_text.remove_range(&mut txn, 0, old_len);
            }
            map.remove(&mut txn, from);
            map.insert(&mut txn, to.clone(), 1);
            let new_text = txn.get_or_insert_text(format!("file:{}", to));
            if !content.is_empty() {
                new_text.insert(&mut txn, 0, &content);
            }
            txn.encode_update_v1()
        };
        self.adopt_known(&bytes);
        self.log_y("user", &bytes);
        self.broadcast_raw(PREFIX_Y, &bytes, None);
        Ok(to)
    }

    pub fn copy_file(&self, from: &str, to_raw: &str) -> Result<String, String> {
        let to = to_raw.trim().trim_start_matches('/').to_string();
        if !is_valid_rel_path(&to) || to.len() > 120 {
            return Err("invalid file name".into());
        }
        let bytes = {
            let doc = self.doc.lock().unwrap();
            let mut txn = doc.transact_mut();
            let map = txn.get_or_insert_map("files");
            if map.get(&txn, from).is_none() {
                return Err("source file not found".into());
            }
            if map.get(&txn, to.as_str()).is_some() {
                return Err("destination already exists".into());
            }
            let src_text = txn.get_or_insert_text(format!("file:{}", from));
            let content = src_text.get_string(&txn);
            map.insert(&mut txn, to.clone(), 1);
            let dst_text = txn.get_or_insert_text(format!("file:{}", to));
            if !content.is_empty() {
                dst_text.insert(&mut txn, 0, &content);
            }
            txn.encode_update_v1()
        };
        self.adopt_known(&bytes);
        self.log_y("user", &bytes);
        self.broadcast_raw(PREFIX_Y, &bytes, None);
        Ok(to)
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
            // Note: `yrs 0.21` exposes `update.state_vector()` for struct owners;
            // `delete_set` is not publicly exposed on `yrs::Update` in 0.21.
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
        let mut log = self.log.lock().unwrap();
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let ts = now_ms();
        if let Some(o) = entry.as_object_mut() {
            o.insert("id".into(), json!(id));
            o.insert("ts".into(), json!(ts));
        }
        log.push(entry.clone());
        drop(log);
        // the log changed: drop the memoised replay body now (the key would
        // reject it anyway, and this releases the memory immediately)
        *self.replay_cache.lock().unwrap() = None;
        // ...and the replay-state cursor, whose doc is now behind the log
        *self.state_cache.lock().unwrap() = None;
        // group-commit: stage the serialized line; the background flusher
        // coalesces the window's events into one append write (and the
        // durability moments force-flush straight away).
        let stage_now = {
            let mut pending = self.pending.lock().unwrap();
            pending.push(entry.to_string());
            pending.len() >= FLUSH_BATCH_MAX
        };
        if stage_now {
            self.flush_log();
        }
        entry
    }

    /// Force every staged log line onto disk now, as one append write
    /// (records are never split — whole lines, in order).
    pub fn flush_log(&self) {
        let lines = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if pending.is_empty() {
                return;
            }
            std::mem::take(&mut *pending)
        };
        let mut buf = String::with_capacity(lines.iter().map(|l| l.len() + 1).sum());
        for line in lines {
            buf.push_str(&line);
            buf.push('\n');
        }
        if let Ok(mut file) = self.log_file.lock() {
            use std::io::Write;
            let _ = file.write_all(buf.as_bytes());
        }
    }

    pub fn log_len(&self) -> usize {
        self.log.lock().unwrap().len()
    }

    /// Materialise the doc state as a portable v1 state update and write it
    /// next to the log as <room>.snap (tmp + rename, atomic on POSIX). The
    /// cold load applies this ONE update instead of replaying the room's
    /// whole history, and only replays the log tail after the snapshot
    /// point. Written at durability moments — checkpoint (the event is
    /// already flushed), eviction/Drop and graceful shutdown — so the file
    /// on disk is always a snapshot of exactly the flushed log. A corrupt
    /// or stale snapshot is simply ignored at load (the replay path is the
    /// source of truth, never the snapshot).
    pub fn write_snapshot(&self) {
        // The covered log prefix is recorded BEFORE the doc is encoded: if a
        // live update lands in between, the encoded doc state covers slightly
        // MORE than the recorded prefix — harmless, because replaying the
        // tail's already-applied updates is a CRDT no-op. The opposite order
        // would under-cover and silently drop an event.
        let (log_len, last_id) = {
            let log = self.log.lock().unwrap();
            let last_id = log
                .last()
                .and_then(|e| e.get("id").and_then(|i| i.as_u64()))
                .unwrap_or(0);
            (log.len(), last_id)
        };
        let bytes = {
            let doc = self.doc.lock().unwrap();
            let txn = doc.transact();
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        let snap = json!({
            "v": 1,
            "logLen": log_len,
            "lastId": last_id,
            "ts": now_ms(),
            "u": b64_encode(&bytes),
        });
        let path = self.log_path.with_extension("snap");
        let tmp = self.log_path.with_extension("snap.tmp");
        if let Ok(text) = serde_json::to_string(&snap) {
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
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
        for k in ["id", "ts", "type", "actor", "path", "ok", "output", "durationMs"] {
            o.insert(k.into(), e.get(k).cloned().unwrap_or(Value::Null));
        }
        o.insert(
            "timedOut".into(),
            json!(e.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false)),
        );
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
        // a checkpoint is a recovery point: it must be on disk right away
        self.flush_log();
        // and it is the natural doc-snapshot point: the log is flushed and
        // the next cold load can restore from here instead of replaying
        self.write_snapshot();
        self.broadcast_json(&json!({ "t": "checkpoints", "checkpoints": self.checkpoints() }), None);
        e
    }

    /// The per-event projection the Replay panel renders (no payloads —
    /// file bodies and CRDT updates stay out of the wire).
    fn project_events(log: &[Value]) -> Vec<Value> {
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

    /// Memoised /api/replay response: the event projection plus its JSON
    /// serialization is roughly half of a big-room replay request (~60-90 ms
    /// at 15k events), and repeat opens of an unchanged room must not pay it
    /// again. Cache-aside keyed on the log length — every append changes the
    /// key (and drops the entry outright), so a stale body can never be
    /// served. Returns the body plus whether it was served from the cache.
    pub fn replay_response(&self) -> (axum::body::Bytes, bool) {
        {
            let cache = self.replay_cache.lock().unwrap();
            if let Some((n, body)) = cache.as_ref() {
                if *n == self.log_len() {
                    return (body.clone(), true);
                }
            }
        }
        let (n, events) = {
            let log = self.log.lock().unwrap();
            let n = log.len();
            let events = Self::project_events(&log);
            (n, events)
        };
        let text = serde_json::to_string(&json!({ "events": events, "count": n }))
            .unwrap_or_else(|_| format!("{{\"count\":{}}}", n));
        let body = axum::body::Bytes::from(text);
        *self.replay_cache.lock().unwrap() = Some((n, body.clone()));
        (body, false)
    }

    /// Files snapshot at a replay index, with a per-room incremental cursor.
    /// Returns the files plus whether the request was served without any
    /// replay work (same index as the cursor). A forward request applies only
    /// the updates between the cursor and the requested index; a backward
    /// request or a log change rebuilds from scratch.
    pub fn state_at_index(&self, index: u64) -> (Value, bool) {
        // Fast path (same index again) and forward path (scrub/play moved
        // ahead): served from the cursor under its lock. The log lock is only
        // taken for the µs-scale update collection; lock order log -> cursor
        // matches append_log (which releases the log before dropping the
        // cursor), so the two can never deadlock.
        {
            let mut cache = self.state_cache.lock().unwrap();
            if let Some(c) = cache.as_mut() {
                if c.log_len == self.log_len() && index >= c.index {
                    if index > c.index {
                        let updates = collect_updates(&self.log.lock().unwrap(), c.index, index);
                        for bytes in updates {
                            if let Ok(update) = Update::decode_v1(&bytes) {
                                let mut txn = c.doc.transact_mut();
                                let _ = txn.apply_update(update);
                            }
                        }
                        c.index = index;
                        c.files = files_of_doc(&c.doc);
                        return (c.files.clone(), false);
                    }
                    return (c.files.clone(), true);
                }
            }
        }
        // Rebuild: fresh doc, replay every update up to the index, then
        // remember the result as the new cursor. The old cursor is dropped
        // FIRST so its doc is released before the new one is built (keeps
        // the peak live set at one replay doc).
        *self.state_cache.lock().unwrap() = None;
        let doc = Doc::with_client_id(rand_doc_client_id());
        let log_len = {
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
            log.len()
        };
        let files = files_of_doc(&doc);
        *self.state_cache.lock().unwrap() = Some(StateCache {
            log_len,
            index,
            doc,
            files: files.clone(),
        });
        (files, false)
    }

    // ---------- transport ----------

    pub fn broadcast_json(&self, value: &Value, except: Option<u64>) {
        let text = value.to_string();
        let conns: Vec<(Sender<OutMsg>, Arc<Notify>)> = {
            let conns = self.conns.lock().unwrap();
            conns
                .values()
                .filter(|c| Some(c.conn_id) != except)
                .map(|c| (c.tx.clone(), c.disconnect.clone()))
                .collect()
        };
        for (tx, disconnect) in conns {
            send_or_disconnect(&tx, &disconnect, OutMsg::Txt(text.clone()));
        }
    }

    pub fn broadcast_raw(&self, prefix: u8, payload: &[u8], except: Option<u64>) {
        let mut msg = Vec::with_capacity(payload.len() + 1);
        msg.push(prefix);
        msg.extend_from_slice(payload);
        let conns: Vec<(Sender<OutMsg>, Arc<Notify>)> = {
            let conns = self.conns.lock().unwrap();
            conns
                .values()
                .filter(|c| Some(c.conn_id) != except)
                .map(|c| (c.tx.clone(), c.disconnect.clone()))
                .collect()
        };
        for (tx, disconnect) in conns {
            send_or_disconnect(&tx, &disconnect, OutMsg::Bin(msg.clone()));
        }
    }

    pub fn send_to_conn(&self, conn_id: u64, msg: OutMsg) {
        let conns = self.conns.lock().unwrap();
        if let Some(conn) = conns.get(&conn_id) {
            send_or_disconnect(&conn.tx, &conn.disconnect, msg);
        }
    }

    pub fn add_conn(&self, conn: ConnInfo) {
        let conn_id = conn.conn_id;
        // awareness snapshots first (human peers, bots and active agents)
        let mut snapshots = Vec::new();
        if let Some(snapshot) = aw_snapshot(&self.aw) {
            snapshots.push(snapshot);
        }
        {
            let bots = self.bots.lock().unwrap();
            for bot in bots.values() {
                if let Some(s) = aw_snapshot(&bot.aw) {
                    snapshots.push(s);
                }
            }
        }
        {
            let agents = self.agents.lock().unwrap();
            for agent in agents.values() {
                if let Some(s) = aw_snapshot(&agent.aw) {
                    snapshots.push(s);
                }
            }
        }
        let hello = json!({
            "t": "hello",
            "room": self.name,
            "epoch": self.epoch,
            "fresh": self.log_len() <= 2,
            "chat": self.chat_history(80),
            "terminal": self.terminal_history(60),
            "checkpoints": self.checkpoints(),
            "annotations": self.annotations(40),
            "approvals": self.pending_approvals_list(),
            "eventCount": self.log_len(),
        });
        self.conns.lock().unwrap().insert(conn_id, conn);
        for snapshot in snapshots {
            let mut frame = Vec::with_capacity(snapshot.len() + 1);
            frame.push(PREFIX_AWARENESS);
            frame.extend_from_slice(&snapshot);
            self.send_to_conn(conn_id, OutMsg::Bin(frame));
        }
        self.send_to_conn(conn_id, OutMsg::Txt(hello.to_string()));
        self.send_presence();
    }

    pub fn try_register_conn_client(&self, conn_id: u64, cid: u64) -> bool {
        const MAX_JS_SAFE_INT: u64 = (1u64 << 53) - 1;
        if cid > MAX_JS_SAFE_INT || cid == self.doc_client_id || cid == self.aw_self {
            return false;
        }
        {
            let mut conns = self.conns.lock().unwrap();
            if let Some(existing) = conns.get(&conn_id).and_then(|c| c.client_id) {
                if existing != cid {
                    return false;
                }
            }
            if conns
                .values()
                .any(|c| c.conn_id != conn_id && c.client_id == Some(cid))
            {
                return false;
            }
            if let Some(c) = conns.get_mut(&conn_id) {
                c.client_id = Some(cid);
            } else {
                return false;
            }
        }
        self.register_client(cid);
        true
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
    /// the others, then refresh presence. Malformed frames or updates
    /// targeting the room's own awareness id are dropped.
    pub fn client_awareness(&self, conn_id: u64, bytes: &[u8]) {
        if !aw_apply_frame(&self.aw, bytes) {
            return;
        }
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
        let timed_out = result
            .get("timedOut")
            .and_then(|t| t.as_bool())
            .unwrap_or(false);
        let e = self.append_log(json!({
            "type": "exec",
            "actor": actor,
            "path": path,
            "ok": result.get("ok").cloned().unwrap_or(json!(false)),
            "timedOut": timed_out,
            "output": truncate_chars(&output, 8000),
            "durationMs": result.get("durationMs").cloned().unwrap_or(json!(0)),
        }));
        json!({
            "t": "exec",
            "msg": {
                "id": e["id"], "ts": e["ts"], "type": "exec",
                "actor": actor, "path": path,
                "ok": e["ok"], "timedOut": e["timedOut"],
                "output": e["output"], "durationMs": e["durationMs"],
            }
        })
    }

    pub fn terminal_history(&self, limit: usize) -> Vec<Value> {
        let log = self.log.lock().unwrap();
        let mut selected: Vec<Value> = Vec::new();
        for e in log.iter() {
            if e.get("type").and_then(|t| t.as_str()) != Some("terminal") {
                continue;
            }
            if e.get("clear").and_then(|c| c.as_bool()).unwrap_or(false) {
                selected.clear();
                continue;
            }
            selected.push(json!({
                "id": e.get("id").cloned().unwrap_or(Value::Null),
                "ts": e.get("ts").cloned().unwrap_or(Value::Null),
                "actor": e.get("actor").cloned().unwrap_or(json!("user")),
                "cmd": e.get("cmd").cloned().unwrap_or(json!("")),
                "output": e.get("output").cloned().unwrap_or(json!("")),
                "clear": false,
            }));
        }
        if selected.len() > limit {
            selected = selected.split_off(selected.len() - limit);
        }
        selected
    }

    pub fn record_terminal(&self, actor: &str, cmd: &str, output: &str, clear: bool) -> Value {
        let e = self.append_log(json!({
            "type": "terminal",
            "actor": actor,
            "cmd": truncate_chars(cmd, 500),
            "output": truncate_chars(output, 8000),
            "clear": clear,
        }));
        let entry = json!({
            "id": e["id"],
            "ts": e["ts"],
            "actor": e["actor"],
            "cmd": e["cmd"],
            "output": e["output"],
            "clear": clear,
        });
        let msg = json!({ "t": "terminal", "entry": entry });
        self.broadcast_json(&msg, None);
        entry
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

    pub fn cancel_approvals_for_agent(&self, agent_id: &str) {
        let removed: Vec<(String, Approval)> = {
            let mut approvals = self.approvals.lock().unwrap();
            let ids: Vec<String> = approvals
                .iter()
                .filter(|(_, a)| a.agent_id == agent_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| approvals.remove(&id).map(|a| (id, a)))
                .collect()
        };
        for (id, a) in removed {
            let _ = a.tx.send(false);
            self.broadcast_json(&json!({ "t": "approval-resolved", "id": id, "ok": false }), None);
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
        let (tx, disconnect) = {
            let conns = self.conns.lock().unwrap();
            conns
                .get(&conn_id)
                .map(|c| (c.tx.clone(), c.disconnect.clone()))
                .expect("bridge conn must be registered first")
        };
        let old = {
            let mut bridge = self.bridge.lock().unwrap();
            bridge.replace(BridgeHandle {
                conn_id,
                tx,
                disconnect,
            })
        };
        if let Some(old) = old {
            send_or_disconnect(&old.tx, &old.disconnect, OutMsg::Close);
        }
        self.broadcast_json(&json!({ "t": "bridge", "connected": true }), None);
        self.send_presence();
    }

    pub fn is_active_bridge(&self, conn_id: u64) -> bool {
        self.bridge
            .lock()
            .unwrap()
            .as_ref()
            .map(|b| b.conn_id == conn_id)
            .unwrap_or(false)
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
            Some(b) => match b.tx.try_send(OutMsg::Txt(value.to_string())) {
                Ok(()) => Ok(()),
                Err(TrySendError::Full(_)) => {
                    b.disconnect.notify_one();
                    Err("local bridge overloaded".into())
                }
                Err(TrySendError::Closed(_)) => Err("local bridge disconnected".into()),
            },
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
                send_or_disconnect(&conn.tx, &conn.disconnect, OutMsg::Txt(value.to_string()));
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
        // the workspace is materialised from the live doc — make the staged
        // event log catch up first so the on-disk pair (jsonl + files) is
        // consistent for the shell tools that operate here
        self.flush_log();
        let _ = std::fs::create_dir_all(&dir);
        let real_dir = match std::fs::canonicalize(&dir) {
            Ok(p) => p,
            Err(_) => return dir,
        };
        for (path, content) in self.files_snapshot() {
            if !is_valid_rel_path(&path) {
                continue;
            }
            let parts: Vec<&str> = path.split('/').collect();
            let mut cur = real_dir.clone();
            let mut safe = true;
            // Verify/create each parent directory component without traversing symlinks.
            for seg in &parts[..parts.len().saturating_sub(1)] {
                cur.push(seg);
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            if std::fs::remove_file(&cur).is_err()
                                || std::fs::create_dir(&cur).is_err()
                            {
                                safe = false;
                                break;
                            }
                        } else if !meta.is_dir() {
                            safe = false;
                            break;
                        }
                    }
                    Err(_) => {
                        if std::fs::create_dir(&cur).is_err() {
                            safe = false;
                            break;
                        }
                    }
                }
                match std::fs::canonicalize(&cur) {
                    Ok(canon) if canon.starts_with(&real_dir) => cur = canon,
                    _ => {
                        safe = false;
                        break;
                    }
                }
            }
            if !safe {
                continue;
            }
            let file_name = match parts.last() {
                Some(n) => *n,
                None => continue,
            };
            let target = cur.join(file_name);
            if !target.starts_with(&real_dir) {
                continue;
            }
            if let Ok(meta) = std::fs::symlink_metadata(&target) {
                if meta.file_type().is_symlink() {
                    if std::fs::remove_file(&target).is_err() {
                        continue;
                    }
                } else if !meta.is_file() {
                    continue;
                }
            }
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NOFOLLOW);
            }
            if let Ok(mut f) = opts.open(&target) {
                use std::io::Write;
                let _ = f.write_all(content.as_bytes());
            }
        }
        real_dir
    }

    // ---------- legacy AI peer cursor ----------

    /// Gold "AI Agent" cursor injected into the room awareness (used by the
    /// legacy single-agent path). Expires after 12s of inactivity.
    pub fn set_ai_cursor(self: &Arc<Self>, file: &str, index: u32) {
        if file.is_empty() || !self.file_paths().contains(&file.to_string()) {
            return;
        }
        let gen = self.ai_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let pos = {
            let doc = self.doc.lock().unwrap();
            cursor_json_for_doc(&doc, file, index)
        };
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

impl Drop for Room {
    fn drop(&mut self) {
        // Room evicted (last reference gone): keep every staged event.
        // (Doc snapshots are written at checkpoints and at graceful shutdown —
        // see write_snapshot — not here, so eviction never pays the encode
        // cost under the registry lock.)
        self.flush_log();
    }
}
