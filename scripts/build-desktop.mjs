// Build CloudStudio IDE as an installable desktop app (Tauri v2) for Linux, Windows or macOS.
//
// Usage:
//   npm run build:desktop
//   node scripts/build-desktop.mjs --target x86_64-pc-windows-msvc
//   node scripts/build-desktop.mjs --no-bundle --skip-frontend
//
// Steps:
//   1. Export the Next.js static frontend into out/
//   2. Build the Rust backend (cloudstudio-server)
//   3. Stage the frontend into src-tauri/resources/out/ and the backend binary
//      into src-tauri/binaries/cloudstudio-server-<target-triple>[.exe]
//   4. Invoke Tauri CLI to compile and package native installers
//      (.deb / .rpm / .AppImage on Linux, .exe / .msi on Windows, .dmg + .app on macOS).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const flagValue = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('-') ? args[i + 1] : null;
};

function quoteWinCmdArg(value) {
  const s = String(value);
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

function run(cmd, cmdArgs, opts = {}) {
  console.log(`\n> ${cmd} ${cmdArgs.join(' ')}`);
  let res;
  if (process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd')) {
    const cmdLine = [cmd, ...cmdArgs].map(quoteWinCmdArg).join(' ');
    res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      cwd: root,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
      ...opts,
    });
  } else {
    res = spawnSync(cmd, cmdArgs, {
      cwd: root,
      stdio: 'inherit',
      ...opts,
    });
  }
  if (res.error) {
    console.error(`error: failed to run ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function detectHostTriple() {
  const res = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    console.error('error: rustc not found on PATH — install Rust from https://rustup.rs');
    if (res.error) console.error(res.error.message);
    process.exit(1);
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('host: '));
  if (!line) {
    console.error('error: could not parse host target triple from `rustc -vV`');
    process.exit(1);
  }
  return line.slice('host: '.length).trim();
}

function resolveTauriCommand() {
  const cargoCheck = spawnSync('cargo', ['tauri', '--version'], { stdio: 'ignore' });
  if (cargoCheck.status === 0) return { cmd: 'cargo', prefix: ['tauri'] };

  const localJs = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  if (fs.existsSync(localJs)) return { cmd: process.execPath, prefix: [localJs] };

  const localBin = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tauri.cmd' : 'tauri'
  );
  if (fs.existsSync(localBin)) return { cmd: localBin, prefix: [] };

  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return { cmd: npx, prefix: ['-y', '@tauri-apps/cli@2'] };
}

// macOS bundling needs icons/icon.icns. It is not committed (binary file);
// build it from the PNG icon set already in the repository. The container
// format is trivial: 'ICNS' + u32 BE total length + (type + u32 BE length +
// PNG data) chunks. macOS renders the PNG payloads directly. Regenerate the
// full 7-size set locally with `python3 scripts/make-icns.py` (optional).
function ensureMacIcon() {
  const iconsDir = path.join(root, 'src-tauri', 'icons');
  const icnsPath = path.join(iconsDir, 'icon.icns');
  if (fs.existsSync(icnsPath) && fs.statSync(icnsPath).size > 0) return;
  const entries = [
    ['32x32.png', 'icp5'], // 32pt
    ['128x128.png', 'ic07'], // 128pt
    ['128x128@2x.png', 'ic08'], // 256pt
    ['icon.png', 'ic09'], // 512pt
  ];
  const chunks = [];
  for (const [name, type] of entries) {
    const data = fs.readFileSync(path.join(iconsDir, name));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(8 + data.length, 0);
    chunks.push(Buffer.concat([Buffer.from(type, 'ascii'), len, data]));
  }
  const body = Buffer.concat(chunks);
  const total = Buffer.alloc(4);
  total.writeUInt32BE(8 + body.length, 0);
  fs.writeFileSync(icnsPath, Buffer.concat([Buffer.from('ICNS', 'ascii'), total, body]));
  console.log('generated src-tauri/icons/icon.icns from the PNG icon set');
}

const explicitTarget = flagValue('--target');
const targetTriple = explicitTarget || detectHostTriple();
const isWindowsTarget = targetTriple.includes('windows');
const exeExt = isWindowsTarget ? '.exe' : '';

if (!hasFlag('--skip-frontend')) {
  run(process.execPath, [path.join(root, 'scripts', 'export-build.mjs')]);
}

if (!hasFlag('--skip-backend')) {
  const cargoArgs = ['build', '--release', '--manifest-path', path.join('backend', 'Cargo.toml')];
  if (explicitTarget) cargoArgs.push('--target', explicitTarget);
  run('cargo', cargoArgs);
}

const outDir = path.join(root, 'out');
if (!fs.existsSync(path.join(outDir, 'index.html'))) {
  console.error(`error: static frontend export missing at ${outDir}`);
  process.exit(1);
}

const serverSrc = explicitTarget
  ? path.join(root, 'backend', 'target', explicitTarget, 'release', `cloudstudio-server${exeExt}`)
  : path.join(root, 'backend', 'target', 'release', `cloudstudio-server${exeExt}`);
if (!fs.existsSync(serverSrc)) {
  console.error(`error: backend binary missing at ${serverSrc}`);
  process.exit(1);
}

// Stage backend sidecar with the target-triple suffix Tauri externalBin expects.
const binDir = path.join(root, 'src-tauri', 'binaries');
fs.mkdirSync(binDir, { recursive: true });
const serverDst = path.join(binDir, `cloudstudio-server-${targetTriple}${exeExt}`);
fs.copyFileSync(serverSrc, serverDst);
if (!isWindowsTarget) fs.chmodSync(serverDst, 0o755);
console.log(`staged sidecar: ${path.relative(root, serverDst)}`);

// Stage static frontend into src-tauri/resources/out so Tauri maps it to $RESOURCE/out.
const resOutDir = path.join(root, 'src-tauri', 'resources', 'out');
fs.rmSync(resOutDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(resOutDir), { recursive: true });
fs.cpSync(outDir, resOutDir, { recursive: true });
console.log(`staged frontend: ${path.relative(root, resOutDir)}`);

// The macOS bundle icon must exist before Tauri bundles (regenerated on demand).
ensureMacIcon();

const tauri = resolveTauriCommand();
const noBundle = hasFlag('--no-bundle');
const tauriArgs = [...tauri.prefix, 'build'];
if (explicitTarget) tauriArgs.push('--target', explicitTarget);
if (noBundle) tauriArgs.push('--no-bundle');
run(tauri.cmd, tauriArgs, { cwd: path.join(root, 'src-tauri') });

if (noBundle) {
  console.log('\nDesktop build complete! (--no-bundle specified, skipping installer packaging.)');
} else {
  const bundleRoot = explicitTarget
    ? path.join(root, 'src-tauri', 'target', explicitTarget, 'release', 'bundle')
    : path.join(root, 'src-tauri', 'target', 'release', 'bundle');
  console.log(`\nDesktop build complete! Installers are in: ${bundleRoot}`);
}
