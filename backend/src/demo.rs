// Simulated collaborators ("demo peers"). Each bot owns a real Y.Doc kept
// in sync with the room doc; when it types, its structs are pushed into the
// shared document with the bot's own client id, so every viewer sees a
// genuinely distinct author: coloured cursor, name label, per-author
// highlights — exactly like a second browser tab.

use crate::aw::{aw_set_field, cursor_json};
use crate::room::Room;
use crate::util::rand_doc_client_id;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use yrs::sync::awareness::Awareness;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

const BOT_DEFS: [(&str, &str); 3] = [
    ("Nova", "#22d3ee"),
    ("Kai", "#f472b6"),
    ("Mira", "#a3e635"),
];

const NOTES: [&str; 6] = [
    "reviewing this block",
    "double-checking the edge case",
    "tidying the naming here",
    "adding a note for the team",
    "verifying the return path",
    "checking the null case",
];

pub struct BotHandle {
    pub name: String,
    pub color: String,
    pub aw: Arc<Awareness>,
    pub client_id: u64,
    pub alive: Arc<AtomicBool>,
    pub task: tokio::task::JoinHandle<()>,
}

fn comment_for(ext: &str, text: &str) -> Option<String> {
    match ext {
        "py" => Some(format!("# {}", text)),
        "html" | "htm" => Some(format!("<!-- {} -->", text)),
        "md" => Some(format!("> {}", text)),
        "json" => None,
        _ => Some(format!("// {}", text)),
    }
}

pub fn start_demo(room: &Arc<Room>, count: Option<u64>) -> Vec<String> {
    stop_demo(room);
    let n = count.unwrap_or(3).clamp(1, 3) as usize;
    let mut names = Vec::new();
    for def in BOT_DEFS.iter().take(n) {
        let aw = Arc::new(Awareness::new(Doc::with_client_id(rand_doc_client_id())));
        let client_id = aw.client_id();
        aw_set_field(
            &aw,
            "user",
            json!({ "name": def.0, "color": def.1, "ai": false, "bot": true }),
        );
        let bytes = {
            let doc = room.doc.lock().unwrap();
            let txn = doc.transact();
            txn.encode_state_as_update_v1(&StateVector::default())
        };
        {
            let bdoc = aw.doc();
            let mut txn = bdoc.transact_mut();
            if let Ok(update) = Update::decode_v1(&bytes) {
                let _ = txn.apply_update(update);
            }
        }
        let alive = Arc::new(AtomicBool::new(true));
        let bot = Bot {
            room: room.clone(),
            name: def.0.to_string(),
            color: def.1.to_string(),
            aw: aw.clone(),
            client_id,
            alive: alive.clone(),
            edits: 0,
            file: None,
            last: None,
        };
        let task = tokio::spawn(bot_loop(bot));
        room.bots.lock().unwrap().insert(
            def.0.to_string(),
            BotHandle {
                name: def.0.to_string(),
                color: def.1.to_string(),
                aw,
                client_id,
                alive,
                task,
            },
        );
        names.push(def.0.to_string());
    }
    room.append_log(json!({ "type": "system", "text": format!("{} simulated peers joined", n) }));
    room.send_presence();
    names
}

pub fn stop_demo(room: &Arc<Room>) {
    let mut bots = room.bots.lock().unwrap();
    let handles: Vec<BotHandle> = bots.drain().map(|(_, b)| b).collect();
    drop(bots);
    for bot in handles {
        bot.alive.store(false, Ordering::SeqCst);
        bot.task.abort();
        room.remove_peer_awareness(&bot.aw, bot.client_id);
    }
    room.send_presence();
}

struct Bot {
    room: Arc<Room>,
    name: String,
    color: String,
    aw: Arc<Awareness>,
    client_id: u64,
    alive: Arc<AtomicBool>,
    edits: u32,
    file: Option<String>,
    last: Option<(String, String)>,
}

fn sync_from_room(bot: &Bot) {
    let bytes = {
        let room_doc = bot.room.doc.lock().unwrap();
        let sv = {
            let bdoc = bot.aw.doc();
            let txn = bdoc.transact();
            txn.state_vector()
        };
        let txn = room_doc.transact();
        txn.encode_state_as_update_v1(&sv)
    };
    let bdoc = bot.aw.doc();
    let mut txn = bdoc.transact_mut();
    if let Ok(update) = Update::decode_v1(&bytes) {
        let _ = txn.apply_update(update);
    }
}

fn set_cursor(bot: &Bot, file: &str, index: u32) {
    let pos = cursor_json(&bot.aw, file, index);
    aw_set_field(&bot.aw, "file", json!(file));
    aw_set_field(&bot.aw, "cursor", json!({ "anchor": pos, "head": pos }));
    bot.room.broadcast_peer_awareness(&bot.aw, bot.client_id);
    bot.room.send_presence();
}

fn bot_txn<F>(bot: &Bot, path: &str, f: F)
where
    F: FnOnce(&yrs::types::TextRef, &mut yrs::TransactionMut),
{
    let bdoc = bot.aw.doc();
    let text = bdoc.get_or_insert_text(format!("file:{}", path));
    let bytes = {
        let mut txn = bdoc.transact_mut();
        f(&text, &mut txn);
        txn.encode_update_v1()
    };
    bot.room.apply_external_update(&bytes, &bot.name, &bot.color);
}

async fn type_line(bot: &mut Bot, file: &str, index: u32, text: &str) {
    let mut pos = index;
    for (i, ch) in text.chars().enumerate() {
        if !bot.alive.load(Ordering::SeqCst) {
            return;
        }
        let piece = ch.to_string();
        bot_txn(bot, file, |text_ref, txn| {
            text_ref.insert(txn, pos, &piece);
        });
        pos += piece.len() as u32;
        if i % 3 == 0 {
            set_cursor(bot, file, pos);
        }
        let jitter = rand::Rng::gen_range(&mut rand::thread_rng(), 34.0..74.0);
        tokio::time::sleep(Duration::from_millis(jitter as u64)).await;
    }
    if bot.alive.load(Ordering::SeqCst) {
        set_cursor(bot, file, pos);
    }
}

async fn bot_loop(mut bot: Bot) {
    let initial = rand::Rng::gen_range(&mut rand::thread_rng(), 1200.0..3700.0);
    tokio::time::sleep(Duration::from_millis(initial as u64)).await;
    while bot.alive.load(Ordering::SeqCst) {
        sync_from_room(&bot);
        let files = bot.room.file_paths();
        let picked = if files.is_empty() {
            None
        } else {
            let idx = rand::Rng::gen_range(&mut rand::thread_rng(), 0..files.len());
            Some(files[idx].clone())
        };
        if let Some(file) = picked.as_ref() {
            {
                let ext = file
                    .rsplit_once('.')
                    .map(|(_, ext)| ext)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                bot.file = Some(file.clone());

                // retire this bot's previous note (insert -> delete rhythm)
                if let Some((last_path, last_text)) = bot.last.take() {
                    let current = {
                        let bdoc = bot.aw.doc();
                        let text = bdoc.get_or_insert_text(format!("file:{}", last_path));
                        let txn = bdoc.transact();
                        text.get_string(&txn)
                    };
                    if let Some(at) = current.find(last_text.as_str()) {
                        set_cursor(&bot, &last_path, at as u32);
                        let len = last_text.len() as u32;
                        let path_clone = last_path.clone();
                        bot_txn(&bot, &path_clone, |text_ref, txn| {
                            text_ref.remove_range(txn, at as u32, len);
                        });
                    }
                }

                // Re-read after possibly deleting previous note in the same file.
                sync_from_room(&bot);
                if !bot.room.file_paths().contains(file) {
                    continue;
                }
                let text = bot.room.file_text(file);

                if bot.edits < 10 && ext != "json" {
                    let note_text = format!(
                        "{}: {}",
                        bot.name,
                        NOTES[rand::Rng::gen_range(&mut rand::thread_rng(), 0..NOTES.len())]
                    );
                    if let Some(note) = comment_for(&ext, &note_text) {
                        let prefix = if text.is_empty() || text.ends_with('\n') {
                            ""
                        } else {
                            "\n"
                        };
                        let payload = format!("{}{}\n", prefix, note);
                        let at = text.len() as u32;
                        if bot.alive.load(Ordering::SeqCst) {
                            set_cursor(&bot, file, at);
                        }
                        let file_clone = file.clone();
                        type_line(&mut bot, &file_clone, at, &payload).await;
                        bot.last = Some((file.clone(), payload));
                        bot.edits += 1;
                    }
                } else if !text.is_empty() && bot.alive.load(Ordering::SeqCst) {
                    let len = text.chars().count();
                    let ci = rand::Rng::gen_range(&mut rand::thread_rng(), 0..len.max(1));
                    let byte_idx = text
                        .char_indices()
                        .nth(ci)
                        .map(|(i, _)| i)
                        .unwrap_or(0) as u32;
                    set_cursor(&bot, file, byte_idx);
                }
            }
        }
        let pause = rand::Rng::gen_range(&mut rand::thread_rng(), 9000.0..16000.0);
        tokio::time::sleep(Duration::from_millis(pause as u64)).await;
    }
}

