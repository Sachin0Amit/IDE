// Sandboxed code execution: isolated subprocess, temp workspace, hard timeout.
// Docker is not available in this environment, so isolation = subprocess +
// resource caps. The gateway API is shaped so a container backend can be
// swapped in without touching callers.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 256 * 1024;
const IS_WIN = process.platform === 'win32';
const BIN_NAME = IS_WIN ? 'a.exe' : 'a.out';

// ---------- compile cache (sccache/ccache-style, local disk) ----------
//
// Compiling the same Rust/C/C++ workspace twice pays the full rustc/gcc
// latency both times, which dominates repeat-run latency in the sandbox.
// The cache keys a compiled binary on EVERY input that can change the
// output: language, entry path, compile argv, the compiler binary itself
// (path + size + mtime, the ccache trick — no version subprocess needed)
// and the whole workspace snapshot. Any edit produces a different key, so
// a stale binary can never be served. Set CS_RUN_CACHE=0 to disable.
const RUN_CACHE_MAX_BYTES = 256 * 1024 * 1024; // ccache defaults to 5 GB; this sandbox is smaller
const CHECK_CACHE_MAX_BYTES = 32 * 1024 * 1024; // verdict JSONs are tiny — thousands fit well under this

function cacheBase() {
  return process.env.CS_DATA_DIR
    ? path.resolve(process.env.CS_DATA_DIR)
    : path.join(process.env.CS_ROOT ? path.resolve(process.env.CS_ROOT) : process.cwd(), 'data');
}

function runCacheRoot() {
  if (['0', 'false', 'no', 'off'].includes(String(process.env.CS_RUN_CACHE || '').trim().toLowerCase())) return null;
  return path.join(cacheBase(), 'run-cache');
}

function checkCacheRoot() {
  if (['0', 'false', 'no', 'off'].includes(String(process.env.CS_CHECK_CACHE || '').trim().toLowerCase())) return null;
  return path.join(cacheBase(), 'check-cache');
}

function statIdentity(p) {
  try {
    const st = fs.statSync(p);
    return `${p}|${st.size}|${Math.round(st.mtimeMs)}`;
  } catch {
    return p;
  }
}

/** sha256 over every input that can change the compile output. */
function cacheKey({ language, entryPath, compileArgs, compilerPath, files }) {
  const h = crypto.createHash('sha256');
  h.update('cs-run-cache-v1\n');
  h.update(`${language}\n${entryPath}\n${compileArgs.join(' ')}\n${compilerPath}\n`);
  for (const p of Object.keys(files).sort()) {
    h.update(`${p}\n${String(files[p] ?? '')}\n\x00`);
  }
  return h.digest('hex').slice(0, 32);
}

async function evictCacheDir(root, maxBytes) {
  let entries;
  try {
    entries = await fsp.readdir(root);
  } catch {
    return;
  }
  const stats = [];
  let total = 0;
  for (const name of entries) {
    try {
      const st = await fsp.stat(path.join(root, name));
      if (!st.isFile()) continue;
      stats.push({ name, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    } catch { /* raced with another eviction */ }
  }
  if (total <= maxBytes) return;
  stats.sort((a, b) => a.mtime - b.mtime); // LRU: oldest first
  for (const e of stats) {
    if (total <= maxBytes) break;
    try {
      await fsp.rm(path.join(root, e.name), { force: true });
      total -= e.size;
    } catch { /* ignore */ }
  }
}

const runCacheEvict = (root) => evictCacheDir(root, RUN_CACHE_MAX_BYTES);

/** sha256 over every input that can change the check verdict — same scheme
 *  as the run cache: language, entry path, the checker binary identity and
 *  the whole workspace snapshot (a checker reads sibling `mod` files too). */
function checkKey({ language, entryPath, checkerIdentity, files }) {
  const h = crypto.createHash('sha256');
  h.update('cs-check-cache-v1\n');
  h.update(`${language}\n${entryPath}\n${checkerIdentity}\n`);
  for (const p of Object.keys(files).sort()) {
    h.update(`${p}\n${String(files[p] ?? '')}\n\u0000`);
  }
  return h.digest('hex').slice(0, 32);
}

async function cacheStoreJson(file, obj) {
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, JSON.stringify(obj));
    await fsp.rename(tmp, file);
    return true;
  } catch {
    return false;
  }
}

async function cacheReadJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

let cachedRustc = undefined;
let cachedPython = undefined;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Resolve the real rustc binary (a rustup shim needs RUSTUP_HOME, which
// the sandboxed child env does not carry, so we follow it to the actual
// toolchain binary once at startup).
function resolveRustc() {
  if (cachedRustc !== undefined) return cachedRustc;
  const exe = IS_WIN ? 'rustc.exe' : 'rustc';
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const rustupHome = process.env.RUSTUP_HOME || (home ? path.join(home, '.rustup') : '');
  if (rustupHome) {
    try {
      const toolchainsDir = path.join(rustupHome, 'toolchains');
      for (const entry of fs.readdirSync(toolchainsDir)) {
        const candidate = path.join(toolchainsDir, entry, 'bin', exe);
        if (isFile(candidate)) {
          cachedRustc = candidate;
          return cachedRustc;
        }
      }
    } catch { /* ignore */ }
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (isFile(candidate)) {
      cachedRustc = candidate;
      return cachedRustc;
    }
  }
  cachedRustc = 'rustc';
  return cachedRustc;
}

function resolvePython() {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
  const pathEnv = process.env.PATH || '';
  for (const name of candidates) {
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, name);
      if (isFile(candidate)) {
        cachedPython = candidate;
        return cachedPython;
      }
    }
  }
  cachedPython = IS_WIN ? 'python' : 'python3';
  return cachedPython;
}

function prefixRel(relEntry) {
  return `./${String(relEntry).replace(/\\/g, '/')}`;
}

const resolvedBins = new Map();

/** Resolve a bare compiler name to its real path (cached per name). */
function resolveBin(name) {
  const hit = resolvedBins.get(name);
  if (hit !== undefined) return hit;
  const exe = IS_WIN ? `${name}.exe` : name;
  const pathEnv = process.env.PATH || '';
  let out = name;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (isFile(candidate)) { out = candidate; break; }
  }
  resolvedBins.set(name, out);
  return out;
}

/** Identity of the binary a syntax check will run (feeds the cache key so a
 *  toolchain upgrade invalidates stored verdicts — the ccache trick). */
function checkerIdentity(language) {
  if (language === 'python') return `${resolvePython()}|${statIdentity(resolvePython())}`;
  if (language === 'rust') return `${resolveRustc()}|${statIdentity(resolveRustc())}`;
  const node = resolveBin('node');
  return `${node}|${statIdentity(node)}`;
}

// Languages the sandbox can actually run, with the command needed per entry.
const LANGS = {
  javascript: { exts: ['js', 'mjs', 'cjs'], kind: 'interpreted', cmd: (f) => ['node', [f]] },
  // -B (no .pyc), -s (no user-site), -E (ignore PYTHON* env) — keeps the
  // workspace dir on sys.path so multi-file projects can import siblings,
  // while staying hermetic (same isolation goals as -I without its
  // sys.path stripping).
  python: { exts: ['py'], kind: 'interpreted', cmd: (f) => [resolvePython(), ['-B', '-s', '-E', f]] },
  html: { exts: ['html', 'htm'], kind: 'preview' },
  c: { exts: ['c'], kind: 'compiled', cmd: (f) => ['gcc', [f, '-o', BIN_NAME], BIN_NAME] },
  cpp: { exts: ['cpp', 'cc', 'cxx'], kind: 'compiled', cmd: (f) => ['g++', [f, '-o', BIN_NAME], BIN_NAME] },
  rust: { exts: ['rs'], kind: 'compiled', cmd: (f) => [resolveRustc(), ['--edition=2021', f, '-o', BIN_NAME], BIN_NAME] },
  java: { exts: ['java'], kind: 'java-missing-jdk' },
  perl: { exts: ['pl'], kind: 'interpreted', cmd: (f) => ['perl', [f]] },
};

export function languageFor(p) {
  const base = path.posix.basename(String(p || '').replace(/\\/g, '/'));
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return null;
  const ext = base.slice(idx + 1).toLowerCase();
  for (const [id, def] of Object.entries(LANGS)) {
    if (def.exts.includes(ext)) return id;
  }
  return null;
}

/** Languages actually runnable in this deployment (used by the Run view). */
export function availableLanguages() {
  return Object.entries(LANGS)
    .filter(([id]) => id !== 'html')
    .map(([id, def]) => ({ id, kind: def.kind, exts: def.exts }));
}

export async function runCode({ language, path: entryPath, files }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-run-'));
  try {
    const fileMap = files && typeof files === 'object' ? files : {};
    for (const [p, content] of Object.entries(fileMap)) {
      const target = safeJoin(dir, p);
      if (!target) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, String(content ?? ''), 'utf8');
    }
    const entry = safeJoin(dir, entryPath);
    if (!entry) return { ok: false, exitCode: -1, output: `invalid path: ${entryPath}`, durationMs: 0, timedOut: false };
    const def = Object.hasOwn(LANGS, language) ? LANGS[language] : null;
    if (!def) return { ok: false, exitCode: -1, output: `unsupported language: ${language}`, durationMs: 0, timedOut: false };

    const t0 = Date.now();
    const relArg = prefixRel(path.relative(dir, entry));
    let res;
    let cached = false;
    if (def.kind === 'compiled') {
      // compile then run, each with its own timeout budget — unless a
      // previous run of byte-identical inputs left a binary in the cache
      const [cc, cargs, bin] = def.cmd(relArg);
      const compilerPath = cc === 'gcc' || cc === 'g++' ? resolveBin(cc) : cc;
      const root = runCacheRoot();
      let key = null;
      let cacheFile = null;
      if (root) {
        key = cacheKey({
          language,
          entryPath,
          compileArgs: [cc, ...cargs],
          compilerPath: `${compilerPath}|${statIdentity(compilerPath)}`,
          files: fileMap,
        });
        cacheFile = path.join(root, key);
        try {
          // copy to a sibling then rename: the executed inode is brand-new,
          // so a concurrently-exec'd binary can never carry a stale write
          // handle (spawn ETXTBSY under burst concurrency)
          await fsp.copyFile(cacheFile, path.join(dir, `${bin}.tmp`));
          await fsp.rename(path.join(dir, `${bin}.tmp`), path.join(dir, bin));
          cached = true;
        } catch {
          await fsp.rm(path.join(dir, `${bin}.tmp`), { force: true }).catch(() => {});
          /* cache miss — compile below */
        }
      }
      if (!cached) {
        const c1 = await spawnCapture(cc, cargs, { cwd: dir, timeoutMs: TIMEOUT_MS });
        if (c1.timedOut || c1.code !== 0) {
          const out = (c1.stdout + (c1.stderr ? `\n${c1.stderr}` : '')).slice(0, MAX_OUTPUT).trim();
          const suffix = c1.timedOut ? `\n[sandbox] timed out after ${TIMEOUT_MS / 1000}s` : '';
          return {
            ok: false,
            exitCode: c1.timedOut ? null : c1.code,
            timedOut: c1.timedOut,
            output: `compile error:\n${out}${suffix}`.slice(0, MAX_OUTPUT),
            durationMs: Date.now() - t0,
            cached: false,
          };
        }
        // store the freshly compiled binary for the next identical run
        if (root && cacheFile) {
          try {
            await fsp.mkdir(root, { recursive: true });
            const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
            await fsp.copyFile(path.join(dir, bin), tmp);
            await fsp.rename(tmp, cacheFile);
            runCacheEvict(root).catch(() => {});
          } catch { /* cache is best-effort */ }
        }
      }
      // a successful compile (fresh or cached binary) proves the entry is
      // clean — the Problems panel reuses this verdict for free
      rememberRunnable({ language, entryPath, files: fileMap });
      const binCmd = IS_WIN ? path.join(dir, bin) : `./${bin}`;
      res = await spawnCapture(binCmd, [], { cwd: dir, timeoutMs: TIMEOUT_MS });
    } else if (def.kind === 'java-missing-jdk') {
      return { ok: false, exitCode: -1, timedOut: false, output: 'The Java runtime is present but this server has no JDK compiler (javac). Install a JDK to run .java files.', durationMs: 0 };
    } else if (def.kind === 'preview') {
      return { ok: true, exitCode: 0, timedOut: false, output: '(HTML preview — press the Preview button)', durationMs: 0 };
    } else {
      const [cmd, args] = def.cmd(relArg);
      res = await spawnCapture(cmd, args, { cwd: dir, timeoutMs: TIMEOUT_MS });
      // an interpreted program that ran to completion parsed fine — that
      // IS a clean check of the same inputs
      if (!res.timedOut && res.code === 0) {
        rememberRunnable({ language, entryPath, files: fileMap });
      }
    }

    const output = (res.stdout + (res.stderr ? `\n${res.stderr}` : '')).slice(0, MAX_OUTPUT).trim();
    return {
      ok: res.timedOut ? false : res.code === 0,
      exitCode: res.timedOut ? null : res.code,
      timedOut: res.timedOut,
      output: res.timedOut ? `${output}\n[sandbox] timed out after ${TIMEOUT_MS / 1000}s`.slice(0, MAX_OUTPUT) : output,
      durationMs: Date.now() - t0,
      cached,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function buildChildEnv(cwd) {
  const env = { PATH: process.env.PATH, HOME: cwd, PYTHONIOENCODING: 'utf-8' };
  if (IS_WIN) {
    for (const key of ['SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'PATHEXT']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

function killTree(child) {
  if (!child.pid) return;
  if (IS_WIN) {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
}

function spawnCapture(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let done = false;
    let timer = null;
    let child = null;
    const push = (chunks, d, current) => {
      if (current >= MAX_OUTPUT) return current;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      const remaining = MAX_OUTPUT - current;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        return MAX_OUTPUT;
      }
      chunks.push(buf);
      return current + buf.length;
    };
    const finish = (code, timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code,
        timedOut,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };
    const start = (attempt) => {
      try {
        child = spawn(cmd, args, {
          cwd,
          env: buildChildEnv(cwd),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: !IS_WIN, // own process group on Unix so we can kill the whole tree
          windowsHide: true,
        });
      } catch (e) {
        // Linux ETXTBSY: the freshly materialised binary still has a write
        // handle closing — transient, so retry briefly before failing
        if (attempt < 5 && /ETXTBSY/.test(String(e?.message || ''))) {
          setTimeout(() => start(attempt + 1), 25);
          return;
        }
        errBytes = push(errChunks, Buffer.from(`\n[sandbox] ${e.message}`), errBytes);
        finish(-1, false);
        return;
      }
      timer = setTimeout(() => {
        killTree(child);
        finish(null, true);
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on('data', (d) => { outBytes = push(outChunks, d, outBytes); });
      child.stderr.on('data', (d) => { errBytes = push(errChunks, d, errBytes); });
      child.on('error', (e) => {
        errBytes = push(errChunks, Buffer.from(`\n[sandbox] ${e.message}`), errBytes);
        finish(-1, false);
      });
      child.on('close', (code) => finish(code, false));
    };
    start(0);
  });
}

function safeJoin(root, p) {
  const raw = String(p || '');
  if (raw.includes('\\') || raw.includes('\0')) return null;
  const rel = raw.replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const full = path.resolve(root, rel);
  const resolvedRoot = path.resolve(root);
  return full.startsWith(resolvedRoot + path.sep) || full === resolvedRoot ? full : null;
}

// Syntax checking (IDE "Problems" feature): node --check / py_compile / rustc,
// never executes user code, 5s timeout. The verdict is cached on every input
// that can change it (language, entry, checker identity, whole snapshot), so
// repeat checks — F8 again, check-all passes, and especially the auto-check
// right after an unchanged run — skip the compiler entirely. Set
// CS_CHECK_CACHE=0 to disable.
export async function checkSyntax({ path: entryPath, files, fresh }) {
  const language = languageFor(entryPath);
  if (language !== 'python' && language !== 'javascript' && language !== 'rust') return { problems: [] };
  const identity = checkerIdentity(language);
  const fileMap = files && typeof files === 'object' ? files : {};
  const root = fresh ? null : checkCacheRoot();
  let cacheFile = null;
  if (root) {
    const key = checkKey({ language, entryPath, checkerIdentity: identity, files: fileMap });
    cacheFile = path.join(root, key);
    const hit = await cacheReadJson(cacheFile);
    if (hit && Array.isArray(hit.problems)) {
      return { problems: hit.problems, exitCode: hit.exitCode, cached: true };
    }
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-check-'));
  try {
    const entry = safeJoin(dir, entryPath);
    if (!entry) return { problems: [] };
    // materialise the whole snapshot: rustc resolves `mod` files at compile
    // time, so a multi-file workspace must exist for a clean Problems panel
    for (const [p, content] of Object.entries(fileMap)) {
      const target = safeJoin(dir, p);
      if (!target) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, String(content ?? ''), 'utf8');
    }
    const relArg = prefixRel(path.relative(dir, entry));
    let cmd;
    let args;
    if (language === 'python') {
      cmd = resolvePython();
      args = ['-B', '-s', '-E', '-m', 'py_compile', relArg];
    } else if (language === 'rust') {
      cmd = resolveRustc();
      args = ['--edition=2021', '--emit=metadata', '--crate-type=lib', '--crate-name', 'cs_check', relArg];
    } else {
      cmd = 'node';
      args = ['--check', relArg];
    }
    const res = await spawnCapture(cmd, args, { cwd: dir, timeoutMs: 5000 });
    const stderr = res.stderr || '';
    const problems = [];
    if (res.code !== 0) {
      let line = null;
      let message = null;
      if (language === 'python') {
        const sorryMatch = stderr.match(/Sorry:\s*([^\n(]+?)\s*\([^,\n]+,\s*line\s*(\d+)\)/);
        const fileMatch = stderr.match(/File "[^"\n]+",\s*line\s*(\d+)/);
        const errMatch = stderr.match(/^(\w*(?:Error|Warning)[^\n]*)$/m);
        if (sorryMatch) {
          message = sorryMatch[1].trim();
          line = Number(sorryMatch[2]) || 1;
        } else {
          if (fileMatch) line = Number(fileMatch[1]) || 1;
          if (errMatch) message = errMatch[1].trim();
        }
      } else if (language === 'rust') {
        const lineMatch = stderr.match(/-->\s*.+?:(\d+)(?::\d+)?/);
        const errMatch = stderr.match(/^error(?:\[E\d+\])?:\s*([^\n]+)/m);
        if (lineMatch) line = Number(lineMatch[1]) || 1;
        if (errMatch) message = `error: ${errMatch[1].trim()}`;
      } else {
        // node --check: "/dir with spaces/file.js:3" or "C:\dir\file.JS:3"
        const lineMatch = stderr.match(/(?:^|\n)(.+?\.(?:js|mjs|cjs)):(\d+)(?::\d+)?/i);
        const errMatch = stderr.match(/^([A-Za-z]*(?:Error|ReferenceError)[^\n]*)$/m);
        if (lineMatch) line = Number(lineMatch[2]) || 1;
        if (errMatch) message = errMatch[1].trim();
      }
      problems.push({
        path: entryPath,
        line: line || 1,
        message: (message || 'Syntax error').slice(0, 200),
      });
    }
    const verdict = { problems, exitCode: res.code };
    // store the verdict for the next identical check. Non-deterministic
    // outcomes (timeout, spawn failure) are never stored.
    if (cacheFile && !res.timedOut && res.code !== null && res.code !== -1) {
      if (await cacheStoreJson(cacheFile, verdict)) {
        evictCacheDir(path.dirname(cacheFile), CHECK_CACHE_MAX_BYTES).catch(() => {});
      }
    }
    return { problems, exitCode: res.code, cached: false };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Called by runCode after a run PROVED the entry compiles/parses: a
 * successful run implies a clean check of the same inputs (a strictly
 * harder test than the checker performs), so the Problems panel gets its
 * verdict for free instead of paying a second compiler invocation right
 * after every run. Best-effort, fire-and-forget.
 */
export function rememberRunnable({ language, entryPath, files }) {
  if (language !== 'python' && language !== 'javascript' && language !== 'rust') return;
  const root = checkCacheRoot();
  if (!root) return;
  const fileMap = files && typeof files === 'object' ? files : {};
  const key = checkKey({ language, entryPath, checkerIdentity: checkerIdentity(language), files: fileMap });
  cacheStoreJson(path.join(root, key), { problems: [], exitCode: 0 })
    .then((stored) => {
      if (stored) evictCacheDir(root, CHECK_CACHE_MAX_BYTES).catch(() => {});
    })
    .catch(() => {});
}
