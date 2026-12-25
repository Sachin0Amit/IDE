// ============================================================
// RAG — retrieval-augmented context for the AI agent paths.
// Node twin: server/rag.mjs. Keep the two behaviourally identical
// (same chunking, same BM25 constants, same tie-breaks) — the
// cross-backend digest printed by scripts/ai-rag.mjs asserts it.
// ============================================================

use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

const K1: f64 = 1.2;
const B: f64 = 0.75;
const PATH_BOOST: f64 = 3.0;
const CHUNK_LINES: usize = 48;
const CHUNK_STEP: usize = 40; // 48-line windows with 8-line overlap
const MAX_CHUNK_CHARS: usize = 2400;
const DEFAULT_TOP_K: usize = 8;
const MAX_TOP_K: usize = 32;
const CONTEXT_BUDGET_CHARS: usize = 9000;
const ACTIVE_FILE_MAX_CHARS: usize = 3500;
const SMALL_WORKSPACE_CHARS: usize = 6000;
const MAX_FILES: usize = 200;

fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// ASCII-alphanumeric runs of length >= 2 from the lowercased input.
pub fn tokenize(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() {
            cur.push(ch);
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                out.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.len() >= 2 {
        out.push(cur);
    }
    out
}

pub struct Chunk {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub text: String,
}

/// Split one file into overlapping line windows.
pub fn chunk_file(path: &str, text: &str) -> Vec<Chunk> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut chunks: Vec<Chunk> = Vec::new();
    let mut start = 0usize;
    while start < lines.len() {
        let end = (start + CHUNK_LINES).min(lines.len());
        let mut body = lines[start..end].join("\n");
        if body.chars().count() > MAX_CHUNK_CHARS {
            body = truncate_chars(&body, MAX_CHUNK_CHARS);
        }
        chunks.push(Chunk {
            path: path.to_string(),
            start_line: start + 1,
            end_line: end,
            text: body,
        });
        if end >= lines.len() {
            break;
        }
        start += CHUNK_STEP;
    }
    chunks
}

pub struct RagIndex {
    chunks: Vec<Chunk>,
    tf: Vec<HashMap<String, u32>>,
    lens: Vec<usize>,
    df: HashMap<String, u32>,
    n: usize,
    avgdl: f64,
}

/// Build the BM25 statistics over every chunk of every file.
pub fn build_index(files: &BTreeMap<String, String>) -> RagIndex {
    let mut chunks: Vec<Chunk> = Vec::new();
    for (i, (p, text)) in files.iter().enumerate() {
        if i >= MAX_FILES {
            break;
        }
        chunks.extend(chunk_file(p, text));
    }
    let mut tf: Vec<HashMap<String, u32>> = Vec::with_capacity(chunks.len());
    let mut lens: Vec<usize> = Vec::with_capacity(chunks.len());
    let mut df: HashMap<String, u32> = HashMap::new();
    let mut total: usize = 0;
    for c in &chunks {
        let mut counts: HashMap<String, u32> = HashMap::new();
        let source = format!("{} {}", c.path, c.text);
        for t in tokenize(&source) {
            *counts.entry(t).or_insert(0) += 1;
        }
        let mut len = 0usize;
        for v in counts.values() {
            len += *v as usize;
        }
        for k in counts.keys() {
            *df.entry(k.clone()).or_insert(0) += 1;
        }
        total += len;
        tf.push(counts);
        lens.push(len);
    }
    let n = chunks.len();
    let avgdl = if n > 0 { total as f64 / n as f64 } else { 0.0 };
    RagIndex { chunks, tf, lens, df, n, avgdl }
}

#[derive(Clone)]
pub struct Hit {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub score: f64,
    pub chars: usize,
    pub text: String,
}

/// Rank chunks against the query; returns the top hits with their text.
pub fn search_index(index: &RagIndex, query: &str, top_k: usize) -> Vec<Hit> {
    let mut q_terms: Vec<String> = Vec::new();
    for t in tokenize(query) {
        if !q_terms.contains(&t) {
            q_terms.push(t);
        }
    }
    let mut hits: Vec<Hit> = Vec::new();
    for (i, c) in index.chunks.iter().enumerate() {
        let counts = &index.tf[i];
        let mut score = 0.0f64;
        let mut mentioned = false;
        let path_tokens: std::collections::HashSet<String> =
            tokenize(&c.path).into_iter().collect();
        for term in &q_terms {
            let tf = counts.get(term).map(|v| *v as f64).unwrap_or(0.0);
            if tf > 0.0 {
                let dfv = index.df.get(term).map(|v| *v as f64).unwrap_or(0.0);
                let idf = ((index.n as f64 - dfv + 0.5) / (dfv + 0.5) + 1.0).ln();
                let dl = index.lens[i] as f64;
                let avgdl = if index.avgdl > 0.0 { index.avgdl } else { 1.0 };
                let denom = tf + K1 * (1.0 - B + B * dl / avgdl);
                score += idf * ((tf * (K1 + 1.0)) / denom);
            }
            if path_tokens.contains(term) {
                mentioned = true;
            }
        }
        if mentioned {
            score *= PATH_BOOST;
        }
        if score > 0.0 {
            hits.push(Hit {
                path: c.path.clone(),
                start_line: c.start_line,
                end_line: c.end_line,
                score,
                chars: c.text.chars().count(),
                text: c.text.clone(),
            });
        }
    }
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap()
            .then(a.path.cmp(&b.path))
            .then(a.start_line.cmp(&b.start_line))
    });
    let k = top_k.clamp(1, MAX_TOP_K);
    hits.truncate(k);
    hits
}

pub struct RagStats {
    pub files: usize,
    pub indexed: usize,
    pub retrieved: usize,
    pub ms: u128,
}

pub struct RagContext {
    pub context: String,
    pub chunks: Vec<Hit>,
    pub small: bool,
    pub stats: RagStats,
}

/// Compose the AI context for a request (see server/rag.mjs).
pub fn compose_context(
    files: &BTreeMap<String, String>,
    query: &str,
    active_file: Option<&str>,
    top_k: Option<usize>,
) -> RagContext {
    let started = Instant::now();
    let paths: Vec<&String> = files.keys().take(MAX_FILES).collect();
    if paths.is_empty() {
        return RagContext {
            context: "(empty workspace)".to_string(),
            chunks: Vec::new(),
            small: false,
            stats: RagStats { files: 0, indexed: 0, retrieved: 0, ms: started.elapsed().as_millis() },
        };
    }
    let total_chars: usize = files.values().map(|v| v.chars().count()).sum();

    // Small workspace: include everything (legacy format, recall 1.0).
    if total_chars <= SMALL_WORKSPACE_CHARS {
        let mut parts: Vec<String> = Vec::new();
        for p in &paths {
            let mut content = files[*p].clone();
            if content.chars().count() > ACTIVE_FILE_MAX_CHARS {
                content = truncate_chars(&content, ACTIVE_FILE_MAX_CHARS) + "\n... (truncated)";
            }
            parts.push(format!("--- {} ---\n{}", p, content));
        }
        return RagContext {
            context: format!("Workspace files:\n{}", parts.join("\n\n")),
            chunks: Vec::new(),
            small: true,
            stats: RagStats {
                files: paths.len(),
                indexed: 0,
                retrieved: parts.len(),
                ms: started.elapsed().as_millis(),
            },
        };
    }

    let index = build_index(files);
    let k = top_k.unwrap_or(DEFAULT_TOP_K).clamp(1, MAX_TOP_K);
    let hits = search_index(&index, query, k);
    let active: Option<String> = active_file
        .and_then(|a| if files.contains_key(a) { Some(a.to_string()) } else { None });

    let mut sections: Vec<String> = Vec::new();
    sections.push(format!(
        "Workspace file index ({} files):\n{}",
        paths.len(),
        paths
            .iter()
            .map(|p| format!("- {} ({} lines)", p, files[*p].split('\n').count()))
            .collect::<Vec<_>>()
            .join("\n")
    ));
    if let Some(a) = &active {
        let mut content = files[a].clone();
        if content.chars().count() > ACTIVE_FILE_MAX_CHARS {
            content = truncate_chars(&content, ACTIVE_FILE_MAX_CHARS) + "\n... (truncated)";
        }
        sections.push(format!("Active file {} (full):\n{}", a, content));
    }
    let mut budget = CONTEXT_BUDGET_CHARS as i64;
    let mut picked: Vec<Hit> = Vec::new();
    for h in &hits {
        let cost = h.text.chars().count() as i64;
        if budget - cost < 0 {
            break;
        }
        budget -= cost;
        picked.push(h.clone());
    }
    if !picked.is_empty() {
        sections.push(format!(
            "Retrieved context (top {} of {} chunks, ranked by BM25 relevance to the request):\n{}",
            picked.len(),
            index.n,
            picked
                .iter()
                .map(|h| format!("--- {} (lines {}-{}) ---\n{}", h.path, h.start_line, h.end_line, h.text))
                .collect::<Vec<_>>()
                .join("\n\n")
        ));
    } else {
        sections.push("Retrieved context: (no chunks matched the request — use read_file to inspect files on demand)".to_string());
    }
    let retrieved_count = picked.len();
    RagContext {
        context: sections.join("\n\n"),
        chunks: picked,
        small: false,
        stats: RagStats {
            files: paths.len(),
            indexed: index.n,
            retrieved: retrieved_count,
            ms: started.elapsed().as_millis(),
        },
    }
}
