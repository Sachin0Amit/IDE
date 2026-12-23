# CloudStudio IDE

**A real-time collaborative IDE that runs entirely in your browser** — the workbench of VS Code, the local-history safety of IntelliJ, and the agentic AI panel of Antigravity, built on conflict-free replicated editing.

Open the same room URL in two tabs (or on your phone) and every keystroke, cursor and selection syncs live through a Yjs CRDT. An AI agent joins as a visible peer, edits files with its own cursor, runs the code in a sandbox, and files its changes for your review.

![CloudStudio IDE](https://img.shields.io/badge/stack-Next.js%2016%20%2B%20Node%20%2B%20Yjs-007acc)

## The workbench

| Area | Features |
| --- | --- |
| **Title bar** | Full menu system (File, Edit, Selection, View, Go, Run, Terminal, Help), room quick-switcher, connection status, layout toggles |
| **Activity bar** | Explorer, Search, Source Control, Run & Debug, Extensions, Timeline, Agent Manager, account, settings |
| **Explorer** | Folder tree with collapsible directories, **Open Editors** section, live **Outline** (symbols) of the active file, new file/folder, rename (F2), download, delete, context menus |
| **Editor** | CodeMirror 6 with syntax highlighting for JS/TS/JSX/Python/HTML/CSS/JSON/Markdown, **canvas minimap** with click-drag scrolling, code folding, autocomplete, bracket matching, auto-close, active-line highlight, find & replace (Ctrl+F), word wrap, configurable font size / tab size / line numbers |
| **Tabs** | Multiple tabs, dirty indicators, **drag-to-reorder**, middle-click close, close-others/all, per-group tab strips |
| **Editor groups** | **Split editor** (Ctrl+\\) side-by-side, "Open to the side", independent tab sets per group |
| **Breadcrumbs** | Room › path segments › enclosing symbol chain (functions/classes), click to jump |
| **Command palette** | Ctrl+Shift+P commands (50+), Ctrl+P quick open with fuzzy search and `file:42` line jump, Ctrl+Shift+O go-to-symbol, Ctrl+G go-to-line, `=` color theme picker |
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
| **Status bar** | Room, branch, change count, errors/warnings, cursor position, selection size, indentation (click to cycle), encoding, EOL, language, peers' avatars, notifications |
| **Themes** | Dark+ (default), Light+, Monokai, Solarized Dark, GitHub Dark — full workbench + syntax + minimap, switchable from the palette, Settings or Extensions |
| **Extras** | Zen mode (Ctrl+K Z), resizable sidebar & panel, notification center, Welcome page, mobile-responsive layout, persistent settings (localStorage) |

## Collaboration model

- **Yjs CRDT** documents per file — offline-tolerant, order-free merging; no "locking", everyone edits everywhere
- **Custom WebSocket hub** with a proper two-step state-vector handshake (no echo, no duplication)
- **Awareness protocol** for multi-cursor presence: colored carets with name labels, selections, and per-peer active file
- **Room-scoped persistence**: files, chat, checkpoints and a JSONL event log on the server
- The **AI agent** connects like any other peer (its cursor is visible), plans with an LLM, and applies changes through the same CRDT — so its typing streams live to everyone

## Architecture

```
cloudstudio/
├── server.mjs            # custom Node server: HTTP + WebSocket + Next.js handler
├── server/
│   ├── rooms.mjs         # Yjs rooms, seed files, checkpoints, JSONL event log
│   ├── ws.mjs            # WebSocket hub: Y updates, awareness, chat, presence
│   ├── runner.mjs        # sandboxed execution + syntax checking
│   ├── agent.mjs         # AI agent turn loop (LLM + tools: write/edit/run)
│   ├── terminal.mjs      # virtual terminal commands (incl. git status/log)
│   └── api.mjs           # REST endpoints (run, check, checkpoint, replay…)
├── app/                  # Next.js App Router (page, layout, globals.css)
├── components/           # the workbench: TitleBar, ActivityBar, ExplorerView,
│                         # ScmView, RunView, ExtensionsView, TabBar, Editor,
│                         # Minimap, CommandPalette, StatusBar, ChatPanel, …
└── lib/                  # useRoom (CRDT client + presence), themes
```

## Run it

```bash
npm install
npm run build     # production Next.js build
npm start         # http://localhost:3000  (NODE_ENV=production node server.mjs)
```

For development: `npm run dev` (same custom server, dev-mode Next).

The AI agent expects a `z-ai-web-dev-sdk` compatible environment; without it every other feature works, and agent turns report an error instead of crashing.

### Environment

- Node.js ≥ 18
- Python 3 (optional, for `.py` runs and checks)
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
