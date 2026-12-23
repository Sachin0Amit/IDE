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
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const TIMEOUT_MS: u64 = 10_000;
const MAX_OUTPUT: usize = 256 * 1024;

/// Resolve the real rustc binary (a rustup shim needs RUSTUP_HOME, which
/// the sandboxed child env does not carry, so we follow it to the actual
/// toolchain binary once at startup).
fn resolve_rustc() -> Option<String> {
    // rustup-managed toolchain first: the ~/.cargo/bin/rustc shim is a
    // proxy that needs RUSTUP_HOME at exec time, which the sandboxed child
    // environment does not carry.
    let rustup_home = std::env::var("RUSTUP_HOME").ok().map(PathBuf::from).or_else(|| {
        std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".rustup"))
    });
    if let Some(home) = rustup_home {
        if let Ok(entries) = std::fs::read_dir(home.join("toolchains")) {
            for entry in entries.flatten() {
                let candidate = entry.path().join("bin").join("rustc");
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    // plain PATH install (no rustup)
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':') {
            let p = std::path::Path::new(dir).join("rustc");
            if p.is_file() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}

static RUSTC: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

fn rustc_bin() -> String {
    RUSTC
        .get_or_init(resolve_rustc)
        .clone()
        .unwrap_or_else(|| "rustc".to_string())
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
    LangDef { id: "python", exts: &["py"], kind: Kind::Interpreted, cmd: &["python3", "-I"] },
    LangDef { id: "html", exts: &["html", "htm"], kind: Kind::Preview, cmd: &[] },
    LangDef { id: "c", exts: &["c"], kind: Kind::Compiled, cmd: &["gcc"] },
    LangDef { id: "cpp", exts: &["cpp", "cc", "cxx"], kind: Kind::Compiled, cmd: &["g++"] },
    LangDef { id: "java", exts: &["java"], kind: Kind::JavaMissing, cmd: &[] },
    LangDef { id: "perl", exts: &["pl"], kind: Kind::Interpreted, cmd: &["perl"] },
    LangDef { id: "rust", exts: &["rs"], kind: Kind::Compiled, cmd: &["rustc", "--edition=2021"] },
];

pub fn language_for(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if ext == path {
        return None; // no extension
    }
    LANGS.iter().find(|l| l.exts.contains(&ext.as_str())).map(|l| l.id)
}

fn lang_def(id: &str) -> Option<&'static LangDef> {
    LANGS.iter().find(|l| l.id == id)
}

pub fn is_runnable(path: &str) -> bool {
    matches!(language_for(path), Some(id) if id != "html")
}

struct Capture {
    code: Option<i32>,
    timed_out: bool,
    stdout: String,
    stderr: String,
}

/// Spawn a child in its own process group, capture both streams capped at
/// MAX_OUTPUT bytes, and SIGKILL the whole group on timeout.
async fn spawn_capture(program: &str, args: &[String], cwd: &Path, timeout_ms: u64) -> Capture {
    let path_env = std::env::var("PATH").unwrap_or_default();
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .env("PATH", path_env)
        .env("HOME", cwd)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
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
                        sink.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        }
    }

    let pid = child.id();
    let result = tokio::time::timeout(
        std::time::Duration::from_millis(timeout_ms),
        async {
            let mut out = Vec::new();
            let mut err = Vec::new();
            if let Some(p) = stdout_pipe {
                read_capped(p, &mut out).await;
            }
            if let Some(p) = stderr_pipe {
                read_capped(p, &mut err).await;
            }
            let status = child.wait().await;
            (status, out, err)
        },
    )
    .await;

    match result {
        Ok((status, out, err)) => Capture {
            code: match status {
                Ok(s) => s.code(),
                Err(_) => Some(-1),
            },
            timed_out: false,
            stdout: String::from_utf8_lossy(&out).to_string(),
            stderr: String::from_utf8_lossy(&err).to_string(),
        },
        Err(_) => {
            if let Some(pid) = pid {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            let _ = child.wait().await;
            Capture {
                code: None,
                timed_out: true,
                stdout: String::new(),
                stderr: String::new(),
            }
        }
    }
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
    let file_name = entry
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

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
            args.push(file_name.clone());
            spawn_capture(def.cmd[0], &args, dir, TIMEOUT_MS).await
        }
        Kind::Compiled => {
            let bin = "a.out";
            let mut compile_args: Vec<String> = def.cmd.iter().skip(1).map(|s| s.to_string()).collect();
            compile_args.push(file_name.clone());
            compile_args.push("-o".into());
            compile_args.push(bin.to_string());
            let compiler = if language == "rust" { rustc_bin() } else { def.cmd[0].to_string() };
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
                    "durationMs": now_ms() - t0,
                });
            }
            spawn_capture(&dir.join(bin).to_string_lossy(), &[], dir, TIMEOUT_MS).await
        }
    };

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
        "durationMs": now_ms() - t0,
    })
}

/// Syntax check ("Problems" panel). Never executes user code, 5s timeout.
pub async fn check_syntax(entry_path: &str, files: &BTreeMap<String, String>) -> serde_json::Value {
    let language = match language_for(entry_path) {
        Some(l) if l != "html" => l,
        _ => return json!({ "problems": [] }),
    };
    let content = files.get(entry_path).cloned().unwrap_or_default();
    let dir = std::env::temp_dir().join(format!("cs-check-{}", rand::thread_rng().gen::<u64>()));
    let _ = std::fs::create_dir_all(&dir);
    let entry = match safe_join(&dir, entry_path) {
        Some(p) => p,
        None => return json!({ "problems": [] }),
    };
    if let Some(parent) = entry.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&entry, content);

    let (program, args): (String, Vec<String>) = match language {
        "python" => ("python3".to_string(), vec!["-I".into(), "-m".into(), "py_compile".into(), entry.display().to_string()]),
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
    let _ = std::fs::remove_dir_all(&dir);
    json!({ "problems": problems, "exitCode": res.code })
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
            let looks_error = (language == "rust" && l.contains("error:"))
                || (language != "rust"
                    && (l.starts_with("Syntax")
                        || l.starts_with("Indentation")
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
    }
}
