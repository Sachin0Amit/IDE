# CloudStudio IDE

**A real-time collaborative IDE that runs entirely in your browser** — the workbench of VS Code, the local-history safety of IntelliJ, and the agentic AI panel of Antigravity, built on conflict-free replicated editing.

Open the same room URL in two tabs (or on your phone) and every keystroke, cursor and selection syncs live through a Yjs CRDT. An AI agent joins as a visible peer, edits files with its own cursor, runs the code in a sandbox, and files its changes for your review.

The interface is a quiet, professional workbench: flat surfaces, hairline borders, a single accent, and colour reserved for people, change and state.

## See the collaboration, not just the text

Every edit is attributed to its author — human or AI — and visualised in four places at once:

| Surface | What you see |
| --- | --- |
| **Editor** | Remote carets with name labels, selections tinted in the author's colour, and the lines a peer just changed lit up in that colour with a name chip |
| **Presence rail** | Avatars of everyone in the open file, with their current line, plus one-click **Follow** to jump to a peer's cursor |
| **Explorer & tabs** | A small avatar on every file someone else has open, so you can see where the room is working |
| **Live panel** | A real-time feed of every change — *who*, *which file*, *which line*, +/− — filterable to people or the AI agent |

The **AI agent** is a first-class peer: it has a gold avatar, a visible cursor, per-line change highlights in gold, a floating "AI Agent is working" chip, and its tool calls (`write_file`, `edit_file`, `run_file`) stream into the same live feed.

**Simulate peers** (status bar, or the Welcome page) spawns real Yjs peers on the server — Nova, Kai and Mira — each with its own client id, cursor and typing rhythm. It is the fastest way to watch multi-user editing in a single tab; it uses exactly the same pipeline as a second browser.

## AI hub — many models, many agents, one workspace

The agent panel is a **model router**, not a single hardcoded assistant:

- **Providers**: OpenAI, Anthropic, Gemini, DeepSeek, Groq, OpenRouter, Ollama and Z.AI. Any OpenAI-compatible endpoint (LM Studio, vLLM, a local proxy) works by setting its base URL. Keys are stored server-side in `data/ai-config.json` (gitignored) and never sent to other peers.
- **Multiple agents at once**: type a task, press **Run**, and a new agent joins the room with its own name, colour and cursor. Spawn several and watch them work on different files simultaneously — each edit is attributed to its agent in the Live feed, the editor highlights and the explorer avatars.
- **Real tools**: `write_file`, `edit_file`, `read_file`, `list_files`, `delete_file`, `run_file` (sandboxed JS/Python), `run_command` (shell in the room's workspace) and `local_exec` (your machine, through the bridge).
- **Ask mode** routes the same workspace to any configured model without letting it edit.

### HyperRAG — nine-stage retrieval

The AI does not see your workspace as an undifferentiated wall of text. Every request — agent task, Ask question or the legacy AI peer, on both the Node and Rust backends — runs a **nine-stage retrieval pipeline**. Every stage is deterministic and offline: no embedding API, no model download, no key. A guest with no AI provider configured gets the full pipeline, because sign-in and API keys are optional identity, never feature gates.

| Stage | What it does | Why |
| --- | --- | --- |
| 0 · chunk | 48-line windows (8-line overlap, 2400-char cap) + per-file summary nodes | code-aware granularity without a parser |
| 1 · query | stem → split identifiers → expand with a software thesaurus **and** terms mined from the workspace itself | "purge stale entries" must reach `_evict` even though the word never appears in the file |
| 2 · lexical | Okapi BM25 over path + content (k1 = 1.2, b = 0.75, ×3 path boost) | exact identifiers, error strings, API names |
| 3 · dense | hashed character 3/4/5-gram vectors, IDF-weighted, stop-n-grams dropped, cosine | morphology and paraphrase with zero model download |
| 4 · fusion | Reciprocal Rank Fusion picks the candidate union, a weighted lexical/dense sum scores it | rank fusion is scale-free; the weighted sum keeps a strong lexical hit above a chunk that is merely present in both lists |
| 5 · graph | symbol graph (definitions ↔ references) built from the workspace; one-hop expansion | asking about a *call site* pulls the *definition* behind it, even with no shared token |
| 6 · diversity | Maximal Marginal Relevance (λ = 0.82) | stops the prompt being eight copies of one chunk |
| 7 · compression | line-level relevance scoring keeps only lines carrying query evidence, plus one line of context | more information per prompt character |
| 8 · verification | coverage + confidence grading, relative score floor | filler never reaches the prompt |

The prompt carries the **workspace file index**, the **active file in full**, and the ranked, compressed chunks within a 9000-char budget. Small workspaces (≤ 6000 chars total) keep the everything-included format — retrieval adds nothing there, recall is already 1.0. While an agent works, the status line reports the live pipeline stats, including coverage and confidence (`retrieved 5/23 chunks from 7 files (2ms, coverage 83%, confidence 100%)`).

`GET /api/ai/rag?room=<room>&q=<query>&activeFile=<path>&topK=<n>&pipeline=hyper|bm25` exposes the same retrieval — ranked chunks (`path`, `startLine`, `endLine`, `score`, `compressed`, `text`), the exact `contextPreview` the prompt would carry, the per-stage trace and the expanded query terms. `pipeline=bm25` selects the legacy single-channel retrieval, so the two can be A/B measured on the same room. Retrieval quality is therefore observable — and parity-checkable — without an LLM.

Measured on the labelled workspace in `scripts/hyper-rag.mjs` (10 adversarial queries: symbol-graph hops, morphology, thesaurus synonyms, paraphrase, near-duplicates, long-file compression):

| pipeline | recall@8 | MRR | relevant-char density |
| --- | --- | --- | --- |
| BM25 baseline | 0.900 | 0.800 | 0.165 |
| HyperRAG | **1.000** | **1.000** | **0.405** |

Every query BM25 misses is answered at rank 1 by the full pipeline, and the context it builds is 2.5× denser in relevant characters. `scripts/hyper-rag.mjs` drives the whole thing end-to-end on both backends (seeding rooms through the live CRDT path as a guest) and prints `HYPERDIGEST`, an order-sensitive digest of every query's ranked set; `scripts/rag-parity.mjs` dumps the same rankings as JSON for diffing.

**Index cache (repeat AI requests skip the re-index).** The pipeline is deterministic on the workspace snapshot, but every AI request — agent turns and `/api/ai/rag` alike — used to re-chunk and re-index the whole workspace even when nothing had changed since the previous request. Both backends now memoise the built index behind a sha256 digest of the exact file set the index covers (sorted paths, capped at `MAX_FILES`): any edit produces a different key, so a stale index can never be served; entries are LRU-bounded (`CS_RAG_CACHE_MAX`, default 8) and `CS_RAG_CACHE=0` disables. `/api/ai/rag` reports `stats.cached` and the stage trace annotates the index stage with `(cache hit)`; `fresh=1` recomputes on demand (and returns the same ranking the cached answer carries). Measured on a 30-file / 30 KB workspace (`scripts/bench-rag-cache.mjs`): `composeContext` drops from **17.9 → 0.81 ms (Node) / — (−95%)**, and end-to-end `GET /api/ai/rag` from **19.1 → 2.6 ms (Node) / 18.0 → 1.2 ms (Rust, −86/−94%)** on the unchanged-workspace steady state an agent loop actually runs in; the retrieved set is byte-identical hit or miss (`RAGDIGEST` unchanged).

### The agent drives the IDE itself

Agents are not limited to editing files. They can operate the workbench the way you would:

| Tool | What the human sees |
| --- | --- |
| `open_file {path, line}` | the file opens and the editor scrolls to the line |
| `set_cursor {path, line}` | the agent's own coloured cursor moves there; you can follow it |
| `insert_at_cursor` | text appears at the agent's cursor |
| `terminal {cmd}` | the command and its output appear in the shared Terminal panel |
| `open_panel {tab}` | Live / Terminal / Output / Problems / Diff / Replay opens |
| `annotate {path, line, text}` | a callout is pinned on that line (like a screen annotation) |
| `notify {text}` | a notification toast |
| `checkpoint {label}` | a workspace checkpoint is saved |
| `search_replace` | a project-wide replace |

A **cloud-cursor lane** above the editor shows every agent in the room, which file it is in and whether it is working — click it to jump to the agent's cursor. Agents type their edits at a configurable pace (deliberate / balanced / fast) so you can watch them work.

### Safety

- **Approval gates**: deleting a file, running a shell command or touching your machine through the bridge pauses for an Approve/Deny card. Set the policy to *Ask* or *Allow automatically* in Settings → Agents.
- **Stop**: the stop button on each agent row, or press **Esc twice** to interrupt every running agent.
- **Fallback**: if a provider is rate-limited or down, the room automatically retries on the next enabled provider.

### Accessibility

Reduce motion, high contrast, larger interface text, always-on cursor labels and a visible keyboard focus ring — all in Settings → Accessibility, all applied instantly.

### Work on your own machine

The IDE server cannot see your disk. Run the bridge on your computer:

```bash
BRIDGE_TOKEN=your-secret node bridge/local-bridge.mjs --dir ~/code/my-app --room studio
# or against a remote deployment:
BRIDGE_TOKEN=your-secret node bridge/local-bridge.mjs --dir . --room studio --url wss://your-ide.example.com
```

The bridge requires `BRIDGE_TOKEN` (matching the server's `BRIDGE_TOKEN` environment variable) unless `CS_ALLOW_OPEN_BRIDGE=1` is explicitly set for local, unauthenticated testing.

Once connected, the agent panel shows **Local bridge connected**, and an agent can use `local_exec` to read, write and run commands inside that directory — and only that directory. Combine it with several agents to have one write tests while another refactors, all on your real project.

![CloudStudio IDE](https://img.shields.io/badge/stack-Next.js%2016%20%2B%20Rust%20%2B%20Yjs-007acc)

## The workbench

| Area | Features |
| --- | --- |
| **Title bar** | Full menu system (File, Edit, Selection, View, Go, Run, Terminal, Help), room quick-switcher, connection status, layout toggles |
| **Activity bar** | Explorer, Search, Source Control, Run & Debug, Extensions, Timeline, Agent Manager, account, settings |
| **Explorer** | Folder tree with collapsible directories, **Open Editors** section, live **Outline** (symbols) of the active file, new file/folder, rename (F2), download, delete, context menus |
| **Editor** | CodeMirror 6 with syntax highlighting for JS/TS/JSX/Python/HTML/CSS/JSON/Markdown, **canvas minimap** with click-drag scrolling, code folding, autocomplete, bracket matching, auto-close, active-line highlight, find & replace (Ctrl+F), word wrap, configurable font size / tab size / line numbers, **live per-author change highlights** |
| **Tabs** | Multiple tabs, dirty indicators, **drag-to-reorder**, middle-click close, close-others/all, per-group tab strips |
| **Editor groups** | **Split editor** (Ctrl+\\) side-by-side, "Open to the side", independent tab sets per group |
| **Breadcrumbs** | Room › path segments › enclosing symbol chain (functions/classes), click to jump |
| **Command palette** | Ctrl+Shift+P commands (50+), Ctrl+P quick open with fuzzy search and `file:42` line jump, Ctrl+Shift+O go-to-symbol, Ctrl+G go-to-line, `=` color theme picker, `+` create room from template |
| **Templates** | Project gallery on the Welcome page (and `+` in the palette): five ready-made workspaces — starter playground, Python algorithms lab, single-file web dashboard, C systems toolkit, modern-JS toolkit — each opens a fresh collaborative room seeded with real, runnable code |
| **Search** | Full-text search across every file with case / whole-word / regex toggles, live highlighting, replace-all per file |
| **Source control** | Working changes vs the last checkpoint with +/− stats and M/A/D status, commit box, history with **Compare** (live diff) and **Restore** (workspace-wide rollback) |
| **Timeline** | IntelliJ-style local history — checkpoints, labels, one-click diff |
| **Problems** | Sandboxed syntax checking (`node --check` / `py_compile`), single file (Shift+F8) or whole workspace (F8), jump-to-problem |
| **Terminal** | Shared virtual terminal bound to the room: `ls`, `cat`, `run`, `node`, `python`, `touch`, `rm`, `git status`, `git log`, `clear`, with ↑/↓ command history |
| **Output** | Sandboxed run results (isolated subprocess, 10s hard timeout, output capped) streamed to every peer |
| **Agent Review** | Antigravity-style artifacts: files the last agent turn changed, per-file +/− stats, revert individually or all |
| **Diff** | Live LCS line diff of the workspace against any checkpoint |
| **Replay** | Scrub the full session — every edit, chat, run and AI action — and reconstruct the workspace at any point in time |
| **Agent panel** | Chat with the AI peer, **Agent mode** (edits files + runs code) or **Ask mode** (read-only), auto-reply toggle, quick prompts, active-file context chip, live status |
| **Live panel** | Attributed activity feed for every peer and the AI: file, line, +/−, click to jump; filter by people or agent |
| **Status bar** | Room, branch, change count, errors/warnings, agent state, LIVE change counter, **Simulate peers** switch, cursor position, selection size, indentation (click to cycle), encoding, EOL, language, peers' avatars, notifications |
| **Themes** | Dark+ (default), Light+, Monokai, Solarized Dark, GitHub Dark — full workbench + syntax + minimap, switchable from the palette, Settings or Extensions |
| **Extras** | Zen mode (Ctrl+K Z), resizable sidebar & panel, notification center, Welcome page, mobile-responsive layout, persistent settings (localStorage) |

## Collaboration model

- **Yjs CRDT** documents per file — offline-tolerant, order-free merging; no "locking", everyone edits everywhere
- **Rust WebSocket hub** with a proper two-step state-vector handshake (no echo, no duplication) and a stale-struct guard that rejects documents pushed by pages left over from a previous server incarnation
- **Awareness protocol** for multi-cursor presence: colored carets with name labels, selections, and per-peer active file
- **Room-scoped persistence**: files, chat, checkpoints and a JSONL event log on the server (same on-disk format the Node server used, so rooms survive upgrades)
- The **AI agent** connects like any other peer (its cursor is visible), plans with an LLM, and applies changes through the same CRDT — so its typing streams live to everyone

## Architecture

The backend is a single Rust binary (axum + tokio + `yrs` CRDT) that serves everything on one port: the static frontend, the REST API and the WebSocket hub. The Node server it replaces is still in the repo as a fallback.

```
cloudstudio/
├── backend/               # Rust backend (cargo build --release → one binary)
│   └── src/
│       ├── main.rs        #   HTTP+WS server, static site, rate limit, shutdown
│       ├── hub.rs         #   WebSocket protocol: Y updates, awareness, chat, voice
│       ├── room.rs        #   Yjs rooms, seed files, JSONL event log, approvals, bridge
│       ├── agents.rs      #   multi-agent engine + tools + legacy AI peer
│       ├── runner.rs      #   sandboxed execution (js/py/c/cpp/perl/rust) + checks
│       ├── ai.rs          #   provider hub (OpenAI/Anthropic/Gemini/…/Z.AI + fallback)
│       ├── rag.rs         #   BM25 retrieval-augmented context for the AI paths
│       ├── api.rs         #   REST endpoints (run, check, checkpoint, replay…)
│       ├── auth.rs        #   accounts + HMAC-signed session cookies
│       ├── terminal.rs    #   virtual terminal commands (incl. git status/log)
│       ├── demo.rs        #   simulated peers (Nova, Kai, Mira)
│       └── aw.rs          #   awareness glue + yjs-compatible cursor JSON
├── server.mjs, server/    # legacy Node backend (fallback; needs build:node)
│   └── static.mjs         # in-memory precompressed /_next/static serving (prod)
├── scripts/
│   ├── start.mjs          # picks the Rust binary, falls back to Node
│   ├── export-build.mjs   # static-export build for the Rust server
│   ├── protocol-smoke.mjs # end-to-end protocol test against a running server
│   └── ai-rag.mjs         # retrieval (RAG) suite: BM25 context + endpoint parity
├── app/                   # Next.js App Router (page, layout, globals.css)
├── components/            # the workbench: TitleBar, ActivityBar, ExplorerView,
│                          # ScmView, RunView, ExtensionsView, TabBar, Editor,
│                          # Minimap, CommandPalette, StatusBar, ChatPanel,
│                          # LivePanel, Presence, VoicePanel, LoginDialog, …
└── lib/                   # useRoom (CRDT client + presence), collab (change
                           # attribution + peer cursors), liveRanges (editor
                           # decorations), themes
```

### Hardening

- Sandboxed runner: isolated subprocess in a throwaway temp workspace, hard 10s timeout **per stage** (compile then run), 256 KiB output caps, no shell, process-group kill, scrubbed environment
- Per-IP rate limiting on every request and a per-IP websocket-connection cap
- 1 MB request body cap; every input field length-checked
- HMAC-signed session cookies — **restart-surviving logins** (no server-side session store to lose)
- scrypt password hashing (same parameters/file format as before — existing `data/users.json` keeps working)
- Atomic writes for users/config; append-only JSONL room logs; graceful shutdown on SIGTERM
- AI provider keys never leave the server; the public config only reports `hasKey`/`keyPreview`

## Accounts, voice and collaboration

### Sign in

Sign-in is **optional** — nothing is gated behind an account. Press **sign in** in the status bar (or the account button in the activity bar) to create a username/password account or sign in to an existing one. Identity is stored with scrypt-hashed passwords in `data/users.json` (gitignored) and an httpOnly session cookie, and it pins your name and colour in every room. Guests get exactly the same features as signed-in users — editing, chat, voice, running code, the terminal, checkpoints, agents and AI — attributed under the name they pick in the room; signing in simply pins that identity (and colour) across rooms and reloads. Auth routes (`/api/auth/*`) exist for account creation, login, logout and `me`, and no route ever returns "sign in required".

### Voice conference

Press **join voice** in the status bar. Everyone in the call appears as a strip of avatars under the title bar, with mute and leave controls. Audio flows peer-to-peer over WebRTC (mesh topology between room peers); the server only relays signalling — it never hears your call. Leave by closing the tab or the leave button; disconnects propagate automatically.

### Same project, many people, live

Open the same room URL in several browsers (or share it with your team): editing is CRDT-based, every cursor and selection is visible, every change is attributed to its author, chat and the shared terminal are in sync, and the Live panel shows a running feed of who changed what.

### Project templates

The Welcome page's template gallery (and `+` in the command palette, or a direct `?template=python-lab` URL) opens a **fresh room** seeded from `server/templates.json` — shared verbatim by both backends, so the Rust and Node servers can never disagree. Each template is a small, real, self-testing project: the Python algorithms lab (23 checks across `graph.py`/`dp.py`/`stats.py`), a single-file HTML dashboard with canvas charts, a C11 growable-array toolkit, a modern-JS module kit, a **multi-file Rust lab** (`main.rs` declares `mod graph;`, which resolves to the sibling `graph.rs` because the runner materialises the whole workspace — 12 checks), and the starter playground. Metadata is served by `GET /api/templates`; rooms are seeded server-side on first access — no account needed at any point, from creating a room to editing it. Adding your own is one JSON entry with a files map.

### Running code

The sandbox runner supports **JavaScript/Node, Python, C, C++, Perl and Rust** out of the box (plus HTML preview). Java needs a JDK on the server. Press the Run button (F5), the play icon in the Run view, or ask an agent to `run_file`. Each run is an isolated subprocess with a 10s timeout per stage and capped output. Python multi-file imports (`from graph import Graph`) work because the runner invokes `python3 -B -s -E` with the workspace as the current directory — hermetic (no `.pyc`, no user-site, no `PYTHON*` env) but with sibling modules importable. Rust multi-file works the same way: `mod graph;` resolves to the sibling file.

**Compile cache (repeat runs skip the compiler).** Re-running an unchanged Rust/C/C++ workspace used to pay the full rustc/gcc latency every time. The runner now stores the compiled binary under `data/run-cache/`, keyed on *every* input that can change the output — language, entry path, compile argv, the compiler binary itself (path + size + mtime, the ccache trick, no version subprocess) and the whole workspace snapshot. Any edit produces a different key, so a stale binary can never be served; compile errors are never cached; the cache is size-capped (256 MiB) with LRU eviction; and `CS_RUN_CACHE=0` turns it off. Measured through `/api/run` on both backends (`scripts/run-cache.mjs`, 17 checks each): the multi-file Rust lab compile drops from **~110 ms to ~2 ms (−98%)** on a repeat run, C from **~43 ms to ~2 ms (−95%)**, with byte-identical output; the run response carries a `cached` flag that the Output panel and run toast surface.

**Check cache (the Problems panel skips the compiler too).** Every `/api/check` used to re-run the checker (`rustc --emit=metadata`, `py_compile`, `node --check`) from scratch — and `run()` fires a check right after *every* run, so each edit→run iteration paid two compiler invocations. The check verdict is now cached under `data/check-cache/` with the same keying discipline as the run cache (language, entry, checker binary identity, whole workspace snapshot); repeat checks (F8 again, check-all passes, re-checks of an unchanged room) skip the compiler entirely, and a *successful run seeds the check verdict for free* — a run that compiled proves the entry is clean, which is a strictly harder test than the checker performs, so the post-run auto-check costs zero compiler work. Failed runs never write verdicts (a runtime failure says nothing about syntax), timeouts and spawn failures are never cached, `fresh: true` in the request body recomputes, and `CS_CHECK_CACHE=0` disables (32 MiB LRU cap). Measured on both backends (`scripts/check-cache.mjs`, 29 checks each): repeat rust check **32 → 6 ms (Node) / 26 → 2 ms (Rust)**, and the check right after a successful run **24 → 3 ms (Node) / 19 → 2 ms (Rust)** — cached verdicts byte-identical to computed ones. The Problems panel shows a "· cached" suffix when the last verdict came from the cache, and `/api/check-all` reports a `cachedCount`.

**Precompressed static assets (the server stops re-compressing per request).** The Rust backend used to brotli/gzip-compress every static response on the fly — ~7-8 ms of server CPU per 330 KB chunk request, every time, for bytes that never change between builds. `npm run build` now writes precompressed siblings next to every compressible export asset (`asset.js` → `asset.js.gz` + `asset.js.br`, the nginx `gzip_static` layout; brotli quality 9, gzip level 9; already-compressed formats like woff2/images are skipped), and the backend's `ServeDir` streams those stored bytes directly when the client accepts the encoding, falling back to on-the-fly compression for anything without a variant (responses that already carry `Content-Encoding` are never double-compressed). A small middleware adds `Vary: Accept-Encoding` to static responses — tower-http only sets it when it compresses itself, not when streaming a precompressed variant. Measured on the largest chunk (`scripts/bench-static.mjs`, server CPU via `/proc/<pid>/stat`): **7.83 → 0.17 ms CPU per request (−98%)**, burst throughput 64 requests @ concurrency 16 **490 ms → 30 ms (16×)**, and build-time brotli q9 is also smaller on the wire than the on-the-fly q5 default (**99.8 → 91.2 KB**, −8.6%) with decompressed bytes verified identical.

**The Node backend got the same treatment (2026-12-29).** Next's production server compressed every static response on the fly (gzip only, no brotli) — br-preferring browsers received the full 330.8 KB identity bytes. `server/static.mjs` now intercepts `/_next/static/**` in production, compresses every build asset once at startup (brotli q9 + gzip level 9, the same levels `export-build.mjs` uses, ~0.6 s one-time), serves negotiated variants from a bounded in-memory map, and answers `If-None-Match` with 304. The stale-serving discipline matches the other caches in this repo: each request stats the file and any size/mtime change rebuilds the entry, `CS_STATIC_PRECOMPRESS=0` disables the module (Next's own handler takes over), dev mode is untouched, and unknown paths fall through to Next so 404 behaviour stays identical. Measured on the largest chunk (same bench): **brotli wire 330.8 → 91.2 KB (−72%)** — byte-identical to what the Rust backend streams, CPU **1.33–1.50 → 0.33 ms per request (−75..78%)**, burst **105 ms (609 req/s) → 25 ms (2554 req/s)**. Both backends now serve identical static bytes with identical caching semantics; the suite's `[14]` section locks the behaviour in on both (one deliberate difference: tower-http's precompressed path emits no ETag, so 304 revalidation is a Node-side extra).

## Run it

```bash
npm install
npm run build         # static export of the frontend (out/) + precompressed .br/.gz siblings
npm run build:rust    # compile the Rust backend (cargo build --release)
npm start             # http://localhost:3000 — single Rust binary serves everything
```

No Rust toolchain? The Node fallback still works: `npm run build:node && npm start` (start.mjs auto-detects and uses `server.mjs` when the binary is missing).

For development: `npm run dev` (in-process Next dev server through the legacy Node backend).

## Desktop installers (Linux, Windows & macOS)

CloudStudio IDE ships as a **Tauri v2** desktop application (`src-tauri/`) that bundles the static frontend (`out/`) and the Rust backend (`cloudstudio-server`) sidecar. At launch it binds strictly to `127.0.0.1` on an ephemeral free port, stores user data in your OS app-data directory, and cleanly stops the backend when you close the window.

### Build locally

```bash
npm install
npm run build:desktop
```

The script auto-detects your host target triple and builds a native installer for the platform you are on. The macOS icon (`icon.icns`) is generated automatically from the PNG icon set — nothing binary is committed.

Outputs:
- **Linux** (`src-tauri/target/release/bundle/`): `.deb`, `.rpm`, and `.AppImage`
  - Debian/Ubuntu prerequisites: `sudo apt-get install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev libfuse2 xdg-utils librsvg2-dev patchelf libssl-dev build-essential libxdo-dev rpm`
  - Fedora prerequisites: `sudo dnf install webkit2gtk4.1-devel gtk3-devel libappindicator-gtk3-devel librsvg2-devel openssl-devel rpm-build`
- **Windows** (`src-tauri/target/release/bundle/`): NSIS setup installer (`.exe`) and `.msi` (installs WebView2 automatically if missing)
  - Prerequisites: Node.js ≥ 18, Rust (MSVC toolchain), and Visual Studio Build Tools with C++ workload
- **macOS** (`src-tauri/target/release/bundle/`): `.app` bundle and `.dmg` disk image (universal sidecars are built per-architecture: run the script on an Intel or Apple Silicon Mac for that platform's build)
  - Prerequisites: Node.js ≥ 18, Rust toolchain, and Xcode Command Line Tools (`xcode-select --install`)

### Automated releases (GitHub Actions)

`.github/workflows/desktop-release.yml` builds native installers on **four runners** — Ubuntu 22.04, Windows, and macOS (both Apple Silicon `macos-14` and Intel `macos-13`) — in CI on manual dispatch (`workflow_dispatch`) or whenever you push a version tag (`git tag v1.0.0 && git push --tags`), attaching `.deb`, `.rpm`, `.AppImage`, `.exe`, `.msi`, `.dmg`, and `.app.tar.gz` files to the GitHub Release. It uses least-privilege `contents: read` permissions by default (scoping `contents: write` strictly to the `release` job), validates `vX.Y.Z` tag format, installs `libayatana-appindicator3-dev`, `libfuse2`, and `xdg-utils` on Ubuntu 22.04, sets `APPIMAGE_EXTRACT_AND_RUN=1` for headless AppImage bundling, and pins the Tauri CLI (`npm install --no-save @tauri-apps/cli@2.13.1`) for hermetic builds.

> **Note:** macOS builds are unsigned in CI. When you open the `.app` for the first time, right-click it and choose **Open** (or run `xattr -d com.apple.quarantine /Applications/CloudStudio IDE.app`) to bypass Gatekeeper, then confirm. The `.dmg` installs the same bundle.

> **Note:** On desktop, configure AI providers in **Settings → AI Providers** (or via environment variables). The sandboxed Z.AI Node helper is only used when running from the repo checkout with Node installed.

Protocol self-test against a running server: `node scripts/protocol-smoke.mjs` — two real Yjs clients converge, chat, voice signalling, the sandbox runner, auth and the agent engine are all exercised end-to-end. It also checks the guest path: unauthenticated sockets and cookie-less POSTs to run/terminal must hold full write access (sign-in is identity, not a gate). The script registers its own throw-away account for the signed-in paths, then passes the cookie on the API calls and the WebSocket upgrade exactly like a signed-in browser. The runner stress test `node scripts/stress-languages.mjs` signs in the same way. The RAG suite `node scripts/ai-rag.mjs` seeds rooms through the live CRDT path as a guest and verifies retrieval quality on both backends, printing a digest the orchestrator diffs for Node-vs-Rust parity.

### AI

Out of the box the room uses Z.AI through the bundled SDK. To use other providers, open **Settings → AI Providers**, enable one, paste its key and pick a model — or set the matching environment variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `ZAI_API_KEY`).

### Environment

- Node.js ≥ 18 (build + dev mode; the production server itself is Rust)
- Rust toolchain ≥ 1.75 (only to build the backend: `npm run build:rust`)
- Python 3 (optional, for `.py` runs and checks)
- `CS_BIND`: bind address for the server (defaults to `127.0.0.1`; set `CS_BIND=0.0.0.0` to expose on your LAN or for multi-device access)
- `BRIDGE_TOKEN` / `CS_ALLOW_OPEN_BRIDGE`: `local-bridge.mjs` requires `BRIDGE_TOKEN` unless `CS_ALLOW_OPEN_BRIDGE=1` is explicitly set
- No database — everything persists under `data/rooms/`

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl/Cmd + Shift + P` | Command palette |
| `Ctrl/Cmd + P` | Quick open file (`name:42` jumps to a line) |
| `Ctrl/Cmd + Shift + O` | Go to symbol |
| `Ctrl/Cmd + G` | Go to line |
| `Ctrl/Cmd + B / J` | Toggle sidebar / panel |
| `Ctrl/Cmd + Shift + E / F / G / D / X` | Explorer / Search / SCM / Run / Extensions |
| `Ctrl/Cmd + \` | Split editor |
| `Ctrl/Cmd + S` | Save checkpoint |
| `F5` / `F8` | Run active file / check all problems |
| `Ctrl/Cmd + \``` | Toggle terminal |
| `Alt + Z` | Toggle word wrap |
| `Ctrl/Cmd + K, Z` | Zen mode (`Esc` to exit) |
| `Ctrl/Cmd + Tab` | Cycle editor tabs |

## License

MIT
