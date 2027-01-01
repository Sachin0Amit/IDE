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
    pub ai: Arc<AiHub>,
    pub auth: Auth,
    pub scrypt_sem: Arc<tokio::sync::Semaphore>,
    pub run_sem: Arc<tokio::sync::Semaphore>,
    conn_counter: AtomicU64,
    pub started: Instant,
    rate: Mutex<HashMap<IpAddr, VecDeque<u64>>>,
    ws_slots: Mutex<HashMap<IpAddr, usize>>,
    /// Serializes cold room creation (JSONL parse + replay) on its own mutex
    /// — never on the registry write lock, so loading a large room's history
    /// cannot stall unrelated room traffic.
    creating: Mutex<()>,
}

const RATE_LIMIT: usize = 240; // requests per window per IP
const RATE_WINDOW_MS: u64 = 10_000;
const RATE_MAP_SOFT_CAP: usize = 4096;
const RATE_MAP_HARD_CAP: usize = 16_384;
const MAX_CACHED_ROOMS: usize = 200;
const WS_SLOTS_PER_IP: usize = 24;

impl AppState {
    pub fn new(data_dir: PathBuf, root: PathBuf) -> Arc<AppState> {
        let _ = std::fs::create_dir_all(&data_dir);
        Arc::new(AppState {
            rooms: RwLock::new(HashMap::new()),
            ai: Arc::new(AiHub::new(&data_dir, root)),
            auth: Auth::new(&data_dir),
            scrypt_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            run_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            data_dir,
            conn_counter: AtomicU64::new(1),
            started: Instant::now(),
            rate: Mutex::new(HashMap::new()),
            ws_slots: Mutex::new(HashMap::new()),
            creating: Mutex::new(()),
        })
    }

    pub fn ai_ref(&self) -> &Arc<AiHub> {
        &self.ai
    }

    /// Async entry point for request handlers. Hot path (registry hit) runs
    /// inline; a cold open — the sync JSONL parse + history replay inside
    /// Room::create — is offloaded to the blocking thread pool. Without the
    /// offload, every concurrent cold open pins one tokio worker for the
    /// whole load, and on a machine with few cores two or three simultaneous
    /// opens can stall all live traffic (WS ingest, run checks) for tens of
    /// milliseconds at a time. Cold opens stay serialized by the same
    /// `creating` mutex; waiting creators now park on blocking threads
    /// instead of occupying async workers.
    pub async fn get_room_async(self: &Arc<Self>, raw: &str) -> Result<Arc<Room>, String> {
        let name = sanitize_room(raw);
        {
            let rooms = self.rooms.read().unwrap();
            if let Some(room) = rooms.get(&name) {
                room.touch();
                return Ok(room.clone());
            }
        }
        let app = Arc::clone(self);
        tokio::task::spawn_blocking(move || app.get_room(&name))
            .await
            .map_err(|e| format!("room loader failed: {e}"))?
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
        // Cold path. Room::create parses and replays the room's whole JSONL
        // history — under the registry write lock that used to block every
        // other get_room for the entire load. Creation is serialized on its
        // own mutex instead (same concurrency between creators as before)
        // while the registry itself stays open for reads.
        let _creating = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut rooms = self.rooms.write().unwrap();
            if let Some(room) = rooms.get(&name) {
                room.touch();
                return Ok(room.clone());
            }
            if rooms.len() >= MAX_CACHED_ROOMS {
                Self::evict_oldest_idle(&mut rooms);
            }
            if rooms.len() >= MAX_CACHED_ROOMS {
                return Err("too many active rooms".into());
            }
        }
        let room = Room::create(&name, &self.data_dir)?;
        let mut rooms = self.rooms.write().unwrap();
        if let Some(existing) = rooms.get(&name) {
            // A concurrent creation won the race while we were loading.
            existing.touch();
            return Ok(existing.clone());
        }
        if rooms.len() >= MAX_CACHED_ROOMS {
            Self::evict_oldest_idle(&mut rooms);
            if rooms.len() >= MAX_CACHED_ROOMS {
                return Err("too many active rooms".into());
            }
        }
        rooms.insert(name, room.clone());
        Ok(room)
    }

    /// Evict oldest-idle rooms until under the cap: one allocation-free O(n)
    /// min-scan per eviction (repeated at most a few times) replaces the old
    /// collect-everything + full sort of all idle rooms.
    fn evict_oldest_idle(rooms: &mut HashMap<String, Arc<Room>>) {
        while rooms.len() >= MAX_CACHED_ROOMS {
            let mut oldest: Option<(u64, String)> = None;
            for (k, r) in rooms.iter() {
                if !r.is_idle() {
                    continue;
                }
                let ts = r.last_touch();
                let pick = match &oldest {
                    Some((best, _)) => ts < *best,
                    None => true,
                };
                if pick {
                    oldest = Some((ts, k.clone()));
                }
            }
            match oldest {
                Some((_, k)) => {
                    rooms.remove(&k);
                }
                None => break,
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cs-state-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn get_room_async_offloads_cold_open_and_dedupes() {
        let dir = temp_dir("cold");
        let app = AppState::new(dir.clone(), PathBuf::from("."));
        // First call goes through the blocking-pool cold path.
        let room = app.get_room_async("unit-a").await.expect("cold open");
        assert_eq!(room.name, "unit-a");
        // Second call must hit the registry (same Arc) without recreating.
        let again = app.get_room_async("unit-a").await.expect("warm hit");
        assert!(Arc::ptr_eq(&room, &again));
        // Concurrent cold opens of the same room dedupe to one instance.
        let (r1, r2) = tokio::join!(
            app.get_room_async("unit-b"),
            app.get_room_async("unit-b")
        );
        let r1 = r1.expect("open b");
        let r2 = r2.expect("open b again");
        assert!(Arc::ptr_eq(&r1, &r2), "concurrent opens share one Room");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
