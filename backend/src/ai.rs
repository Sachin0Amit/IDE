// AI hub — one interface to many model providers. Wire-compatible port of
// the Node `ai-hub.mjs`: same provider table, same request shapes, same
// config file (data/ai-config.json), same fallback rules. Keys never leave
// the server; the public config only reports hasKey/keyPreview.

use crate::util::{atomic_write_secret_json, now_ms, read_json_file};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};
use std::time::Duration;

pub struct ProviderDef {
    pub id: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub base_url: &'static str,
    pub models: &'static [&'static str],
    pub key_hint: &'static str,
    pub env_var: &'static str,
}

pub const PROVIDERS: &[ProviderDef] = &[
    ProviderDef {
        id: "openai",
        label: "OpenAI",
        kind: "openai",
        base_url: "https://api.openai.com/v1",
        models: &["gpt-4.1-mini", "gpt-4o-mini", "gpt-4o", "gpt-4.1"],
        key_hint: "OPENAI_API_KEY",
        env_var: "OPENAI_API_KEY",
    },
    ProviderDef {
        id: "anthropic",
        label: "Anthropic",
        kind: "anthropic",
        base_url: "https://api.anthropic.com",
        models: &["claude-sonnet-4-5", "claude-3-5-haiku-latest", "claude-opus-4-1"],
        key_hint: "ANTHROPIC_API_KEY",
        env_var: "ANTHROPIC_API_KEY",
    },
    ProviderDef {
        id: "google",
        label: "Google Gemini",
        kind: "google",
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        models: &["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-pro"],
        key_hint: "GEMINI_API_KEY",
        env_var: "GEMINI_API_KEY",
    },
    ProviderDef {
        id: "deepseek",
        label: "DeepSeek",
        kind: "openai",
        base_url: "https://api.deepseek.com/v1",
        models: &["deepseek-chat", "deepseek-reasoner"],
        key_hint: "DEEPSEEK_API_KEY",
        env_var: "DEEPSEEK_API_KEY",
    },
    ProviderDef {
        id: "groq",
        label: "Groq",
        kind: "openai",
        base_url: "https://api.groq.com/openai/v1",
        models: &["llama-3.3-70b-versatile", "qwen2.5-32b"],
        key_hint: "GROQ_API_KEY",
        env_var: "GROQ_API_KEY",
    },
    ProviderDef {
        id: "openrouter",
        label: "OpenRouter",
        kind: "openai",
        base_url: "https://openrouter.ai/api/v1",
        models: &[
            "openai/gpt-4o-mini",
            "anthropic/claude-3.5-sonnet",
            "meta-llama/llama-3.3-70b-instruct",
        ],
        key_hint: "OPENROUTER_API_KEY",
        env_var: "OPENROUTER_API_KEY",
    },
    ProviderDef {
        id: "ollama",
        label: "Ollama (local)",
        kind: "openai",
        base_url: "http://localhost:11434/v1",
        models: &["llama3.2", "qwen2.5-coder", "deepseek-coder-v2"],
        key_hint: "not required",
        env_var: "",
    },
    ProviderDef {
        id: "zai",
        label: "Z.AI",
        kind: "zai",
        base_url: "",
        models: &["glm-4.6", "glm-4.5-air"],
        key_hint: "ZAI_API_KEY (or the sandbox SDK)",
        env_var: "ZAI_API_KEY",
    },
];

pub fn provider_def(id: &str) -> Option<&'static ProviderDef> {
    PROVIDERS.iter().find(|p| p.id == id)
}

fn mask_key(key: &str) -> String {
    if key.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 5 {
        return "…".to_string();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 2..].iter().collect();
    format!("{}…{}", head, tail)
}

pub struct AiHub {
    config: RwLock<Value>,
    config_path: PathBuf,
    project_root: PathBuf,
    http: reqwest::Client,
    save_lock: Mutex<()>,
}

fn validate_base_url(raw: &str) -> Result<(), String> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(());
    }
    let lower = s.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return Err("baseUrl must start with http:// or https://".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid baseUrl".into());
    }
    Ok(())
}

impl AiHub {
    pub fn new(data_dir: &PathBuf, project_root: PathBuf) -> AiHub {
        let config_path = data_dir.join("ai-config.json");
        let mut config = read_json_file(&config_path).unwrap_or_else(|| {
            json!({ "providers": {}, "active": { "provider": "zai", "model": "glm-4.6" } })
        });
        if !config.get("providers").map(|p| p.is_object()).unwrap_or(false) {
            config["providers"] = json!({});
        }
        if config.get("active").is_none() {
            config["active"] = json!({ "provider": "zai", "model": "glm-4.6" });
        }
        AiHub {
            config: RwLock::new(config),
            config_path,
            project_root,
            http: reqwest::Client::new(),
            save_lock: Mutex::new(()),
        }
    }

    fn save(&self) -> Result<(), String> {
        let _guard = self.save_lock.lock().unwrap();
        let snapshot = self.config.read().unwrap().clone();
        atomic_write_secret_json(&self.config_path, &snapshot)
            .map_err(|e| format!("failed to save ai config: {}", e))
    }

    fn cfg(&self) -> Value {
        self.config.read().unwrap().clone()
    }

    // ---------- config API ----------

    pub fn public_config(&self) -> Value {
        let cfg = self.cfg();
        let providers: Vec<Value> = PROVIDERS
            .iter()
            .map(|def| {
                let user = cfg
                    .get("providers")
                    .and_then(|p| p.get(def.id))
                    .cloned()
                    .unwrap_or(Value::Null);
                let user_key = user.get("apiKey").and_then(|k| k.as_str()).unwrap_or("");
                let user_base = user
                    .get("baseUrl")
                    .and_then(|b| b.as_str())
                    .filter(|b| !b.is_empty());
                let block_env = user
                    .get("blockEnvKey")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    || user_base.map(|b| b != def.base_url).unwrap_or(false);
                let env_key = if def.env_var.is_empty() || block_env {
                    String::new()
                } else {
                    std::env::var(def.env_var).unwrap_or_default()
                };
                let has_key = !user_key.is_empty() || !env_key.is_empty();
                let base_url = user_base.unwrap_or(def.base_url);
                let model = user
                    .get("model")
                    .and_then(|m| m.as_str())
                    .filter(|m| !m.is_empty())
                    .unwrap_or_else(|| def.models.first().copied().unwrap_or(""))
                    .to_string();
                json!({
                    "id": def.id,
                    "label": def.label,
                    "kind": def.kind,
                    "models": def.models,
                    "keyHint": def.key_hint,
                    "baseUrl": base_url,
                    "model": model,
                    "enabled": user.get("enabled").and_then(|e| e.as_bool()).unwrap_or(false),
                    "hasKey": has_key,
                    "keyPreview": mask_key(user_key),
                })
            })
            .collect();
        json!({
            "active": cfg.get("active").cloned().unwrap_or(json!({})),
            "providers": providers,
        })
    }

    pub fn set_active(&self, provider: &str, model: &str) -> Result<(), String> {
        if provider_def(provider).is_none() {
            return Err(format!("unknown provider: {}", provider));
        }
        let prev = {
            let mut cfg = self.config.write().unwrap();
            let prev = cfg.get("active").cloned();
            cfg["active"] = json!({ "provider": provider, "model": model });
            prev
        };
        if let Err(e) = self.save() {
            if let Some(p) = prev {
                self.config.write().unwrap()["active"] = p;
            }
            return Err(e);
        }
        Ok(())
    }

    pub fn set_provider(&self, id: &str, patch: &Value) -> Result<(), String> {
        let def = provider_def(id).ok_or_else(|| format!("unknown provider: {}", id))?;
        let src = patch
            .as_object()
            .ok_or_else(|| "patch must be an object".to_string())?;
        for (k, v) in src {
            match k.as_str() {
                "apiKey" | "baseUrl" | "model" => {
                    if !v.is_string() {
                        return Err(format!("{} must be a string", k));
                    }
                    if k == "baseUrl" {
                        validate_base_url(v.as_str().unwrap_or(""))?;
                    }
                }
                "enabled" => {
                    if !v.is_boolean() {
                        return Err("enabled must be a boolean".into());
                    }
                }
                _ => {
                    return Err(format!("unsupported provider field: {}", k));
                }
            }
        }
        let prev_entry = {
            let mut cfg = self.config.write().unwrap();
            if !cfg["providers"].is_object() {
                cfg["providers"] = json!({});
            }
            let providers = cfg["providers"].as_object_mut().unwrap();
            let prev = providers.get(id).cloned();
            let entry = providers
                .entry(id.to_string())
                .or_insert_with(|| json!({}));
            if let Some(dst) = entry.as_object_mut() {
                let old_base = dst
                    .get("baseUrl")
                    .and_then(|b| b.as_str())
                    .filter(|b| !b.is_empty())
                    .unwrap_or(def.base_url)
                    .to_string();
                let new_base_opt = src
                    .get("baseUrl")
                    .and_then(|b| b.as_str())
                    .map(|b| b.trim().to_string());
                let explicit_new_key = src
                    .get("apiKey")
                    .and_then(|k| k.as_str())
                    .map(|k| !k.is_empty())
                    .unwrap_or(false);

                for (k, v) in src {
                    if k == "baseUrl" {
                        let cleaned = v.as_str().unwrap_or("").trim().to_string();
                        dst.insert(k.clone(), json!(cleaned));
                    } else {
                        dst.insert(k.clone(), v.clone());
                    }
                }

                if let Some(new_base) = new_base_opt {
                    let effective_new = if new_base.is_empty() {
                        def.base_url
                    } else {
                        new_base.as_str()
                    };
                    if effective_new != old_base && !explicit_new_key {
                        dst.remove("apiKey");
                        if effective_new != def.base_url {
                            dst.insert("blockEnvKey".into(), json!(true));
                        } else {
                            dst.remove("blockEnvKey");
                        }
                    } else if explicit_new_key || effective_new == def.base_url {
                        dst.remove("blockEnvKey");
                    }
                } else if explicit_new_key {
                    dst.remove("blockEnvKey");
                }
            }
            prev
        };
        if let Err(e) = self.save() {
            let mut cfg = self.config.write().unwrap();
            if let Some(providers) = cfg["providers"].as_object_mut() {
                match prev_entry {
                    Some(prev) => {
                        providers.insert(id.to_string(), prev);
                    }
                    None => {
                        providers.remove(id);
                    }
                }
            }
            return Err(e);
        }
        Ok(())
    }

    // ---------- runtime resolution ----------

    fn resolve(&self, id: &str) -> (String, String, String, String) {
        // (kind, api_key, base_url, default_model)
        let cfg = self.cfg();
        let def = provider_def(id);
        let (label, kind, base, default_model) = match def {
            Some(d) => (
                d.id.to_string(),
                d.kind.to_string(),
                d.base_url.to_string(),
                d.models.first().copied().unwrap_or("").to_string(),
            ),
            None => (id.to_string(), "openai".into(), String::new(), String::new()),
        };
        let user = cfg
            .get("providers")
            .and_then(|p| p.get(label.clone()))
            .cloned()
            .unwrap_or(Value::Null);
        let env_var = def.map(|d| d.env_var).unwrap_or("");
        let user_base = user
            .get("baseUrl")
            .and_then(|b| b.as_str())
            .filter(|b| !b.is_empty());
        let block_env = user
            .get("blockEnvKey")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || user_base.map(|b| b != base).unwrap_or(false);
        let mut api_key = user
            .get("apiKey")
            .and_then(|k| k.as_str())
            .unwrap_or("")
            .to_string();
        if api_key.is_empty() && !env_var.is_empty() && !block_env {
            api_key = std::env::var(env_var).unwrap_or_default();
        }
        let base_url = user_base.unwrap_or(&base).to_string();
        let default_override = user
            .get("model")
            .and_then(|m| m.as_str())
            .filter(|m| !m.is_empty())
            .unwrap_or(&default_model)
            .to_string();
        (kind, api_key, base_url, default_override)
    }

    // ---------- completion ----------

    pub async fn chat_completion(
        &self,
        provider: &str,
        model: &str,
        messages: &Value,
        temperature: Option<f64>,
        max_tokens: Option<u64>,
        timeout_ms: u64,
    ) -> Result<String, String> {
        let cfg = self.cfg();
        let active_provider = cfg
            .get("active")
            .and_then(|a| a.get("provider"))
            .and_then(|p| p.as_str())
            .unwrap_or("zai")
            .to_string();
        let active_model = cfg
            .get("active")
            .and_then(|a| a.get("model"))
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_string();
        let provider = if provider.is_empty() {
            active_provider.as_str()
        } else {
            provider
        };
        let (kind, api_key, base_url, default_model) = self.resolve(provider);
        let model = if model.is_empty() {
            if !active_model.is_empty()
                && cfg
                    .get("active")
                    .and_then(|a| a.get("provider"))
                    .and_then(|p| p.as_str())
                    .map(|p| p == provider)
                    .unwrap_or(false)
            {
                active_model.clone()
            } else {
                default_model.clone()
            }
        } else {
            model.to_string()
        };
        let messages = if messages.is_array() {
            messages.clone()
        } else {
            json!([])
        };
        let temperature = temperature.unwrap_or(0.4);
        let max_tokens = max_tokens.unwrap_or(4096);
        let _ = api_key; // used per-kind below

        match kind.as_str() {
            "anthropic" => {
                if api_key.is_empty() {
                    return Err("Anthropic API key not configured".into());
                }
                anthropic_chat(&self.http, &base_url, &api_key, &model, &messages, temperature, max_tokens, timeout_ms).await
            }
            "google" => {
                if api_key.is_empty() {
                    return Err("Gemini API key not configured".into());
                }
                google_chat(&self.http, &base_url, &api_key, &model, &messages, temperature, max_tokens, timeout_ms).await
            }
            "zai" => {
                if !api_key.is_empty() {
                    let base = if !base_url.is_empty() {
                        base_url.clone()
                    } else {
                        std::env::var("ZAI_BASE_URL")
                            .ok()
                            .filter(|b| !b.is_empty())
                            .unwrap_or_else(|| "https://api.z.ai/api/paas/v4".into())
                    };
                    openai_chat(
                        &self.http, &base, &api_key, &model, &messages,
                        temperature, max_tokens, timeout_ms,
                    )
                    .await
                } else {
                    self.zai_sdk_chat(&messages, timeout_ms).await
                }
            }
            _ => {
                openai_chat(
                    &self.http, &base_url, &api_key, &model, &messages,
                    temperature, max_tokens, timeout_ms,
                )
                .await
            }
        }
    }

    /// Z.AI through the bundled sandbox SDK. The SDK itself is a Node module,
    /// so a tiny helper script is spawned for the keyless sandboxed path.
    pub async fn zai_sdk_chat(&self, messages: &Value, timeout_ms: u64) -> Result<String, String> {
        const MAX_ZAI_OUTPUT: usize = 256 * 1024;
        let payload = json!({ "messages": messages, "timeoutMs": timeout_ms });
        let mut cmd = tokio::process::Command::new("node");
        cmd.arg("server/zai-call.mjs")
            .current_dir(&self.project_root)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("zai sdk unavailable: {}", e))?;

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

        async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut pipe: R, sink: &mut Vec<u8>) {
            use tokio::io::AsyncReadExt;
            let mut chunk = vec![0u8; 8192];
            loop {
                match pipe.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if sink.len() < MAX_ZAI_OUTPUT {
                            let keep = n.min(MAX_ZAI_OUTPUT - sink.len());
                            sink.extend_from_slice(&chunk[..keep]);
                        }
                    }
                }
            }
        }

        let stdin_pipe = child.stdin.take();
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let body = payload.to_string();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let deadline = Duration::from_millis(timeout_ms.saturating_add(10_000).min(180_000));

        let result = tokio::time::timeout(deadline, async {
            let write_in = async {
                use tokio::io::AsyncWriteExt;
                if let Some(mut stdin) = stdin_pipe {
                    let _ = stdin.write_all(body.as_bytes()).await;
                    let _ = stdin.shutdown().await;
                }
            };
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
            tokio::join!(write_in, read_out, read_err);
            child.wait().await
        })
        .await;

        match result {
            Ok(Ok(_status)) => {
                #[cfg(unix)]
                {
                    pgid_guard.0 = None;
                }
            }
            Ok(Err(e)) => {
                #[cfg(unix)]
                {
                    pgid_guard.0 = None;
                }
                return Err(format!("zai sdk failed: {}", e));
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
                return Err("LLM timeout".to_string());
            }
        }
        let stdout = String::from_utf8_lossy(&out).to_string();
        let stderr = String::from_utf8_lossy(&err).to_string();
        let parsed: Value = serde_json::from_str(stdout.trim()).map_err(|_| {
            let detail = if !stdout.trim().is_empty() {
                stdout.trim()
            } else {
                stderr.trim()
            };
            format!(
                "zai sdk returned invalid output: {}",
                crate::util::truncate_chars(detail, 200)
            )
        })?;
        if let Some(err) = parsed.get("error").and_then(|e| e.as_str()) {
            return Err(err.to_string());
        }
        Ok(parsed
            .get("text")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string())
    }

    /// Try the preferred provider first, then fall back to any configured
    /// and enabled provider, mirroring `chatWithFallback`.
    pub async fn chat_with_fallback(
        &self,
        preferred: Option<&str>,
        messages: &Value,
        model: Option<&str>,
    ) -> Result<(String, String), String> {
        let cfg = self.cfg();
        let mut order: Vec<String> = Vec::new();
        if let Some(p) = preferred {
            if !p.is_empty() && !order.iter().any(|x| x == p) {
                order.push(p.to_string());
            }
        }
        if let Some(providers) = cfg.get("providers").and_then(|p| p.as_object()) {
            for (id, p) in providers {
                let enabled = p.get("enabled").and_then(|e| e.as_bool()).unwrap_or(false);
                if enabled && !order.iter().any(|x| x == id) {
                    order.push(id.clone());
                }
            }
        }
        let active = cfg
            .get("active")
            .and_then(|a| a.get("provider"))
            .and_then(|p| p.as_str())
            .unwrap_or("zai")
            .to_string();
        if !order.iter().any(|x| x == &active) {
            order.push(active.clone());
        }
        if order.is_empty() {
            order.push("zai".into());
        }

        let preferred_nonempty = preferred.filter(|p| !p.is_empty());
        let mut last_err: Option<String> = None;
        for id in order {
            // Do not send the preferred/active provider's model ID to a different fallback provider.
            let call_model = if preferred_nonempty == Some(id.as_str())
                || (preferred_nonempty.is_none() && id == active)
            {
                model.unwrap_or("")
            } else {
                ""
            };
            match self
                .chat_completion(&id, call_model, messages, None, None, 120_000)
                .await
            {
                Ok(text) => return Ok((text, id)),
                Err(e) => {
                    let retryable = is_retryable(&e);
                    tracing::warn!(provider = %id, error = %e, "provider failed");
                    last_err = Some(e);
                    if !retryable {
                        break;
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| "no provider available".into()))
    }

    /// Quick connectivity check used by the settings UI.
    pub async fn test_provider(&self, id: &str) -> Result<Value, String> {
        let started = now_ms();
        let text = self
            .chat_completion(
                id,
                "",
                &json!([{ "role": "user", "content": "Reply with exactly: ok" }]),
                Some(0.0),
                Some(64),
                20_000,
            )
            .await?;
        Ok(json!({
            "ok": true,
            "ms": now_ms().saturating_sub(started),
            "sample": crate::util::truncate_chars(&text, 40),
        }))
    }
}

/// Node fallback rule: continue only on leading HTTP 429/5xx, rate limit,
/// timeout, or connection errors.
fn is_retryable(msg: &str) -> bool {
    let lower = msg.to_lowercase();
    if lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("timeout")
        || lower.contains("econn")
        || lower.contains("fetch failed")
    {
        return true;
    }
    // Leading HTTP 429 or 5xx status code formatted as "<status> <reason>: ..."
    let bytes = lower.trim_start().as_bytes();
    if bytes.len() >= 3 {
        let is_429 = bytes[0] == b'4' && bytes[1] == b'2' && bytes[2] == b'9';
        let is_5xx = bytes[0] == b'5' && bytes[1].is_ascii_digit() && bytes[2].is_ascii_digit();
        if (is_429 || is_5xx) && (bytes.len() == 3 || !bytes[3].is_ascii_alphanumeric()) {
            return true;
        }
    }
    false
}

async fn http_post_json(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    body: &Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
    let deadline = Duration::from_millis(timeout_ms);
    let mut req = client.post(url).timeout(deadline).json(body);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let result = tokio::time::timeout(deadline, async {
        let mut resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                "timeout".to_string()
            } else {
                format!("fetch failed: {}", e)
            }
        })?;
        let status = resp.status();
        let reason = status.canonical_reason().unwrap_or("");
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            if e.is_timeout() {
                "timeout".to_string()
            } else {
                format!("fetch failed: {}", e)
            }
        })? {
            if buf.len().saturating_add(chunk.len()) > MAX_BODY_BYTES {
                return Err("provider response too large (max 4 MiB)".into());
            }
            buf.extend_from_slice(&chunk);
        }
        Ok::<_, String>((status, reason, buf))
    })
    .await;
    let (status, reason, buf) = match result {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err("timeout".into()),
    };
    let text = String::from_utf8_lossy(&buf);
    if !status.is_success() {
        return Err(format!(
            "{} {}: {}",
            status.as_u16(),
            reason,
            crate::util::truncate_chars(&text, 300)
        ));
    }
    serde_json::from_str(&text)
        .map_err(|e| format!("invalid provider response: {}", e))
}

fn role_content(messages: &Value) -> Vec<(String, String)> {
    messages
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    Some((
                        m.get("role")?.as_str()?.to_string(),
                        m.get("content")?.as_str()?.to_string(),
                    ))
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

async fn openai_chat(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &Value,
    temperature: f64,
    max_tokens: u64,
    timeout_ms: u64,
) -> Result<String, String> {
    let base = base_url.trim_end_matches('/');
    let mut headers = vec![("Content-Type".into(), "application/json".into())];
    if !api_key.is_empty() {
        headers.push(("Authorization".into(), format!("Bearer {}", api_key)));
    }
    let body = json!({
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
    });
    let data = http_post_json(client, &format!("{}/chat/completions", base), &headers, &body, timeout_ms).await?;
    Ok(data
        .pointer("/choices/0/message/content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string())
}

async fn anthropic_chat(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &Value,
    temperature: f64,
    max_tokens: u64,
    timeout_ms: u64,
) -> Result<String, String> {
    let base = base_url.trim_end_matches('/');
    let pairs = role_content(messages);
    let system = pairs
        .iter()
        .filter(|(r, _)| r == "system")
        .map(|(_, c)| c.clone())
        .collect::<Vec<_>>()
        .join("\n\n");
    let rest: Vec<Value> = pairs
        .iter()
        .filter(|(r, _)| r != "system")
        .map(|(r, c)| {
            json!({ "role": if r == "assistant" { "assistant" } else { "user" }, "content": c })
        })
        .collect();
    if rest.is_empty() {
        return Err("no non-system messages provided".into());
    }
    let mut body = Map::new();
    body.insert("model".into(), json!(model));
    if !system.is_empty() {
        body.insert("system".into(), json!(system));
    }
    body.insert("messages".into(), json!(rest));
    body.insert("max_tokens".into(), json!(max_tokens));
    body.insert("temperature".into(), json!(temperature));
    let headers = vec![
        ("Content-Type".into(), "application/json".into()),
        ("x-api-key".into(), api_key.to_string()),
        ("anthropic-version".into(), "2023-06-01".into()),
    ];
    let data = http_post_json(
        client,
        &format!("{}/v1/messages", base),
        &headers,
        &Value::Object(body),
        timeout_ms,
    )
    .await?;
    let text = data
        .get("content")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    Ok(text)
}

async fn google_chat(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &Value,
    temperature: f64,
    max_tokens: u64,
    timeout_ms: u64,
) -> Result<String, String> {
    let base = base_url.trim_end_matches('/');
    let pairs = role_content(messages);
    let system = pairs
        .iter()
        .filter(|(r, _)| r == "system")
        .map(|(_, c)| c.clone())
        .collect::<Vec<_>>()
        .join("\n\n");
    let contents: Vec<Value> = pairs
        .iter()
        .filter(|(r, _)| r != "system")
        .map(|(r, c)| {
            json!({
                "role": if r == "assistant" { "model" } else { "user" },
                "parts": [{ "text": c }],
            })
        })
        .collect();
    if contents.is_empty() {
        return Err("no non-system messages provided".into());
    }
    let mut body = Map::new();
    if !system.is_empty() {
        body.insert("system_instruction".into(), json!({ "parts": [{ "text": system }] }));
    }
    body.insert("contents".into(), json!(contents));
    body.insert("generationConfig".into(), json!({ "temperature": temperature, "maxOutputTokens": max_tokens }));
    let url = format!("{}/models/{}:generateContent", base, urlencoding_lite(model));
    let headers = vec![
        ("Content-Type".into(), "application/json".into()),
        ("x-goog-api-key".into(), api_key.to_string()),
    ];
    let data = http_post_json(client, &url, &headers, &Value::Object(body), timeout_ms).await?;
    let text = data
        .pointer("/candidates/0/content/parts")
        .and_then(|p| p.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    Ok(text)
}

/// Minimal percent-encoding for URL query values (Google uses ?key=...).
fn urlencoding_lite(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retryable_rules_match_node() {
        assert!(is_retryable("429 Too Many Requests: x"));
        assert!(is_retryable("500 Internal Server Error: x"));
        assert!(is_retryable("503 Service Unavailable: busy"));
        assert!(is_retryable("timeout"));
        assert!(!is_retryable("400 Bad Request: max 512 tokens exceeded"));
        assert!(!is_retryable("401 Unauthorized: bad key"));
        assert!(!is_retryable("Anthropic API key not configured"));
        assert!(!is_retryable("generate error"));
        assert!(!is_retryable("4290 bytes exceeded"));
    }

    #[test]
    fn mask_key_never_exposes_secret() {
        assert_eq!(mask_key(""), "");
        assert_eq!(mask_key("a"), "…");
        assert_eq!(mask_key("12345"), "…");
        assert_eq!(mask_key("sk-1234567890ab"), "sk-…ab");
        assert_eq!(mask_key("éééééé"), "ééé…éé");
    }

    #[test]
    fn zai_env_var_is_exact() {
        assert_eq!(provider_def("zai").unwrap().env_var, "ZAI_API_KEY");
        assert_eq!(provider_def("ollama").unwrap().env_var, "");
    }
}
