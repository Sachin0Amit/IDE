// Static export build for the Rust backend: emits out/ which the single
// server binary serves. (Kept as a script so the env var works everywhere.)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');

if (!fs.existsSync(nextBin)) {
  console.error(`error: Next.js CLI not found at ${nextBin} — run npm install first`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [nextBin, 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CS_EXPORT: '1' },
});
if (result.error) {
  console.error(`error: failed to run next build: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
