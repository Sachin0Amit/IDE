// ============================================================
// HyperRAG — a nine-stage retrieval pipeline for the AI agent paths.
//
// Stage 0  chunking        48-line windows + per-file summary nodes
//                            (RAPTOR-lite: a file node can be retrieved
//                            on its own and then expanded to its best
//                            chunk)
// Stage 1  query           normalise → stem → split identifiers →
//                            expand with a synonym map mined from the
//                            workspace itself (terms that co-occur in
//                            the same chunk become associates)
// Stage 2  lexical         Okapi BM25 over path+content (k1=1.2, b=0.75)
// Stage 3  dense           hashed char-n-gram vectors (3/4/5-grams,
//                            IDF-weighted, stop-n-grams dropped), cosine
// Stage 4  fusion          Reciprocal Rank Fusion (k=60) of the two
//                            ranked lists — the standard hybrid-search
//                            combiner, no score normalisation needed
// Stage 5  graph           symbol graph (definitions ↔ references) built
//                            from the workspace; 1-hop expansion pulls
//                            the definition behind a call site even when
//                            the query shares no token with it
// Stage 6  diversity       Maximal Marginal Relevance (λ=0.7) so the
//                            context is not eight copies of one chunk
// Stage 7  compression     line-level relevance scoring keeps only the
//                            lines that carry query evidence (plus one
//                            line of context around each) — higher
//                            information density per prompt character
// Stage 8  verification    coverage + confidence grading; chunks below
//                            a relative score floor are dropped so filler
//                            never reaches the prompt
//
// Every stage is deterministic and offline: no embedding API, no model
// download, no key. That keeps the pipeline usable by a guest with no
// provider configured (sign-in and API keys are optional, never gates)
// and makes the Node and Rust twins bit-for-bit comparable — the digest
// printed by scripts/hyper-rag.mjs asserts it.
//
// Mirrored in backend/src/rag.rs.
// ============================================================

import crypto from 'node:crypto';

const K1 = 1.2;
const B = 0.75;
const PATH_BOOST = 3;
const CHUNK_LINES = 48;
const CHUNK_STEP = 40; // 48-line windows with 8-line overlap
const MAX_CHUNK_CHARS = 2400;
const DEFAULT_TOP_K = 8;
const MAX_TOP_K = 32;
const CONTEXT_BUDGET_CHARS = 9000;
const ACTIVE_FILE_MAX_CHARS = 3500;
const SMALL_WORKSPACE_CHARS = 6000;
const MAX_FILES = 200;

// ---- hyper-RAG constants (identical in backend/src/rag.rs) ----
const DIM = 256; // hashed vector width
const NGRAM_SIZES = [3, 4, 5];
const MAX_NGRAMS_PER_CHUNK = 1500;
const STOP_NGRAM_DF_RATIO = 0.6; // n-grams in >60% of chunks carry no signal
const RRF_K = 60; // Cormack et al. rank-fusion constant
const LEX_WEIGHT = 0.68;
const DENSE_WEIGHT = 0.32;
const DENSE_TOP_N = 50;
const DENSE_MIN_COS = 0.04;
const DENSE_STANDALONE_MIN = 0.22; // raw cosine a dense-only candidate must clear
const GRAPH_TOP_SEEDS = 4;
const GRAPH_BOOST = 0.55;
const GRAPH_MAX_ADDS = 6;
const MMR_LAMBDA = 0.82;
const MMR_POOL = 48;
const RELATIVE_FLOOR = 0.3;
const EXPAND_TERMS = 4;
const EXPAND_WEIGHT = 0.45;
const COMPRESS_MAX_CHARS = 1600;

// ---- snapshot-keyed index cache (identical in backend/src/rag.rs) ----
// buildIndex is deterministic on the file snapshot, but AI paths compose a
// context on EVERY request (agent turns, /api/ai/rag) and re-chunk + re-index
// the whole workspace each time even when nothing changed. The cache keys the
// built index on a sha256 digest of the exact file set the index covers
// (sorted paths truncated to MAX_FILES, same set buildIndex walks), so any
// edit produces a different key and a stale index can never be served.
// CS_RAG_CACHE=0 disables; CS_RAG_CACHE_MAX bounds entries (LRU, default 8).
const RAG_CACHE_MAX = (() => {
  if (process.env.CS_RAG_CACHE === '0') return 0;
  const n = Number.parseInt(process.env.CS_RAG_CACHE_MAX ?? '8', 10);
  return Number.isFinite(n) && n >= 0 ? n : 8;
})();
const indexCache = new Map(); // digest -> built index (Map order = LRU order)

/** sha256 over the exact file set the index covers (sorted, MAX_FILES cap). */
function filesDigest(paths, files) {
  const h = crypto.createHash('sha256');
  for (const p of paths) {
    h.update(p);
    h.update('\u0000');
    h.update(String(files[p]));
    h.update('\u0001');
  }
  return h.digest('hex');
}

/** Build or reuse the index for a snapshot; returns { index, cached }. */
function getIndex(paths, files, fresh = false) {
  if (RAG_CACHE_MAX <= 0) return { index: buildIndex(files), cached: false };
  const key = filesDigest(paths, files);
  if (!fresh) {
    const hit = indexCache.get(key);
    if (hit) {
      indexCache.delete(key);
      indexCache.set(key, hit); // refresh LRU position
      return { index: hit, cached: true };
    }
  }
  const index = buildIndex(files);
  indexCache.set(key, index);
  while (indexCache.size > RAG_CACHE_MAX) indexCache.delete(indexCache.keys().next().value);
  return { index, cached: false };
}

/** ASCII-alphanumeric runs of length >= 2 from the lowercased input. */
export function tokenize(text) {
  const out = [];
  const s = String(text || '').toLowerCase();
  const re = /[a-z0-9]+/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m[0].length >= 2) out.push(m[0]);
  }
  return out;
}

/**
 * Light rule stemmer — enough to make "caching"/"cached"/"cache" and
 * "primes"/"prime" share a semantic token, without an external library.
 * Mirrored exactly in Rust; the rules are ordered and mutually exclusive.
 */
export function stem(word) {
  const w = String(word || '');
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

/** Stemmed token view of a text (the semantic channel's vocabulary). */
export function tokenizeStem(text) {
  return tokenize(text).map(stem);
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Lowercased character n-grams that contain at least one alphanumeric. */
export function charNgrams(text, cap = MAX_NGRAMS_PER_CHUNK) {
  const s = String(text || '').toLowerCase();
  const out = [];
  for (const n of NGRAM_SIZES) {
    for (let i = 0; i + n <= s.length; i++) {
      const g = s.slice(i, i + n);
      if (!/[a-z0-9]/.test(g)) continue;
      out.push(g);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/** Split one file into overlapping line windows. */
export function chunkFile(path, text) {
  const lines = String(text || '').split('\n');
  const chunks = [];
  for (let start = 0; start < lines.length; start += CHUNK_STEP) {
    const end = Math.min(start + CHUNK_LINES, lines.length);
    let body = lines.slice(start, end).join('\n');
    if (body.length > MAX_CHUNK_CHARS) body = body.slice(0, MAX_CHUNK_CHARS);
    chunks.push({ path, startLine: start + 1, endLine: end, text: body });
    if (end >= lines.length) break;
  }
  return chunks;
}

// ---------- stage 0 helpers: definitions and file summaries ----------

/**
 * Symbol names defined in a text, first-seen order, capped.
 *
 * Line-based on purpose: the Rust twin implements exactly these two rules
 * with plain prefix parsing, so the symbol graph (and therefore the
 * candidate set) is identical on both backends.
 *
 *   rule 1  [export] [default] [async] (function|fn|def|class|struct|enum|
 *           interface|trait|type|mod|impl) NAME
 *   rule 2  [pub] (const|let|var|static) NAME =
 */
const DEF_KEYWORDS = ['function', 'fn', 'def', 'class', 'struct', 'enum', 'interface', 'trait', 'type', 'mod', 'impl'];
const VALUE_KEYWORDS = ['const', 'let', 'var', 'static'];
const MAX_DEFS = 400;
const MAX_DEF_NAME = 48;

function identAfter(line, prefix) {
  if (!line.startsWith(prefix)) return null;
  const rest = line.slice(prefix.length);
  const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
  return m ? m[0] : null;
}

export function definitionNames(text) {
  const out = [];
  const seen = new Set();
  const push = (name) => {
    if (!name || name.length < 3 || name.length > MAX_DEF_NAME) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };
  for (const raw of String(text || '').split('\n')) {
    if (out.length >= MAX_DEFS) break;
    let line = raw.replace(/^[ \t]+/, '');
    // rule 1
    let probe = line;
    for (const pre of ['export ', 'default ', 'async ']) {
      if (probe.startsWith(pre)) probe = probe.slice(pre.length);
    }
    let matched = false;
    for (const kw of DEF_KEYWORDS) {
      const name = identAfter(probe, `${kw} `);
      if (name) { push(name); matched = true; break; }
    }
    if (matched) continue;
    // rule 2
    probe = line;
    if (probe.startsWith('pub ')) probe = probe.slice(4);
    for (const kw of VALUE_KEYWORDS) {
      const name = identAfter(probe, `${kw} `);
      if (name) { push(name); break; }
    }
  }
  return out;
}

/** True when `name` appears as a whole identifier inside `text`. */
function referencesName(text, name) {
  const s = String(text || '').toLowerCase();
  const n = name.length;
  let from = 0;
  while (from <= s.length - n) {
    const at = s.indexOf(name, from);
    if (at === -1) return false;
    const before = at === 0 ? ' ' : s[at - 1];
    const after = at + n >= s.length ? ' ' : s[at + n];
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) return true;
    from = at + 1;
  }
  return false;
}

/** Compressed per-file summary node: path + the symbols it defines. */
function fileSummary(path, text) {
  const defs = definitionNames(text).slice(0, 24);
  const head = String(text || '').split('\n').slice(0, 6).join('\n');
  return `${path}\n${defs.join(' ')}\n${head}`;
}

// ---------- index ----------

export function buildIndex(files) {
  const paths = Object.keys(files).sort().slice(0, MAX_FILES);
  const chunks = [];
  for (const p of paths) chunks.push(...chunkFile(p, files[p]));

  // ---- lexical statistics (unchanged BM25 behaviour) ----
  const tf = [];
  const lens = [];
  const df = new Map();
  let total = 0;
  const stemCounts = [];
  for (const c of chunks) {
    const counts = new Map();
    for (const t of tokenize(`${c.path} ${c.text}`)) counts.set(t, (counts.get(t) || 0) + 1);
    let len = 0;
    for (const n of counts.values()) len += n;
    for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1);
    tf.push(counts);
    lens.push(len);
    total += len;
    const sc = new Map();
    for (const t of tokenizeStem(c.text)) sc.set(t, (sc.get(t) || 0) + 1);
    stemCounts.push(sc);
  }
  const n = chunks.length;
  const avgdl = n ? total / n : 0;

  // document frequency of stemmed terms (used to score mined associates)
  const stemDf = new Map();
  for (const sc of stemCounts) for (const t of sc.keys()) stemDf.set(t, (stemDf.get(t) || 0) + 1);

  // ---- stage 3: IDF-weighted hashed char-n-gram vectors ----
  const ngramLists = chunks.map((c) => charNgrams(`${c.path}\n${c.text}`));
  const ngDf = new Map();
  for (const list of ngramLists) {
    const uniq = new Set(list);
    for (const g of uniq) ngDf.set(g, (ngDf.get(g) || 0) + 1);
  }
  const stopThreshold = Math.max(2, Math.floor(n * STOP_NGRAM_DF_RATIO));
  const ngIdf = new Map();
  for (const [g, c] of ngDf) {
    if (c >= stopThreshold) continue; // stop n-gram: carries no signal
    ngIdf.set(g, Math.log(1 + n / c));
  }
  const vectors = ngramLists.map((list) => {
    const v = new Float64Array(DIM);
    for (const g of list) {
      const w = ngIdf.get(g);
      if (w === undefined) continue;
      const h = fnv1a(g);
      v[h % DIM] += ((h >>> 31) ? -1 : 1) * w;
    }
    let norm = 0;
    for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < DIM; i++) v[i] /= norm;
    return v;
  });

  // ---- stage 5: symbol graph (definitions and their references) ----
  // Def names are visited in sorted order so the reference cap is filled
  // deterministically — the Rust twin cannot rely on map insertion order.
  const defChunks = new Map(); // lowercased def name -> [chunk index]
  const chunkDefs = chunks.map((c, i) => {
    const names = definitionNames(c.text);
    for (const name of names) {
      if (!defChunks.has(name)) defChunks.set(name, []);
      defChunks.get(name).push(i);
    }
    return names;
  });
  const sortedDefNames = [...defChunks.keys()].sort();
  const chunkTokens = chunks.map((c) => new Set(tokenize(c.text)));
  const chunkRefs = chunks.map((c, i) => {
    const refs = [];
    const toks = chunkTokens[i];
    for (const name of sortedDefNames) {
      // cheap prefilter: the name's first alphanumeric run must be a token
      const firstRun = name.match(/[a-z0-9]+/);
      if (!firstRun || !toks.has(firstRun[0])) continue;
      if (referencesName(c.text, name)) refs.push(name);
      if (refs.length >= 32) break;
    }
    return refs;
  });

  // ---- stage 0b: per-file summary nodes ----
  const fileNodes = paths.map((p) => ({ path: p, text: fileSummary(p, files[p]), lines: String(files[p]).split('\n').length }));

  return {
    chunks,
    tf,
    lens,
    df,
    n,
    avgdl,
    stemCounts,
    stemDf,
    vectors,
    ngIdf,
    defChunks,
    chunkDefs,
    chunkRefs,
    fileNodes,
    paths,
  };
}

function vectorFor(text, index) {
  const v = new Float64Array(DIM);
  for (const g of charNgrams(text)) {
    const w = index.ngIdf.get(g);
    if (w === undefined) continue;
    const h = fnv1a(g);
    v[h % DIM] += ((h >>> 31) ? -1 : 1) * w;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

/**
 * Snap a score to a 1e-9 grid. JS `Math.log` and Rust `f64::ln` may differ
 * by an ulp, which is invisible in quality but can flip the order of two
 * near-equal candidates. Quantising before the sort makes the tie-break
 * (chunk index) the only thing that decides those pairs, so both backends
 * produce the same ranking.
 */
function quantise(x) {
  return Math.floor(x * 1e9 + 0.5) / 1e9;
}

function cosine(a, b) {
  let d = 0;
  for (let i = 0; i < DIM; i++) d += a[i] * b[i];
  return d;
}

// ---------- stage 2: BM25 ----------

export function bm25Scores(index, query) {
  const qTerms = [...new Set(tokenize(query))];
  const scores = new Float64Array(index.n);
  for (let i = 0; i < index.n; i++) {
    const counts = index.tf[i];
    const pathTokens = new Set(tokenize(index.chunks[i].path));
    let score = 0;
    let mentioned = false;
    for (const term of qTerms) {
      const tfv = counts.get(term) || 0;
      if (tfv > 0) {
        const dfv = index.df.get(term) || 0;
        const idf = Math.log(1 + (index.n - dfv + 0.5) / (dfv + 0.5));
        const dl = index.lens[i];
        const denom = tfv + K1 * (1 - B + (B * dl) / (index.avgdl || 1));
        score += idf * ((tfv * (K1 + 1)) / denom);
      }
      if (pathTokens.has(term)) mentioned = true;
    }
    if (mentioned) score *= PATH_BOOST;
    scores[i] = score;
  }
  return scores;
}

/** Rank chunks against the query (legacy single-channel view). */
export function searchIndex(index, query, topK = DEFAULT_TOP_K) {
  const scores = bm25Scores(index, query);
  const hits = [];
  for (let i = 0; i < index.n; i++) {
    if (scores[i] > 0) {
      const c = index.chunks[i];
      hits.push({ path: c.path, startLine: c.startLine, endLine: c.endLine, score: scores[i], chars: c.text.length, text: c.text });
    }
  }
  hits.sort((a, b) => (b.score - a.score)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    || (a.startLine - b.startLine));
  return hits.slice(0, Math.max(1, Math.min(topK, MAX_TOP_K)));
}

// ---------- stage 3: dense channel ----------

function denseScores(index, query) {
  const qv = vectorFor(query, index);
  const out = new Float64Array(index.n);
  for (let i = 0; i < index.n; i++) out[i] = cosine(qv, index.vectors[i]);
  return out;
}

// ---------- stage 4: hybrid fusion ----------
// RRF decides *which* chunks are candidates (rank fusion needs no score
// normalisation and is robust to the two channels' different scales);
// the weighted sum decides *how good* each candidate is, because a pure
// rank sum lets a chunk that is merely present in both lists outrank a
// chunk that is a strong lexical hit in one of them.

function rankListOf(scores, n, predicate) {
  const idx = [];
  for (let i = 0; i < n; i++) if (predicate(scores[i], i)) idx.push(i);
  idx.sort((a, b) => (scores[b] - scores[a]) || (a - b));
  return idx;
}

function normalise(scores, n) {
  let max = 0;
  for (let i = 0; i < n; i++) if (scores[i] > max) max = scores[i];
  const out = new Float64Array(n);
  if (max > 0) for (let i = 0; i < n; i++) out[i] = scores[i] / max;
  return out;
}

function fuse(index, lex, dense) {
  const lexn = normalise(lex, index.n);
  const densen = normalise(dense, index.n);
  const lexRank = rankListOf(lex, index.n, (s) => s > 0);
  const denseRank = rankListOf(dense, index.n, (s) => s >= DENSE_MIN_COS).slice(0, DENSE_TOP_N);
  const cand = new Map();
  lexRank.forEach((ci, r) => cand.set(ci, 1 / (RRF_K + r + 1)));
  denseRank.forEach((ci, r) => cand.set(ci, (cand.get(ci) || 0) + 1 / (RRF_K + r + 1)));
  const out = new Map();
  for (const ci of cand.keys()) {
    const l = lexn[ci];
    const d = densen[ci];
    // a candidate needs real evidence: a lexical hit, or a raw dense match
    // strong enough to survive on its own (morphology, paraphrase)
    if (l <= 0 && dense[ci] < DENSE_STANDALONE_MIN) continue;
    out.set(ci, LEX_WEIGHT * l + DENSE_WEIGHT * d);
  }
  return out;
}

// ---------- stage 1: query expansion ----------

/**
 * Built-in software-domain thesaurus. A workspace cannot teach the engine
 * that "purge" means "evict" — the word never appears in it — so a small
 * curated map covers the vocabulary a developer actually types. Keys and
 * values are stems, so "caching" and "cached" both reach "cache".
 * Mirrored verbatim in backend/src/rag.rs.
 */
const THESAURUS = [
  ['purge', 'evict remove delete clear'], ['evict', 'purge remove delete eject'],
  ['cache', 'caching memoize memoisation memoization lru'], ['caching', 'cache memoize'],
  ['memoize', 'cache memoisation'], ['invalidate', 'purge evict clear expire'],
  ['auth', 'authentication login sign signin session token credential'],
  ['login', 'sign signin authenticate session'], ['signin', 'login sign authenticate'],
  ['credential', 'password token secret key'], ['permission', 'role access grant'],
  ['delete', 'remove purge destroy drop'], ['remove', 'delete purge drop unlink'],
  ['update', 'modify patch edit change mutate'], ['create', 'make build new add insert'],
  ['search', 'query find lookup filter match'], ['query', 'search find lookup'],
  ['filter', 'search query match where'], ['sort', 'order rank compare arrange'],
  ['error', 'exception failure fault bug'], ['exception', 'error failure raise'],
  ['timeout', 'deadline expiry expire hang'], ['retry', 'backoff again repeat'],
  ['parse', 'decode extract read scan'], ['encode', 'serialise serialize pack'],
  ['serialise', 'encode serialize pack'], ['serialize', 'encode serialise pack'],
  ['price', 'pricing cost amount total charge'], ['cost', 'price charge amount'],
  ['invoice', 'bill billing receipt order'], ['bill', 'invoice billing charge'],
  ['order', 'purchase cart checkout invoice'], ['customer', 'user account client buyer'],
  ['user', 'customer account member'], ['account', 'user customer member profile'],
  ['stock', 'inventory level quantity'], ['inventory', 'stock warehouse level'],
  ['report', 'summary aggregate total statistics'], ['summary', 'report aggregate overview'],
  ['footer', 'end bottom closing trailer'], ['header', 'top start heading title'],
  ['rate', 'ratio percent percentage'],
  ['test', 'spec assert check verify'], ['verify', 'test validate check confirm'],
  ['validate', 'verify check confirm'], ['check', 'verify validate test assert'],
  ['config', 'configuration setting option preference'], ['setting', 'config option preference'],
  ['load', 'fetch read retrieve import'], ['fetch', 'load get retrieve request'],
  ['save', 'store write persist commit'], ['store', 'save persist write keep'],
  ['run', 'execute launch start invoke'], ['execute', 'run invoke launch perform'],
  ['stop', 'halt cancel abort kill'], ['cancel', 'stop abort abort'],
  ['slow', 'latency performance bottleneck fast'], ['fast', 'quick speed performance'],
  ['memory', 'ram heap allocation'], ['allocate', 'memory allocation alloc'],
];

const THESAURUS_MAP = (() => {
  const m = new Map();
  for (const [k, vs] of THESAURUS) {
    m.set(stem(k), vs.split(/\s+/).map(stem));
  }
  return m;
})();

/** Thesaurus neighbours of a stem (empty when the stem is unknown). */
export function synonymsOf(stemToken) {
  return THESAURUS_MAP.get(stemToken) || [];
}

/**
 * Terms associated with the query inside this workspace: for every query
 * term, the stemmed terms that co-occur with it in the most chunks. This
 * is a corpus-mined thesaurus — it needs no external model and adapts to
 * whatever project is open.
 */
export function expandQuery(index, query) {
  const qStems = [...new Set(tokenizeStem(query))];
  if (qStems.length === 0) return { stems: [], associations: [] };
  const assoc = new Map();
  for (const c of index.stemCounts) {
    const keys = [...c.keys()];
    const has = (t) => c.has(t);
    for (const qs of qStems) {
      if (!has(qs)) continue;
      for (const k of keys) {
        if (k === qs) continue;
        assoc.set(k, (assoc.get(k) || 0) + 1);
      }
    }
  }
  const fromThesaurus = [];
  for (const qs of qStems) {
    for (const s of synonymsOf(qs)) {
      if (!qStems.includes(s) && !fromThesaurus.includes(s)) fromThesaurus.push(s);
    }
  }
  // Rank mined associates by a PMI-style ratio: co-occurrence count divided
  // by how many chunks contain the term at all. A term present everywhere
  // ("const", "entry") scores near zero; a term that only shows up next to
  // the query concept scores high.
  const picked = [...assoc.entries()]
    .filter(([k]) => !qStems.includes(k) && !fromThesaurus.includes(k))
    .map(([k, co]) => [k, co / (index.stemDf.get(k) || 1)])
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, EXPAND_TERMS)
    .map(([k]) => k);
  // thesaurus terms first: they are curated and higher precision than
  // co-occurrence neighbours, which can drift to generic words
  const all = [...fromThesaurus, ...picked.filter((t) => !fromThesaurus.includes(t))];
  return { stems: qStems, associations: all.slice(0, EXPAND_TERMS + 2) };
}

// ---------- stage 5: graph expansion ----------

function graphExpand(index, fused, lex, dense) {
  if (index.defChunks.size === 0) return fused;
  const ranked = [...fused.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]));
  const seeds = ranked.slice(0, GRAPH_TOP_SEEDS).map(([ci]) => ci);
  const seedScore = new Map(ranked.slice(0, GRAPH_TOP_SEEDS));
  const out = new Map(fused);
  let adds = 0;
  for (const ci of seeds) {
    const base = seedScore.get(ci) || 0;
    if (base <= 0) continue;
    // symbols this chunk references → pull their definitions
    for (const name of index.chunkRefs[ci]) {
      for (const di of index.defChunks.get(name) || []) {
        if (di === ci || out.has(di)) continue;
        if (adds >= GRAPH_MAX_ADDS) break;
        out.set(di, base * GRAPH_BOOST);
        adds++;
      }
    }
    // symbols this chunk defines → pull one caller each
    for (const name of index.chunkDefs[ci]) {
      let caller = -1;
      for (let j = 0; j < index.n && caller === -1; j++) {
        if (j !== ci && index.chunkRefs[j].includes(name)) caller = j;
      }
      if (caller !== -1 && !out.has(caller) && adds < GRAPH_MAX_ADDS) {
        out.set(caller, base * GRAPH_BOOST * 0.8);
        adds++;
      }
    }
  }
  return out;
}

// ---------- stage 6: maximal marginal relevance ----------

function tokenSet(text) {
  return new Set(tokenizeStem(text));
}

function mmrSelect(index, entries, k) {
  const pool = entries.map(([ci, score]) => ({ ci, score }));
  const sets = new Map(pool.map((p) => [p.ci, tokenSet(index.chunks[p.ci].text)]));
  const chosen = [];
  const remaining = pool.slice();
  while (chosen.length < k && remaining.length > 0) {
    let best = null;
    let bestVal = -Infinity;
    for (const cand of remaining) {
      let maxSim = 0;
      const cs = sets.get(cand.ci);
      for (const ch of chosen) {
        const ss = sets.get(ch.ci);
        let inter = 0;
        for (const t of cs) if (ss.has(t)) inter++;
        const union = cs.size + ss.size - inter;
        const sim = union > 0 ? inter / union : 0;
        if (sim > maxSim) maxSim = sim;
      }
      const val = MMR_LAMBDA * cand.score - (1 - MMR_LAMBDA) * maxSim;
      if (val > bestVal) { bestVal = val; best = cand; }
    }
    if (!best) break;
    chosen.push(best);
    remaining.splice(remaining.indexOf(best), 1);
  }
  return chosen.map((c) => [c.ci, c.score]);
}

// ---------- stage 7: contextual compression ----------

function compressChunk(text, terms) {
  const lines = String(text || '').split('\n');
  if (lines.length <= 4) return text;
  const lower = lines.map((l) => l.toLowerCase());
  const keep = new Array(lines.length).fill(false);
  let hits = 0;
  for (let i = 0; i < lines.length; i++) {
    for (const t of terms) {
      if (lower[i].includes(t)) { keep[i] = true; hits++; break; }
    }
  }
  if (hits === 0) return text;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && keep[i - 1]) keep[i] = true;
    if (i + 1 < lines.length && keep[i + 1]) keep[i] = true;
  }
  // keep leading lines so a chunk never starts mid-definition
  keep[0] = true;
  if (lines.length > 1) keep[1] = true;
  const out = [];
  let lastKept = -2;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) continue;
    if (i > lastKept + 1) out.push('…');
    out.push(lines[i]);
    lastKept = i;
  }
  let joined = out.join('\n');
  if (joined.length > COMPRESS_MAX_CHARS) joined = joined.slice(0, COMPRESS_MAX_CHARS);
  return joined;
}

// ---------- stage 8: verification ----------

function coverageOf(index, entries, stems) {
  if (stems.length === 0) return 0;
  let hit = 0;
  for (const s of stems) {
    for (const [ci] of entries) {
      if (index.stemCounts[ci].has(s)) { hit++; break; }
    }
  }
  return hit / stems.length;
}

// ---------- public pipeline ----------

/**
 * Full HyperRAG retrieval. Returns ranked entries with per-stage evidence
 * so the caller (and the test suite) can see why each chunk was chosen.
 */
export function hyperRetrieve(index, query, { topK = DEFAULT_TOP_K, graph = true, mmr = true } = {}) {
  const k = Math.max(1, Math.min(topK, MAX_TOP_K));
  // Pass 1: the query exactly as typed — always the strongest evidence.
  const lex0 = bm25Scores(index, query);
  const dense0 = denseScores(index, query);
  const base = fuse(index, lex0, dense0);
  // Stage 1: pass 2 with thesaurus + corpus-mined associates. Expansion
  // terms are merged at a discount, so a synonym can rescue a zero-hit
  // query but can never outrank a direct hit.
  const exp = expandQuery(index, query);
  let fused = base;
  if (exp.associations.length > 0) {
    const expandedQuery = exp.associations.join(' ');
    const lex1 = bm25Scores(index, expandedQuery);
    const dense1 = denseScores(index, query + ' ' + expandedQuery);
    const second = fuse(index, lex1, dense1);
    const merged = new Map(base);
    for (const [ci, s] of second) {
      const v = s * EXPAND_WEIGHT;
      if (v > (merged.get(ci) || 0)) merged.set(ci, v);
    }
    fused = merged;
  }
  const expanded = graph ? graphExpand(index, fused, lex0, dense0) : new Map(fused);
  const entries = [...expanded.entries()]
    .map(([ci, s]) => [ci, quantise(s)])
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]));
  const top = entries.length ? entries[0][1] : 0;
  const floor = top * RELATIVE_FLOOR;
  let kept = entries.filter(([, s]) => s >= floor && s > 0).slice(0, MMR_POOL);
  if (mmr) kept = mmrSelect(index, kept, k);
  else kept = kept.slice(0, k);
  return {
    entries: kept,
    lex: lex0,
    dense: dense0,
    fused,
    expansion: exp.associations,
    expanded: entries.length,
    confidence: top > 0 ? Math.min(1, top * 2.5) : 0,
  };
}

/** Legacy BM25-only retrieval, kept for A/B measurement. */
export function baselineRetrieve(index, query, { topK = DEFAULT_TOP_K } = {}) {
  const k = Math.max(1, Math.min(topK, MAX_TOP_K));
  const lex = bm25Scores(index, query);
  const order = [];
  for (let i = 0; i < index.n; i++) if (lex[i] > 0) order.push(i);
  order.sort((a, b) => (lex[b] - lex[a]) || (a - b));
  return { entries: order.slice(0, k).map((ci) => [ci, lex[ci]]), lex };
}

/**
 * Compose the AI context for a request.
 * @param {Record<string,string>} files path -> text snapshot of the workspace
 * @param {string} query the request text (message/task, optionally + active file)
 * @param {{activeFile?:string|null, topK?:number, pipeline?:'hyper'|'bm25', fresh?:boolean}} opts
 */
export function composeContext(files, query, { activeFile = null, topK, pipeline = 'hyper', fresh = false } = {}) {
  const started = Date.now();
  const paths = Object.keys(files).sort().slice(0, MAX_FILES);
  if (paths.length === 0) {
    return { context: '(empty workspace)', chunks: [], small: false, stats: { files: 0, indexed: 0, retrieved: 0, cached: false, ms: Date.now() - started }, stages: [] };
  }
  const totalChars = Object.values(files).reduce((n, t) => n + String(t).length, 0);

  // Small workspace: include everything (legacy format, recall 1.0).
  if (totalChars <= SMALL_WORKSPACE_CHARS) {
    const parts = [];
    for (const p of paths) {
      let content = String(files[p]);
      if (content.length > ACTIVE_FILE_MAX_CHARS) content = content.slice(0, ACTIVE_FILE_MAX_CHARS) + '\n... (truncated)';
      parts.push(`--- ${p} ---\n${content}`);
    }
    return {
      context: `Workspace files:\n${parts.join('\n\n')}`,
      chunks: [],
      small: true,
      stats: { files: paths.length, indexed: 0, retrieved: parts.length, cached: false, ms: Date.now() - started },
      stages: [],
    };
  }

  const t0 = Date.now();
  const { index, cached } = getIndex(paths, files, fresh);
  const tIndex = Date.now() - t0;
  const k = Math.max(1, Math.min(topK ?? DEFAULT_TOP_K, MAX_TOP_K));
  const useHyper = pipeline !== 'bm25';

  const t1 = Date.now();
  const result = useHyper
    ? hyperRetrieve(index, query, { topK: k })
    : baselineRetrieve(index, query, { topK: k });
  const tRetrieve = Date.now() - t1;

  const qStems = [...new Set(tokenizeStem(query))];
  const exp = useHyper ? expandQuery(index, query) : { stems: qStems, associations: [] };
  const terms = [...new Set([...qStems, ...exp.associations, ...tokenizeStem(index.paths.join(' '))])];

  const t2 = Date.now();
  const picked = [];
  for (const [ci, score] of result.entries) {
    const c = index.chunks[ci];
    const text = useHyper ? compressChunk(c.text, terms) : c.text;
    picked.push({
      path: c.path,
      startLine: c.startLine,
      endLine: c.endLine,
      score,
      chars: text.length,
      text,
      compressed: text !== c.text,
    });
  }
  const tCompress = Date.now() - t2;

  const active = activeFile && Object.hasOwn(files, activeFile) ? activeFile : null;
  const sections = [];
  sections.push(`Workspace file index (${paths.length} files):\n${paths.map((p) => `- ${p} (${String(files[p]).split('\n').length} lines)`).join('\n')}`);
  if (active) {
    let content = String(files[active]);
    if (content.length > ACTIVE_FILE_MAX_CHARS) content = content.slice(0, ACTIVE_FILE_MAX_CHARS) + '\n... (truncated)';
    sections.push(`Active file ${active} (full):\n${content}`);
  }
  let budget = CONTEXT_BUDGET_CHARS;
  const final = [];
  for (const h of picked) {
    if (budget - h.text.length < 0) break;
    budget -= h.text.length;
    final.push(h);
  }
  if (final.length > 0) {
    const label = useHyper ? 'ranked by HyperRAG (hybrid BM25 + dense n-gram fusion, symbol-graph expanded, diversity re-ranked)' : 'ranked by BM25 relevance to the request';
    sections.push(`Retrieved context (top ${final.length} of ${index.n} chunks, ${label}):\n${final.map((h) => `--- ${h.path} (lines ${h.startLine}-${h.endLine}) ---\n${h.text}`).join('\n\n')}`);
  } else {
    sections.push('Retrieved context: (no chunks matched the request — use read_file to inspect files on demand)');
  }
  const coverage = useHyper ? coverageOf(index, result.entries.slice(0, 3), qStems) : 0;
  return {
    context: sections.join('\n\n'),
    chunks: final,
    small: false,
    stats: {
      files: paths.length,
      indexed: index.n,
      retrieved: final.length,
      cached,
      ms: Date.now() - started,
      pipeline: useHyper ? 'hyper' : 'bm25',
      coverage: Number(coverage.toFixed(3)),
      confidence: Number((useHyper ? result.confidence : 0).toFixed(3)),
      expandedTerms: exp.associations,
      stages: [
        { name: 'index', ms: tIndex, detail: `${index.n} chunks, ${index.defChunks.size} symbols, ${index.ngIdf.size} n-grams${cached ? ' (cache hit)' : ''}` },
        { name: 'retrieve', ms: tRetrieve, detail: useHyper ? `hybrid fusion over ${result.expanded} candidates` : 'bm25 only' },
        { name: 'compress', ms: tCompress, detail: `${picked.filter((p) => p.compressed).length}/${picked.length} chunks compressed` },
      ],
    },
  };
}
