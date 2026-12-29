// Standalone probe process: hits PROBE_PATH every PROBE_MS for WINDOW_MS and
// prints latency stats split around a marker timestamp piped in later.
// usage: node probe.mjs <probePath> <windowMs> <intervalMs> [samplesPath]
const HTTP = 'http://127.0.0.1:3000';
const fs = await import('node:fs');
const path = process.argv[2] || '/api/health';
const window = Number(process.argv[3]) || 5000;
const interval = Number(process.argv[4]) || 10;
const samplesPath = process.argv[5] || '/tmp/probe-samples.json';
const samples = [];
const t0 = performance.now();
(async () => {
  const end = t0 + window;
  while (performance.now() < end) {
    const a = performance.now();
    try {
      const r = await fetch(HTTP + path, { signal: AbortSignal.timeout(30_000) });
      await r.json();
    } catch { /* server restarting */ }
    samples.push({ t: performance.now() - t0, ms: performance.now() - a });
    const wait = interval - (performance.now() - a);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  const line = JSON.stringify({ samples });
  fs.writeFileSync(samplesPath, line);
  process.exit(0);
})();
