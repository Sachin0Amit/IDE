// Sandboxed code execution: isolated subprocess, temp workspace, hard timeout.
// Docker is not available in this environment, so isolation = subprocess +
// resource caps. The gateway API is shaped so a container backend can be
// swapped in without touching callers.
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 256 * 1024;

export function languageFor(p) {
  const ext = String(p).split('.').pop().toLowerCase();
  if (ext === 'py') return 'python';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return 'javascript';
  if (ext === 'html' || ext === 'htm') return 'html';
  return null;
}

export async function runCode({ language, path: entryPath, files }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-run-'));
  try {
    for (const [p, content] of Object.entries(files || {})) {
      const target = safeJoin(dir, p);
      if (!target) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, String(content ?? ''), 'utf8');
    }
    const entry = safeJoin(dir, entryPath);
    if (!entry) return { ok: false, output: `invalid path: ${entryPath}`, durationMs: 0, timedOut: false };
    const cmd = language === 'python' ? 'python3' : 'node';
    const args = language === 'python' ? ['-I', entry] : [entry];
    const t0 = Date.now();
    const res = await spawnCapture(cmd, args, { cwd: dir, timeoutMs: TIMEOUT_MS });
    const output = (res.stdout + (res.stderr ? `\n${res.stderr}` : '')).slice(0, MAX_OUTPUT).trim();
    return {
      ok: res.timedOut ? false : res.code === 0,
      exitCode: res.code,
      timedOut: res.timedOut,
      output: res.timedOut ? `${output}\n[sandbox] timed out after ${TIMEOUT_MS / 1000}s` : output,
      durationMs: Date.now() - t0,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function spawnCapture(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group so we can kill the whole tree
    });
    let stdout = '', stderr = '', done = false;
    const cap = (s) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) : s);
    child.stdout.on('data', (d) => { stdout = cap(stdout + d.toString()); });
    child.stderr.on('data', (d) => { stderr = cap(stderr + d.toString()); });
    const finish = (code, timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, timedOut, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      finish(-1, true);
    }, timeoutMs);
    child.on('error', (e) => { stderr += `\n[sandbox] ${e.message}`; finish(-1, false); });
    child.on('close', (code) => finish(code, false));
  });
}

function safeJoin(root, p) {
  const rel = String(p || '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..')) return null;
  const full = path.resolve(root, rel);
  return full.startsWith(path.resolve(root) + path.sep) || full === path.resolve(root) ? full : null;
}

// Syntax checking (IDE "Problems" feature): node --check / py_compile,
// never executes user code, 5s timeout.
export async function checkSyntax({ path: entryPath, files }) {
  const language = languageFor(entryPath);
  if (!language || language === 'html') return { problems: [] };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-check-'));
  try {
    const entry = safeJoin(dir, entryPath);
    if (!entry) return { problems: [] };
    await fsp.mkdir(path.dirname(entry), { recursive: true });
    await fsp.writeFile(entry, String(files[entryPath] ?? ''), 'utf8');
    const cmd = language === 'python' ? 'python3' : 'node';
    const args = language === 'python' ? ['-I', '-m', 'py_compile', entry] : ['--check', entry];
    const res = await spawnCapture(cmd, args, { cwd: dir, timeoutMs: 5000 });
    const stderr = res.stderr || '';
    const problems = [];
    if (res.code !== 0) {
      if (language === 'python') {
        const lineMatch = stderr.match(/File "(?:.*\/)?(.+?)", line (\d+)/);
        const errMatch = stderr.match(/^(\w*(?:Error|Warning)[^\n]*)$/m);
        if (lineMatch) {
          problems.push({
            path: entryPath,
            line: Number(lineMatch[2]) || 1,
            message: (errMatch ? errMatch[1] : 'Syntax error').trim().slice(0, 200),
          });
        }
      } else {
        // node --check: "/dir/file.js:3" or "[stdin]:3"
        const lineMatch = stderr.match(/(?:^|\n)(?:[^\s:]*\/)?([A-Za-z0-9_.-]+\.[a-z]+):(\d+)/);
        const errMatch = stderr.match(/^([A-Za-z]*(?:Error|ReferenceError)[^\n]*)$/m);
        if (lineMatch) {
          problems.push({
            path: entryPath,
            line: Number(lineMatch[2]) || 1,
            message: (errMatch ? errMatch[1] : 'Syntax error').trim().slice(0, 200),
          });
        }
      }
    }
    return { problems, exitCode: res.code };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
