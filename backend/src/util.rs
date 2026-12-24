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

fn is_windows_reserved_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Room-name sanitiser: only [a-zA-Z0-9_-], max 40 chars, default "studio".
pub fn sanitize_room(name: &str) -> String {
    let filtered: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let trimmed = filtered.as_str();
    let out = if trimmed.len() > 40 {
        trimmed[..40].to_string()
    } else {
        trimmed.to_string()
    };
    if out.is_empty() || is_windows_reserved_name(&out) {
        "studio".to_string()
    } else {
        out
    }
}

/// Validate a CSS hex color (`#RGB` or `#RRGGBB`).
pub fn is_valid_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'#') {
        return false;
    }
    let hex = &bytes[1..];
    (hex.len() == 3 || hex.len() == 6) && hex.iter().all(|b| b.is_ascii_hexdigit())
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
    if !s.is_ascii() || s.len() % 2 != 0 {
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

/// Validate a workspace-relative path: rejects empty paths, backslashes,
/// NUL bytes, leading/trailing slashes, empty segments, `.` and `..`.
pub fn is_valid_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\\') || rel.contains('\0') || rel.starts_with('/') {
        return false;
    }
    rel.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Path-join guard used by the runner and workspace tools: rejects absolute
/// paths, backslashes, NUL bytes, and any `.` or `..` segment, mirroring
/// `safeJoin` in the Node server.
pub fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.contains('\\') || rel.contains('\0') {
        return None;
    }
    let cleaned = rel.trim_start_matches('/');
    if cleaned.is_empty() {
        return Some(root.to_path_buf());
    }
    for seg in cleaned.split('/') {
        if seg == ".." || seg == "." || seg.is_empty() {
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

/// Atomic JSON write with restrictive owner-only permissions (0600 on Unix),
/// using a unique temp file + rename so concurrent writers never collide.
pub fn atomic_write_secret_json(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "tmp".to_string());
    let tmp = path.with_file_name(format!(".{}.{}.tmp", file_name, rand_u64()));
    let data = serde_json::to_vec_pretty(value)?;
    let res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        use std::io::Write;
        file.write_all(&data)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// Return the largest valid UTF-8 char boundary <= `idx` (stable replacement
/// for `str::floor_char_boundary` on older Rust toolchains).
pub fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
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

/// UTF-8 byte offset of a 1-based line (matches `yrs` default `OffsetKind::Bytes`).
pub fn offset_of_line(text: &str, line: u32) -> usize {
    if line <= 1 {
        return 0;
    }
    text.split('\n')
        .take((line - 1) as usize)
        .map(|l| l.len() + 1)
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
        assert_eq!(sanitize_room("CON"), "studio");
        assert_eq!(sanitize_room("nul"), "studio");
        assert_eq!(sanitize_room("com1"), "studio");
        assert_eq!(sanitize_room("LPT9"), "studio");
        assert_eq!(sanitize_room(&"a".repeat(60)).len(), 40);
        assert!(is_valid_hex_color("#fff"));
        assert!(is_valid_hex_color("#4f8cff"));
        assert!(!is_valid_hex_color("red"));
        assert!(!is_valid_hex_color("#12345"));
    }

    #[test]
    fn safe_paths() {
        let root = Path::new("/tmp/x");
        assert!(safe_join(root, "a/b.js").is_some());
        assert!(safe_join(root, "../etc/passwd").is_none());
        assert!(safe_join(root, "a/./b.js").is_none());
        assert!(safe_join(root, "a\\b.js").is_none());
        assert!(safe_join(root, "a\0b.js").is_none());
        // Node parity: leading slashes are stripped, so "/abs" resolves to root/abs
        assert!(safe_join(root, "/abs").is_some());
        assert!(is_valid_rel_path("src/main.rs"));
        assert!(!is_valid_rel_path(""));
        assert!(!is_valid_rel_path("/abs"));
        assert!(!is_valid_rel_path("a/../b"));
    }

    #[test]
    fn utf8_offsets() {
        let s = "a — b\nnext";
        assert_eq!(offset_of_line(s, 1), 0);
        assert_eq!(offset_of_line(s, 2), "a — b\n".len());
        assert_eq!(floor_char_boundary(s, 3), 2); // inside 3-byte '—'
    }

    #[test]
    fn hex_roundtrip() {
        let data = vec![0, 1, 255, 16];
        assert_eq!(hex_decode(&hex_encode(&data)).unwrap(), data);
        assert!(hex_decode("éé").is_none());
    }
}
