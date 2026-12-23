// Global application state: room registry, config paths, AI hub, auth,
// per-IP rate limiting and websocket slot accounting.

use crate::ai::AiHub;
use crate::auth::Auth;
use crate::room::Room;
use crate::util::sanitize_room;
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

pub struct AppState {
    pub rooms: RwLock<HashMap<String, Arc<Room>>>,
    pub data_dir: PathBuf,
    pub out_dir: PathBuf,
    pub root: PathBuf,
    pub ai: Arc<AiHub>,
    pub auth: Auth,
    conn_counter: AtomicU64,
    pub started: Instant,
    rate: Mutex<HashMap<IpAddr, VecDeque<u64>>>,
    ws_slots: Mutex<HashMap<IpAddr, usize>>,
}

const RATE_LIMIT: usize = 240; // requests per window per IP
const RATE_WINDOW_MS: u64 = 10_000;
const WS_SLOTS_PER_IP: usize = 24;

impl AppState {
    pub fn new(data_dir: PathBuf, out_dir: PathBuf, root: PathBuf) -> Arc<AppState> {
        let _ = std::fs::create_dir_all(&data_dir);
        Arc::new(AppState {
            rooms: RwLock::new(HashMap::new()),
            ai: Arc::new(AiHub::new(&data_dir, root.clone())),
            auth: Auth::new(&data_dir),
            data_dir,
            out_dir,
            root,
            conn_counter: AtomicU64::new(1),
            started: Instant::now(),
            rate: Mutex::new(HashMap::new()),
            ws_slots: Mutex::new(HashMap::new()),
        })
    }

    pub fn ai_ref(&self) -> &Arc<AiHub> {
        &self.ai
    }

    pub fn get_room(self: &Arc<Self>, raw: &str) -> Arc<Room> {
        let name = sanitize_room(raw);
        {
            let rooms = self.rooms.read().unwrap();
            if let Some(room) = rooms.get(&name) {
                return room.clone();
            }
        }
        let mut rooms = self.rooms.write().unwrap();
        if let Some(room) = rooms.get(&name) {
            return room.clone();
        }
        let room = Room::create(&name, &self.data_dir);
        rooms.insert(name, room.clone());
        room
    }

    pub fn room_count(&self) -> usize {
        self.rooms.read().unwrap().len()
    }

    pub fn next_conn_id(&self) -> u64 {
        self.conn_counter.fetch_add(1, Ordering::SeqCst)
    }

    pub fn check_rate(&self, ip: IpAddr) -> bool {
        let now = crate::util::now_ms();
        let mut map = self.rate.lock().unwrap();
        let window = map.entry(ip).or_default();
        while let Some(&oldest) = window.front() {
            if now.saturating_sub(oldest) > RATE_WINDOW_MS {
                window.pop_front();
            } else {
                break;
            }
        }
        if window.len() >= RATE_LIMIT {
            return false;
        }
        window.push_back(now);
        // opportunistic map cleanup
        if map.len() > 4096 {
            map.retain(|_, v| !v.is_empty());
        }
        true
    }

    pub fn ws_slot_available(&self, ip: IpAddr) -> bool {
        let mut slots = self.ws_slots.lock().unwrap();
        let count = slots.entry(ip).or_insert(0);
        if *count >= WS_SLOTS_PER_IP {
            return false;
        }
        *count += 1;
        true
    }

    pub fn release_ws_slot(&self, ip: IpAddr) {
        let mut slots = self.ws_slots.lock().unwrap();
        if let Some(count) = slots.get_mut(&ip) {
            *count = count.saturating_sub(1);
        }
    }
}
