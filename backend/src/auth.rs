// Accounts: username + password with scrypt hashing (same file format as the
// Node implementation, so existing `data/users.json` files keep working),
// plus HMAC-signed session cookies backed by a persisted session registry
// (revocation on logout, survives restarts) and login throttling.

use crate::util::{
    atomic_write_secret_json, b64url_decode, b64url_encode, constant_time_eq, hex_decode,
    hex_encode, now_ms, read_json_file,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

pub const SESSION_COOKIE: &str = "cloudstudio-session";
const SESSION_MAX_AGE: u64 = 60 * 60 * 24 * 14;
const COLORS: [&str; 8] = [
    "#4c8dff", "#9d7cff", "#4fb286", "#e08e45", "#d16a86", "#56b6c2", "#c678dd", "#7fbf7f",
];
const MAX_NAME: usize = 24;
const MIN_PASS: usize = 8;
const MAX_PASS: usize = 1024;
const MAX_USERS: usize = 10_000;
// New password hashes use scrypt N=2^15, r=8, p=1. Existing records without
// explicit parameters are verified with the historical N=2^14 default.
const SCRYPT_LOG_N: u8 = 15;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const LEGACY_LOG_N: u8 = 14;
const MAX_SESSIONS: usize = 2000;
const MAX_SESSIONS_PER_USER: usize = 20;
const LOGIN_MAX_FAILURES: u32 = 5;
const LOGIN_LOCK_MS: u64 = 15 * 60 * 1000;
const THROTTLE_MAP_CAP: usize = 4096;

type HmacSha256 = Hmac<Sha256>;

pub struct Auth {
    users_path: PathBuf,
    sessions_path: PathBuf,
    secret: Vec<u8>,
    cookie_secure: bool,
    users: RwLock<Map<String, Value>>,
    sessions: Mutex<Map<String, Value>>,
    save_lock: Mutex<()>,
    sessions_lock: Mutex<()>,
    throttle: Mutex<HashMap<String, (u32, u64)>>,
}

impl Auth {
    pub fn new(data_dir: &Path) -> Self {
        let users_path = data_dir.join("users.json");
        let sessions_path = data_dir.join("sessions.json");
        let loaded = read_json_file(&users_path)
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let now = now_ms();
        let mut sessions = Map::new();
        if let Some(sessions_obj) = read_json_file(&sessions_path)
            .and_then(|v| v.get("sessions").and_then(|s| s.as_object()).cloned())
        {
            for (jti, rec) in sessions_obj {
                let exp = rec.get("exp").and_then(|e| e.as_u64()).unwrap_or(0);
                let valid_user = rec
                    .get("u")
                    .and_then(|u| u.as_str())
                    .map(|u| loaded.contains_key(u))
                    .unwrap_or(false);
                if exp > now && valid_user {
                    sessions.insert(jti, rec);
                }
            }
        }
        let cookie_secure = std::env::var("CS_COOKIE_SECURE")
            .map(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        Auth {
            users_path,
            sessions_path,
            secret: Self::load_or_create_secret(data_dir),
            cookie_secure,
            users: RwLock::new(loaded),
            sessions: Mutex::new(sessions),
            save_lock: Mutex::new(()),
            sessions_lock: Mutex::new(()),
            throttle: Mutex::new(HashMap::new()),
        }
    }

    fn load_or_create_secret(data_dir: &Path) -> Vec<u8> {
        let path = data_dir.join("session-secret");
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Some(bytes) = hex_decode(text.trim()) {
                if bytes.len() >= 32 {
                    return bytes;
                }
            }
        }
        use rand::RngCore;
        let mut secret = vec![0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut secret);
        let _ = std::fs::create_dir_all(data_dir);
        let hex = hex_encode(&secret);
        let tmp = path.with_file_name(format!(".session-secret.{}.tmp", crate::util::rand_u64()));
        let write_res = (|| -> std::io::Result<()> {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp)?;
            use std::io::Write;
            f.write_all(hex.as_bytes())?;
            f.sync_all()?;
            drop(f);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            std::fs::rename(&tmp, &path)
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        secret
    }

    fn save(&self) -> Result<(), String> {
        let _guard = self.save_lock.lock().unwrap();
        let snapshot = self.users.read().unwrap().clone();
        atomic_write_secret_json(&self.users_path, &Value::Object(snapshot))
            .map_err(|e| format!("failed to save users: {}", e))
    }

    fn save_sessions(&self) {
        let _guard = self.sessions_lock.lock().unwrap();
        let snapshot = self.sessions.lock().unwrap().clone();
        if let Err(e) =
            atomic_write_secret_json(&self.sessions_path, &json!({ "sessions": snapshot }))
        {
            tracing::warn!("failed to persist sessions: {}", e);
        }
    }

    // ---------- credentials ----------

    fn hash_password_params(
        password: &str,
        salt: &[u8],
        log_n: u8,
        r: u32,
        p: u32,
    ) -> Option<String> {
        let params = scrypt::Params::new(log_n, r, p, 32).ok()?;
        let mut out = [0u8; 32];
        scrypt::scrypt(password.as_bytes(), salt, &params, &mut out).ok()?;
        Some(hex_encode(&out))
    }

    fn record_params(rec: &Value) -> (u8, u32, u32) {
        let log_n = rec
            .get("logN")
            .and_then(|v| v.as_u64())
            .filter(|n| (10..=17).contains(n))
            .map(|n| n as u8)
            .unwrap_or(LEGACY_LOG_N);
        let r = rec
            .get("r")
            .and_then(|v| v.as_u64())
            .filter(|r| (1..=16).contains(r))
            .map(|r| r as u32)
            .unwrap_or(8);
        let p = rec
            .get("p")
            .and_then(|v| v.as_u64())
            .filter(|p| (1..=4).contains(p))
            .map(|p| p as u32)
            .unwrap_or(1);
        (log_n, r, p)
    }

    fn throttle_key(username: &str, ip: Option<IpAddr>) -> String {
        format!(
            "{}|{}",
            ip.map(|i| i.to_string()).unwrap_or_default(),
            username.trim().to_ascii_lowercase()
        )
    }

    fn is_throttled(&self, key: &str) -> bool {
        let now = now_ms();
        let map = self.throttle.lock().unwrap();
        map.get(key)
            .map(|(count, last)| {
                *count >= LOGIN_MAX_FAILURES && now.saturating_sub(*last) < LOGIN_LOCK_MS
            })
            .unwrap_or(false)
    }

    fn record_failure(&self, key: &str) {
        let now = now_ms();
        let mut map = self.throttle.lock().unwrap();
        if map.len() >= THROTTLE_MAP_CAP && !map.contains_key(key) {
            map.retain(|_, (_, last)| now.saturating_sub(*last) < LOGIN_LOCK_MS);
            if map.len() >= THROTTLE_MAP_CAP {
                map.clear();
            }
        }
        let entry = map.entry(key.to_string()).or_insert((0, now));
        if now.saturating_sub(entry.1) > LOGIN_LOCK_MS {
            *entry = (0, now);
        }
        entry.0 = entry.0.saturating_add(1);
        entry.1 = now;
    }

    pub fn register(&self, username: &str, password: &str) -> Result<Value, String> {
        let name = username.trim();
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
        {
            return Err("Username: letters, numbers, _ . - only".into());
        }
        if name.len() > MAX_NAME {
            return Err(format!("Username: max {} characters", MAX_NAME));
        }
        if password.len() < MIN_PASS {
            return Err(format!("Password: at least {} characters", MIN_PASS));
        }
        if password.len() > MAX_PASS {
            return Err(format!("Password: max {} bytes", MAX_PASS));
        }
        {
            let store = self.users.read().unwrap();
            if store.contains_key(name) {
                return Err("That username is taken".into());
            }
            if store.len() >= MAX_USERS {
                return Err("User limit reached".into());
            }
        }
        // Run expensive scrypt hashing outside the users lock.
        let salt = hex_encode(&rand::random::<[u8; 16]>());
        let hash = Self::hash_password_params(
            password,
            &hex_decode(&salt).ok_or_else(|| "salt failure".to_string())?,
            SCRYPT_LOG_N,
            SCRYPT_R,
            SCRYPT_P,
        )
        .ok_or_else(|| "hash failure".to_string())?;
        let color = {
            let mut store = self.users.write().unwrap();
            if store.contains_key(name) {
                return Err("That username is taken".into());
            }
            if store.len() >= MAX_USERS {
                return Err("User limit reached".into());
            }
            let color = COLORS[store.len() % COLORS.len()];
            store.insert(
                name.to_string(),
                json!({
                    "username": name,
                    "salt": salt,
                    "hash": hash,
                    "kdf": "scrypt",
                    "logN": SCRYPT_LOG_N,
                    "r": SCRYPT_R,
                    "p": SCRYPT_P,
                    "color": color,
                    "createdAt": now_ms(),
                }),
            );
            color
        };
        if let Err(e) = self.save() {
            self.users.write().unwrap().remove(name);
            return Err(e);
        }
        Ok(json!({ "username": name, "color": color }))
    }

    pub fn login(
        &self,
        username: &str,
        password: &str,
        ip: Option<IpAddr>,
    ) -> Result<Value, String> {
        let name = username.trim();
        let key = Self::throttle_key(name, ip);
        if self.is_throttled(&key) {
            return Err("Too many failed attempts. Try again later.".into());
        }
        if password.len() > MAX_PASS {
            self.record_failure(&key);
            let _ = Self::hash_password_params(password, &[0u8; 16], LEGACY_LOG_N, 8, 1);
            return Err("Unknown username or wrong password".into());
        }
        let record = {
            let store = self.users.read().unwrap();
            store.get(name).cloned()
        };
        // Always perform scrypt outside the lock to avoid holding locks during
        // CPU work and to reduce username-enumeration timing differences.
        const DUMMY_SALT: [u8; 16] = [0u8; 16];
        let matched = match record {
            Some(rec) => {
                let stored = rec.get("hash").and_then(|h| h.as_str()).unwrap_or("");
                let salt = rec.get("salt").and_then(|s| s.as_str()).unwrap_or("");
                let (log_n, r, p) = Self::record_params(&rec);
                let mut ok = false;
                if let Some(salt_bytes) = hex_decode(salt) {
                    if let Some(attempt) =
                        Self::hash_password_params(password, &salt_bytes, log_n, r, p)
                    {
                        if attempt.len() == stored.len()
                            && constant_time_eq(attempt.as_bytes(), stored.as_bytes())
                        {
                            ok = true;
                        }
                    }
                }
                // Fallback for legacy Node-created entries where salt was passed as UTF-8 bytes.
                if !ok && !salt.is_empty() {
                    if let Some(attempt) =
                        Self::hash_password_params(password, salt.as_bytes(), log_n, r, p)
                    {
                        if attempt.len() == stored.len()
                            && constant_time_eq(attempt.as_bytes(), stored.as_bytes())
                        {
                            ok = true;
                        }
                    }
                }
                (ok, rec)
            }
            None => {
                let _ = Self::hash_password_params(password, &DUMMY_SALT, LEGACY_LOG_N, 8, 1);
                (false, Value::Null)
            }
        };
        let (ok, rec) = matched;
        if !ok {
            self.record_failure(&key);
            return Err("Unknown username or wrong password".into());
        }
        self.throttle.lock().unwrap().remove(&key);
        Ok(json!({
            "username": name,
            "color": rec.get("color").cloned().unwrap_or(json!("#4c8dff")),
        }))
    }

    fn lookup(&self, username: &str) -> Option<Value> {
        let store = self.users.read().unwrap();
        let rec = store.get(username)?;
        Some(json!({
            "username": username,
            "color": rec.get("color").cloned().unwrap_or(json!("#4c8dff")),
        }))
    }

    // ---------- signed sessions ----------

    fn sign(&self, payload: &str) -> String {
        let mut mac = HmacSha256::new_from_slice(&self.secret).expect("hmac accepts any key len");
        mac.update(payload.as_bytes());
        hex_encode(&mac.finalize().into_bytes())
    }

    fn parse_token(&self, token: &str) -> Option<(String, Value)> {
        let (body, sig) = token.rsplit_once('.')?;
        let expected = self.sign(body);
        if !constant_time_eq(sig.as_bytes(), expected.as_bytes()) {
            return None;
        }
        let bytes = b64url_decode(body)?;
        let payload: Value = serde_json::from_slice(&bytes).ok()?;
        Some((payload.get("jti")?.as_str()?.to_string(), payload))
    }

    pub fn session_cookie(&self, username: &str) -> String {
        let jti = format!("{}{}", crate::util::rand_id36(), crate::util::rand_frag(8));
        let exp = now_ms().saturating_add(SESSION_MAX_AGE * 1000);
        let payload = json!({ "u": username, "exp": exp, "jti": jti });
        let body = b64url_encode(payload.to_string().as_bytes());
        let sig = self.sign(&body);
        {
            let mut sessions = self.sessions.lock().unwrap();
            let now = now_ms();
            sessions.retain(|_, rec| {
                rec.get("exp").and_then(|e| e.as_u64()).unwrap_or(0) > now
            });
            // Bound sessions per user (evict the one expiring soonest).
            let mut owned: Vec<(u64, String)> = sessions
                .iter()
                .filter(|(_, rec)| rec.get("u").and_then(|u| u.as_str()) == Some(username))
                .map(|(k, rec)| {
                    (
                        rec.get("exp").and_then(|e| e.as_u64()).unwrap_or(0),
                        k.clone(),
                    )
                })
                .collect();
            owned.sort();
            while owned.len() >= MAX_SESSIONS_PER_USER {
                if let Some((_, k)) = owned.first().cloned() {
                    sessions.remove(&k);
                    owned.remove(0);
                } else {
                    break;
                }
            }
            while sessions.len() >= MAX_SESSIONS {
                let oldest = sessions
                    .iter()
                    .min_by_key(|(_, rec)| rec.get("exp").and_then(|e| e.as_u64()).unwrap_or(0))
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(k) => {
                        sessions.remove(&k);
                    }
                    None => break,
                }
            }
            sessions.insert(jti, json!({ "u": username, "exp": exp }));
        }
        self.save_sessions();
        let secure = if self.cookie_secure { "; Secure" } else { "" };
        format!(
            "{}={}.{}; HttpOnly; Path=/; SameSite=Lax; Max-Age={}{}",
            SESSION_COOKIE, body, sig, SESSION_MAX_AGE, secure
        )
    }

    pub fn clear_cookie(&self) -> String {
        let secure = if self.cookie_secure { "; Secure" } else { "" };
        format!(
            "{}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0{}",
            SESSION_COOKIE, secure
        )
    }

    /// Verify a session token (the bare cookie value) and return the user.
    pub fn user_for_cookie(&self, raw_token: Option<&str>) -> Option<Value> {
        let token = raw_token?;
        let (jti, payload) = self.parse_token(token)?;
        let exp = payload.get("exp").and_then(|v| v.as_u64()).unwrap_or(0);
        if now_ms() > exp {
            return None;
        }
        let username = payload.get("u").and_then(|v| v.as_str())?;
        {
            let sessions = self.sessions.lock().unwrap();
            let rec = sessions.get(&jti)?;
            if rec.get("u").and_then(|v| v.as_str()) != Some(username) {
                return None;
            }
            if rec.get("exp").and_then(|v| v.as_u64()).unwrap_or(0) < now_ms() {
                return None;
            }
        }
        self.lookup(username)
    }

    /// Revoke a session token (logout). Returns true when a session was removed.
    pub fn revoke_cookie(&self, raw_token: Option<&str>) -> bool {
        let token = match raw_token {
            Some(t) => t,
            None => return false,
        };
        let jti = match self.parse_token(token) {
            Some((jti, _)) => jti,
            None => return false,
        };
        let removed = self.sessions.lock().unwrap().remove(&jti).is_some();
        if removed {
            self.save_sessions();
        }
        removed
    }
}

/// Extract one cookie value from a raw `Cookie` header.
pub fn cookie_from_headers(headers: &axum::http::HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(idx) = part.find('=') {
            if part[..idx].trim() == name {
                return Some(part[idx + 1..].trim().to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_login_and_cookie_roundtrip() {
        let dir = std::env::temp_dir().join(format!("cs-auth-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(&dir);

        let user = auth.register("alice", "secret12").unwrap();
        assert_eq!(user["username"], "alice");

        assert!(auth.login("alice", "wrong!pass", None).is_err());
        let ok = auth.login("alice", "secret12", None).unwrap();
        assert_eq!(ok["username"], "alice");

        let cookie = auth.session_cookie("alice");
        assert!(cookie.starts_with("cloudstudio-session="));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("Secure"));
        assert!(cookie.contains("SameSite=Lax"));
        let value = cookie
            .split(';')
            .next()
            .unwrap()
            .trim_start_matches("cloudstudio-session=");
        let me = auth.user_for_cookie(Some(value)).unwrap();
        assert_eq!(me["username"], "alice");

        // session survives a restart (sessions registry is persisted)
        let auth2 = Auth::new(&dir);
        let me2 = auth2.user_for_cookie(Some(value)).unwrap();
        assert_eq!(me2["username"], "alice");

        // logout revokes the token, including across another restart
        assert!(auth2.revoke_cookie(Some(value)));
        assert!(auth2.user_for_cookie(Some(value)).is_none());
        let auth3 = Auth::new(&dir);
        assert!(auth3.user_for_cookie(Some(value)).is_none());

        // tampered cookie is rejected
        assert!(auth.user_for_cookie(Some("deadbeef.deadbeef")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn usernames_and_weak_passwords_are_rejected() {
        let dir = std::env::temp_dir().join(format!("cs-auth-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(&dir);
        assert!(auth.register("bad name", "secret12").is_err());
        assert!(auth.register("ok", "1234567").is_err());
        assert!(auth.register("ok", "12345678").is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn login_is_throttled_after_failures() {
        let dir = std::env::temp_dir().join(format!("cs-auth-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(&dir);
        auth.register("bob", "correct-horse").unwrap();
        let ip: IpAddr = "203.0.113.5".parse().unwrap();
        for _ in 0..LOGIN_MAX_FAILURES {
            assert!(auth.login("bob", "wrong-password", Some(ip)).is_err());
        }
        let blocked = auth.login("bob", "correct-horse", Some(ip));
        assert!(blocked.is_err());
        assert!(blocked.unwrap_err().contains("Too many"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_scrypt_params_still_verify() {
        let dir = std::env::temp_dir().join(format!("cs-auth-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let salt = "00112233445566778899aabbccddeeff";
        let hash =
            Auth::hash_password_params("legacy-pass", &hex_decode(salt).unwrap(), 14, 8, 1)
                .unwrap();
        std::fs::write(
            dir.join("users.json"),
            serde_json::to_vec(&json!({
                "old": { "username": "old", "salt": salt, "hash": hash, "color": "#4c8dff" }
            }))
            .unwrap(),
        )
        .unwrap();
        let auth = Auth::new(&dir);
        assert!(auth.login("old", "legacy-pass", None).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
