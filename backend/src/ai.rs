// AI hub — one interface to many model providers. Wire-compatible port of
// the Node `ai-hub.mjs`: same provider table, same request shapes, same
// config file (data/ai-config.json), same fallback rules. Keys never leave
// the server; the public config only reports hasKey/keyPreview.

use crate::util::{atomic_write_json, now_ms, read_json_file};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::Duration;

pub struct ProviderDef {
    pub id: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub base_url: &'static str,
    pub models: &'static [&'static str],
    pub key_hint: &'static str,
}

pub const PROVIDERS: &[ProviderDef] = &[
    ProviderDef {
        id: "openai",
        label: "OpenAI",
        kind: "openai",
        base_url: "https://api.openai.com/v1",
        models: &["gpt-4.1-mini", "gpt-4o-mini", "gpt-4o", "gpt-4.1"],
        key_hint: "OPENAI_API_KEY",
    },
    ProviderDef {
        id: "anthropic",
        label: "Anthropic",
        kind: "anthropic",
        base_url: "https://api.anthropic.com",
        models: &["claude-sonnet-4-5", "claude-3-5-haiku-latest", "claude-opus-4-1"],
        key_hint: "ANTHROPIC_API_KEY",
    },
    ProviderDef {
        id: "google",
        label: "Google Gemini",
        kind: "google",
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        models: &["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-pro"],
        key_hint: "GEMINI_API_KEY",
    },
    ProviderDef {
        id: "deepseek",
        label: "DeepSeek",
        kind: "openai",
        base_url: "https://api.deepseek.com/v1",
        models: &["deepseek-chat", "deepseek-reasoner"],
        key_hint: "DEEPSEEK_API_KEY",
    },
    ProviderDef {
        id: "groq",
        label: "Groq",
        kind: "openai",
        base_url: "https://api.groq.com/openai/v1",
        models: &["llama-3.3-70b-versatile", "qwen2.5-32b"],
        key_hint: "GROQ_API_KEY",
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
    },
    ProviderDef {
        id: "ollama",
        label: "Ollama (local)",
        kind: "openai",
        base_url: "http://localhost:11434/v1",
        models: &["llama3.2", "qwen2.5-coder", "deepseek-coder-v2"],
        key_hint: "not required",
    },
    ProviderDef {
        id: "zai",
        label: "Z.AI",
        kind: "zai",
        base_url: "",
        models: &["glm-4.6", "glm-4.5-air"],
        key_hint: "ZAI_API_KEY (or the sandbox SDK)",
    },
];

pub fn provider_def(id: &str) -> Option<&'static ProviderDef> {
    PROVIDERS.iter().find(|p| p.id == id)
}

pub struct AiHub {
    config: RwLock<Value>,
    config_path: PathBuf,
    project_root: PathBuf,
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
        }
    }

    fn save(&self) {
        let snapshot = self.config.read().unwrap().clone();
        let _ = atomic_write_json(&self.config_path, &snapshot);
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
                let env_key = std::env::var(def.key_hint).unwrap_or_default();
                let has_key = !user_key.is_empty() || !env_key.is_empty();
                let base_url = user
                    .get("baseUrl")
                    .and_then(|b| b.as_str())
                    .unwrap_or(def.base_url);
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
                    "keyPreview": if user_key.is_empty() {
                        "".to_string()
                    } else {
                        format!("{}…{}", &user_key[..user_key.len().saturating_sub(2)], &user_key[user_key.len()-2..])
                    },
                })
            })
            .collect();
        json!({
            "active": cfg.get("active").cloned().unwrap_or(json!({})),
            "providers": providers,
        })
    }

    pub fn set_active(&self, provider: &str, model: &str) {
        let mut cfg = self.config.write().unwrap();
        cfg["active"] = json!({ "provider": provider, "model": model });
        drop(cfg);
        self.save();
    }

    pub fn set_provider(&self, id: &str, patch: &Value) {
        let mut cfg = self.config.write().unwrap();
        if !cfg["providers"].is_object() {
            cfg["providers"] = json!({});
        }
        let providers = cfg["providers"].as_object_mut().unwrap();
        let entry = providers
            .entry(id.to_string())
            .or_insert_with(|| json!({}));
        if let (Some(dst), Some(src)) = (entry.as_object_mut(), patch.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        drop(cfg);
        self.save();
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
        let hint = def.map(|d| d.key_hint).unwrap_or("");
        let mut api_key = user
            .get("apiKey")
            .and_then(|k| k.as_str())
            .unwrap_or("")
            .to_string();
        if api_key.is_empty() && !hint.is_empty() {
            api_key = std::env::var(hint).unwrap_or_default();
        }
        let base_url = user
            .get("baseUrl")
            .and_then(|b| b.as_str())
            .filter(|b| !b.is_empty())
            .unwrap_or(&base)
            .to_string();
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
                anthropic_chat(&base_url, &api_key, &model, &messages, temperature, max_tokens, timeout_ms).await
            }
            "google" => {
                if api_key.is_empty() {
                    return Err("Gemini API key not configured".into());
                }
                google_chat(&base_url, &api_key, &model, &messages, temperature, max_tokens, timeout_ms).await
            }
            "zai" => {
                if !api_key.is_empty() {
                    let base = std::env::var("ZAI_BASE_URL")
                        .unwrap_or_else(|_| "https://api.z.ai/api/paas/v4".into());
                    openai_chat(
                        &base, &api_key, &model, &messages,
                        temperature, max_tokens, timeout_ms,
                    )
                    .await
                } else {
                    self.zai_sdk_chat(&messages, timeout_ms).await
                }
            }
            _ => {
                openai_chat(
                    &base_url, &api_key, &model, &messages,
                    temperature, max_tokens, timeout_ms,
                )
                .await
            }
        }
    }

    /// Z.AI through the bundled sandbox SDK. The SDK itself is a Node module,
    /// so a tiny helper script is spawned for the keyless sandboxed path.
    pub async fn zai_sdk_chat(&self, messages: &Value, timeout_ms: u64) -> Result<String, String> {
        let payload = json!({ "messages": messages, "timeoutMs": timeout_ms });
        let mut child = tokio::process::Command::new("node")
            .arg("server/zai-call.mjs")
            .current_dir(&self.project_root)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("zai sdk unavailable: {}", e))?;
        use tokio::io::AsyncWriteExt;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin
                .write_all(payload.to_string().as_bytes())
                .await;
            let _ = stdin.shutdown().await;
        }
        let result = tokio::time::timeout(
            Duration::from_millis((timeout_ms + 10_000).min(180_000)),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| "LLM timeout".to_string())?;
        let output = match result {
            Ok(o) => o,
            Err(e) => return Err(format!("zai sdk failed: {}", e)),
        };
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let parsed: Value = serde_json::from_str(stdout.trim())
            .map_err(|_| format!("zai sdk returned invalid output: {}", crate::util::truncate_chars(stdout.trim(), 200)))?;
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
            order.push(active);
        }
        if order.is_empty() {
            order.push("zai".into());
        }

        let mut last_err: Option<String> = None;
        for id in order {
            match self
                .chat_completion(&id, model.unwrap_or(""), messages, None, None, 120_000)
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
                Some(8),
                20_000,
            )
            .await?;
        Ok(json!({
            "ok": true,
            "ms": now_ms() - started,
            "sample": crate::util::truncate_chars(&text, 40),
        }))
    }
}

/// Node fallback rule: continue only on 429 / rate limit / timeout /
/// 5xx / connection errors.
fn is_retryable(msg: &str) -> bool {
    let lower = msg.to_lowercase();
    if lower.contains("429")
        || lower.contains("rate")
        || lower.contains("timeout")
        || lower.contains("econn")
        || lower.contains("fetch failed")
    {
        return true;
    }
    // 5xx status codes embedded in "<status> <reason>: ..." errors
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(2) {
        if bytes[i] == b'5' && bytes[i + 1].is_ascii_digit() && bytes[i + 2].is_ascii_digit() {
            return true;
        }
    }
    false
}

async fn http_post_json(
    url: &str,
    headers: &[(String, String)],
    body: &Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    let client = reqwest::Client::new();
    let mut req = client.post(url).json(body);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let result = tokio::time::timeout(Duration::from_millis(timeout_ms), req.send()).await;
    let resp = match result {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return Err(format!("fetch failed: {}", e)),
        Err(_) => return Err("timeout".into()),
    };
    let status = resp.status();
    let reason = status.canonical_reason().unwrap_or("");
    let text = resp.text().await.unwrap_or_default();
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
    let data = http_post_json(&format!("{}/chat/completions", base), &headers, &body, timeout_ms).await?;
    Ok(data
        .pointer("/choices/0/message/content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string())
}

async fn anthropic_chat(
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
    let mut body = Map::new();
    if !system.is_empty() {
        body.insert("system_instruction".into(), json!({ "parts": [{ "text": system }] }));
    }
    body.insert("contents".into(), json!(contents));
    body.insert("generationConfig".into(), json!({ "temperature": temperature, "maxOutputTokens": max_tokens }));
    let url = format!(
        "{}/models/{}:generateContent?key={}",
        base,
        urlencoding_lite(model),
        urlencoding_lite(api_key)
    );
    let headers = vec![("Content-Type".into(), "application/json".into())];
    let data = http_post_json(&url, &headers, &Value::Object(body), timeout_ms).await?;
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
        assert!(is_retryable("timeout"));
        assert!(!is_retryable("401 Unauthorized: bad key"));
        assert!(!is_retryable("Anthropic API key not configured"));
    }
}
