// ============================================================
// RAG — retrieval-augmented context for the AI agent paths.
//
// The AI used to dump every workspace file into the prompt in path
// order, blindly truncating each at 3500 chars. This module replaces
// that with BM25 retrieval over chunked workspace files:
//
//   1. every file is split into 48-line windows (8-line overlap,
//      2400-char cap per chunk);
//   2. chunks are indexed over path+content tokens (Okapi BM25,
//      k1 = 1.2, b = 0.75);
//   3. the request (message/task + active file) is scored against
//      every chunk, with a x3 boost for chunks whose file is named
//      in the request;
//   4. the composed context = workspace file index + the active
//      file in full + the top-8 most relevant chunks, within a
//      9000-char budget.
//
// Small workspaces (<= 6000 chars total) keep the legacy
// everything-included format: recall is already 1.0 there and
// ranking would only add noise.
//
// Mirrored in backend/src/rag.rs — /api/ai/rag returns the same
// { chunks, contextPreview } on both backends, and the cross-backend
// digest printed by scripts/ai-rag.mjs proves the parity.
// ============================================================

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

/** Build the BM25 statistics over every chunk of every file. */
export function buildIndex(files) {
  const paths = Object.keys(files).sort().slice(0, MAX_FILES);
  const chunks = [];
  for (const p of paths) chunks.push(...chunkFile(p, files[p]));
  const tf = [];
  const lens = [];
  const df = new Map();
  let total = 0;
  for (const c of chunks) {
    const counts = new Map();
    for (const t of tokenize(`${c.path} ${c.text}`)) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    let len = 0;
    for (const n of counts.values()) len += n;
    for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1);
    tf.push(counts);
    lens.push(len);
    total += len;
  }
  const n = chunks.length;
  const avgdl = n ? total / n : 0;
  return { chunks, tf, lens, df, n, avgdl };
}

/** Rank chunks against the query; returns the top hits with their text. */
export function searchIndex(index, query, topK = DEFAULT_TOP_K) {
  const qTerms = [...new Set(tokenize(query))];
  const hits = [];
  for (let i = 0; i < index.chunks.length; i++) {
    const c = index.chunks[i];
    const counts = index.tf[i];
    const pathTokens = new Set(tokenize(c.path));
    let score = 0;
    let mentioned = false;
    for (const term of qTerms) {
      const tf = counts.get(term) || 0;
      if (tf > 0) {
        const dfv = index.df.get(term) || 0;
        const idf = Math.log(1 + (index.n - dfv + 0.5) / (dfv + 0.5));
        const dl = index.lens[i];
        const denom = tf + K1 * (1 - B + (B * dl) / (index.avgdl || 1));
        score += idf * ((tf * (K1 + 1)) / denom);
      }
      if (pathTokens.has(term)) mentioned = true;
    }
    if (mentioned) score *= PATH_BOOST;
    if (score > 0) {
      hits.push({ path: c.path, startLine: c.startLine, endLine: c.endLine, score, chars: c.text.length, text: c.text });
    }
  }
  hits.sort((a, b) => (b.score - a.score)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    || (a.startLine - b.startLine));
  return hits.slice(0, Math.max(1, Math.min(topK, MAX_TOP_K)));
}

/**
 * Compose the AI context for a request.
 * @param {Record<string,string>} files path -> text snapshot of the workspace
 * @param {string} query the request text (message/task, optionally + active file)
 * @param {{activeFile?:string|null, topK?:number}} opts
 */
export function composeContext(files, query, { activeFile = null, topK } = {}) {
  const started = Date.now();
  const paths = Object.keys(files).sort().slice(0, MAX_FILES);
  if (paths.length === 0) {
    return { context: '(empty workspace)', chunks: [], small: false, stats: { files: 0, indexed: 0, retrieved: 0, ms: Date.now() - started } };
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
      stats: { files: paths.length, indexed: 0, retrieved: parts.length, ms: Date.now() - started },
    };
  }

  const index = buildIndex(files);
  const k = Math.max(1, Math.min(topK ?? DEFAULT_TOP_K, MAX_TOP_K));
  const hits = searchIndex(index, query, k);
  const active = activeFile && Object.hasOwn(files, activeFile) ? activeFile : null;

  const sections = [];
  sections.push(`Workspace file index (${paths.length} files):\n${paths.map((p) => `- ${p} (${String(files[p]).split('\n').length} lines)`).join('\n')}`);
  if (active) {
    let content = String(files[active]);
    if (content.length > ACTIVE_FILE_MAX_CHARS) content = content.slice(0, ACTIVE_FILE_MAX_CHARS) + '\n... (truncated)';
    sections.push(`Active file ${active} (full):\n${content}`);
  }
  let budget = CONTEXT_BUDGET_CHARS;
  const picked = [];
  for (const h of hits) {
    if (budget - h.text.length < 0) break;
    budget -= h.text.length;
    picked.push(h);
  }
  if (picked.length > 0) {
    sections.push(`Retrieved context (top ${picked.length} of ${index.n} chunks, ranked by BM25 relevance to the request):\n${picked.map((h) => `--- ${h.path} (lines ${h.startLine}-${h.endLine}) ---\n${h.text}`).join('\n\n')}`);
  } else {
    sections.push('Retrieved context: (no chunks matched the request — use read_file to inspect files on demand)');
  }
  return {
    context: sections.join('\n\n'),
    chunks: picked,
    small: false,
    stats: { files: paths.length, indexed: index.n, retrieved: picked.length, ms: Date.now() - started },
  };
}
