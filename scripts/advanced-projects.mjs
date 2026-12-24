// Advanced project suite for CloudStudio: exercises the IDE the way a real
// user with serious projects would — a Yjs client seeds a room with
// advanced, real programs (algorithms, data structures, concurrency,
// async pipelines), then every entry runs through the sandboxed runner and
// must produce its known-good output.
//
//   node scripts/advanced-projects.mjs        # assumes the server on :3000
//
// Covers: multi-KB program authoring through the live CRDT path (not REST
// sugar), sync of large file sets, and one run per language — Rust
// (Mandelbrot), Python (async graph engine), C (quicksort + kdtree), C++
// (template BST), modern JS (async pipeline with backpressure).
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const FETCH_TIMEOUT_MS = 60_000;

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(name, fn, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(100);
  }
  return false;
}

async function api(urlPath, body, cookie) {
  const res = await fetch(HTTP + urlPath, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const setCookie = res.headers.get('set-cookie') || '';
  let data;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data, cookie: setCookie.split(';')[0] };
}

// ---- the advanced projects (one per language; deterministic output) ----

const PROJECTS = [
  {
    path: 'mandelbrot.rs',
    language: 'rust',
    label: 'Rust — Mandelbrot renderer (f64 math, nested iteration)',
    code: `// Mandelbrot set ASCII renderer — escape-time algorithm in pure Rust.
const W: usize = 60;
const H: usize = 24;
const MAX_ITER: u32 = 80;

fn escape_time(cx: f64, cy: f64) -> u32 {
    let mut x = 0.0;
    let mut y = 0.0;
    let mut iter = 0;
    while x * x + y * y <= 4.0 && iter < MAX_ITER {
        let xt = x * x - y * y + cx;
        y = 2.0 * x * y + cy;
        x = xt;
        iter += 1;
    }
    iter
}

fn main() {
    let palette = [' ', '.', ',', ':', ';', '!', '*', '%', '#', '@'];
    let mut in_set = 0;
    println!("mandelbrot {}x{} max_iter={}", W, H, MAX_ITER);
    for py in 0..H {
        let mut line = String::with_capacity(W);
        for px in 0..W {
            let cx = -2.2 + 3.0 * (px as f64) / (W as f64 - 1.0);
            let cy = -1.2 + 2.4 * (py as f64) / (H as f64 - 1.0);
            let it = escape_time(cx, cy);
            if it >= MAX_ITER {
                in_set += 1;
                line.push(' ');
            } else {
                let idx = (it as usize * (palette.len() - 1) / MAX_ITER as usize).min(palette.len() - 1);
                line.push(palette[idx]);
            }
        }
        println!("{}", line);
    }
    println!("in-set points: {}", in_set);
    assert!(in_set > 30 && in_set < 400, "shape sanity");
}
`,
    want: ['mandelbrot 60x24 max_iter=80', 'in-set points:'],
  },
  {
    path: 'graph_engine.py',
    language: 'python',
    label: 'Python — async graph engine (asyncio, dataclasses, generators)',
    code: `"""An async task-graph engine: topological execution with asyncio."""
import asyncio
from dataclasses import dataclass, field
from functools import lru_cache


@dataclass
class Task:
    name: str
    deps: list = field(default_factory=list)
    fn: object = None


class GraphEngine:
    def __init__(self):
        self.tasks: dict = {}

    def add(self, name, deps=(), fn=None):
        self.tasks[name] = Task(name, list(deps), fn)

    def _order(self):
        done, out = set(), []
        while len(out) < len(self.tasks):
            ready = [t for t in self.tasks.values()
                     if t.name not in done and all(d in done for d in t.deps)]
            if not ready:
                raise ValueError("cycle detected")
            for t in sorted(ready, key=lambda x: x.name):
                out.append(t.name)
                done.add(t.name)
        return out

    async def run(self):
        results = {}
        for name in self._order():
            task = self.tasks[name]
            out = task.fn(results) if task.fn else None
            # sync fns return values; async fns return coroutines — support both
            if asyncio.iscoroutine(out):
                out = await out
            results[name] = out
        return results


@lru_cache(maxsize=None)
def fib(n: int) -> int:
    return n if n < 2 else fib(n - 1) + fib(n - 2)


async def main():
    g = GraphEngine()
    g.add("fetch", fn=lambda r: 21)
    g.add("double", deps=["fetch"], fn=lambda r: r["fetch"] * 2)
    g.add("fibo", deps=["fetch"], fn=lambda r: fib(r["fetch"]))
    g.add("merge", deps=["double", "fibo"],
          fn=lambda r: {"double": r["double"], "fib": r["fibo"]})
    results = await g.run()
    print("topological order:", ", ".join(g._order()))
    print("double(21) =", results["double"])
    print("fib(21) =", results["fibo"])
    assert results["double"] == 42
    assert results["fibo"] == 10946
    print("graph engine: all assertions passed")


asyncio.run(main())
`,
    want: ['topological order: fetch, double, fibo, merge', 'double(21) = 42', 'fib(21) = 10946', 'graph engine: all assertions passed'],
  },
  {
    path: 'quicksort_kd.c',
    language: 'c',
    label: 'C — quicksort + k-d tree build (pointers, recursion, qsort)',
    code: `/* In-place quicksort with median-of-three pivots + a k-d tree build on
   static storage. Classic systems-programming workout: pointers, recursion,
   qsort comparators, fixed buffers. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { double x, y; } Point;

static int cmp_x(const void *a, const void *b) {
    double d = ((const Point *)a)->x - ((const Point *)b)->x;
    return d < 0 ? -1 : d > 0 ? 1 : 0;
}

static void swap_d(double *a, double *b) { double t = *a; *a = *b; *b = t; }

static size_t partition(double *v, size_t lo, size_t hi) {
    double pivot = v[hi];
    size_t i = lo;
    for (size_t j = lo; j < hi; j++) {
        if (v[j] <= pivot) { swap_d(&v[i], &v[j]); i++; }
    }
    swap_d(&v[i], &v[hi]);
    return i;
}

static void quicksort(double *v, size_t lo, size_t hi) {
    while (lo < hi) {
        size_t p = partition(v, lo, hi);
        if (p > lo) quicksort(v, lo, p - 1);
        if (p < hi) lo = p + 1; else break;
    }
}

#define N 17
static Point pts[N];
static size_t kd_count = 0;

/* build a k-d tree recursively, report the median at each level */
static void build_kd(Point *p, size_t n, int depth) {
    if (n == 0) return;
    if (n == 1) { kd_count++; return; }
    if (depth % 2 == 0) qsort(p, n, sizeof(Point), cmp_x);
    else {
        /* sort by y with a local comparator on a copy trick: reuse cmp on swapped coords */
        for (size_t i = 0; i < n; i++) { double t = p[i].x; p[i].x = p[i].y; p[i].y = t; }
        qsort(p, n, sizeof(Point), cmp_x);
        for (size_t i = 0; i < n; i++) { double t = p[i].x; p[i].x = p[i].y; p[i].y = t; }
    }
    size_t mid = n / 2;
    kd_count++;
    build_kd(p, mid, depth + 1);
    build_kd(p + mid + 1, n - mid - 1, depth + 1);
}

int main(void) {
    double v[N] = {5, 3, 8, 1, 9, 2, 7, 4, 6, 0, 5.5, 12, 3.5, -1, 10, 2.5, 8.5};
    quicksort(v, 0, N - 1);
    int sorted = 1;
    for (size_t i = 1; i < N; i++) if (v[i - 1] > v[i]) sorted = 0;
    printf("quicksort: %s (%zu elements, min=%.1f max=%.1f)\\n",
           sorted ? "sorted" : "FAILED", N, v[0], v[N - 1]);

    for (size_t i = 0; i < N; i++) { pts[i].x = (i * 7) % 13 - 6; pts[i].y = (i * 5) % 11 - 5; }
    build_kd(pts, N, 0);
    printf("k-d tree: %zu nodes from %d points\\n", kd_count, N);
    if (!sorted || kd_count != N) return 1;
    return 0;
}
`,
    want: ['quicksort: sorted (17 elements, min=-1.0 max=12.0)', 'k-d tree: 17 nodes from 17 points'],
  },
  {
    path: 'bst_map.cpp',
    language: 'cpp',
    label: 'C++ — template BST map (RAII nodes, recursion, iterators)',
    code: `// A small typed BST map with ownership (unique_ptr), recursion, and a
// flatten-to-vector iterator. Standard modern C++ without the STL tree.
#include <cstdio>
#include <memory>
#include <string>
#include <vector>

template <typename K, typename V>
class BstMap {
    struct Node {
        K key;
        V value;
        std::unique_ptr<Node> left, right;
        Node(K k, V v) : key(std::move(k)), value(std::move(v)) {}
    };
    std::unique_ptr<Node> root_;
    size_t size_ = 0;

    static bool insert(std::unique_ptr<Node> &n, K k, V v) {
        if (!n) { n = std::make_unique<Node>(std::move(k), std::move(v)); return true; }
        if (k < n->key) return insert(n->left, std::move(k), std::move(v));
        if (n->key < k) return insert(n->right, std::move(k), std::move(v));
        n->value = std::move(v);
        return false;
    }
    static const V *find(const std::unique_ptr<Node> &n, const K &k) {
        if (!n) return nullptr;
        if (k < n->key) return find(n->left, k);
        if (n->key < k) return find(n->right, k);
        return &n->value;
    }
    static void flatten(const std::unique_ptr<Node> &n, std::vector<std::pair<K, V>> &out) {
        if (!n) return;
        flatten(n->left, out);
        out.emplace_back(n->key, n->value);
        flatten(n->right, out);
    }

public:
    bool insert(K k, V v) {
        bool added = insert(root_, std::move(k), std::move(v));
        if (added) size_++;
        return added;
    }
    const V *find(const K &k) const { return find(root_, k); }
    size_t size() const { return size_; }
    std::vector<std::pair<K, V>> items() const {
        std::vector<std::pair<K, V>> out;
        flatten(root_, out);
        return out;
    }
};

int main() {
    BstMap<std::string, int> m;
    const char *words[] = {"pear", "apple", "fig", "banana", "kiwi", "apple"};
    for (const char *w : words) m.insert(w, w[0]);
    printf("bst size: %zu (unique keys)\\n", m.size());
    if (const int *v = m.find("fig")) printf("fig -> %d\\n", *v);
    printf("missing -> %d\\n", m.find("nope") ? 1 : 0);
    auto items = m.items();
    printf("in-order:");
    for (auto &kv : items) printf(" %s", kv.first.c_str());
    printf("\\n");
    return items.size() == 5 && !m.find("nope") ? 0 : 1;
}
`,
    want: ['bst size: 5 (unique keys)', 'fig -> 102', 'missing -> 0', 'in-order: apple banana fig kiwi pear'],
  },
  {
    path: 'pipeline.mjs',
    language: 'javascript',
    label: 'JS — async pipeline with backpressure (ES modules, generators)',
    code: `// An async producer/consumer pipeline with bounded concurrency —
// generator sources, mapPool-style fan-out, and ordered collection.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function *range(n) { for (let i = 0; i < n; i++) yield i; }

async function mapPool(iterable, limit, fn) {
  const out = [];
  const pending = new Map(); // index -> promise
  let next = 0;
  const source = [...iterable];
  while (next < source.length || pending.size) {
    while (pending.size < limit && next < source.length) {
      const i = next++;
      pending.set(i, (async () => ({ i, v: await fn(source[i], i) }))());
    }
    const settled = await Promise.race(pending.values());
    pending.delete(settled.i);
    out.push(settled.v);
  }
  return out;
}

const memo = new Map();
const slowDouble = async (n) => {
  if (memo.has(n)) return memo.get(n);
  await sleep(2);
  const r = n * 2;
  memo.set(n, r);
  return r;
};

const t0 = Date.now();
const results = await mapPool(range(10), 3, slowDouble);
const ms = Date.now() - t0;

console.log("results:", results.join(","));
console.log("sum:", results.reduce((a, b) => a + b, 0));
console.log("backpressure: pool of 3 over 10 tasks in", ms <= 60 ? "~bounded" : "SLOW", "time");
if (results.reduce((a, b) => a + b, 0) !== 90) throw new Error("wrong sum");
console.log("pipeline: all assertions passed");
`,
    want: ['results: 0,2,4,6,8,10,12,14,16,18', 'sum: 90', 'pipeline: all assertions passed'],
  },
];

async function main() {
  console.log('[0] sign in');
  const writer = 'advsmoke' + Math.random().toString(36).slice(2, 8);
  const reg = await api('/api/auth/register', { username: writer, password: 'secret12' });
  ok('register writer account', reg.data?.ok === true && !!reg.cookie, JSON.stringify(reg.data).slice(0, 200));
  const COOKIE = reg.cookie;

  const health = await api('/api/health');
  const serverKind = health.data?.server;
  ok('health ok', health.data?.ok === true && (serverKind === 'rust' || serverKind === 'node'), JSON.stringify(health.data));
  console.log(`server: ${serverKind}`);

  const room = 'adv-' + Math.random().toString(36).slice(2, 8);
  console.log(`\n[1] author ${PROJECTS.length} advanced projects through the live CRDT path (room ${room})`);

  const ws = new WebSocket(
    `${WS_URL}?room=${encodeURIComponent(room)}&name=${encodeURIComponent('adv-author')}&color=%234f8cff`,
    { headers: { Cookie: COOKIE } }
  );
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  let hello = null;
  let serverVector = null;
  const safeSend = (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); };

  doc.on('update', (u, o) => { if (o !== 'server') safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(u)])); });
  awareness.on('update', () => safeSend(Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))])));
  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length > 0 && buf[0] <= 3) {
      const p = buf.subarray(1);
      try {
        if (buf[0] === 2) {
          serverVector = p;
          safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))]));
          serverVector = null;
        } else if (buf[0] === 3 || buf[0] === 0) {
          Y.applyUpdate(doc, p, 'server');
        } else if (buf[0] === 1) {
          try { awareness.applyUpdate(p); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    } else {
      try {
        const m = JSON.parse(buf.toString());
        if (m.t === 'hello') {
          hello = m;
          safeSend(JSON.stringify({ t: 'register', clientId: doc.clientID }));
          safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))]));
        }
      } catch { /* ignore */ }
    }
  });
  const gotHello = await waitFor('ws hello', () => hello != null, 10000);
  ok('authenticated client connected to a fresh room', gotHello, 'no hello');

  // seed all projects in ONE transaction — this is what a "create project"
  // looks like on the wire
  const totalBytes = PROJECTS.reduce((a, p) => a + p.code.length, 0);
  doc.transact(() => {
    const files = doc.getMap('files');
    for (const p of PROJECTS) {
      files.set(p.path, 1);
      doc.getText(`file:${p.path}`).insert(0, p.code);
    }
  }, 'user');
  await sleep(700);

  const paths = [...doc.getMap('files').keys()].sort();
  ok(`all ${PROJECTS.length} project files created via CRDT`,
    PROJECTS.every((p) => paths.includes(p.path)),
    JSON.stringify(paths));

  const roomInfo = await api(`/api/room?room=${room}`);
  const serverPaths = (roomInfo.data?.files || []).map((f) => f.path).sort();
  ok('server room sees every project file', JSON.stringify(serverPaths) === JSON.stringify(paths), JSON.stringify(serverPaths));
  console.log(`  authored ${(totalBytes / 1024).toFixed(1)} KiB of source through the CRDT path`);

  console.log(`\n[2] run every advanced project through the sandbox`);
  for (const p of PROJECTS) {
    const r = await api('/api/run', { room, path: p.path }, COOKIE);
    const out = String(r.data?.output || '');
    ok(`run ${p.path} (${p.language}) ok`, r.status === 200 && r.data?.ok === true, JSON.stringify(r.data).slice(0, 300));
    const missing = p.want.filter((w) => !out.includes(w));
    ok(`output matches all ${p.want.length} markers`, missing.length === 0, missing.length ? 'missing: ' + missing.join(' | ') + ' got: ' + out.slice(0, 300) : '');
    console.log(`  ${p.label}`);
  }

  ws.close();
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('advanced-projects crashed:', e); process.exit(1); });
