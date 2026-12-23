// Accounts: username + password with scrypt hashing (same parameters and
// file format as the Node implementation, so existing `data/users.json`
// files keep working), plus HMAC-signed session cookies. The Node server
// kept sessions in memory (a restart logged everyone out); signed cookies
// survive restarts with zero server-side state.

use crate::util::{
    atomic_write_json, b64url_decode, b64url_encode, constant_time_eq, hex_decode, hex_encode,
    now_ms,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

pub const SESSION_COOKIE: &str = "cloudstudio-session";
const SESSION_MAX_AGE: u64 = 60 * 60 * 24 * 14;
const COLORS: [&str; 8] = [
    "#4c8dff", "#9d7cff", "#4fb286", "#e08e45", "#d16a86", "#56b6c2", "#c678dd", "#7fbf7f",
];
const MAX_NAME: usize = 24;
const MIN_PASS: usize = 6;

type HmacSha256 = Hmac<Sha256>;

pub struct Auth {
    users_path: PathBuf,
    secret: Vec<u8>,
    users: RwLock<Map<String, Value>>,
}

impl Auth {
    pub fn new(data_dir: &Path) -> Self {
        let users_path = data_dir.join("users.json");
        let loaded = crate::util::read_json_file(&users_path)
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        Auth {
            users_path,
            secret: Self::load_or_create_secret(data_dir),
            users: RwLock::new(loaded),
        }
    }

    fn load_or_create_secret(data_dir: &Path) -> Vec<u8> {
        let path = data_dir.join("session-secret");
        if let Some(text) = std::fs::read_to_string(&path).ok() {
            if let Some(bytes) = hex_decode(text.trim()) {
                if !bytes.is_empty() {
                    return bytes;
                }
            }
        }
        use rand::RngCore;
        let mut secret = vec![0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut secret);
        let _ = std::fs::create_dir_all(data_dir);
        let _ = std::fs::write(&path, hex_encode(&secret));
        secret
    }

    fn save(&self) {
        let snapshot = self.users.read().unwrap().clone();
        let _ = atomic_write_json(&self.users_path, &Value::Object(snapshot));
    }

    // ---------- credentials ----------

    fn hash_password(password: &str, salt_hex: &str) -> Option<String> {
        let salt = hex_decode(salt_hex)?;
        // Node `crypto.scryptSync(password, salt, 32)` defaults:
        // N=16384 (log_n=14), r=8, p=1, dklen=32.
        let params = scrypt::Params::new(14, 8, 1, 32).ok()?;
        let mut out = [0u8; 32];
        scrypt::scrypt(password.as_bytes(), &salt, &params, &mut out).ok()?;
        Some(hex_encode(&out))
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
        let mut store = self.users.write().unwrap();
        if store.contains_key(name) {
            return Err("That username is taken".into());
        }
        let salt = hex_encode(&rand::random::<[u8; 16]>());
        let hash = Self::hash_password(password, &salt)
            .ok_or_else(|| "hash failure".to_string())?;
        let color = COLORS[store.len() % COLORS.len()];
        store.insert(
            name.to_string(),
            json!({
                "username": name,
                "salt": salt,
                "hash": hash,
                "color": color,
                "createdAt": now_ms(),
            }),
        );
        drop(store);
        self.save();
        Ok(json!({ "username": name, "color": color }))
    }

    pub fn login(&self, username: &str, password: &str) -> Result<Value, String> {
        let store = self.users.read().unwrap();
        let name = username.trim();
        let rec = match store.get(name) {
            Some(r) => r,
            None => return Err("Unknown username or wrong password".into()),
        };
        let salt = rec.get("salt").and_then(|v| v.as_str()).unwrap_or("");
        let stored = rec.get("hash").and_then(|v| v.as_str()).unwrap_or("");
        let attempt = Self::hash_password(password, salt).unwrap_or_default();
        if attempt.len() != stored.len() || !constant_time_eq(attempt.as_bytes(), stored.as_bytes())
        {
            return Err("Unknown username or wrong password".into());
        }
        let color = rec.get("color").cloned().unwrap_or(json!("#4c8dff"));
        Ok(json!({ "username": name, "color": color }))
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

    pub fn session_cookie(&self, username: &str) -> String {
        let payload = json!({ "u": username, "exp": now_ms() + SESSION_MAX_AGE * 1000 });
        let body = b64url_encode(payload.to_string().as_bytes());
        let sig = self.sign(&body);
        format!(
            "{}={}.{}; HttpOnly; Path=/; SameSite=Lax; Max-Age={}",
            SESSION_COOKIE, body, sig, SESSION_MAX_AGE
        )
    }

    pub fn clear_cookie(&self) -> String {
        format!("{}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0", SESSION_COOKIE)
    }

    /// Verify a session token (the bare cookie value) and return the user.
    pub fn user_for_cookie(&self, raw_token: Option<&str>) -> Option<Value> {
        let token = raw_token?;
        let (body, sig) = token.rsplit_once('.')?;
        let expected = self.sign(body);
        if !constant_time_eq(sig.as_bytes(), expected.as_bytes()) {
            return None;
        }
        let bytes = b64url_decode(body)?;
        let payload: Value = serde_json::from_slice(&bytes).ok()?;
        let exp = payload.get("exp").and_then(|v| v.as_u64()).unwrap_or(0);
        if now_ms() > exp {
            return None;
        }
        let user = payload.get("u").and_then(|v| v.as_str())?;
        self.lookup(user)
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

        let user = auth.register("alice", "secret1").unwrap();
        assert_eq!(user["username"], "alice");

        assert!(auth.login("alice", "wrong!").is_err());
        let ok = auth.login("alice", "secret1").unwrap();
        assert_eq!(ok["username"], "alice");

        let cookie = auth.session_cookie("alice");
        assert!(cookie.starts_with("cloudstudio-session="));
        let value = cookie
            .split(';')
            .next()
            .unwrap()
            .trim_start_matches("cloudstudio-session=");
        let me = auth.user_for_cookie(Some(value)).unwrap();
        assert_eq!(me["username"], "alice");

        // tampered cookie is rejected
        assert!(auth.user_for_cookie(Some("deadbeef.deadbeef")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn usernames_are_rejected_safely() {
        let dir = std::env::temp_dir().join(format!("cs-auth-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::new(&dir);
        assert!(auth.register("bad name", "secret1").is_err());
        assert!(auth.register("ok", "12345").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
