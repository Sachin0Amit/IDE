// CloudStudio IDE desktop shell (Tauri v2).
//
// Starts the bundled `cloudstudio-server` sidecar on a loopback-only ephemeral
// port using the user's writable OS app-data directory, waits for /api/health,
// opens a native window pointed at it, and terminates the sidecar cleanly on exit.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const MAX_SPAWN_ATTEMPTS: usize = 5;

struct SidecarState(Mutex<Option<Child>>);

enum HealthStatus {
    Ready,
    ExitedEarly(ExitStatus),
    TimedOut,
}

fn pick_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

fn find_sidecar_bin() -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(explicit) = std::env::var_os("CS_SERVER_BIN") {
        if !explicit.is_empty() {
            let p = PathBuf::from(explicit);
            if p.is_file() {
                return Ok(p);
            }
            return Err(format!("CS_SERVER_BIN does not point to a file: {}", p.display()).into());
        }
    }
    let bin_name = if cfg!(windows) {
        "cloudstudio-server.exe"
    } else {
        "cloudstudio-server"
    };
    let exe = std::env::current_exe()?;
    let exe_dir = exe
        .parent()
        .ok_or("cannot determine desktop executable directory")?;
    let candidate = exe_dir.join(bin_name);
    if candidate.is_file() {
        return Ok(candidate);
    }
    Err(format!(
        "bundled backend binary not found at {}",
        candidate.display()
    )
    .into())
}

fn open_sidecar_logs(data_dir: &Path) -> (Stdio, Stdio) {
    let log_path = data_dir.join("server.log");
    match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(file) => match file.try_clone() {
            Ok(err_file) => (Stdio::from(file), Stdio::from(err_file)),
            Err(_) => (Stdio::from(file), Stdio::null()),
        },
        Err(_) => (Stdio::null(), Stdio::null()),
    }
}

fn spawn_sidecar(
    bin: &Path,
    port: u16,
    out_dir: &Path,
    data_dir: &Path,
    root_dir: &Path,
) -> std::io::Result<Child> {
    // Release builds use `windows_subsystem = "windows"`, where inherited
    // stdio handles can be invalid/null and cause CreateProcessW to fail.
    let (stdout_cfg, stderr_cfg) = open_sidecar_logs(data_dir);
    let mut cmd = Command::new(bin);
    cmd.env("PORT", port.to_string())
        .env("CS_BIND", "127.0.0.1")
        .env("CS_COOKIE_SECURE", "0")
        .env("CS_OUT_DIR", out_dir)
        .env("CS_DATA_DIR", data_dir)
        .env("CS_ROOT", root_dir)
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn()
}

fn wait_for_health(
    child: &mut Child,
    port: u16,
    timeout: Duration,
) -> Result<HealthStatus, Box<dyn std::error::Error>> {
    let addr: SocketAddr = format!("127.0.0.1:{}", port).parse()?;
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait()? {
            return Ok(HealthStatus::ExitedEarly(status));
        }
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
            let req = format!(
                "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                port
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut resp = Vec::with_capacity(256);
                let mut chunk = [0u8; 256];
                while resp.len() < 512 {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            resp.extend_from_slice(&chunk[..n]);
                            if resp.windows(2).any(|w| w == b"\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                if let Some(end) = resp.windows(2).position(|w| w == b"\r\n") {
                    let line = String::from_utf8_lossy(&resp[..end]);
                    if line.starts_with("HTTP/1.1 200 ")
                        || line.starts_with("HTTP/1.0 200 ")
                        || line == "HTTP/1.1 200"
                        || line == "HTTP/1.0 200"
                    {
                        return Ok(HealthStatus::Ready);
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    Ok(HealthStatus::TimedOut)
}

fn start_sidecar_with_retry(
    bin: &Path,
    out_dir: &Path,
    data_dir: &Path,
    root_dir: &Path,
) -> Result<(Child, u16), Box<dyn std::error::Error>> {
    let mut last_err = None;
    for _ in 0..MAX_SPAWN_ATTEMPTS {
        let port = pick_free_port()?;
        let mut child = spawn_sidecar(bin, port, out_dir, data_dir, root_dir)?;
        match wait_for_health(&mut child, port, Duration::from_secs(20)) {
            Ok(HealthStatus::Ready) => return Ok((child, port)),
            Ok(HealthStatus::ExitedEarly(status)) => {
                let _ = child.wait();
                last_err = Some(format!(
                    "CloudStudio backend exited early with {} (port {})",
                    status, port
                ));
            }
            Ok(HealthStatus::TimedOut) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(
                    format!("CloudStudio backend did not become ready on port {}", port).into(),
                );
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
        }
    }
    Err(last_err
        .unwrap_or_else(|| "CloudStudio backend failed to start".into())
        .into())
}

fn stop_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let resource_dir = app.path().resource_dir()?;
            let out_dir = resource_dir.join("out");
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;

            let bin = find_sidecar_bin()?;
            let (child, port) = start_sidecar_with_retry(&bin, &out_dir, &data_dir, &resource_dir)?;

            if let Ok(mut guard) = app.state::<SidecarState>().0.lock() {
                *guard = Some(child);
            }

            let url: tauri::Url = format!("http://127.0.0.1:{}/", port).parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("CloudStudio IDE")
                .inner_size(1440.0, 900.0)
                .min_inner_size(900.0, 600.0)
                .center()
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building CloudStudio desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            stop_sidecar(app_handle);
        }
    });
}
