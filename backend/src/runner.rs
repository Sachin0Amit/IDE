// Sandboxed code execution: isolated subprocess in a throwaway temp
// workspace, hard 10s timeout per stage, output caps and process-group
// kill. The command list is argv-based (never a shell), and each stage gets
// its own timeout budget (compile then run).
//
// Rust is added as a first-class runnable language on top of the JS/Python/
// C/C++/Perl support the Node server shipped with.

use crate::util::{now_ms, safe_join};
use rand::Rng;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const TIMEOUT_MS: u64 = 10_000;
const MAX_OUTPUT: usize = 256 * 1024;

// ---------- compile cache (sccache/ccache-style, local disk) ----------
//
// Compiling the same Rust/C/C++ workspace twice pays the full rustc/gcc
// latency both times, which dominates repeat-run latency in the sandbox.
// The cache keys a compiled binary on EVERY input that can change the
// output: language, entry path, compile argv, the compiler binary itself
// (path + size + mtime, the ccache trick — no version subprocess needed)
// and the whole workspace snapshot. Any edit produces a different key, so
// a stale binary can never be served. Set CS_RUN_CACHE=0 to disable.
const RUN_CACHE_MAX_BYTES: u64 = 256 * 1024 * 1024; // ccache defaults to 5 GB; this sandbox is smaller

fn run_cache_root() -> Option<PathBuf> {
    let flag = std::env::var("CS_RUN_CACHE").unwrap_or_default().trim().to_lowercase();
    if ["0", "false", "no", "off"].contains(&flag.as_str()) {
        return None;
    }
    let base = std::env::var("CS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let root = std::env::var("CS_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            root.join("data")
        });
    Some(base.join("run-cache"))
}

fn stat_identity(p: &Path) -> String {
    match std::fs::metadata(p) {
        Ok(m) => format!(
            "{}|{}|{}",
            p.to_string_lossy(),
            m.len(),
            m.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ),
        Err(_) => p.to_string_lossy().into_owned(),
    }
}

/// sha256 over every input that can change the compile output.
fn cache_key(
    language: &str,
    entry_path: &str,
    compile_args: &[&str],
    compiler_identity: &str,
    files: &BTreeMap<String, String>,
) -> String {
    let mut h = Sha256::new();
    h.update(b"cs-run-cache-v1\n");
    h.update(format!("{}\n{}\n{}\n{}\n", language, entry_path, compile_args.join(" "), compiler_identity));
    for (p, content) in files.iter() {
        h.update(format!("{}\n{}\n\x00", p, content));
    }
    let digest = h.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect::<String>().chars().take(32).collect()
}

fn run_cache_evict(root: &Path) {
    let mut entries: Vec<(PathBuf, u64, u64)> = Vec::new();
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                if !m.is_file() {
                    continue;
                }
                let mtime = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                total += m.len();
                entries.push((e.path(), m.len(), mtime));
            }
        }
    }
    if total <= RUN_CACHE_MAX_BYTES {
        return;
    }
    entries.sort_by_key(|(_, _, mt)| *mt); // LRU: oldest first
    for (path, size, _) in entries {
        if total <= RUN_CACHE_MAX_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

static RESOLVED_BINS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

/// Resolve a bare compiler name to its real path (cached per name).
fn resolve_bin(name: &str) -> String {
    let lock = RESOLVED_BINS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = lock.lock() {
        if let Some(hit) = guard.get(name) {
            return hit.clone();
        }
    }
    let exe = if cfg!(windows) { format!("{}.exe", name) } else { name.to_string() };
    let mut out = name.to_string();
    if let Some(path) = std::env::var_os("PATH") {
        'outer: for dir in std::env::split_paths(&path) {
            let candidate = dir.join(&exe);
            if candidate.is_file() {
                out = candidate.to_string_lossy().into_owned();
                break 'outer;
            }
        }
    }
    if let Ok(mut guard) = lock.lock() {
        guard.insert(name.to_string(), out.clone());
    }
    out
}

/// Resolve the real rustc binary (a rustup shim needs RUSTUP_HOME, which
/// the sandboxed child env does not carry, so we follow it to the actual
/// toolchain binary once at startup).
fn resolve_rustc() -> Option<String> {
    let exe = if cfg!(windows) { "rustc.exe" } else { "rustc" };
    // rustup-managed toolchain first: the rustc shim is a proxy that needs
    // RUSTUP_HOME at exec time, which the sandboxed child env does not carry.
    let rustup_home = std::env::var("RUSTUP_HOME").ok().map(PathBuf::from).or_else(|| {
        std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .ok()
            .map(|h| PathBuf::from(h).join(".rustup"))
    });
    if let Some(home) = rustup_home {
        if let Ok(entries) = std::fs::read_dir(home.join("toolchains")) {
            let mut stable_match: Option<String> = None;
            let mut fallback: Option<String> = None;
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let candidate = entry.path().join("bin").join(exe);
                if candidate.is_file() {
                    let path_str = candidate.to_string_lossy().into_owned();
                    if name.starts_with("stable") {
                        stable_match = Some(path_str);
                        break;
                    }
                    if fallback.is_none() {
                        fallback = Some(path_str);
                    }
                }
            }
            if let Some(p) = stable_match.or(fallback) {
                return Some(p);
            }
        }
    }
    // plain PATH install (no rustup)
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(exe);
            if p.is_file() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}

fn resolve_python() -> String {
    let candidates: &[&str] = if cfg!(windows) {
        &["python.exe", "python3.exe"]
    } else {
        &["python3", "python"]
    };
    if let Some(path) = std::env::var_os("PATH") {
        for name in candidates {
            for dir in std::env::split_paths(&path) {
                let p = dir.join(name);
                if p.is_file() {
                    return p.to_string_lossy().into_owned();
                }
            }
        }
    }
    if cfg!(windows) {
        "python".to_string()
    } else {
        "python3".to_string()
    }
}

static RUSTC: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
static PYTHON: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn rustc_bin() -> String {
    RUSTC
        .get_or_init(resolve_rustc)
        .clone()
        .unwrap_or_else(|| "rustc".to_string())
}

fn python_bin() -> String {
    PYTHON.get_or_init(resolve_python).clone()
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Interpreted,
    Compiled,
    Preview,
    JavaMissing,
}

struct LangDef {
    id: &'static str,
    exts: &'static [&'static str],
    kind: Kind,
    /// interpreted: [cmd, args-template]; compiled: [compile-cmd, bin-name]
    cmd: &'static [&'static str],
}

const LANGS: &[LangDef] = &[
    LangDef { id: "javascript", exts: &["js", "mjs", "cjs"], kind: Kind::Interpreted, cmd: &["node"] },
    // -B/-s/-E (not -I): keeps the workspace dir on sys.path so multi-file
    // projects can import siblings, still hermetic (no .pyc, no user-site,
    // no PYTHON* env vars).
    LangDef { id: "python", exts: &["py"], kind: Kind::Interpreted, cmd: &["python3", "-B", "-s", "-E"] },
    LangDef { id: "html", exts: &["html", "htm"], kind: Kind::Preview, cmd: &[] },
    LangDef { id: "c", exts: &["c"], kind: Kind::Compiled, cmd: &["gcc"] },
    LangDef { id: "cpp", exts: &["cpp", "cc", "cxx"], kind: Kind::Compiled, cmd: &["g++"] },
    LangDef { id: "java", exts: &["java"], kind: Kind::JavaMissing, cmd: &[] },
    LangDef { id: "perl", exts: &["pl"], kind: Kind::Interpreted, cmd: &["perl"] },
    LangDef { id: "rust", exts: &["rs"], kind: Kind::Compiled, cmd: &["rustc", "--edition=2021"] },
];

pub fn language_for(path: &str) -> Option<&'static str> {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let (_, raw_ext) = file_name.rsplit_once('.')?;
    let ext = raw_ext.to_ascii_lowercase();
    LANGS.iter().find(|l| l.exts.contains(&ext.as_str())).map(|l| l.id)
}

fn lang_def(id: &str) -> Option<&'static LangDef> {
    LANGS.iter().find(|l| l.id == id)
}

pub fn is_runnable(path: &str) -> bool {
    matches!(language_for(path), Some(id) if id != "html")
}

pub(crate) struct Capture {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Spawn a child in its own process group, drain stdout and stderr
/// concurrently (capped at MAX_OUTPUT bytes each to prevent pipe deadlocks
/// and unbounded memory growth), and SIGKILL the whole group on timeout.
pub(crate) async fn spawn_capture_with_env(
    program: &str,
    args: &[String],
    cwd: &Path,
    timeout_ms: u64,
    inherit_env: bool,
) -> Capture {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if inherit_env {
        cmd.env("CI", "1");
    } else {
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        cmd.env_clear()
            .env("PATH", path_env)
            .env("HOME", cwd)
            .env("PYTHONIOENCODING", "utf-8");
        #[cfg(windows)]
        {
            for var in ["SystemRoot", "TEMP", "TMP", "USERPROFILE", "PATHEXT"] {
                if let Some(v) = std::env::var_os(var) {
                    cmd.env(var, v);
                }
            }
        }
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return Capture {
                code: Some(-1),
                timed_out: false,
                stdout: String::new(),
                stderr: format!("\n[sandbox] {}", e),
            }
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
        mut pipe: R,
        sink: &mut Vec<u8>,
    ) {
        let mut chunk = vec![0u8; 8192];
        loop {
            match pipe.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if sink.len() < MAX_OUTPUT {
                        let keep = n.min(MAX_OUTPUT - sink.len());
                        sink.extend_from_slice(&chunk[..keep]);
                    }
                }
            }
        }
    }

    #[cfg(unix)]
    struct PgidGuard(Option<i32>);

    #[cfg(unix)]
    impl Drop for PgidGuard {
        fn drop(&mut self) {
            if let Some(pgid) = self.0.take() {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
        }
    }

    #[cfg(unix)]
    let mut pgid_guard = PgidGuard(
        child
            .id()
            .and_then(|p| i32::try_from(p).ok())
            .filter(|&p| p > 0),
    );
    let mut out = Vec::new();
    let mut err = Vec::new();
    let result = tokio::time::timeout(
        std::time::Duration::from_millis(timeout_ms),
        async {
            let read_out = async {
                if let Some(p) = stdout_pipe {
                    read_capped(p, &mut out).await;
                }
            };
            let read_err = async {
                if let Some(p) = stderr_pipe {
                    read_capped(p, &mut err).await;
                }
            };
            tokio::join!(read_out, read_err);
            child.wait().await
        },
    )
    .await;

    match result {
        Ok(status) => {
            #[cfg(unix)]
            {
                pgid_guard.0 = None;
            }
            Capture {
                code: match status {
                    Ok(s) => s.code(),
                    Err(_) => Some(-1),
                },
                timed_out: false,
                stdout: String::from_utf8_lossy(&out).to_string(),
                stderr: String::from_utf8_lossy(&err).to_string(),
            }
        }
        Err(_) => {
            #[cfg(unix)]
            if let Some(pgid) = pgid_guard.0.take() {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
            #[cfg(not(unix))]
            {
                let _ = child.kill().await;
            }
            let _ = child.wait().await;
            Capture {
                code: None,
                timed_out: true,
                stdout: String::from_utf8_lossy(&out).to_string(),
                stderr: String::from_utf8_lossy(&err).to_string(),
            }
        }
    }
}

async fn spawn_capture(program: &str, args: &[String], cwd: &Path, timeout_ms: u64) -> Capture {
    spawn_capture_with_env(program, args, cwd, timeout_ms, false).await
}

fn cap(s: &str) -> String {
    crate::util::truncate_chars(s, MAX_OUTPUT)
}

/// Execute `entry_path` from a snapshot of room files in an isolated temp
/// workspace. Wire-compatible with the Node runner's result object.
pub async fn run_code(language: &str, entry_path: &str, files: &BTreeMap<String, String>) -> serde_json::Value {
    let dir = std::env::temp_dir().join(format!("cs-run-{}", rand::thread_rng().gen::<u64>()));
    let _ = std::fs::create_dir_all(&dir);
    let result = run_code_inner(language, entry_path, files, &dir).await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

async fn run_code_inner(
    language: &str,
    entry_path: &str,
    files: &BTreeMap<String, String>,
    dir: &PathBuf,
) -> serde_json::Value {
    // materialise the snapshot
    for (path, content) in files {
        if let Some(target) = safe_join(dir, path) {
            if let Some(parent) = target.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&target, content);
        }
    }
    let entry = match safe_join(dir, entry_path) {
        Some(p) => p,
        None => {
            return json!({
                "ok": false,
                "exitCode": -1,
                "timedOut": false,
                "output": format!("invalid path: {}", entry_path),
                "durationMs": 0,
            })
        }
    };
    let def = match lang_def(language) {
        Some(d) => d,
        None => {
            return json!({
                "ok": false,
                "exitCode": -1,
                "timedOut": false,
                "output": format!("unsupported language: {}", language),
                "durationMs": 0,
            })
        }
    };

    let t0 = now_ms();
    let rel_entry = entry
        .strip_prefix(dir)
        .unwrap_or(&entry)
        .to_string_lossy()
        .into_owned();

    let res = match def.kind {
        Kind::Preview => {
            return json!({
                "ok": true,
                "exitCode": 0,
                "timedOut": false,
                "output": "(HTML preview — press the Preview button)",
                "durationMs": 0,
            });
        }
        Kind::JavaMissing => {
            return json!({
                "ok": false,
                "exitCode": -1,
                "timedOut": false,
                "output": "The Java runtime is present but this server has no JDK compiler (javac). Install a JDK to run .java files.",
                "durationMs": 0,
            });
        }
        Kind::Interpreted => {
            let mut args: Vec<String> = def
                .cmd
                .iter()
                .skip(1)
                .map(|s| s.to_string())
                .collect();
            args.push(rel_entry.clone());
            let program = if language == "python" {
                python_bin()
            } else {
                def.cmd[0].to_string()
            };
            spawn_capture(&program, &args, dir, TIMEOUT_MS).await
        }
        Kind::Compiled => {
            let bin = if cfg!(windows) { "a.exe" } else { "a.out" };
            let mut compile_args: Vec<String> = def.cmd.iter().skip(1).map(|s| s.to_string()).collect();
            compile_args.push(rel_entry.clone());
            compile_args.push("-o".into());
            compile_args.push(bin.to_string());
            let compiler = if language == "rust" { rustc_bin() } else { resolve_bin(def.cmd[0]) };
            // compile then run — unless a previous run of byte-identical
            // inputs left a binary in the cache
            let mut cached = false;
            let cache_file = run_cache_root().map(|root| {
                let identity = format!(
                    "{}|{}",
                    compiler,
                    stat_identity(Path::new(&compiler))
                );
                let key = cache_key(
                    language,
                    entry_path,
                    &def.cmd.to_vec(),
                    &identity,
                    files,
                );
                root.join(key)
            });
            if let Some(cache_file) = &cache_file {
                if std::fs::copy(cache_file, dir.join(bin)).is_ok() {
                    cached = true;
                }
            }
            if !cached {
                let c1 = spawn_capture(&compiler, &compile_args, dir, TIMEOUT_MS).await;
                if c1.code != Some(0) {
                    let mut out = c1.stdout.clone();
                    if !c1.stderr.is_empty() {
                        out.push('\n');
                        out.push_str(&c1.stderr);
                    }
                    return json!({
                        "ok": false,
                        "exitCode": c1.code,
                        "timedOut": c1.timed_out,
                        "output": format!("compile error:\n{}", out.trim()),
                        "durationMs": now_ms().saturating_sub(t0),
                        "cached": false,
                    });
                }
                // store the freshly compiled binary for the next identical run
                if let Some(cache_file) = &cache_file {
                    if let Some(root) = cache_file.parent() {
                        let _ = std::fs::create_dir_all(root);
                        let tmp = cache_file.with_extension(format!(
                            "tmp-{}-{}",
                            std::process::id(),
                            now_ms()
                        ));
                        if std::fs::copy(dir.join(bin), &tmp).is_ok() {
                            if std::fs::rename(&tmp, cache_file).is_ok() {
                                run_cache_evict(root);
                            } else {
                                let _ = std::fs::remove_file(&tmp);
                            }
                        }
                    }
                }
            }
            let run_res = spawn_capture(&dir.join(bin).to_string_lossy(), &[], dir, TIMEOUT_MS).await;
            return finish_run(run_res, t0, cached);
        }
    };

    finish_run(res, t0, false)
}

/// Shape a captured process result into the wire-format run object.
fn finish_run(res: Capture, t0: u64, cached: bool) -> serde_json::Value {
    let mut output = res.stdout.clone();
    if !res.stderr.is_empty() {
        output.push('\n');
        output.push_str(&res.stderr);
    }
    let output = cap(&output).trim().to_string();
    let timed_out = res.timed_out;
    let code = res.code;
    json!({
        "ok": !timed_out && code == Some(0),
        "exitCode": if timed_out { serde_json::Value::Null } else { json!(code) },
        "timedOut": timed_out,
        "output": if timed_out {
            format!("{}\n[sandbox] timed out after {}s", output, TIMEOUT_MS / 1000)
        } else {
            output
        },
        "durationMs": now_ms().saturating_sub(t0),
        "cached": cached,
    })
}

/// Syntax check ("Problems" panel). Never executes user code, 5s timeout.
pub async fn check_syntax(entry_path: &str, files: &BTreeMap<String, String>) -> serde_json::Value {
    let language = match language_for(entry_path) {
        Some(l @ ("python" | "rust" | "javascript")) => l,
        _ => return json!({ "problems": [] }),
    };
    let dir = std::env::temp_dir().join(format!("cs-check-{}", rand::thread_rng().gen::<u64>()));
    let _ = std::fs::create_dir_all(&dir);
    let result = async {
        let entry = match safe_join(&dir, entry_path) {
            Some(p) => p,
            None => return json!({ "problems": [] }),
        };
        // materialise the whole snapshot: rustc resolves `mod` files at
        // compile time, so a multi-file workspace must exist for a clean
        // Problems panel
        for (path, content) in files.iter() {
            if let Some(target) = safe_join(&dir, path) {
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&target, content);
            }
        }

        let (program, args): (String, Vec<String>) = match language {
            "python" => (python_bin(), vec!["-B".into(), "-s".into(), "-E".into(), "-m".into(), "py_compile".into(), entry.display().to_string()]),
            "rust" => (rustc_bin(), vec!["--edition=2021".into(), "--emit=metadata".into(), "--crate-type=lib".into(), entry.display().to_string()]),
            _ => ("node".to_string(), vec!["--check".into(), entry.display().to_string()]),
        };
        let res = spawn_capture(&program, &args, &dir, 5_000).await;
        let mut problems = Vec::new();
        if res.code != Some(0) {
            if let Some(problem) = parse_syntax_error(&res.stderr, entry_path, language) {
                problems.push(problem);
            }
        }
        json!({ "problems": problems, "exitCode": res.code })
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// Parse a compiler/interpreter stderr dump into a single {path, line,
/// message} problem entry (mirrors the regexes the Node server used).
fn parse_syntax_error(stderr: &str, entry_path: &str, language: &str) -> Option<serde_json::Value> {
    let mut line_no: Option<u32> = None;
    let mut message: Option<String> = None;

    for raw in stderr.lines() {
        let l = raw.trim();
        if l.is_empty() {
            continue;
        }
        if line_no.is_none() {
            // Python syntax/indentation errors: "Sorry: IndentationError: ... (file.py, line N)"
            if let Some((_, after)) = l.split_once(", line ") {
                let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(num) = digits.parse::<u32>() {
                    line_no = Some(num);
                }
            }
        }
        if line_no.is_none() {
            // forms: "path/file.py:3", "file.js:3", "file.rs:3:10: error: ..."
            if let Some((file_part, rest)) = split_after_file_token(l) {
                let _ = file_part;
                let mut it = rest.split(':');
                if let Some(num) = it.next().and_then(|n| n.trim().parse::<u32>().ok()) {
                    line_no = Some(num);
                }
            }
        }
        if message.is_none() {
            let looks_error = (language == "rust"
                && (l.contains("error:") || (l.starts_with("error[") && l.contains("]:"))))
                || (language != "rust"
                    && (l.starts_with("Syntax")
                        || l.starts_with("Indentation")
                        || l.starts_with("Sorry:")
                        || l.starts_with("Type")
                        || l.ends_with("Error")
                        || l.contains("Error:")
                        || l.contains("Warning:")));
            if looks_error {
                message = Some(crate::util::truncate_chars(l.trim(), 200).to_string());
            }
        }
    }
    let line = line_no.unwrap_or(1);
    let msg = message.unwrap_or_else(|| "Syntax error".to_string());
    Some(json!({ "path": entry_path, "line": line, "message": msg }))
}

/// Find "name.ext:" followed by digits somewhere in a line.
fn split_after_file_token(line: &str) -> Option<(String, String)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b':' {
            // candidate: token before ':' looks like a file name with a dot
            let before: String = line[..i].chars().rev().take_while(|c| c.is_alphanumeric() || *c == '.' || *c == '_' || *c == '-').collect();
            let before: String = before.chars().rev().collect();
            if before.contains('.') && before.len() >= 3 {
                let after = &line[i + 1..];
                let digits = after.chars().take_while(|c| c.is_ascii_digit()).count();
                if digits > 0 {
                    return Some((before, after.to_string()));
                }
            }
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_python_and_javascript() {
        let mut files = BTreeMap::new();
        files.insert("hello.py".to_string(), "print('hi from py')".to_string());
        let r = run_code("python", "hello.py", &files).await;
        assert_eq!(r["ok"], true);
        assert!(r["output"].as_str().unwrap().contains("hi from py"));

        let mut files = BTreeMap::new();
        files.insert("a.js".to_string(), "console.log('hi from js')".to_string());
        let r = run_code("javascript", "a.js", &files).await;
        assert!(r["output"].as_str().unwrap().contains("hi from js"));
    }

    #[tokio::test]
    async fn timeout_kills_infinite_loop() {
        let mut files = BTreeMap::new();
        files.insert("loop.py".to_string(), "while True:\n    pass".to_string());
        let r = run_code("python", "loop.py", &files).await;
        assert_eq!(r["timedOut"], true);
        assert_eq!(r["ok"], false);
    }

    #[tokio::test]
    async fn rust_hello_world_runs() {
        let mut files = BTreeMap::new();
        files.insert(
            "main.rs".to_string(),
            "fn main() { println!(\"hello rust\"); }\n".to_string(),
        );
        let r = run_code("rust", "main.rs", &files).await;
        assert_eq!(r["ok"], true, "result: {}", r);
        assert!(r["output"].as_str().unwrap().contains("hello rust"), "result: {}", r);
    }

    #[test]
    fn language_detection() {
        assert_eq!(language_for("x.js"), Some("javascript"));
        assert_eq!(language_for("x.RS"), Some("rust"));
        assert_eq!(language_for("x.html"), Some("html"));
        assert_eq!(language_for("README"), None);
        assert_eq!(language_for("PY"), None);
        assert_eq!(language_for("JS"), None);
        assert_eq!(language_for("RS"), None);
        assert_eq!(language_for("dir.py/README"), None);
    }

    #[tokio::test]
    async fn runs_file_in_subdirectory() {
        let mut files = BTreeMap::new();
        files.insert("src/hello.py".to_string(), "print('nested ok')".to_string());
        let r = run_code("python", "src/hello.py", &files).await;
        assert_eq!(r["ok"], true, "result: {}", r);
        assert!(r["output"].as_str().unwrap().contains("nested ok"));
    }

    #[tokio::test]
    async fn handles_heavy_stderr_without_deadlock() {
        let mut files = BTreeMap::new();
        files.insert(
            "spam_err.py".to_string(),
            "import sys\nsys.stderr.write('e' * 200000)\nsys.stdout.write('ok')\n".to_string(),
        );
        let r = run_code("python", "spam_err.py", &files).await;
        assert_eq!(r["ok"], true, "result: {}", r);
        assert_eq!(r["timedOut"], false);
    }

    #[tokio::test]
    async fn check_syntax_skips_unsupported_languages() {
        let mut files = BTreeMap::new();
        files.insert("main.c".to_string(), "int main() { return 0; }".to_string());
        let r = check_syntax("main.c", &files).await;
        assert_eq!(r["problems"], json!([]));
    }
}
