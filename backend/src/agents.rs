// Multi-agent engine. Every agent is an independent peer in the room: it
// owns a Y.Doc (so its edits carry its own client id and render with its
// own cursor colour), moves a visible cursor, uses real tools against the
// workspace, and can be routed to any configured model provider. Several
// can run at once. Wire-compatible port of the Node `agents.mjs`, now with
// the agent "speed" setting actually honoured (it was dropped by the
// Node spawner).

use crate::ai::AiHub;
use crate::aw::{aw_set_field, cursor_json};
use crate::room::Room;
use crate::runner::{language_for, run_code};
use crate::util::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use yrs::sync::awareness::Awareness;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update, WriteTxn};

pub const AGENT_COLORS: [&str; 6] = [
    "#d99a4e", "#7c9cff", "#4fb286", "#c678dd", "#e06c75", "#56b6c2",
];
const AGENT_NAMES: [&str; 8] = ["Orion", "Vega", "Lyra", "Atlas", "Nova", "Juno", "Remy", "Iris"];
const MAX_ITERATIONS: usize = 4;
const MAX_ACTIONS: usize = 8;
const MAX_FILE_CHARS: usize = 3500;

const SYSTEM_PROMPT: &str = r#"You are an autonomous coding agent working inside a real-time collaborative IDE. Humans can see your cursor and watch your edits appear live, so work in small, deliberate steps.

You share a small workspace. You can read every file (the file index and the most relevant excerpts are provided below — use read_file for anything else), rewrite files, apply exact string edits, list files, delete files, run JavaScript/Python in a sandbox, and run shell commands.

Reply with ONLY a JSON object — no markdown, no code fences, no commentary outside the JSON:
{"say": "<one short sentence telling the human what you are doing>", "actions": [{"tool": "write_file", "path": "app.js", "content": "<full new content>"}]}

Tools:
- write_file {path, content} — create or fully replace a file.
- edit_file {path, find, replace} — replace one exact string occurrence (prefer this for small changes).
- read_file {path} — contents are already in your context, so you rarely need this.
- list_files {} — list workspace files.
- delete_file {path} — remove a file.
- run_file {path} — execute a JavaScript or Python file in the sandbox.
- run_command {cmd} — run a shell command inside the workspace sandbox (15s timeout).
- local_exec {cmd, cwd} — run a command on the human's own machine through the local bridge (only if connected).
- open_file {path, line} — open a file in the human's editor.
- set_cursor {path, line} — move your visible cursor to a line (the human can follow it).
- insert_at_cursor {path, index, text} — insert text at a character offset.
- terminal {cmd} — run a command and show it in the shared terminal panel.
- open_panel {tab} — open a bottom panel: live, terminal, output, problems, diff, replay.
- annotate {path, line, text} — pin a callout note on a line in the human's editor.
- notify {text} — show the human a notification.
- checkpoint {label} — save a checkpoint of the whole workspace.
- search_replace {query, replace, path?} — replace text across one or all files.

Rules:
- You control the IDE itself: use open_file / set_cursor to show the human where you are working, annotate to explain a line, and open_panel to surface results.
- Keep code short and runnable. After writing code that can execute, add a run_file action.
- Use \n for newlines inside JSON strings. Never truncate file content.
- If the user asks a question, use {"say": "<answer>", "actions": []}.
- If a tool result shows an error, fix it and try again."#;

const ASK_PROMPT: &str = r#"You are an AI assistant in "Ask" mode inside a collaborative code editor. You can see the workspace file index and the most relevant excerpts below, but you MUST NOT modify or run anything.

Answer clearly and concretely, referencing file names and line-level details when useful.

Reply with ONLY a JSON object — no markdown, no code fences:
{"say": "<your full answer>", "actions": []}"#;

// ---------- shared roster state ----------

pub struct AgentShared {
    pub id: String,
    pub name: String,
    pub color: String,
    pub task: String,
    pub mode: String,
    pub speed: String,
    pub created_ms: u64,
    pub state: Mutex<String>,
    pub error: Mutex<Option<String>>,
    pub alive: std::sync::atomic::AtomicBool,
    pub abort: Mutex<Option<tokio::task::AbortHandle>>,
    pub aw: Arc<Awareness>,
    pub client_id: u64,
    pub provider: Mutex<Option<String>>,
    pub model: Option<String>,
}

impl AgentShared {
    pub fn roster_entry(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "color": self.color,
            "state": self.state.lock().unwrap().clone(),
            "task": self.task,
            "error": self.error.lock().unwrap().clone(),
        })
    }

    fn set_state(&self, s: &str) {
        *self.state.lock().unwrap() = s.to_string();
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

pub struct SpawnOpts {
    pub task: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub name: Option<String>,
    pub color: Option<String>,
    pub mode: String,
    pub speed: Option<String>,
}

const MAX_WORKING_AGENTS: usize = 16;
const MAX_TOTAL_AGENTS: usize = 20;

fn prune_agents(room: &Arc<Room>, exclude_id: Option<&str>) {
    let removed_shared = {
        let mut agents = room.agents.lock().unwrap();
        if agents.len() <= MAX_TOTAL_AGENTS {
            return;
        }
        let mut removable: Vec<(u64, String, Arc<AgentShared>)> = agents
            .iter()
            .filter(|(id, a)| {
                Some(id.as_str()) != exclude_id && {
                    let st = a.state.lock().unwrap();
                    matches!(st.as_str(), "done" | "error" | "stopped")
                }
            })
            .map(|(id, a)| (a.created_ms, id.clone(), a.clone()))
            .collect();
        removable.sort_by_key(|(ts, _, _)| *ts);
        let mut out = Vec::new();
        for (_, id, shared) in removable {
            if agents.len() <= MAX_TOTAL_AGENTS {
                break;
            }
            agents.remove(&id);
            out.push(shared);
        }
        out
    };
    for shared in removed_shared {
        destroy_shared(room, &shared);
    }
}

/// Spawn an agent peer and kick off its turn. Returns the roster summary
/// used by the HTTP response.
pub fn spawn_agent(room: &Arc<Room>, hub: &Arc<AiHub>, opts: SpawnOpts) -> Result<Value, String> {
    prune_agents(room, None);
    let agents_len = {
        let agents = room.agents.lock().unwrap();
        let working_count = agents
            .values()
            .filter(|a| {
                let st = a.state.lock().unwrap();
                matches!(st.as_str(), "queued" | "working")
            })
            .count();
        if working_count >= MAX_WORKING_AGENTS {
            return Err(format!("too many active agents (max {})", MAX_WORKING_AGENTS));
        }
        agents.len()
    };
    let id = format!("agent-{}-{}", to_base36(now_ms()), rand_frag(3));
    let name = opts
        .name
        .map(|n| truncate_chars(n.trim(), 24))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| AGENT_NAMES[agents_len % AGENT_NAMES.len()].to_string());
    let color = opts
        .color
        .map(|c| c.trim().to_string())
        .filter(|c| is_valid_hex_color(c))
        .unwrap_or_else(|| AGENT_COLORS[agents_len % AGENT_COLORS.len()].to_string());
    let mode = if opts.mode == "ask" { "ask" } else { "agent" }.to_string();
    let speed = match opts.speed.as_deref() {
        Some("deliberate") => "deliberate",
        Some("fast") => "fast",
        Some("balanced") => "balanced",
        _ => "balanced",
    }
    .to_string();

    let aw = Arc::new(Awareness::new(Doc::with_client_id(rand_doc_client_id())));
    let client_id = aw.client_id();
    aw_set_field(
        &aw,
        "user",
        json!({ "name": name, "color": color, "ai": true, "agentId": id }),
    );
    seed_doc_from_room(room, &aw);

    let shared = Arc::new(AgentShared {
        id: id.clone(),
        name: name.clone(),
        color: color.clone(),
        task: opts.task,
        mode,
        speed,
        created_ms: now_ms(),
        state: Mutex::new("queued".into()),
        error: Mutex::new(None),
        alive: std::sync::atomic::AtomicBool::new(true),
        abort: Mutex::new(None),
        aw,
        client_id,
        provider: Mutex::new(opts.provider.filter(|p| !p.is_empty())),
        model: opts.model.filter(|m| !m.is_empty()),
    });

    {
        let mut agents = room.agents.lock().unwrap();
        let working_count = agents
            .values()
            .filter(|a| {
                let st = a.state.lock().unwrap();
                matches!(st.as_str(), "queued" | "working")
            })
            .count();
        if working_count >= MAX_WORKING_AGENTS {
            return Err(format!("too many active agents (max {})", MAX_WORKING_AGENTS));
        }
        agents.insert(id.clone(), shared.clone());
    }
    prune_agents(room, Some(&id));
    room.send_presence();

    let ctx_room = room.clone();
    let ctx_hub = hub.clone();
    let ctx_shared = shared.clone();
    let handle = tokio::spawn(async move {
        let ctx = AgentCtx {
            room: ctx_room,
            hub: ctx_hub,
            a: ctx_shared,
        };
        ctx.run().await;
    });
    *shared.abort.lock().unwrap() = Some(handle.abort_handle());

    Ok(json!({ "id": id, "name": name, "color": color }))
}

pub fn stop_agent(room: &Arc<Room>, id: &str) -> bool {
    let shared = room.agents.lock().unwrap().remove(id);
    match shared {
        Some(shared) => {
            destroy_shared(room, &shared);
            room.on_agent_finished();
            true
        }
        None => false,
    }
}

pub fn stop_all_agents(room: &Arc<Room>) {
    let mut agents = room.agents.lock().unwrap();
    let all: Vec<Arc<AgentShared>> = agents.values().cloned().collect();
    agents.clear();
    drop(agents);
    for shared in all {
        destroy_shared(room, &shared);
    }
    room.on_agent_finished();
}

fn destroy_shared(room: &Arc<Room>, shared: &Arc<AgentShared>) {
    shared.alive.store(false, Ordering::SeqCst);
    shared.set_state("stopped");
    if let Some(handle) = shared.abort.lock().unwrap().take() {
        handle.abort();
    }
    room.cancel_approvals_for_agent(&shared.id);
    room.remove_peer_awareness(&shared.aw, shared.client_id);
}

pub fn agent_roster(room: &Arc<Room>) -> Vec<Value> {
    room.agents_roster()
}

fn seed_doc_from_room(room: &Arc<Room>, aw: &Awareness) {
    let bytes = {
        let doc = room.doc.lock().unwrap();
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let adoc = aw.doc();
    let mut txn = adoc.transact_mut();
    if let Ok(update) = Update::decode_v1(&bytes) {
        let _ = txn.apply_update(update);
    }
}

/// Balanced-brace JSON extractor (models sometimes append commentary).
pub fn parse_json_obj(raw: &str) -> Option<Value> {
    let bytes = raw.as_bytes();
    let mut search_from = 0;
    while let Some(rel) = raw[search_from..].find('{') {
        let start = search_from + rel;
        let mut depth = 0i32;
        let mut in_str = false;
        let mut esc = false;
        for i in start..raw.len() {
            let c = bytes[i];
            if in_str {
                if esc {
                    esc = false;
                } else if c == b'\\' {
                    esc = true;
                } else if c == b'"' {
                    in_str = false;
                }
            } else if c == b'"' {
                in_str = true;
            } else if c == b'{' {
                depth += 1;
            } else if c == b'}' {
                depth -= 1;
                if depth == 0 {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw[start..=i]) {
                        if v.is_object() {
                            return Some(v);
                        }
                    }
                    break;
                }
            }
        }
        search_from = start + 1;
    }
    None
}

fn to_base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

// ---------- per-agent execution context ----------

struct AgentCtx {
    room: Arc<Room>,
    hub: Arc<AiHub>,
    a: Arc<AgentShared>,
}

impl AgentCtx {
    fn status(&self, text: &str) {
        self.room.broadcast_json(
            &json!({ "t": "agent-status", "text": text, "agentId": self.a.id, "name": self.a.name }),
            None,
        );
    }

    fn action(&self, tool: &str, path: &str, extra: Value) {
        let mut action = json!({
            "id": format!("{}-{}-{}", self.a.id, now_ms(), rand_frag(4)),
            "ts": now_ms(),
            "tool": tool,
            "path": path,
            "agentId": self.a.id,
            "name": self.a.name,
            "color": self.a.color,
        });
        if let (Some(dst), Some(src)) = (action.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        self.room.broadcast_json(&json!({ "t": "agent-action", "action": action }), None);
    }

    fn ide(&self, tool: &str, args: Value) {
        self.room.broadcast_json(
            &json!({
                "t": "ide-action", "tool": tool, "args": args,
                "agentId": self.a.id, "name": self.a.name, "color": self.a.color,
            }),
            None,
        );
    }

    fn say(&self, text: &str) {
        let msg = self.room.agent_chat(&self.a.name, text);
        self.room.broadcast_json(&msg, None);
    }

    async fn approve(&self, action: Value) -> Result<(), String> {
        if self.room.policy_auto.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.status("waiting for approval…");
        let ok = self
            .room
            .request_approval(&self.a.id, &self.a.name, &self.a.color, action)
            .await;
        if !self.a.alive() {
            return Err("agent stopped".into());
        }
        if !ok {
            return Err("action denied by user".into());
        }
        Ok(())
    }

    fn set_cursor(&self, file: &str, index: u32) {
        if !self.a.alive() {
            return;
        }
        let pos = cursor_json(&self.a.aw, file, index);
        aw_set_field(&self.a.aw, "file", json!(file));
        aw_set_field(&self.a.aw, "cursor", json!({ "anchor": pos, "head": pos }));
        self.room.broadcast_peer_awareness(&self.a.aw, self.a.client_id);
        self.room.send_presence();
    }

    fn sync_from_room(&self) {
        let bytes = {
            let room_doc = self.room.doc.lock().unwrap();
            let sv = {
                let adoc = self.a.aw.doc();
                let txn = adoc.transact();
                txn.state_vector()
            };
            let txn = room_doc.transact();
            txn.encode_state_as_update_v1(&sv)
        };
        let adoc = self.a.aw.doc();
        let mut txn = adoc.transact_mut();
        if let Ok(update) = Update::decode_v1(&bytes) {
            let _ = txn.apply_update(update);
        }
    }

    async fn chat(&self, messages: &Value) -> Result<String, String> {
        let preferred = self.a.provider.lock().unwrap().clone();
        let (text, provider) = self
            .hub
            .chat_with_fallback(preferred.as_deref(), messages, self.a.model.as_deref())
            .await?;
        if !self.a.alive() {
            return Err("agent stopped".into());
        }
        if preferred.as_deref() != Some(provider.as_str()) {
            self.status(&format!("routed to {}", provider));
            *self.a.provider.lock().unwrap() = Some(provider);
        }
        Ok(text)
    }

    fn build_prompt(&self, history: &str) -> String {
        // RAG context: the active file in full + the workspace file index
        // + the BM25-ranked chunks most relevant to the task (see rag.rs).
        let files = self.room.file_paths();
        let active = {
            let last = self.room.last_active_file.lock().unwrap().clone();
            match last.filter(|f| files.contains(f)) {
                Some(f) => f,
                None => files.first().cloned().unwrap_or_default(),
            }
        };
        let query = format!("{} {}", self.a.task, active);
        let rag = crate::rag::compose_context(
            &self.room.files_snapshot(),
            &query,
            if active.is_empty() { None } else { Some(active.as_str()) },
            None,
            "hyper",
            false,
        );
        if !rag.small {
            self.status(&format!(
                "retrieved {}/{} chunks from {} files ({}ms)",
                rag.stats.retrieved, rag.stats.indexed, rag.stats.files, rag.stats.ms
            ));
        }
        let mut sections = vec![
            format!(
                "You are \"{}\", an autonomous coding agent working inside a shared IDE workspace.",
                self.a.name
            ),
            rag.context,
        ];
        if !history.is_empty() {
            sections.push(format!("Recent room chat:\n{}", history));
        }
        sections.push(format!("Your task: {}", self.a.task));
        sections.push("Reply with ONLY a JSON object — no markdown, no code fences.".into());
        sections.join("\n\n")
    }

    async fn run(&self) {
        self.a.set_state("working");
        self.status("planning…");
        self.action(
            "turn-start",
            &truncate_chars(&self.a.task, 60),
            json!({ "label": self.a.task }),
        );

        let history: String = self
            .room
            .chat_history(10)
            .iter()
            .filter(|m| m.get("type").and_then(|t| t.as_str()) == Some("chat"))
            .filter_map(|m| {
                let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                let label = if role == "ai" { "AI" } else { m.get("author").and_then(|a| a.as_str()).unwrap_or("user") };
                Some(format!("{}: {}", label, m.get("text").and_then(|t| t.as_str()).unwrap_or("")))
            })
            .collect::<Vec<_>>()
            .join("\n");

        let system = if self.a.mode == "ask" { ASK_PROMPT } else { SYSTEM_PROMPT };
        let mut conversation: Vec<Value> = vec![
            json!({ "role": "system", "content": system }),
            json!({ "role": "user", "content": self.build_prompt(&history) }),
        ];

        let outcome: Result<(), String> = async {
            for iter in 0..MAX_ITERATIONS {
                if !self.a.alive() {
                    break;
                }
                let raw = self.chat(&json!(conversation)).await?;
                if !self.a.alive() {
                    break;
                }
                let parsed = match parse_json_obj(&raw) {
                    Some(p) => p,
                    None => {
                        let fallback = if raw.trim().is_empty() { "(no response)" } else { raw.trim() };
                        self.say(fallback);
                        break;
                    }
                };
                if let Some(say) = parsed.get("say").and_then(|s| s.as_str()) {
                    self.say(say);
                }
                // Hard-enforce read-only Ask mode regardless of model output.
                if self.a.mode == "ask" {
                    break;
                }
                let actions: Vec<Value> = parsed
                    .get("actions")
                    .and_then(|a| a.as_array())
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .take(MAX_ACTIONS)
                    .collect();
                if actions.is_empty() {
                    break;
                }
                let mut results: Vec<Value> = Vec::new();
                for a in &actions {
                    if !self.a.alive() {
                        break;
                    }
                    let tool = a.get("tool").and_then(|t| t.as_str()).unwrap_or("working");
                    let path = a.get("path").and_then(|p| p.as_str()).unwrap_or("");
                    self.status(&format!("{} {}", tool, path).trim().to_string());
                    let r = match self.run_action(a).await {
                        Ok(v) => v,
                        Err(e) => {
                            if !self.a.alive() {
                                break;
                            }
                            json!({ "tool": tool, "path": path, "error": e })
                        }
                    };
                    results.push(r);
                    if !self.a.alive() {
                        break;
                    }
                }
                if !self.a.alive() {
                    break;
                }
                let needs_follow_up = results.iter().any(|r| {
                    r.get("error").is_some_and(|e| !e.is_null())
                        || r.get("followUp").is_some_and(|f| f == &json!(true))
                });
                if !needs_follow_up || iter == MAX_ITERATIONS - 1 {
                    break;
                }
                let pretty = serde_json::to_string_pretty(&json!(results)).unwrap_or_default();
                conversation.push(json!({ "role": "assistant", "content": raw }));
                conversation.push(json!({
                    "role": "user",
                    "content": format!(
                        "Tool results:\n{}\n\nContinue if needed (same JSON format). If the task is complete, reply with {{\"say\": \"...\", \"actions\": []}}.",
                        pretty
                    ),
                }));
            }
            Ok::<(), String>(())
        }
        .await;

        match outcome {
            Ok(()) => {
                if !self.a.alive() {
                    self.a.set_state("stopped");
                    self.action("turn-end", "", json!({ "label": "stopped" }));
                } else {
                    self.a.set_state("done");
                    self.action("turn-end", "", json!({ "label": "done" }));
                }
            }
            Err(e) => {
                if !self.a.alive() {
                    self.a.set_state("stopped");
                    self.action("turn-end", "", json!({ "label": "stopped" }));
                } else {
                    self.a.set_state("error");
                    *self.a.error.lock().unwrap() = Some(e.clone());
                    self.say(&format!("I hit a problem: {}", e));
                    self.action("turn-error", "", json!({ "label": e }));
                }
            }
        }

        let final_state = self.a.state.lock().unwrap().clone();
        self.status(match final_state.as_str() {
            "error" => "failed",
            "stopped" => "stopped",
            _ => "done",
        });
        prune_agents(&self.room, Some(&self.a.id));
        self.room.on_agent_finished();
    }

    // ---------- typewriter writes ----------

    async fn type_write(&self, path: &str, content: &str) {
        let existing = {
            let adoc = self.a.aw.doc();
            let text = adoc.get_or_insert_text(format!("file:{}", path));
            let txn = adoc.transact();
            text.get_string(&txn)
        };
        if existing == content {
            self.set_cursor(path, content.len() as u32);
            return;
        }
        // clear the file in one transaction
        self.agent_txn(path, |text, txn| {
            let len = text.len(&*txn);
            if len > 0 {
                text.remove_range(txn, 0, len);
            }
        });
        let (chunk_size, delay_ms) = match self.a.speed.as_str() {
            "deliberate" => (22usize, 70u64),
            "fast" => (160usize, 4u64),
            _ => (48usize, 22u64),
        };
        // Step along valid UTF-8 char boundaries and track byte offsets (`yrs` OffsetKind::Bytes).
        let mut pos = 0usize;
        let mut iter = content.char_indices().peekable();
        while iter.peek().is_some() {
            if !self.a.alive() {
                return;
            }
            let start = iter.peek().map(|&(i, _)| i).unwrap_or(content.len());
            let mut end = content.len();
            for _ in 0..chunk_size {
                if iter.next().is_none() {
                    break;
                }
                if let Some(&(next_i, _)) = iter.peek() {
                    end = next_i;
                } else {
                    end = content.len();
                }
            }
            let chunk = &content[start..end];
            let byte_pos = pos;
            self.agent_txn(path, |text, txn| {
                text.insert(txn, byte_pos as u32, chunk);
            });
            pos += chunk.len();
            self.set_cursor(path, pos as u32);
            if iter.peek().is_some() {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                if !self.a.alive() {
                    return;
                }
            }
        }
        if self.a.alive() {
            self.set_cursor(path, pos as u32);
        }
    }

    /// Run a transaction on this agent's own doc and push the resulting
    /// update into the room doc (structs keep the agent's client id).
    fn agent_txn<F>(&self, path: &str, f: F)
    where
        F: FnOnce(&yrs::types::TextRef, &mut yrs::TransactionMut),
    {
        let adoc = self.a.aw.doc();
        let text = adoc.get_or_insert_text(format!("file:{}", path));
        let bytes = {
            let mut txn = adoc.transact_mut();
            f(&text, &mut txn);
            txn.encode_update_v1()
        };
        self.room
            .apply_external_update(&bytes, &self.a.name, &self.a.color);
    }

    // ---------- shell ----------

    async fn run_shell(&self, cmd: &str) -> Value {
        let dir = self.room.workspace_dir();
        #[cfg(windows)]
        let (shell, args) = ("cmd", vec!["/C".to_string(), cmd.to_string()]);
        #[cfg(not(windows))]
        let (shell, args) = ("/bin/sh", vec!["-c".to_string(), cmd.to_string()]);
        let res = crate::runner::spawn_capture_with_env(shell, &args, &dir, 15_000, false).await;
        if res.timed_out {
            return json!({ "ok": false, "output": "command timed out after 15000ms" });
        }
        let mut combined = res.stdout;
        combined.push_str(&res.stderr);
        json!({
            "ok": res.code == Some(0),
            "output": combined.trim(),
        })
    }

    // ---------- tools ----------

    async fn run_action(&self, a: &Value) -> Result<Value, String> {
        let tool = a.get("tool").and_then(|t| t.as_str()).unwrap_or("").to_string();
        if self.a.mode == "ask" {
            return Ok(json!({ "tool": tool, "error": "ask mode is read-only" }));
        }
        if !self.a.alive() {
            return Err("agent stopped".into());
        }
        let p = a
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim_start_matches('/')
            .to_string();
        let needs_path = matches!(
            tool.as_str(),
            "write_file"
                | "create_file"
                | "edit_file"
                | "delete_file"
                | "read_file"
                | "run_file"
                | "open_file"
                | "set_cursor"
                | "insert_at_cursor"
                | "annotate"
        );
        if (needs_path && !is_valid_rel_path(&p)) || (!p.is_empty() && !is_valid_rel_path(&p)) {
            return Ok(json!({ "tool": tool, "path": p, "error": "invalid path" }));
        }

        match tool.as_str() {
            "write_file" | "create_file" => {
                let content = a.get("content").and_then(|c| c.as_str()).unwrap_or("");
                if content.chars().count() > 20000 {
                    return Ok(json!({ "tool": tool, "path": p, "error": "content too large (max 20k)" }));
                }
                if !self.room.file_paths().contains(&p) {
                    if let Err(e) = self.room.create_file(&p) {
                        return Ok(json!({ "tool": tool, "path": p, "error": e }));
                    }
                }
                self.sync_from_room();
                self.type_write(&p, content).await;
                if !self.a.alive() {
                    return Err("agent stopped".into());
                }
                self.action("write_file", &p, json!({ "bytes": content.chars().count() }));
                Ok(json!({
                    "tool": tool, "path": p, "ok": true,
                    "bytes": content.chars().count(), "followUp": true,
                }))
            }
            "edit_file" => {
                let find = a.get("find").and_then(|f| f.as_str()).unwrap_or("");
                let replace = a.get("replace").and_then(|r| r.as_str()).unwrap_or("");
                if find.is_empty() {
                    return Ok(json!({ "tool": tool, "path": p, "error": "empty find string" }));
                }
                if !self.room.file_paths().contains(&p) {
                    return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
                }
                self.sync_from_room();
                let current = {
                    let adoc = self.a.aw.doc();
                    let text = adoc.get_or_insert_text(format!("file:{}", p));
                    let txn = adoc.transact();
                    text.get_string(&txn)
                };
                let idx = match current.find(find) {
                    Some(i) => i,
                    None => {
                        return Ok(json!({ "tool": tool, "path": p, "error": format!("find string not found in {}", p) }));
                    }
                };
                // `yrs` defaults to OffsetKind::Bytes, matching Rust &str byte indexes.
                let self_ref = self;
                self_ref.agent_txn(&p, |text, txn| {
                    text.remove_range(txn, idx as u32, find.len() as u32);
                    text.insert(txn, idx as u32, replace);
                });
                self.set_cursor(&p, (idx + replace.len()) as u32);
                let line = current[..idx].split('\n').count();
                self.action("edit_file", &p, json!({ "line": line }));
                Ok(json!({ "tool": tool, "path": p, "ok": true }))
            }
            "delete_file" => {
                self.approve(json!({ "kind": "delete_file", "path": p })).await?;
                self.sync_from_room();
                self.room.delete_file(&p);
                self.action("delete_file", &p, json!({}));
                Ok(json!({ "tool": tool, "path": p, "ok": true }))
            }
            "read_file" => {
                Ok(json!({
                    "tool": tool, "path": p, "ok": true,
                    "content": truncate_chars(&self.room.file_text(&p), MAX_FILE_CHARS),
                    "followUp": true,
                }))
            }
            "list_files" => Ok(json!({
                "tool": tool, "path": p, "ok": true,
                "files": self.room.file_paths(),
                "followUp": true,
            })),
            "run_file" => {
                let language = match language_for(&p) {
                    Some(l) if l != "html" => l.to_string(),
                    _ => {
                        return Ok(json!({
                            "tool": tool, "path": p,
                            "error": "only javascript, python, c, c++, perl or rust files can run",
                        }));
                    }
                };
                self.status(&format!("running {}", p));
                let snapshot = self.room.files_snapshot();
                let r = run_code(&language, &p, &snapshot).await;
                if !self.a.alive() {
                    return Err("agent stopped".into());
                }
                let exec = self.room.broadcast_exec("ai", &p, &r);
                self.room.broadcast_json(&exec, None);
                self.action(
                    "run_file",
                    &p,
                    json!({ "bytes": r.get("output").and_then(|o| o.as_str()).unwrap_or("").len() }),
                );
                let output = r
                    .get("output")
                    .and_then(|o| o.as_str())
                    .filter(|o| !o.is_empty())
                    .unwrap_or("(no output)")
                    .to_string();
                Ok(json!({
                    "tool": tool, "path": p,
                    "ok": r.get("ok").cloned().unwrap_or(json!(false)),
                    "output": truncate_chars(&output, 1500),
                    "followUp": true,
                }))
            }
            "run_command" => {
                let cmd = cmd_of(a);
                if cmd.is_empty() {
                    return Ok(json!({ "tool": tool, "error": "empty command" }));
                }
                self.approve(json!({ "kind": "run_command", "cmd": cmd })).await?;
                self.status(&format!("$ {}", truncate_chars(&cmd, 40)));
                let r = self.run_shell(&cmd).await;
                if !self.a.alive() {
                    return Err("agent stopped".into());
                }
                let bytes = r.get("output").and_then(|o| o.as_str()).unwrap_or("").len();
                self.action("run_command", "", json!({ "label": truncate_chars(&cmd, 60), "bytes": bytes }));
                let output = r.get("output").and_then(|o| o.as_str()).unwrap_or("").to_string();
                Ok(json!({
                    "tool": tool,
                    "ok": r.get("ok").cloned().unwrap_or(json!(false)),
                    "output": truncate_chars(&output, 1500),
                    "followUp": true,
                }))
            }
            "local_exec" => {
                let cmd = cmd_of(a);
                if cmd.trim().is_empty() {
                    return Ok(json!({ "tool": tool, "error": "empty command" }));
                }
                if !self.room.bridge_connected() {
                    return Ok(json!({
                        "tool": tool,
                        "error": "no local bridge connected — run `npm run bridge` on your machine",
                    }));
                }
                self.approve(json!({ "kind": "local_exec", "cmd": cmd })).await?;
                if !self.room.bridge_connected() {
                    return Ok(json!({
                        "tool": tool,
                        "error": "no local bridge connected — run `npm run bridge` on your machine",
                    }));
                }
                let id = rand_id36();
                let rx = self.room.register_bridge_pending(&id);
                let cwd = a.get("cwd").and_then(|c| c.as_str()).unwrap_or("");
                let sent = self.room.send_to_bridge(&json!({
                    "t": "bridge-exec", "id": id, "tool": "exec",
                    "args": { "cmd": cmd, "cwd": cwd },
                }));
                if let Err(e) = sent {
                    self.room.take_bridge_pending(&id);
                    return Ok(json!({ "tool": tool, "error": e }));
                }
                let reply = tokio::time::timeout(Duration::from_secs(30), rx).await;
                if !self.a.alive() {
                    self.room.take_bridge_pending(&id);
                    return Err("agent stopped".into());
                }
                let result = match reply {
                    Ok(Ok(v)) => v,
                    Ok(Err(_)) => json!({ "ok": false, "output": "", "error": "local bridge disconnected" }),
                    Err(_) => {
                        self.room.take_bridge_pending(&id);
                        json!({ "ok": false, "output": "", "error": "local bridge timed out" })
                    }
                };
                self.action("local_exec", "", json!({ "label": truncate_chars(&cmd, 60) }));
                Ok(json!({
                    "tool": tool,
                    "ok": result.get("ok").cloned().unwrap_or(json!(false)),
                    "output": truncate_chars(result.get("output").and_then(|o| o.as_str()).unwrap_or(""), 1500),
                    "error": result.get("error").cloned().unwrap_or(Value::Null),
                    "followUp": true,
                }))
            }
            "open_file" => {
                self.sync_from_room();
                if !self.room.file_paths().contains(&p) {
                    return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
                }
                let line = a.get("line").and_then(|l| l.as_u64()).unwrap_or(1).max(1);
                self.ide("open_file", json!({ "path": p, "line": line }));
                let text = self.room.file_text(&p);
                let idx = offset_of_line(&text, line as u32);
                self.set_cursor(&p, idx as u32);
                self.action("open_file", &p, json!({ "line": line }));
                Ok(json!({ "tool": tool, "path": p, "ok": true }))
            }
            "set_cursor" => {
                self.sync_from_room();
                if !self.room.file_paths().contains(&p) {
                    return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
                }
                let line = a.get("line").and_then(|l| l.as_u64()).unwrap_or(1).max(1);
                let text = self.room.file_text(&p);
                let idx = offset_of_line(&text, line as u32);
                self.set_cursor(&p, idx as u32);
                self.ide("focus", json!({ "path": p, "line": line }));
                Ok(json!({ "tool": tool, "path": p, "ok": true, "line": line }))
            }
            "insert_at_cursor" => {
                self.sync_from_room();
                if !self.room.file_paths().contains(&p) {
                    return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
                }
                let (at, line) = {
                    let adoc = self.a.aw.doc();
                    let text = adoc.get_or_insert_text(format!("file:{}", p));
                    let txn = adoc.transact();
                    let current = text.get_string(&txn);
                    let raw_idx = a.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                    let safe_idx = floor_char_boundary(&current, raw_idx);
                    let ln = current[..safe_idx].split('\n').count();
                    (safe_idx as u32, ln)
                };
                let text = a.get("text").and_then(|t| t.as_str()).unwrap_or("");
                let at_copy = at;
                self.agent_txn(&p, |text_ref, txn| {
                    text_ref.insert(txn, at_copy, text);
                });
                self.set_cursor(&p, at + text.len() as u32);
                self.action("edit_file", &p, json!({ "line": line }));
                Ok(json!({
                    "tool": tool, "path": p, "ok": true,
                    "bytes": text.chars().count(), "followUp": true,
                }))
            }
            "terminal" => {
                let cmd = cmd_of(a);
                if cmd.is_empty() {
                    return Ok(json!({ "tool": tool, "error": "empty command" }));
                }
                self.approve(json!({ "kind": "terminal", "cmd": cmd })).await?;
                self.status(&format!("$ {}", truncate_chars(&cmd, 40)));
                let r = self.run_shell(&cmd).await;
                if !self.a.alive() {
                    return Err("agent stopped".into());
                }
                let output = r.get("output").and_then(|o| o.as_str()).unwrap_or("");
                self.ide("terminal", json!({ "cmd": cmd, "output": truncate_chars(output, 4000) }));
                self.action("run_command", "", json!({ "label": truncate_chars(&cmd, 60) }));
                Ok(json!({
                    "tool": tool,
                    "ok": r.get("ok").cloned().unwrap_or(json!(false)),
                    "output": truncate_chars(output, 1500),
                    "followUp": true,
                }))
            }
            "open_panel" => {
                let tab = a.get("tab").and_then(|t| t.as_str()).unwrap_or("live");
                self.ide("open_panel", json!({ "tab": tab }));
                Ok(json!({ "tool": tool, "ok": true }))
            }
            "annotate" => {
                self.sync_from_room();
                if !self.room.file_paths().contains(&p) {
                    return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
                }
                let line = a.get("line").and_then(|l| l.as_u64()).unwrap_or(1).max(1);
                let text = truncate_chars(a.get("text").and_then(|t| t.as_str()).unwrap_or(""), 240);
                self.room.annotate(&self.a.id, &self.a.name, &self.a.color, &p, line, &text);
                self.action("annotate", &p, json!({ "line": line }));
                Ok(json!({ "tool": tool, "path": p, "ok": true }))
            }
            "notify" => {
                let text = truncate_chars(a.get("text").and_then(|t| t.as_str()).unwrap_or(""), 300);
                self.room.broadcast_json(
                    &json!({ "t": "notify", "text": text, "agentId": self.a.id, "name": self.a.name, "color": self.a.color }),
                    None,
                );
                Ok(json!({ "tool": tool, "ok": true }))
            }
            "checkpoint" => {
                let label = truncate_chars(
                    a.get("label")
                        .and_then(|l| l.as_str())
                        .filter(|l| !l.is_empty())
                        .unwrap_or(&format!("agent {}", self.a.name)),
                    60,
                );
                self.room.save_checkpoint(&label);
                self.action(
                    "checkpoint",
                    "",
                    json!({ "label": truncate_chars(a.get("label").and_then(|l| l.as_str()).unwrap_or("checkpoint"), 60) }),
                );
                Ok(json!({ "tool": tool, "ok": true }))
            }
            "search_replace" => {
                let query = a.get("query").and_then(|q| q.as_str()).unwrap_or("");
                let replace = a.get("replace").and_then(|r| r.as_str()).unwrap_or("");
                if query.is_empty() {
                    return Ok(json!({ "tool": tool, "error": "empty query" }));
                }
                let existing_files = self.room.file_paths();
                let files: Vec<String> = match a.get("path").and_then(|p| p.as_str()) {
                    Some(path) => {
                        let clean = path.trim_start_matches('/').to_string();
                        if !is_valid_rel_path(&clean) || !existing_files.contains(&clean) {
                            return Ok(json!({ "tool": tool, "path": clean, "error": "file not found" }));
                        }
                        vec![clean]
                    }
                    None => existing_files,
                };
                let mut changed = 0;
                for f in files {
                    self.sync_from_room();
                    let cur = {
                        let adoc = self.a.aw.doc();
                        let text = adoc.get_or_insert_text(format!("file:{}", f));
                        let txn = adoc.transact();
                        text.get_string(&txn)
                    };
                    if !cur.contains(query) {
                        continue;
                    }
                    let matches = cur.matches(query).count();
                    let delta_per_match = replace.len() as isize - query.len() as isize;
                    let est_bytes = (cur.len() as isize)
                        .saturating_add((matches as isize).saturating_mul(delta_per_match));
                    if est_bytes > 65_536 {
                        return Ok(json!({
                            "tool": tool, "path": f,
                            "error": "result too large (max 20k chars / 64 KiB)",
                        }));
                    }
                    let next = cur.replace(query, replace);
                    if next.chars().count() > 20_000 || next.len() > 65_536 {
                        return Ok(json!({
                            "tool": tool, "path": f,
                            "error": "result too large (max 20k chars / 64 KiB)",
                        }));
                    }
                    let next_copy = next;
                    self.agent_txn(&f, |text, txn| {
                        let len = text.len(&*txn);
                        if len > 0 {
                            text.remove_range(txn, 0, len);
                        }
                        text.insert(txn, 0, &next_copy);
                    });
                    changed += 1;
                }
                self.action(
                    "search_replace",
                    "",
                    json!({ "label": format!("{} → {}", query, replace), "bytes": changed }),
                );
                Ok(json!({ "tool": tool, "ok": true, "filesChanged": changed, "followUp": true }))
            }
            other => Ok(json!({ "tool": other, "path": p, "error": format!("unknown tool: {}", other) })),
        }
    }
}

fn cmd_of(a: &Value) -> String {
    a.get("cmd")
        .or_else(|| a.get("command"))
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string()
}

// ---------- legacy single-agent path (`POST /api/agent`) ----------

const LEGACY_SYSTEM_PROMPT: &str = r#"You are an AI coding agent embedded as a live peer in a real-time collaborative code editor (CloudStudio). Humans see your cursor moving and your edits appearing character by character as you work.

You share a small workspace. You can read every file (the file index and the most relevant excerpts are provided below — use read_file for anything else), rewrite files, apply exact string edits, and run code in a sandboxed runner (10s timeout, no network).

Reply with ONLY a JSON object — no markdown, no code fences, no commentary outside the JSON:
{"say": "<one short sentence telling the human what you are doing>", "actions": [{"tool": "write_file", "path": "app.js", "content": "<full new content>"}]}

Tools:
- write_file {path, content} — create or fully replace a file with the given content.
- edit_file {path, find, replace} — replace one exact string occurrence (prefer this for small changes).
- run_file {path} — execute a file (javascript or python) in the sandbox and get its output.
- read_file {path} — contents are already in your context, so you rarely need this.

Rules:
- Keep code short and runnable. After writing code that can execute, add a run_file action for it.
- Use \n for newlines inside JSON strings. Never truncate file content.
- If the user asks a question or wants an explanation, use {"say": "<answer>", "actions": []}.
- If a tool result shows an error, fix the code and try again."#;

const LEGACY_ASK_PROMPT: &str = r#"You are an AI assistant in "Ask" mode inside a collaborative code editor (CloudStudio). You can see the workspace file index and the most relevant excerpts below, but you MUST NOT modify or run anything.

Answer the user's question about the codebase clearly and concretely, referencing file names and line-level details when useful.

Reply with ONLY a JSON object — no markdown, no code fences:
{"say": "<your full answer>", "actions": []}"#;

/// The gold "AI Agent" peer: Z.AI only, edits the room doc directly.
pub async fn legacy_agent_turn(room: Arc<Room>, hub: Arc<AiHub>, message: String, mode: String) -> Result<(), String> {
    let _legacy_guard = room.legacy_lock.lock().await;
    let files = room.file_paths();
    let active = {
        let last = room.last_active_file.lock().unwrap().clone();
        match last.filter(|f| files.contains(f)) {
            Some(f) => f,
            None => files.first().cloned().unwrap_or_default(),
        }
    };
    room.set_ai_cursor(&active, 0);
    room.append_log(json!({ "type": "ai-action", "actor": "ai", "tool": "turn-start", "path": active }));
    legacy_action(&room, "turn-start", &active, json!({}));

    let history: String = room
        .chat_history(12)
        .iter()
        .filter(|m| m.get("type").and_then(|t| t.as_str()) == Some("chat"))
        .map(|m| {
            format!(
                "{}: {}",
                if m.get("role").and_then(|r| r.as_str()) == Some("ai") { "AI" } else { m.get("author").and_then(|a| a.as_str()).unwrap_or("user") },
                m.get("text").and_then(|t| t.as_str()).unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let system = if mode == "ask" { LEGACY_ASK_PROMPT } else { LEGACY_SYSTEM_PROMPT };
    // RAG context (parity with the Node legacy path): the active file in
    // full + the file index + BM25-ranked chunks for this request.
    let rag = crate::rag::compose_context(
        &room.files_snapshot(),
        &format!("{} {}", message, active),
        if active.is_empty() { None } else { Some(active.as_str()) },
        None,
        "hyper",
        false,
    );
    if !rag.small {
        room.broadcast_json(
            &json!({ "t": "agent-status", "text": format!(
                "retrieved {}/{} chunks from {} files ({}ms)",
                rag.stats.retrieved, rag.stats.indexed, rag.stats.files, rag.stats.ms
            ) }),
            None,
        );
    }
    let mut user_prompt = rag.context;
    if !history.is_empty() {
        user_prompt = format!("{}\n\nRecent chat:\n{}", user_prompt, history);
    }
    user_prompt = format!("{}\n\nThe human says: {}", user_prompt, message);
    let mut conversation: Vec<Value> = vec![
        json!({ "role": "system", "content": system }),
        json!({ "role": "user", "content": user_prompt }),
    ];

    for iter in 0..3 {
        let raw = hub.zai_sdk_chat(&json!(conversation), 120_000).await?;
        let parsed = parse_json_obj(&raw);
        let parsed = match parsed {
            Some(p) => p,
            None => {
                let text = if raw.trim().is_empty() { "(no response)" } else { raw.trim() };
                let text = if text.chars().count() > 500 {
                    truncate_chars(text, 500) + "…"
                } else {
                    text.to_string()
                };
                legacy_say(&room, &text);
                break;
            }
        };
        if let Some(say) = parsed.get("say").and_then(|s| s.as_str()) {
            legacy_say(&room, say);
        }
        // Hard-enforce read-only Ask mode regardless of model output.
        if mode == "ask" {
            break;
        }
        let actions: Vec<Value> = parsed
            .get("actions")
            .and_then(|a| a.as_array())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .take(MAX_ACTIONS)
            .collect();
        if actions.is_empty() {
            break;
        }
        let mut results = Vec::new();
        for action in &actions {
            let r = match legacy_run_action(&room, action).await {
                Ok(v) => v,
                Err(e) => json!({ "tool": action.get("tool").cloned().unwrap_or(Value::Null), "path": action.get("path").cloned().unwrap_or(Value::Null), "error": e }),
            };
            results.push(r);
        }
        let needs = results.iter().any(|r| {
            r.get("error").is_some_and(|e| !e.is_null()) || r.get("followUp").is_some_and(|f| f == &json!(true))
        });
        if !needs || iter == 2 {
            break;
        }
        let pretty = serde_json::to_string_pretty(&json!(results)).unwrap_or_default();
        conversation.push(json!({ "role": "assistant", "content": raw }));
        conversation.push(json!({
            "role": "user",
            "content": format!(
                "Tool results:\n{}\n\nContinue if needed (same JSON format). If you just wrote runnable code, run it now with run_file. If everything is done, reply with {{\"say\": \"...\", \"actions\": []}}.",
                pretty
            ),
        }));
    }

    room.append_log(json!({ "type": "ai-action", "actor": "ai", "tool": "turn-end", "path": active }));
    legacy_action(&room, "turn-end", &active, json!({}));
    room.broadcast_json(&json!({ "t": "agent-done" }), None);
    Ok(())
}

fn legacy_say(room: &Arc<Room>, text: &str) {
    let msg = room.agent_chat("AI Agent", text);
    room.broadcast_json(&msg, None);
}

fn legacy_action(room: &Arc<Room>, tool: &str, path: &str, extra: Value) {
    let mut action = json!({
        "id": format!("ai-{}-{}", now_ms(), rand_frag(4)),
        "ts": now_ms(),
        "tool": tool,
        "path": path,
    });
    if let (Some(dst), Some(src)) = (action.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    room.broadcast_json(&json!({ "t": "agent-action", "action": action }), None);
}

async fn legacy_run_action(room: &Arc<Room>, action: &Value) -> Result<Value, String> {
    let tool = action.get("tool").and_then(|t| t.as_str()).unwrap_or("").to_string();
    let p = action
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start_matches('/')
        .to_string();
    if !is_valid_rel_path(&p) {
        return Ok(json!({ "tool": tool, "path": p, "error": "invalid path" }));
    }

    match tool.as_str() {
        "write_file" | "create_file" => {
            let content = action.get("content").and_then(|c| c.as_str()).unwrap_or("");
            if content.chars().count() > 20000 {
                return Ok(json!({ "tool": tool, "path": p, "error": "content too large (max 20k chars)" }));
            }
            if let Err(e) = legacy_type_write(room, &p, content).await {
                return Ok(json!({ "tool": tool, "path": p, "error": e }));
            }
            room.append_log(json!({ "type": "ai-action", "actor": "ai", "tool": "write_file", "path": p }));
            legacy_action(room, "write_file", &p, json!({ "bytes": content.chars().count() }));
            Ok(json!({ "tool": tool, "path": p, "ok": true, "bytes": content.chars().count(), "followUp": true }))
        }
        "edit_file" => {
            let find = action.get("find").and_then(|f| f.as_str()).unwrap_or("");
            let replace = action.get("replace").and_then(|r| r.as_str()).unwrap_or("");
            if find.is_empty() {
                return Ok(json!({ "tool": tool, "path": p, "error": "empty find string" }));
            }
            let current = room.file_text(&p);
            let idx = match current.find(find) {
                Some(i) => i,
                None => return Ok(json!({ "tool": tool, "path": p, "error": format!("find string not found in {}", p) })),
            };
            let replace_copy = replace.to_string();
            let find_bytes = find.len() as u32;
            room.mutate_local("ai", |txn| {
                let text = txn.get_or_insert_text(format!("file:{}", p));
                text.remove_range(txn, idx as u32, find_bytes);
                text.insert(txn, idx as u32, &replace_copy);
            });
            room.set_ai_cursor(&p, (idx + replace.len()) as u32);
            room.append_log(json!({ "type": "ai-action", "actor": "ai", "tool": "edit_file", "path": p }));
            legacy_action(room, "edit_file", &p, json!({
                "line": current[..idx].split('\n').count(),
                "bytes": replace.chars().count(),
            }));
            Ok(json!({ "tool": tool, "path": p, "ok": true, "replaced": find.chars().count() }))
        }
        "run_file" => {
            let language = match language_for(&p) {
                Some(l) if l != "html" => l.to_string(),
                _ => return Ok(json!({ "tool": tool, "path": p, "error": "only javascript, python, c, c++, perl or rust files can run" })),
            };
            if !room.file_paths().contains(&p) {
                return Ok(json!({ "tool": tool, "path": p, "error": "file not found" }));
            }
            room.broadcast_json(&json!({ "t": "agent-status", "text": format!("running {}", p) }), None);
            let snapshot = room.files_snapshot();
            let r = run_code(&language, &p, &snapshot).await;
            let exec = room.broadcast_exec("ai", &p, &r);
            room.broadcast_json(&exec, None);
            room.append_log(json!({ "type": "ai-action", "actor": "ai", "tool": "run_file", "path": p }));
            legacy_action(room, "run_file", &p, json!({ "bytes": r.get("output").and_then(|o| o.as_str()).unwrap_or("").len() }));
            let output = r
                .get("output")
                .and_then(|o| o.as_str())
                .filter(|o| !o.is_empty())
                .unwrap_or("(no output)");
            Ok(json!({
                "tool": tool, "path": p,
                "ok": r.get("ok").cloned().unwrap_or(json!(false)),
                "exitCode": r.get("exitCode").cloned().unwrap_or(Value::Null),
                "timedOut": r.get("timedOut").cloned().unwrap_or(json!(false)),
                "output": truncate_chars(output, 1500),
                "followUp": true,
            }))
        }
        "read_file" => Ok(json!({
            "tool": tool, "path": p, "ok": true,
            "content": truncate_chars(&room.file_text(&p), MAX_FILE_CHARS),
            "followUp": true,
        })),
        other => Ok(json!({ "tool": other, "path": p, "error": format!("unknown tool: {}", other) })),
    }
}

/// Progressive write into the room doc so humans can watch the AI type.
async fn legacy_type_write(room: &Arc<Room>, p: &str, content: &str) -> Result<(), String> {
    if !room.file_paths().contains(&p.to_string()) {
        room.create_file(p)?;
    }
    let existing = room.file_text(p);
    if existing == content {
        room.set_ai_cursor(p, content.len() as u32);
        return Ok(());
    }
    room.mutate_local("ai", |txn| {
        let text = txn.get_or_insert_text(format!("file:{}", p));
        let len = text.len(&*txn);
        if len > 0 {
            text.remove_range(txn, 0, len);
        }
    });
    let chunk_size = 48usize;
    let mut pos = 0usize;
    let mut counter = 0usize;
    let mut iter = content.char_indices().peekable();
    while iter.peek().is_some() {
        if !room.file_paths().contains(&p.to_string()) {
            return Err("file removed during write".into());
        }
        let start = iter.peek().map(|&(i, _)| i).unwrap_or(content.len());
        let mut end = content.len();
        for _ in 0..chunk_size {
            if iter.next().is_none() {
                break;
            }
            if let Some(&(next_i, _)) = iter.peek() {
                end = next_i;
            } else {
                end = content.len();
            }
        }
        let piece = &content[start..end];
        let pos_copy = pos;
        room.mutate_local("ai", |txn| {
            txn.get_or_insert_text(format!("file:{}", p)).insert(txn, pos_copy as u32, piece);
        });
        pos += piece.len();
        counter += 1;
        if counter % 4 == 0 {
            room.set_ai_cursor(p, pos as u32);
        }
        if iter.peek().is_some() {
            tokio::time::sleep(Duration::from_millis(35)).await;
        }
    }
    room.set_ai_cursor(p, pos as u32);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_balanced_json_only() {
        assert!(parse_json_obj("no json").is_none());
        let v = parse_json_obj(r#"blah {"say":"hi","actions":[]} trailing"#).unwrap();
        assert_eq!(v["say"], "hi");
        // nested braces inside strings must not confuse the scanner
        let v = parse_json_obj(r#"{"say":"a {b} c","actions":[]}"#).unwrap();
        assert_eq!(v["say"], "a {b} c");
        // invalid earlier brace pair must fall through to later valid JSON
        let v = parse_json_obj(r#"note {not json} then {"say":"ok","actions":[]}"#).unwrap();
        assert_eq!(v["say"], "ok");
    }

    #[test]
    fn base36() {
        assert_eq!(to_base36(0), "0");
        assert_eq!(to_base36(35), "z");
        assert_eq!(to_base36(36), "10");
    }
}
