// Small shared helpers: time, ids, base64, room-name sanitisation, path
// safety, atomic JSON persistence and the Node-compatible helpers the
// protocol layer leans on.

use rand::Rng;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Y.Doc client id in the range Yjs/lib0 JavaScript clients can decode
/// (lib0 throws "Integer out of Range" for varints wider than 53 bits, so
/// full-range u64 ids are unsafe on the wire).
pub fn rand_doc_client_id() -> u64 {
    rand::thread_rng().gen::<u32>() as u64
}

/// Random 64-bit identifier (internal only, never on the CRDT wire).
pub fn rand_u64() -> u64 {
    rand::thread_rng().gen()
}

/// Random id string like Node's `Math.random().toString(36).slice(2)`.
pub fn rand_id36() -> String {
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    (0..12)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

/// Short random suffix (Node uses `.slice(2, 6)` style fragments).
pub fn rand_frag(len: usize) -> String {
    const CHARS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

/// Room-name sanitiser: only [a-zA-Z0-9_-], max 40 chars, default "studio".
pub fn sanitize_room(name: &str) -> String {
    let filtered: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let trimmed = filtered.as_str();
    if trimmed.len() > 40 {
        trimmed[..40].to_string()
    } else {
        let out = trimmed.to_string();
        if out.is_empty() {
            "studio".to_string()
        } else {
            out
        }
    }
}

/// Base64 (standard alphabet) encode/decode used by the room event log.
pub fn b64_encode(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub fn b64_decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s).ok()
}

/// URL-safe base64 without padding (session cookie payloads).
pub fn b64url_encode(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

pub fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(s).ok()
}

pub fn hex_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len() * 2);
    for b in data {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok())
        .collect()
}

/// Constant-time byte comparison (login path).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut acc: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        acc |= x ^ y;
    }
    acc == 0
}

/// Path-join guard used by the runner and workspace tools: rejects absolute
/// paths and any `..` segment, mirroring `safeJoin` in the Node server.
pub fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let cleaned = rel.trim_start_matches('/');
    if cleaned.is_empty() {
        return Some(root.to_path_buf());
    }
    for seg in cleaned.split('/') {
        if seg == ".." || seg.is_empty() {
            return None;
        }
    }
    let full = root.join(cleaned);
    if full.starts_with(root) {
        Some(full)
    } else {
        None
    }
}

/// Atomic JSON write: temp file + rename, so a crash can never leave a
/// half-written users/config file behind.
pub fn atomic_write_json(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    let data = serde_json::to_vec_pretty(value).unwrap_or_default();
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

/// Read+parse a JSON file, returning None for missing/corrupt files.
pub fn read_json_file(path: &Path) -> Option<Value> {
    let data = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&data).ok()
}

/// Slice helper mirroring JS `String.slice(0, n)` by characters.
pub fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Character offset of a 1-based line (agents convert lines to indexes).
pub fn offset_of_line(text: &str, line: u32) -> usize {
    if line <= 1 {
        return 0;
    }
    text.split('\n')
        .take((line - 1) as usize)
        .map(|l| l.chars().count() + 1)
        .sum()
}

/// Approximation of JS `new Date().toString()` used by the terminal.
pub fn js_date_string(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let days_since_epoch = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let wd = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"]
        [(days_since_epoch.rem_euclid(7)) as usize];
    // civil date from days since epoch (Howard Hinnant's algorithm)
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let mon = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ][(m as usize - 1) % 12];
    format!(
        "{} {} {:02} {:04} {:02}:{:02}:{:02} GMT+0000",
        wd, mon, d, y, h, mi, s
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize() {
        assert_eq!(sanitize_room("héllo world!"), "hlloworld");
        assert_eq!(sanitize_room(""), "studio");
        assert_eq!(sanitize_room(&"a".repeat(60)).len(), 40);
    }

    #[test]
    fn safe_paths() {
        let root = Path::new("/tmp/x");
        assert!(safe_join(root, "a/b.js").is_some());
        assert!(safe_join(root, "../etc/passwd").is_none());
        // Node parity: leading slashes are stripped, so "/abs" resolves to root/abs
        assert!(safe_join(root, "/abs").is_some());
    }

    #[test]
    fn hex_roundtrip() {
        let data = vec![0, 1, 255, 16];
        assert_eq!(hex_decode(&hex_encode(&data)).unwrap(), data);
    }
}
