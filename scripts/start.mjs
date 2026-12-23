// Launcher: prefer the Rust backend binary (single process: static site +
// API + WebSocket on one port). Falls back to the classic Node server when
// the binary has not been built and a .next bundle exists.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rustBin = path.join(root, 'backend', 'target', 'release', 'cloudstudio-server');

function run(cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
  const forward = (sig) => { try { child.kill(sig); } catch { /* ignore */ } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
}

if (fs.existsSync(rustBin)) {
  run(rustBin, []);
} else if (fs.existsSync(path.join(root, '.next'))) {
  console.error('[start] Rust binary not found — using the legacy Node server.');
  console.error('[start] Build the Rust backend with: npm run build:rust');
  run(process.execPath, ['server.mjs'], { NODE_ENV: 'production' });
} else {
  console.error('[start] Nothing to serve.');
  console.error('[start] For the Rust backend (recommended): npm run build && npm run build:rust && npm start');
  console.error('[start] For the Node fallback:            npm run build:node && npm start');
  process.exit(1);
}
