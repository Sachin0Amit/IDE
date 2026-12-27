// ============================================================
// HyperRAG — a nine-stage retrieval pipeline for the AI agent paths.
// Node twin: server/rag.mjs. Keep the two behaviourally identical:
// same chunking, same constants, same tie-breaks, same iteration order.
// scripts/hyper-rag.mjs asserts parity with a digest of the ranked set.
//
// Stage 0  chunking      48-line windows
// Stage 1  query         stem + thesaurus + corpus-mined associates
// Stage 2  lexical       Okapi BM25 over path+content (k1=1.2, b=0.75)
// Stage 3  dense         hashed char-n-gram vectors (3/4/5-grams,
//                         IDF-weighted, stop-n-grams dropped), cosine
// Stage 4  fusion        RRF candidate union + weighted lexical/dense sum
// Stage 5  graph         symbol graph (definitions <-> references)
// Stage 6  diversity     Maximal Marginal Relevance
// Stage 7  compression   line-level relevance selection
// Stage 8  verification  coverage + confidence + relative score floor
//
// Every stage is deterministic and offline: no embedding API, no model
// download, no key. A guest with no provider configured gets the full
// pipeline.
// ============================================================

use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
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

// ---- hyper-RAG constants (identical in server/rag.mjs) ----
const DIM: usize = 256; // hashed vector width
const NGRAM_SIZES: [usize; 3] = [3, 4, 5];
const MAX_NGRAMS_PER_CHUNK: usize = 1500;
const STOP_NGRAM_DF_RATIO: f64 = 0.6; // n-grams in >60% of chunks carry no signal
const RRF_K: f64 = 60.0; // Cormack et al. rank-fusion constant
const LEX_WEIGHT: f64 = 0.68;
const DENSE_WEIGHT: f64 = 32.0 / 100.0;
const DENSE_TOP_N: usize = 50;
const DENSE_MIN_COS: f64 = 0.04;
const DENSE_STANDALONE_MIN: f64 = 0.22; // raw cosine a dense-only candidate must clear
const GRAPH_TOP_SEEDS: usize = 4;
const GRAPH_BOOST: f64 = 0.55;
const GRAPH_MAX_ADDS: usize = 6;
const MMR_LAMBDA: f64 = 0.82;
const MMR_POOL: usize = 48;
const RELATIVE_FLOOR: f64 = 0.3;
const EXPAND_TERMS: usize = 4;
const EXPAND_WEIGHT: f64 = 0.45;
const COMPRESS_MAX_CHARS: usize = 1600;

// ---- snapshot-keyed index cache (identical in server/rag.mjs) ----
// build_index is deterministic on the file snapshot, but AI paths compose a
// context on EVERY request (agent turns, /api/ai/rag) and re-chunk + re-index
// the whole workspace each time even when nothing changed. The cache keys the
// built index on a sha256 digest of the exact file set the index covers
// (sorted paths truncated to MAX_FILES, the same set build_index walks), so
// any edit produces a different key and a stale index can never be served.
// CS_RAG_CACHE=0 disables; CS_RAG_CACHE_MAX bounds entries (LRU, default 8).
static RAG_CACHE_MAX: OnceLock<usize> = OnceLock::new();

fn rag_cache_max() -> usize {
    *RAG_CACHE_MAX.get_or_init(|| {
        if std::env::var("CS_RAG_CACHE").ok().as_deref() == Some("0") {
            0
        } else {
            std::env::var("CS_RAG_CACHE_MAX")
                .ok()
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(8)
        }
    })
}

static INDEX_CACHE: OnceLock<Mutex<IndexLru>> = OnceLock::new();

struct IndexLru {
    map: HashMap<String, Arc<RagIndex>>,
    order: VecDeque<String>,
}

/// sha256 over the exact file set the index covers (sorted, MAX_FILES cap).
fn files_digest(files: &BTreeMap<String, String>) -> String {
    let mut h = Sha256::new();
    for (i, (p, t)) in files.iter().enumerate() {
        if i >= MAX_FILES {
            break;
        }
        h.update(p.as_bytes());
        h.update(b"\0");
        h.update(t.as_bytes());
        h.update(b"\x01");
    }
    format!("{:x}", h.finalize())
}

/// Build or reuse the index for a snapshot; returns (index, cache_hit).
fn cached_index(files: &BTreeMap<String, String>, fresh: bool) -> (Arc<RagIndex>, bool) {
    let max = rag_cache_max();
    if max == 0 {
        return (Arc::new(build_index(files)), false);
    }
    let key = files_digest(files);
    let cache = INDEX_CACHE.get_or_init(|| {
        Mutex::new(IndexLru {
            map: HashMap::new(),
            order: VecDeque::new(),
        })
    });
    let mut lru = cache.lock().unwrap();
    if !fresh {
        if let Some(idx) = lru.map.get(&key) {
            let idx = idx.clone();
            if let Some(pos) = lru.order.iter().position(|k| k == &key) {
                lru.order.remove(pos);
                lru.order.push_back(key);
            }
            return (idx, true);
        }
    }
    let idx = Arc::new(build_index(files));
    lru.map.insert(key.clone(), idx.clone());
    lru.order.push_back(key);
    while lru.order.len() > max {
        if let Some(old) = lru.order.pop_front() {
            lru.map.remove(&old);
        }
    }
    (idx, false)
}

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

/// Light rule stemmer — mirrors server/rag.mjs exactly.
pub fn stem(word: &str) -> String {
    let w = word;
    if w.len() <= 3 {
        return w.to_string();
    }
    if w.ends_with("ies") && w.len() > 4 {
        return format!("{}y", &w[..w.len() - 3]);
    }
    if w.ends_with("sses") {
        return w[..w.len() - 2].to_string();
    }
    if w.ends_with("ing") && w.len() > 5 {
        return w[..w.len() - 3].to_string();
    }
    if w.ends_with("ed") && w.len() > 4 {
        return w[..w.len() - 2].to_string();
    }
    if w.ends_with('s') && !w.ends_with("ss") && !w.ends_with("us") && !w.ends_with("is") {
        return w[..w.len() - 1].to_string();
    }
    w.to_string()
}

/// Stemmed token view of a text (the semantic channel's vocabulary).
pub fn tokenize_stem(text: &str) -> Vec<String> {
    tokenize(text).into_iter().map(|t| stem(&t)).collect()
}

/// FNV-1a over UTF-16 code units, matching JS `charCodeAt` + Math.imul.
fn fnv1a_u16(units: &[u16]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &u in units {
        h ^= u32::from(u);
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// Lowercased character n-grams (UTF-16 code units) that contain at least
/// one ASCII alphanumeric.
pub fn char_ngrams(text: &str, cap: usize) -> Vec<Vec<u16>> {
    let lower = text.to_lowercase();
    let units: Vec<u16> = lower.encode_utf16().collect();
    let mut out: Vec<Vec<u16>> = Vec::new();
    for &n in NGRAM_SIZES.iter() {
        if units.len() < n {
            continue;
        }
        for i in 0..=(units.len() - n) {
            let g = &units[i..i + n];
            if !g
                .iter()
                .any(|&u| (u >= 0x61 && u <= 0x7a) || (u >= 0x30 && u <= 0x39))
            {
                continue;
            }
            out.push(g.to_vec());
            if out.len() >= cap {
                return out;
            }
        }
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

// ---------- stage 0 helpers: definitions ----------

const MAX_DEFS: usize = 400;
const MAX_DEF_NAME: usize = 48;
const MAX_REFS_PER_CHUNK: usize = 32;

/// Symbol names defined in a text, first-seen order, capped.
pub fn definition_names(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let push = |name: &str, out: &mut Vec<String>, seen: &mut HashSet<String>| {
        if name.len() < 3 || name.len() > MAX_DEF_NAME {
            return;
        }
        let key = name.to_lowercase();
        if seen.insert(key.clone()) {
            out.push(key);
        }
    };
    for raw in text.split('\n') {
        if out.len() >= MAX_DEFS {
            break;
        }
        let line = raw.trim_start_matches([' ', '\t']);
        // rule 1: [export] [default] [async] KEYWORD NAME
        let mut probe = line;
        for pre in ["export ", "default ", "async "] {
            if let Some(rest) = probe.strip_prefix(pre) {
                probe = rest;
            }
        }
        let mut matched = false;
        for kw in [
            "function", "fn", "def", "class", "struct", "enum", "interface", "trait", "type", "mod",
            "impl",
        ] {
            if let Some(rest) = probe.strip_prefix(&format!("{} ", kw)) {
                if let Some(name) = ident_prefix(rest, true) {
                    push(&name, &mut out, &mut seen);
                    matched = true;
                    break;
                }
            }
        }
        if matched {
            continue;
        }
        // rule 2: [pub] (const|let|var|static) NAME =
        let mut probe = line;
        if let Some(rest) = probe.strip_prefix("pub ") {
            probe = rest;
        }
        for kw in ["const", "let", "var", "static"] {
            if let Some(rest) = probe.strip_prefix(&format!("{} ", kw)) {
                if let Some(name) = ident_prefix(rest, true) {
                    push(&name, &mut out, &mut seen);
                    break;
                }
            }
        }
    }
    out
}

/// Leading identifier of `s` (empty when `s` does not start with one).
/// `dollar` allows `$` as an identifier character (JS const names).
fn ident_prefix(s: &str, dollar: bool) -> Option<String> {
    let mut name = String::new();
    for (i, ch) in s.char_indices() {
        let ok = ch.is_ascii_alphanumeric() || ch == '_' || (dollar && ch == '$');
        let first_ok = ch.is_ascii_alphabetic() || ch == '_' || (dollar && ch == '$');
        if i == 0 {
            if !first_ok {
                return None;
            }
            name.push(ch);
        } else if ok {
            name.push(ch);
        } else {
            break;
        }
    }
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

/// True when `name` appears as a whole identifier inside `text`.
fn references_name(text: &str, name: &str) -> bool {
    let s = text.to_lowercase();
    let hay = s.as_bytes();
    let needle = name.as_bytes();
    let n = needle.len();
    if n == 0 || hay.len() < n {
        return false;
    }
    let mut from = 0usize;
    while from + n <= hay.len() {
        let at = match find_bytes(&hay[from..], needle) {
            Some(k) => from + k,
            None => return false,
        };
        let before_ok = at == 0 || !is_ident_byte(hay[at - 1]);
        let after = at + n;
        let after_ok = after >= hay.len() || !is_ident_byte(hay[after]);
        if before_ok && after_ok {
            return true;
        }
        from = at + 1;
    }
    false
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

// ---------- index ----------

pub struct RagIndex {
    pub chunks: Vec<Chunk>,
    tf: Vec<HashMap<String, u32>>,
    lens: Vec<usize>,
    df: HashMap<String, u32>,
    n: usize,
    avgdl: f64,
    stem_counts: Vec<HashMap<String, u32>>,
    stem_df: HashMap<String, u32>,
    vectors: Vec<[f64; DIM]>,
    ng_idf: HashMap<Vec<u16>, f64>,
    def_chunks: HashMap<String, Vec<usize>>,
    chunk_defs: Vec<Vec<String>>,
    chunk_refs: Vec<Vec<String>>,
    file_nodes: Vec<String>,
}

pub fn build_index(files: &BTreeMap<String, String>) -> RagIndex {
    let mut chunks: Vec<Chunk> = Vec::new();
    for (i, (p, text)) in files.iter().enumerate() {
        if i >= MAX_FILES {
            break;
        }
        chunks.extend(chunk_file(p, text));
    }

    // ---- lexical statistics ----
    let mut tf: Vec<HashMap<String, u32>> = Vec::with_capacity(chunks.len());
    let mut lens: Vec<usize> = Vec::with_capacity(chunks.len());
    let mut df: HashMap<String, u32> = HashMap::new();
    let mut total: usize = 0;
    let mut stem_counts: Vec<HashMap<String, u32>> = Vec::with_capacity(chunks.len());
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
        let mut sc: HashMap<String, u32> = HashMap::new();
        for t in tokenize_stem(&c.text) {
            *sc.entry(t).or_insert(0) += 1;
        }
        stem_counts.push(sc);
    }
    let n = chunks.len();
    let avgdl = if n > 0 { total as f64 / n as f64 } else { 0.0 };

    let mut stem_df: HashMap<String, u32> = HashMap::new();
    for sc in &stem_counts {
        for t in sc.keys() {
            *stem_df.entry(t.clone()).or_insert(0) += 1;
        }
    }

    // ---- stage 3: IDF-weighted hashed char-n-gram vectors ----
    let ngram_lists: Vec<Vec<Vec<u16>>> = chunks
        .iter()
        .map(|c| char_ngrams(&format!("{}\n{}", c.path, c.text), MAX_NGRAMS_PER_CHUNK))
        .collect();
    let mut ng_df: HashMap<Vec<u16>, u32> = HashMap::new();
    for list in &ngram_lists {
        let uniq: HashSet<&Vec<u16>> = list.iter().collect();
        for g in uniq {
            *ng_df.entry((*g).clone()).or_insert(0) += 1;
        }
    }
    let stop_threshold = ((n as f64) * STOP_NGRAM_DF_RATIO).floor().max(2.0) as usize;
    let mut ng_idf: HashMap<Vec<u16>, f64> = HashMap::new();
    for (g, c) in ng_df {
        if c as usize >= stop_threshold {
            continue; // stop n-gram: carries no signal
        }
        ng_idf.insert(g, (1.0 + n as f64 / c as f64).ln());
    }
    let vectors: Vec<[f64; DIM]> = ngram_lists
        .iter()
        .map(|list| {
            let mut v = [0.0f64; DIM];
            for g in list {
                let w = match ng_idf.get(g) {
                    Some(w) => *w,
                    None => continue,
                };
                let h = fnv1a_u16(g);
                let idx = (h as usize) % DIM;
                let sign = if (h >> 31) & 1 == 1 { -1.0 } else { 1.0 };
                v[idx] += sign * w;
            }
            let mut norm = 0.0f64;
            for x in v.iter() {
                norm += x * x;
            }
            norm = norm.sqrt();
            if norm > 0.0 {
                for x in v.iter_mut() {
                    *x /= norm;
                }
            }
            v
        })
        .collect();

    // ---- stage 5: symbol graph ----
    let mut def_chunks: HashMap<String, Vec<usize>> = HashMap::new();
    let mut chunk_defs: Vec<Vec<String>> = Vec::with_capacity(chunks.len());
    for (i, c) in chunks.iter().enumerate() {
        let names = definition_names(&c.text);
        for name in &names {
            def_chunks.entry(name.clone()).or_default().push(i);
        }
        chunk_defs.push(names);
    }
    let mut sorted_def_names: Vec<String> = def_chunks.keys().cloned().collect();
    sorted_def_names.sort();
    let _ = &sorted_def_names;
    let chunk_tokens: Vec<HashSet<String>> = chunks
        .iter()
        .map(|c| tokenize(&c.text).into_iter().collect())
        .collect();
    let mut chunk_refs: Vec<Vec<String>> = Vec::with_capacity(chunks.len());
    for (i, c) in chunks.iter().enumerate() {
        let mut refs: Vec<String> = Vec::new();
        let toks = &chunk_tokens[i];
        for name in &sorted_def_names {
            // cheap prefilter: the name's first alphanumeric run must be a token
            let first_run: String = name
                .chars()
                .take_while(|ch| ch.is_ascii_alphanumeric())
                .collect();
            if first_run.is_empty() || !toks.contains(&first_run) {
                continue;
            }
            if references_name(&c.text, name) {
                refs.push(name.clone());
            }
            if refs.len() >= MAX_REFS_PER_CHUNK {
                break;
            }
        }
        chunk_refs.push(refs);
    }

    // ---- stage 0b: per-file summary nodes ----
    let file_nodes: Vec<String> = files
        .iter()
        .take(MAX_FILES)
        .map(|(p, _)| p.clone())
        .collect();

    RagIndex {
        chunks,
        tf,
        lens,
        df,
        n,
        avgdl,
        stem_counts,
        stem_df,
        vectors,
        ng_idf,
        def_chunks,
        chunk_defs,
        chunk_refs,
        file_nodes,
    }
}

fn vector_for(text: &str, index: &RagIndex) -> [f64; DIM] {
    let mut v = [0.0f64; DIM];
    for g in char_ngrams(text, MAX_NGRAMS_PER_CHUNK) {
        let w = match index.ng_idf.get(&g) {
            Some(w) => *w,
            None => continue,
        };
        let h = fnv1a_u16(&g);
        let idx = (h as usize) % DIM;
        let sign = if (h >> 31) & 1 == 1 { -1.0 } else { 1.0 };
        v[idx] += sign * w;
    }
    let mut norm = 0.0f64;
    for x in v.iter() {
        norm += x * x;
    }
    norm = norm.sqrt();
    if norm > 0.0 {
        for x in v.iter_mut() {
            *x /= norm;
        }
    }
    v
}

/// Snap a score to a 1e-9 grid so an ulp-level difference between `ln`
/// implementations cannot flip the order of two near-equal candidates.
fn quantise(x: f64) -> f64 {
    (x * 1e9 + 0.5).floor() / 1e9
}

fn cosine(a: &[f64; DIM], b: &[f64; DIM]) -> f64 {
    let mut d = 0.0f64;
    for i in 0..DIM {
        d += a[i] * b[i];
    }
    d
}

// ---------- stage 2: BM25 ----------

pub fn bm25_scores(index: &RagIndex, query: &str) -> Vec<f64> {
    let mut q_terms: Vec<String> = Vec::new();
    for t in tokenize(query) {
        if !q_terms.contains(&t) {
            q_terms.push(t);
        }
    }
    let mut scores = vec![0.0f64; index.n];
    for i in 0..index.n {
        let counts = &index.tf[i];
        let path_tokens: HashSet<String> = tokenize(&index.chunks[i].path).into_iter().collect();
        let mut score = 0.0f64;
        let mut mentioned = false;
        for term in &q_terms {
            let tfv = counts.get(term).copied().unwrap_or(0) as f64;
            if tfv > 0.0 {
                let dfv = index.df.get(term).copied().unwrap_or(0) as f64;
                let idf = ((index.n as f64 - dfv + 0.5) / (dfv + 0.5) + 1.0).ln();
                let dl = index.lens[i] as f64;
                let avgdl = if index.avgdl > 0.0 { index.avgdl } else { 1.0 };
                let denom = tfv + K1 * (1.0 - B + B * dl / avgdl);
                score += idf * ((tfv * (K1 + 1.0)) / denom);
            }
            if path_tokens.contains(term) {
                mentioned = true;
            }
        }
        if mentioned {
            score *= PATH_BOOST;
        }
        scores[i] = score;
    }
    scores
}

#[derive(Clone)]
pub struct Hit {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub score: f64,
    pub chars: usize,
    pub text: String,
    pub compressed: bool,
}

// ---------- stage 3: dense channel ----------

fn dense_scores(index: &RagIndex, query: &str) -> Vec<f64> {
    let qv = vector_for(query, index);
    (0..index.n).map(|i| cosine(&qv, &index.vectors[i])).collect()
}

// ---------- stage 4: hybrid fusion ----------

fn rank_list_of(scores: &[f64], predicate: impl Fn(f64) -> bool) -> Vec<usize> {
    let mut idx: Vec<usize> = Vec::new();
    for (i, &s) in scores.iter().enumerate() {
        if predicate(s) {
            idx.push(i);
        }
    }
    idx.sort_by(|a, b| {
        scores[*b]
            .partial_cmp(&scores[*a])
            .unwrap()
            .then(a.cmp(b))
    });
    idx
}

fn normalise(scores: &[f64]) -> Vec<f64> {
    let mut max = 0.0f64;
    for &s in scores {
        if s > max {
            max = s;
        }
    }
    let mut out = vec![0.0f64; scores.len()];
    if max > 0.0 {
        for i in 0..scores.len() {
            out[i] = scores[i] / max;
        }
    }
    out
}

fn fuse(_index: &RagIndex, lex: &[f64], dense: &[f64]) -> HashMap<usize, f64> {
    let lexn = normalise(lex);
    let densen = normalise(dense);
    let lex_rank = rank_list_of(lex, |s| s > 0.0);
    let dense_rank = rank_list_of(dense, |s| s >= DENSE_MIN_COS);
    let mut cand: HashMap<usize, f64> = HashMap::new();
    for (r, ci) in lex_rank.iter().enumerate() {
        *cand.entry(*ci).or_insert(0.0) += 1.0 / (RRF_K + r as f64 + 1.0);
    }
    for (r, ci) in dense_rank.iter().take(DENSE_TOP_N).enumerate() {
        *cand.entry(*ci).or_insert(0.0) += 1.0 / (RRF_K + r as f64 + 1.0);
    }
    let mut out: HashMap<usize, f64> = HashMap::new();
    for ci in cand.keys() {
        let l = lexn[*ci];
        let d = densen[*ci];
        // a candidate needs real evidence: a lexical hit, or a raw dense
        // match strong enough to survive on its own
        if l <= 0.0 && dense[*ci] < DENSE_STANDALONE_MIN {
            continue;
        }
        out.insert(*ci, LEX_WEIGHT * l + DENSE_WEIGHT * d);
    }
    out
}

// ---------- stage 1: query expansion ----------

/// Built-in software-domain thesaurus — identical to server/rag.mjs.
fn thesaurus() -> Vec<(&'static str, &'static str)> {
    vec![
        ("purge", "evict remove delete clear"),
        ("evict", "purge remove delete eject"),
        ("cache", "caching memoize memoisation memoization lru"),
        ("caching", "cache memoize"),
        ("memoize", "cache memoisation"),
        ("invalidate", "purge evict clear expire"),
        ("auth", "authentication login sign signin session token credential"),
        ("login", "sign signin authenticate session"),
        ("signin", "login sign authenticate"),
        ("credential", "password token secret key"),
        ("permission", "role access grant"),
        ("delete", "remove purge destroy drop"),
        ("remove", "delete purge drop unlink"),
        ("update", "modify patch edit change mutate"),
        ("create", "make build new add insert"),
        ("search", "query find lookup filter match"),
        ("query", "search find lookup"),
        ("filter", "search query match where"),
        ("sort", "order rank compare arrange"),
        ("error", "exception failure fault bug"),
        ("exception", "error failure raise"),
        ("timeout", "deadline expiry expire hang"),
        ("retry", "backoff again repeat"),
        ("parse", "decode extract read scan"),
        ("encode", "serialise serialize pack"),
        ("serialise", "encode serialize pack"),
        ("serialize", "encode serialise pack"),
        ("price", "pricing cost amount total charge"),
        ("cost", "price charge amount"),
        ("invoice", "bill billing receipt order"),
        ("bill", "invoice billing charge"),
        ("order", "purchase cart checkout invoice"),
        ("customer", "user account client buyer"),
        ("user", "customer account member"),
        ("account", "user customer member profile"),
        ("stock", "inventory level quantity"),
        ("inventory", "stock warehouse level"),
        ("report", "summary aggregate total statistics"),
        ("summary", "report aggregate overview"),
        ("footer", "end bottom closing trailer"),
        ("header", "top start heading title"),
        ("rate", "ratio percent percentage"),
        ("test", "spec assert check verify"),
        ("verify", "test validate check confirm"),
        ("validate", "verify check confirm"),
        ("check", "verify validate test assert"),
        ("config", "configuration setting option preference"),
        ("setting", "config option preference"),
        ("load", "fetch read retrieve import"),
        ("fetch", "load get retrieve request"),
        ("save", "store write persist commit"),
        ("store", "save persist write keep"),
        ("run", "execute launch start invoke"),
        ("execute", "run invoke launch perform"),
        ("stop", "halt cancel abort kill"),
        ("cancel", "stop abort abort"),
        ("slow", "latency performance bottleneck fast"),
        ("fast", "quick speed performance"),
        ("memory", "ram heap allocation"),
        ("allocate", "memory allocation alloc"),
    ]
}

/// Thesaurus neighbours of a stem (empty when the stem is unknown).
pub fn synonyms_of(stem_token: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (k, vs) in thesaurus() {
        if stem(k) == stem_token {
            for v in vs.split_whitespace() {
                out.push(stem(v));
            }
        }
    }
    out
}

/// Thesaurus + corpus-mined query expansion.
pub fn expand_query(index: &RagIndex, query: &str) -> (Vec<String>, Vec<String>) {
    let mut q_stems: Vec<String> = Vec::new();
    for t in tokenize_stem(query) {
        if !q_stems.contains(&t) {
            q_stems.push(t);
        }
    }
    if q_stems.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let mut assoc: HashMap<String, u32> = HashMap::new();
    for c in &index.stem_counts {
        for qs in &q_stems {
            if !c.contains_key(qs) {
                continue;
            }
            for k in c.keys() {
                if k == qs {
                    continue;
                }
                *assoc.entry(k.clone()).or_insert(0) += 1;
            }
        }
    }
    let mut from_thesaurus: Vec<String> = Vec::new();
    for qs in &q_stems {
        for s in synonyms_of(qs) {
            if !q_stems.contains(&s) && !from_thesaurus.contains(&s) {
                from_thesaurus.push(s);
            }
        }
    }
    // PMI-style: co-occurrence divided by how many chunks contain the term
    let mut scored: Vec<(String, f64)> = assoc
        .into_iter()
        .filter(|(k, _)| !q_stems.contains(k) && !from_thesaurus.contains(k))
        .map(|(k, co)| {
            let df = *index.stem_df.get(&k).unwrap_or(&1) as f64;
            (k, co as f64 / df)
        })
        .collect();
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap()
            .then(a.0.cmp(&b.0))
    });
    let picked: Vec<String> = scored.into_iter().take(EXPAND_TERMS).map(|(k, _)| k).collect();
    let mut all = from_thesaurus;
    for t in picked {
        if !all.contains(&t) {
            all.push(t);
        }
    }
    all.truncate(EXPAND_TERMS + 2);
    (q_stems, all)
}

// ---------- stage 5: graph expansion ----------

fn graph_expand(index: &RagIndex, fused: &HashMap<usize, f64>) -> HashMap<usize, f64> {
    if index.def_chunks.is_empty() {
        return fused.clone();
    }
    let mut ranked: Vec<(usize, f64)> = fused.iter().map(|(k, v)| (*k, *v)).collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap()
            .then(a.0.cmp(&b.0))
    });
    let seeds: Vec<usize> = ranked.iter().take(GRAPH_TOP_SEEDS).map(|(ci, _)| *ci).collect();
    let seed_score: HashMap<usize, f64> = ranked.iter().take(GRAPH_TOP_SEEDS).copied().collect();
    let mut out = fused.clone();
    let mut adds = 0usize;
    for ci in &seeds {
        let base = *seed_score.get(ci).unwrap_or(&0.0);
        if base <= 0.0 {
            continue;
        }
        // symbols this chunk references -> pull their definitions
        for name in &index.chunk_refs[*ci] {
            if let Some(defs) = index.def_chunks.get(name) {
                for di in defs {
                    if *di == *ci || out.contains_key(di) {
                        continue;
                    }
                    if adds >= GRAPH_MAX_ADDS {
                        break;
                    }
                    out.insert(*di, base * GRAPH_BOOST);
                    adds += 1;
                }
            }
        }
        // symbols this chunk defines -> pull one caller each
        for name in &index.chunk_defs[*ci] {
            let mut caller: Option<usize> = None;
            for j in 0..index.n {
                if j != *ci && index.chunk_refs[j].contains(name) {
                    caller = Some(j);
                    break;
                }
            }
            if let Some(c) = caller {
                if !out.contains_key(&c) && adds < GRAPH_MAX_ADDS {
                    out.insert(c, base * GRAPH_BOOST * 0.8);
                    adds += 1;
                }
            }
        }
    }
    out
}

// ---------- stage 6: maximal marginal relevance ----------

fn token_set(text: &str) -> HashSet<String> {
    tokenize_stem(text).into_iter().collect()
}

fn mmr_select(index: &RagIndex, entries: &[(usize, f64)], k: usize) -> Vec<(usize, f64)> {
    let sets: Vec<HashSet<String>> = entries
        .iter()
        .map(|(ci, _)| token_set(&index.chunks[*ci].text))
        .collect();
    let mut chosen: Vec<usize> = Vec::new();
    let mut remaining: Vec<usize> = (0..entries.len()).collect();
    while chosen.len() < k && !remaining.is_empty() {
        let mut best: Option<usize> = None;
        let mut best_val = f64::NEG_INFINITY;
        for &ri in &remaining {
            let mut max_sim = 0.0f64;
            for &cj in &chosen {
                let a = &sets[ri];
                let b = &sets[cj];
                let mut inter = 0usize;
                for t in a {
                    if b.contains(t) {
                        inter += 1;
                    }
                }
                let union = a.len() + b.len() - inter;
                let sim = if union > 0 { inter as f64 / union as f64 } else { 0.0 };
                if sim > max_sim {
                    max_sim = sim;
                }
            }
            let val = MMR_LAMBDA * entries[ri].1 - (1.0 - MMR_LAMBDA) * max_sim;
            if val > best_val {
                best_val = val;
                best = Some(ri);
            }
        }
        match best {
            Some(b) => {
                chosen.push(b);
                remaining.retain(|x| *x != b);
            }
            None => break,
        }
    }
    chosen.into_iter().map(|i| entries[i]).collect()
}

// ---------- stage 7: contextual compression ----------

fn compress_chunk(text: &str, terms: &[String]) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() <= 4 {
        return text.to_string();
    }
    let lower: Vec<String> = lines.iter().map(|l| l.to_lowercase()).collect();
    let mut keep = vec![false; lines.len()];
    let mut hits = 0usize;
    for i in 0..lines.len() {
        for t in terms {
            if lower[i].contains(t.as_str()) {
                keep[i] = true;
                hits += 1;
                break;
            }
        }
    }
    if hits == 0 {
        return text.to_string();
    }
    for i in 0..lines.len() {
        if i > 0 && keep[i - 1] {
            keep[i] = true;
        }
        if i + 1 < lines.len() && keep[i + 1] {
            keep[i] = true;
        }
    }
    keep[0] = true;
    if lines.len() > 1 {
        keep[1] = true;
    }
    let mut out: Vec<&str> = Vec::new();
    let mut last_kept: isize = -2;
    for i in 0..lines.len() {
        if !keep[i] {
            continue;
        }
        if i as isize > last_kept + 1 {
            out.push("…");
        }
        out.push(lines[i]);
        last_kept = i as isize;
    }
    let mut joined = out.join("\n");
    if joined.chars().count() > COMPRESS_MAX_CHARS {
        joined = truncate_chars(&joined, COMPRESS_MAX_CHARS);
    }
    joined
}

// ---------- stage 8: verification ----------

fn coverage_of(index: &RagIndex, entries: &[(usize, f64)], stems: &[String]) -> f64 {
    if stems.is_empty() {
        return 0.0;
    }
    let mut hit = 0usize;
    for s in stems {
        for (ci, _) in entries.iter().take(3) {
            if index.stem_counts[*ci].contains_key(s) {
                hit += 1;
                break;
            }
        }
    }
    hit as f64 / stems.len() as f64
}

// ---------- public pipeline ----------

pub struct RetrieveResult {
    pub entries: Vec<(usize, f64)>,
    pub expansion: Vec<String>,
    pub candidates: usize,
    pub confidence: f64,
}

/// Full HyperRAG retrieval.
pub fn hyper_retrieve(
    index: &RagIndex,
    query: &str,
    top_k: usize,
    graph: bool,
    mmr: bool,
) -> RetrieveResult {
    let k = top_k.clamp(1, MAX_TOP_K);
    // Pass 1: the query exactly as typed — always the strongest evidence.
    let lex0 = bm25_scores(index, query);
    let dense0 = dense_scores(index, query);
    let base = fuse(index, &lex0, &dense0);
    // Stage 1: pass 2 with thesaurus + corpus-mined associates, merged at a
    // discount so a synonym can rescue a zero-hit query but never outrank a
    // direct hit.
    let (_stems, assoc) = expand_query(index, query);
    let fused = if assoc.is_empty() {
        base
    } else {
        let expanded_query = assoc.join(" ");
        let lex1 = bm25_scores(index, &expanded_query);
        let dense1 = dense_scores(index, &format!("{} {}", query, expanded_query));
        let second = fuse(index, &lex1, &dense1);
        let mut merged = base.clone();
        for (ci, s) in second {
            let v = s * EXPAND_WEIGHT;
            if v > *merged.get(&ci).unwrap_or(&0.0) {
                merged.insert(ci, v);
            }
        }
        merged
    };
    let expanded = if graph {
        graph_expand(index, &fused)
    } else {
        fused.clone()
    };
    let mut entries: Vec<(usize, f64)> =
        expanded.into_iter().map(|(ci, s)| (ci, quantise(s))).collect();
    entries.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap()
            .then(a.0.cmp(&b.0))
    });
    let top = entries.first().map(|e| e.1).unwrap_or(0.0);
    let floor = top * RELATIVE_FLOOR;
    let candidate_count = entries.len();
    let mut kept: Vec<(usize, f64)> = entries
        .into_iter()
        .filter(|(_, s)| *s >= floor && *s > 0.0)
        .take(MMR_POOL)
        .collect();
    kept = if mmr {
        mmr_select(index, &kept, k)
    } else {
        kept.into_iter().take(k).collect()
    };
    RetrieveResult {
        entries: kept,
        expansion: assoc,
        candidates: candidate_count,
        confidence: if top > 0.0 { (top * 2.5).min(1.0) } else { 0.0 },
    }
}

/// Legacy BM25-only retrieval, kept for A/B measurement.
pub fn baseline_retrieve(index: &RagIndex, query: &str, top_k: usize) -> Vec<(usize, f64)> {
    let k = top_k.clamp(1, MAX_TOP_K);
    let lex = bm25_scores(index, query);
    let mut order: Vec<usize> = Vec::new();
    for i in 0..index.n {
        if lex[i] > 0.0 {
            order.push(i);
        }
    }
    order.sort_by(|a, b| {
        lex[*b]
            .partial_cmp(&lex[*a])
            .unwrap()
            .then(a.cmp(b))
    });
    order.into_iter().take(k).map(|ci| (ci, lex[ci])).collect()
}

pub struct StageStat {
    pub name: &'static str,
    pub ms: u128,
    pub detail: String,
}

pub struct RagStats {
    pub files: usize,
    pub indexed: usize,
    pub retrieved: usize,
    pub cached: bool,
    pub ms: u128,
    pub pipeline: &'static str,
    pub coverage: f64,
    pub confidence: f64,
    pub expanded_terms: Vec<String>,
    pub stages: Vec<StageStat>,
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
    pipeline: &str,
    fresh: bool,
) -> RagContext {
    let started = Instant::now();
    let paths: Vec<&String> = files.keys().take(MAX_FILES).collect();
    if paths.is_empty() {
        return RagContext {
            context: "(empty workspace)".to_string(),
            chunks: Vec::new(),
            small: false,
            stats: RagStats {
                files: 0,
                indexed: 0,
                retrieved: 0,
                cached: false,
                ms: started.elapsed().as_millis(),
                pipeline: "hyper",
                coverage: 0.0,
                confidence: 0.0,
                expanded_terms: Vec::new(),
                stages: Vec::new(),
            },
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
                cached: false,
                ms: started.elapsed().as_millis(),
                pipeline: "hyper",
                coverage: 0.0,
                confidence: 0.0,
                expanded_terms: Vec::new(),
                stages: Vec::new(),
            },
        };
    }

    let t0 = Instant::now();
    let (index, index_cached) = cached_index(files, fresh);
    let t_index = t0.elapsed().as_millis();
    let k = top_k.unwrap_or(DEFAULT_TOP_K).clamp(1, MAX_TOP_K);
    let use_hyper = pipeline != "bm25";

    let t1 = Instant::now();
    let result = hyper_retrieve(&index, query, k, true, true);
    let baseline = baseline_retrieve(&index, query, k);
    let t_retrieve = t1.elapsed().as_millis();
    let entries: Vec<(usize, f64)> = if use_hyper {
        result.entries.clone()
    } else {
        baseline
    };

    let q_stems: Vec<String> = {
        let mut v: Vec<String> = Vec::new();
        for t in tokenize_stem(query) {
            if !v.contains(&t) {
                v.push(t);
            }
        }
        v
    };
    let exp_terms: Vec<String> = if use_hyper {
        result.expansion.clone()
    } else {
        Vec::new()
    };
    let mut terms: Vec<String> = q_stems.clone();
    for t in &exp_terms {
        if !terms.contains(t) {
            terms.push(t.clone());
        }
    }
    for t in tokenize_stem(&index.file_nodes.join(" ")) {
        if !terms.contains(&t) {
            terms.push(t);
        }
    }

    let t2 = Instant::now();
    let mut picked: Vec<Hit> = Vec::new();
    let mut compressed_count = 0usize;
    for (ci, score) in &entries {
        let c = &index.chunks[*ci];
        let (text, compressed) = if use_hyper {
            let t = compress_chunk(&c.text, &terms);
            let was = t != c.text;
            if was {
                compressed_count += 1;
            }
            (t, was)
        } else {
            (c.text.clone(), false)
        };
        picked.push(Hit {
            path: c.path.clone(),
            start_line: c.start_line,
            end_line: c.end_line,
            score: *score,
            chars: text.chars().count(),
            text,
            compressed,
        });
    }
    let t_compress = t2.elapsed().as_millis();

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
    let mut final_hits: Vec<Hit> = Vec::new();
    for h in &picked {
        let cost = h.text.chars().count() as i64;
        if budget - cost < 0 {
            break;
        }
        budget -= cost;
        final_hits.push(h.clone());
    }
    if !final_hits.is_empty() {
        let label = if use_hyper {
            "ranked by HyperRAG (hybrid BM25 + dense n-gram fusion, symbol-graph expanded, diversity re-ranked)"
        } else {
            "ranked by BM25 relevance to the request"
        };
        sections.push(format!(
            "Retrieved context (top {} of {} chunks, {}):\n{}",
            final_hits.len(),
            index.n,
            label,
            final_hits
                .iter()
                .map(|h| format!("--- {} (lines {}-{}) ---\n{}", h.path, h.start_line, h.end_line, h.text))
                .collect::<Vec<_>>()
                .join("\n\n")
        ));
    } else {
        sections.push(
            "Retrieved context: (no chunks matched the request — use read_file to inspect files on demand)"
                .to_string(),
        );
    }
    let coverage = if use_hyper {
        coverage_of(&index, &result.entries, &q_stems)
    } else {
        0.0
    };
    let retrieved_count = final_hits.len();
    RagContext {
        context: sections.join("\n\n"),
        chunks: final_hits,
        small: false,
        stats: RagStats {
            files: paths.len(),
            indexed: index.n,
            retrieved: retrieved_count,
            cached: index_cached,
            ms: started.elapsed().as_millis(),
            pipeline: if use_hyper { "hyper" } else { "bm25" },
            coverage: (coverage * 1000.0).round() / 1000.0,
            confidence: (if use_hyper { result.confidence } else { 0.0 } * 1000.0).round() / 1000.0,
            expanded_terms: exp_terms,
            stages: vec![
                StageStat {
                    name: "index",
                    ms: t_index,
                    detail: format!(
                        "{} chunks, {} symbols, {} n-grams{}",
                        index.n,
                        index.def_chunks.len(),
                        index.ng_idf.len(),
                        if index_cached { " (cache hit)" } else { "" }
                    ),
                },
                StageStat {
                    name: "retrieve",
                    ms: t_retrieve,
                    detail: if use_hyper {
                        format!("hybrid fusion over {} candidates", result.candidates)
                    } else {
                        "bm25 only".to_string()
                    },
                },
                StageStat {
                    name: "compress",
                    ms: t_compress,
                    detail: format!("{}/{} chunks compressed", compressed_count, picked.len()),
                },
            ],
        },
    }
}
