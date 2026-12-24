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
    pub scrypt_sem: Arc<tokio::sync::Semaphore>,
    pub run_sem: Arc<tokio::sync::Semaphore>,
    conn_counter: AtomicU64,
    pub started: Instant,
    rate: Mutex<HashMap<IpAddr, VecDeque<u64>>>,
    ws_slots: Mutex<HashMap<IpAddr, usize>>,
}

const RATE_LIMIT: usize = 240; // requests per window per IP
const RATE_WINDOW_MS: u64 = 10_000;
const RATE_MAP_SOFT_CAP: usize = 4096;
const RATE_MAP_HARD_CAP: usize = 16_384;
const MAX_CACHED_ROOMS: usize = 200;
const WS_SLOTS_PER_IP: usize = 24;

impl AppState {
    pub fn new(data_dir: PathBuf, out_dir: PathBuf, root: PathBuf) -> Arc<AppState> {
        let _ = std::fs::create_dir_all(&data_dir);
        Arc::new(AppState {
            rooms: RwLock::new(HashMap::new()),
            ai: Arc::new(AiHub::new(&data_dir, root.clone())),
            auth: Auth::new(&data_dir),
            scrypt_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            run_sem: Arc::new(tokio::sync::Semaphore::new(4)),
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

    pub fn get_room(self: &Arc<Self>, raw: &str) -> Result<Arc<Room>, String> {
        let name = sanitize_room(raw);
        {
            let rooms = self.rooms.read().unwrap();
            if let Some(room) = rooms.get(&name) {
                room.touch();
                return Ok(room.clone());
            }
        }
        let mut rooms = self.rooms.write().unwrap();
        if let Some(room) = rooms.get(&name) {
            room.touch();
            return Ok(room.clone());
        }
        if rooms.len() >= MAX_CACHED_ROOMS {
            let mut idle: Vec<(u64, String)> = rooms
                .iter()
                .filter(|(_, r)| r.is_idle())
                .map(|(k, r)| (r.last_touch(), k.clone()))
                .collect();
            idle.sort_by_key(|(ts, _)| *ts);
            for (_, k) in idle {
                if rooms.len() < MAX_CACHED_ROOMS {
                    break;
                }
                rooms.remove(&k);
            }
        }
        if rooms.len() >= MAX_CACHED_ROOMS {
            return Err("too many active rooms".into());
        }
        let room = Room::create(&name, &self.data_dir)?;
        rooms.insert(name, room.clone());
        Ok(room)
    }

    pub fn room_count(&self) -> usize {
        self.rooms.read().unwrap().len()
    }

    pub fn next_conn_id(&self) -> u64 {
        self.conn_counter.fetch_add(1, Ordering::SeqCst)
    }

    pub fn check_rate(&self, ip: IpAddr) -> bool {
        let now = self.started.elapsed().as_millis() as u64;
        let mut map = self.rate.lock().unwrap();
        if !map.contains_key(&ip) && map.len() >= RATE_MAP_SOFT_CAP {
            map.retain(|_, v| {
                v.back()
                    .map(|&newest| now.saturating_sub(newest) <= RATE_WINDOW_MS)
                    .unwrap_or(false)
            });
        }
        if !map.contains_key(&ip) && map.len() >= RATE_MAP_HARD_CAP {
            return false;
        }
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
        true
    }

    pub fn acquire_ws_slot(self: &Arc<Self>, ip: IpAddr) -> Option<WsSlotGuard> {
        let mut slots = self.ws_slots.lock().unwrap();
        let count = slots.entry(ip).or_insert(0);
        if *count >= WS_SLOTS_PER_IP {
            return None;
        }
        *count += 1;
        Some(WsSlotGuard {
            app: self.clone(),
            ip,
        })
    }

    pub fn release_ws_slot(&self, ip: IpAddr) {
        let mut slots = self.ws_slots.lock().unwrap();
        if let Some(count) = slots.get_mut(&ip) {
            if *count <= 1 {
                slots.remove(&ip);
            } else {
                *count -= 1;
            }
        }
    }
}

/// RAII guard that releases an IP's WebSocket slot even if an upgrade is dropped.
pub struct WsSlotGuard {
    app: Arc<AppState>,
    ip: IpAddr,
}

impl Drop for WsSlotGuard {
    fn drop(&mut self) {
        self.app.release_ws_slot(self.ip);
    }
}
