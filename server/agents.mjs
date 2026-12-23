// ============================================================
// Multi-agent engine.
//
// Every agent is an independent peer in the room: it owns a Y.Doc (so its
// edits carry its own client id and render with its own cursor colour),
// moves a visible cursor, uses real tools against the workspace, and can
// be routed to any configured model provider. Several can run at once.
// ============================================================

import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness.js';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chatWithFallback } from './ai-hub.mjs';
import { runCode, languageFor } from './runner.mjs';

const execAsync = promisify(exec);

export const AGENT_COLORS = ['#d99a4e', '#7c9cff', '#4fb286', '#c678dd', '#e06c75', '#56b6c2'];
const AGENT_NAMES = ['Orion', 'Vega', 'Lyra', 'Atlas', 'Nova', 'Juno', 'Remy', 'Iris'];

const MAX_ITERATIONS = 4;
const MAX_ACTIONS = 8;
const MAX_FILE_CHARS = 3500;
const MAX_TOTAL_CHARS = 14000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AgentPeer {
  constructor(room, { id, name, color, provider, model, task, mode = 'agent', speed = 'balanced' }) {
    this.room = room;
    this.id = id;
    this.name = name;
    this.color = color || AGENT_COLORS[0];
    this.provider = provider;
    this.model = model;
    this.task = task;
    this.mode = mode;
    this.speed = speed;
    this.state = 'queued';
    this.error = null;
    this.alive = true;

    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalStateField('user', { name, color: this.color, ai: true, agentId: id });
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(room.doc), 'seed');

    this.doc.on('update', (update, origin) => {
      if (origin === 'seed' || origin === 'sync') return;
      this.room.applyExternalUpdate(update, { name, color: this.color, bot: true });
    });
    this.awareness.on('update', () => {
      this.room.broadcastAwareness(this.awareness, [this.awareness.clientID]);
      this.room.sendPresence();
    });
  }

  syncFromRoom() {
    try {
      const update = Y.encodeStateAsUpdate(this.room.doc, Y.encodeStateVector(this.doc));
      if (update.length) Y.applyUpdate(this.doc, update, 'sync');
    } catch { /* ignore */ }
  }

  setCursor(file, index) {
    const ytext = this.doc.getText(`file:${file}`);
    if (!ytext) return;
    const pos = Y.createRelativePositionFromTypeIndex(ytext, Math.max(0, Math.min(index, ytext.length)));
    const json = Y.relativePositionToJSON(pos);
    this.awareness.setLocalStateField('file', file);
    this.awareness.setLocalStateField('cursor', { anchor: json, head: json });
  }

  action(tool, p, extra = {}) {
    this.room.broadcastJson({
      t: 'agent-action',
      action: {
        id: `${this.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ts: Date.now(), tool, path: p, agentId: this.id, name: this.name, color: this.color, ...extra,
      },
    });
  }

  status(text) {
    this.room.broadcastJson({ t: 'agent-status', text, agentId: this.id, name: this.name });
  }

  // Drive the IDE itself: the client applies these like a user action.
  ide(tool, args = {}) {
    this.room.broadcastJson({
      t: 'ide-action', tool, args,
      agentId: this.id, name: this.name, color: this.color,
    });
  }

  async approve(action) {
    if (this.room.approvalPolicy === 'auto') return true;
    this.status('waiting for approval…');
    const ok = await this.room.requestApproval(this.id, this.name, this.color, action);
    if (!ok) throw new Error('action denied by user');
    return ok;
  }

  async run() {
    this.state = 'working';
    this.status('planning…');
    this.action('turn-start', this.task?.slice(0, 60) || 'task', { label: this.task });

    const history = this.room.chatHistory(10)
      .filter((m) => m.type === 'chat')
      .map((m) => `${m.role === 'ai' ? 'AI' : m.author}: ${m.text}`)
      .join('\n');

    const conversation = [
      { role: 'system', content: this.mode === 'ask' ? ASK_PROMPT : SYSTEM_PROMPT },
      { role: 'user', content: this.buildPrompt(history) },
    ];

    try {
      for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
        if (!this.alive) break;
        const raw = await this.chat(conversation);
        const parsed = parseJson(raw);
        if (!parsed) {
          this.say(raw?.trim() || '(no response)');
          break;
        }
        if (parsed.say) this.say(String(parsed.say));
        const actions = Array.isArray(parsed.actions) ? parsed.actions.slice(0, MAX_ACTIONS) : [];
        if (!actions.length) break;

        const results = [];
        for (const a of actions) {
          if (!this.alive) break;
          this.status(`${a.tool || 'working'} ${a.path || ''}`.trim());
          const r = await this.runAction(a).catch((e) => ({ tool: a?.tool, path: a?.path, error: e.message }));
          results.push(r);
        }
        const needsFollowUp = results.some((r) => r.error || r.followUp);
        if (!needsFollowUp || iter === MAX_ITERATIONS - 1) break;
        conversation.push({
          role: 'user',
          content: `Tool results:\n${JSON.stringify(results, null, 2)}\n\nContinue if needed (same JSON format). If the task is complete, reply with {"say": "...", "actions": []}.`,
        });
      }
      this.state = 'done';
      this.action('turn-end', '', { label: 'done' });
    } catch (e) {
      this.state = 'error';
      this.error = e.message;
      this.say(`I hit a problem: ${e.message}`);
      this.action('turn-error', '', { label: e.message });
    }

    this.status(this.state === 'error' ? 'failed' : 'done');
    this.room.onAgentFinished(this);
  }

  say(text) {
    const e = this.room.appendLog({ type: 'chat', role: 'ai', author: this.name, text });
    this.room.broadcastJson({ t: 'chat', msg: { id: e.id, ts: e.ts, type: 'chat', role: 'ai', author: this.name, text } });
  }

  async chat(messages) {
    const r = await chatWithFallback(this.provider, messages, { model: this.model });
    if (r.provider !== this.provider) {
      this.status(`routed to ${r.provider}`);
      this.provider = r.provider;
    }
    return r.text;
  }

  buildPrompt(history) {
    const files = this.room.filePaths();
    let budget = MAX_TOTAL_CHARS;
    const parts = [];
    for (const p of files) {
      if (budget <= 0) break;
      let content = this.room.fileText(p);
      if (content.length > MAX_FILE_CHARS) content = content.slice(0, MAX_FILE_CHARS) + '\n... (truncated)';
      budget -= content.length;
      parts.push(`--- ${p} ---\n${content}`);
    }
    return [
      `You are "${this.name}", an autonomous coding agent working inside a shared IDE workspace.`,
      `Workspace files:\n${parts.join('\n\n') || '(empty workspace)'}`,
      history ? `Recent room chat:\n${history}` : '',
      `Your task: ${this.task}`,
      'Reply with ONLY a JSON object — no markdown, no code fences.',
    ].filter(Boolean).join('\n\n');
  }

  // ---------- tools ----------
  async runAction(a) {
    const tool = String(a.tool || '');
    const p = String(a.path || '').replace(/^\/+/, '');
    if (p.includes('..')) return { tool, path: p, error: 'invalid path' };

    if (tool === 'write_file' || tool === 'create_file') {
      const content = String(a.content ?? '');
      if (content.length > 20000) return { tool, path: p, error: 'content too large (max 20k)' };
      if (!this.room.filePaths().includes(p)) this.room.createFile(p);
      const ytext = this.doc.getText(`file:${p}`);
      this.syncFromRoom();
      await this.typeWrite(p, content);
      this.action('write_file', p, { bytes: content.length });
      return { tool, path: p, ok: true, bytes: content.length, followUp: true };
    }

    if (tool === 'edit_file') {
      const find = String(a.find ?? '');
      const replace = String(a.replace ?? '');
      if (!find) return { tool, path: p, error: 'empty find string' };
      this.syncFromRoom();
      const ytext = this.doc.getText(`file:${p}`);
      const current = ytext.toString();
      const idx = current.indexOf(find);
      if (idx === -1) return { tool, path: p, error: `find string not found in ${p}` };
      this.doc.transact(() => {
        ytext.delete(idx, find.length);
        ytext.insert(idx, replace);
      });
      this.setCursor(p, idx + replace.length);
      this.action('edit_file', p, { line: current.slice(0, idx).split('\n').length });
      return { tool, path: p, ok: true };
    }

    if (tool === 'delete_file') {
      await this.approve({ kind: 'delete_file', path: p });
      this.syncFromRoom();
      this.room.deleteFile(p);
      this.action('delete_file', p);
      return { tool, path: p, ok: true };
    }

    if (tool === 'read_file') {
      return { tool, path: p, ok: true, content: this.room.fileText(p).slice(0, MAX_FILE_CHARS) };
    }

    if (tool === 'list_files') {
      return { tool, path: p, ok: true, files: this.room.filePaths() };
    }

    if (tool === 'run_file') {
      const language = languageFor(p);
      if (!language || language === 'html') return { tool, path: p, error: 'only javascript/python files can run' };
      this.status(`running ${p}`);
      const r = await runCode({ language, path: p, files: this.room.filesSnapshot() });
      this.broadcastExec(p, r);
      this.action('run_file', p, { bytes: (r.output || '').length });
      return { tool, path: p, ok: r.ok, output: (r.output || '(no output)').slice(0, 1500), followUp: true };
    }

    if (tool === 'run_command') {
      const cmd = String(a.cmd || a.command || '');
      if (!cmd) return { tool, error: 'empty command' };
      await this.approve({ kind: 'run_command', cmd });
      this.status(`$ ${cmd.slice(0, 40)}`);
      const r = await this.runShell(cmd);
      this.action('run_command', '', { label: cmd.slice(0, 60), bytes: (r.output || '').length });
      return { tool, ok: r.ok, output: (r.output || '').slice(0, 1500), followUp: true };
    }

    if (tool === 'local_exec') {
      const cmd = String(a.cmd || a.command || '');
      await this.approve({ kind: 'local_exec', cmd });
      if (!this.room.bridge) return { tool, error: 'no local bridge connected — run `npm run bridge` on your machine' };
      const r = await this.room.bridgeCall('exec', { cmd, cwd: a.cwd || '' });
      this.action('local_exec', '', { label: cmd.slice(0, 60) });
      return { tool, ok: r.ok, output: String(r.output || '').slice(0, 1500), followUp: true };
    }

    // ---------- IDE control ----------
    if (tool === 'open_file') {
      if (!this.room.filePaths().includes(p)) return { tool, path: p, error: 'file not found' };
      this.ide('open_file', { path: p, line: Number(a.line) || 1 });
      this.setCursor(p, this.room.fileText(p).split('\n').slice(0, Math.max(0, (Number(a.line) || 1) - 1)).join('\n').length);
      this.action('open_file', p, { line: Number(a.line) || 1 });
      return { tool, path: p, ok: true };
    }

    if (tool === 'set_cursor') {
      const line = Math.max(1, Number(a.line) || 1);
      const text = this.room.fileText(p);
      const idx = text.split('\n').slice(0, line - 1).join('\n').length;
      this.setCursor(p, idx);
      this.ide('focus', { path: p, line });
      return { tool, path: p, ok: true, line };
    }

    if (tool === 'insert_at_cursor') {
      this.syncFromRoom();
      const ytext = this.doc.getText(`file:${p}`);
      const at = Math.max(0, Math.min(Number(a.index) || 0, ytext.length));
      const text = String(a.text ?? '');
      this.doc.transact(() => ytext.insert(at, text));
      this.setCursor(p, at + text.length);
      this.action('edit_file', p, { line: ytext.toString().slice(0, at).split('\n').length });
      return { tool, path: p, ok: true, bytes: text.length, followUp: true };
    }

    if (tool === 'terminal') {
      const cmd = String(a.cmd || a.command || '');
      if (!cmd) return { tool, error: 'empty command' };
      await this.approve({ kind: 'terminal', cmd });
      this.status(`$ ${cmd.slice(0, 40)}`);
      const r = await this.runShell(cmd);
      this.ide('terminal', { cmd, output: (r.output || '').slice(0, 4000) });
      this.action('run_command', '', { label: cmd.slice(0, 60) });
      return { tool, ok: r.ok, output: (r.output || '').slice(0, 1500), followUp: true };
    }

    if (tool === 'open_panel') {
      const tab = String(a.tab || 'live');
      this.ide('open_panel', { tab });
      return { tool, ok: true };
    }

    if (tool === 'annotate') {
      const line = Math.max(1, Number(a.line) || 1);
      const text = String(a.text || '').slice(0, 240);
      this.room.annotate(this.id, this.name, this.color, p, line, text);
      this.action('annotate', p, { line });
      return { tool, path: p, ok: true };
    }

    if (tool === 'notify') {
      this.room.broadcastJson({ t: 'notify', text: String(a.text || '').slice(0, 300), agentId: this.id, name: this.name, color: this.color });
      return { tool, ok: true };
    }

    if (tool === 'checkpoint') {
      this.room.saveCheckpoint(String(a.label || `agent ${this.name}`).slice(0, 60));
      this.action('checkpoint', '', { label: String(a.label || 'checkpoint').slice(0, 60) });
      return { tool, ok: true };
    }

    if (tool === 'search_replace') {
      const query = String(a.query || '');
      const replace = String(a.replace ?? '');
      if (!query) return { tool, error: 'empty query' };
      const files = a.path ? [String(a.path)] : this.room.filePaths();
      let changed = 0;
      for (const f of files) {
        const cur = this.room.fileText(f);
        if (!cur.includes(query)) continue;
        this.syncFromRoom();
        const ytext = this.doc.getText(`file:${f}`);
        const next = cur.split(query).join(replace);
        this.doc.transact(() => {
          if (ytext.length) ytext.delete(0, ytext.length);
          ytext.insert(0, next);
        });
        changed += 1;
      }
      this.action('search_replace', '', { label: `${query} → ${replace}`, bytes: changed });
      return { tool, ok: true, filesChanged: changed, followUp: true };
    }

    return { tool, path: p, error: `unknown tool: ${tool}` };
  }

  // Type the file in so humans can watch the agent work (speed-aware).
  async typeWrite(p, content) {
    const ytext = this.doc.getText(`file:${p}`);
    const existing = ytext.toString();
    if (existing === content) { this.setCursor(p, content.length); return; }
    this.doc.transact(() => { if (ytext.length) ytext.delete(0, ytext.length); });
    const pace = this.speed === 'deliberate' ? [22, 70] : this.speed === 'fast' ? [160, 4] : [48, 22];
    const size = pace[0];
    const delay = pace[1];
    let pos = 0;
    for (let i = 0; i < content.length; i += size) {
      if (!this.alive) return;
      const chunk = content.slice(i, i + size);
      this.doc.transact(() => ytext.insert(pos, chunk));
      pos += chunk.length;
      this.setCursor(p, pos);
      if (i + size < content.length) await sleep(delay);
    }
    this.setCursor(p, pos);
  }

  async runShell(cmd) {
    const dir = this.room.workspaceDir();
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd: dir,
        timeout: 15_000,
        maxBuffer: 1024 * 512,
        shell: '/bin/sh',
        env: { ...process.env, CI: '1' },
      });
      return { ok: true, output: `${stdout}${stderr}`.trim() };
    } catch (e) {
      return { ok: false, output: `${e.stdout || ''}${e.stderr || ''}${e.message}`.trim() };
    }
  }

  broadcastExec(p, r) {
    const e = this.room.appendLog({
      type: 'exec', actor: 'ai', path: p, ok: r.ok,
      output: (r.output || '').slice(0, 8000), durationMs: r.durationMs,
    });
    this.room.broadcastJson({
      t: 'exec',
      msg: { id: e.id, ts: e.ts, type: 'exec', actor: 'ai', path: p, ok: r.ok, output: e.output, durationMs: r.durationMs },
    });
  }

  destroy() {
    this.alive = false;
    try {
      this.awareness.setLocalStateField('user', null);
      this.awareness.setLocalStateField('cursor', null);
      this.room.broadcastAwareness(this.awareness, [this.awareness.clientID]);
      this.awareness.destroy();
      this.doc.destroy();
    } catch { /* ignore */ }
  }
}

// ---------- room helpers ----------

export function spawnAgent(room, { task, provider, model, name, color, mode = 'agent' }) {
  const id = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const agentName = name || `${AGENT_NAMES[room.agents.size % AGENT_NAMES.length]}`;
  const agentColor = color || AGENT_COLORS[room.agents.size % AGENT_COLORS.length];
  const agent = new AgentPeer(room, { id, name: agentName, color: agentColor, provider, model, task, mode });
  room.agents.set(id, agent);
  room.sendPresence();
  setImmediate(() => agent.run());
  return agent;
}

export function agentRoster(room) {
  return [...room.agents.values()].map((a) => ({
    id: a.id, name: a.name, color: a.color, state: a.state, task: a.task, error: a.error,
  }));
}

export function stopAgent(room, id) {
  const agent = room.agents.get(id);
  if (!agent) return false;
  agent.destroy();
  room.agents.delete(id);
  room.sendPresence();
  return true;
}

export function stopAllAgents(room) {
  for (const a of room.agents.values()) a.destroy();
  room.agents.clear();
  room.sendPresence();
}

// ---------- prompt + parsing ----------

const SYSTEM_PROMPT = `You are an autonomous coding agent working inside a real-time collaborative IDE. Humans can see your cursor and watch your edits appear live, so work in small, deliberate steps.

You share a small workspace. You can read every file (provided below), rewrite files, apply exact string edits, list files, delete files, run JavaScript/Python in a sandbox, and run shell commands.

Reply with ONLY a JSON object — no markdown, no code fences, no commentary outside the JSON:
{"say": "<one short sentence telling the human what you are doing>", "actions": [{"tool": "write_file", "path": "app.js", "content": "<full new content>"}]}

Tools:
- write_file {path, content} — create or fully replace a file.
- edit_file {path, find, replace} — replace one exact string occurrence (prefer this for small changes).
- read_file {path} — contents are already in your context, so you rarely need this.
- list_files {} — list workspace files.
- delete_file {path} — remove a file.
- run_file {path} — execute a JavaScript or Python file in the sandbox.
- run_command {cmd} — run a shell command inside the workspace sandbox (15s timeout).
- local_exec {cmd, cwd} — run a command on the human's own machine through the local bridge (only if connected).
- open_file {path, line} — open a file in the human's editor.
- set_cursor {path, line} — move your visible cursor to a line (the human can follow it).
- insert_at_cursor {path, index, text} — insert text at a character offset.
- terminal {cmd} — run a command and show it in the shared terminal panel.
- open_panel {tab} — open a bottom panel: live, terminal, output, problems, diff, replay.
- annotate {path, line, text} — pin a callout note on a line in the human's editor.
- notify {text} — show the human a notification.
- checkpoint {label} — save a checkpoint of the whole workspace.
- search_replace {query, replace, path?} — replace text across one or all files.

Rules:
- You control the IDE itself: use open_file / set_cursor to show the human where you are working, annotate to explain a line, and open_panel to surface results.
- Keep code short and runnable. After writing code that can execute, add a run_file action.
- Use \\n for newlines inside JSON strings. Never truncate file content.
- If the user asks a question, use {"say": "<answer>", "actions": []}.
- If a tool result shows an error, fix it and try again.`;

const ASK_PROMPT = `You are an AI assistant in "Ask" mode inside a collaborative code editor. You can see the whole workspace below, but you MUST NOT modify or run anything.

Answer clearly and concretely, referencing file names and line-level details when useful.

Reply with ONLY a JSON object — no markdown, no code fences:
{"say": "<your full answer>", "actions": []}`;

export function parseJson(raw) {
  if (!raw) return null;
  const start = raw.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(raw.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

export function workspaceDir(room) {
  const dir = path.join(process.cwd(), 'data', 'workspaces', room.name);
  fs.mkdirSync(dir, { recursive: true });
  for (const p of room.filePaths()) {
    const full = path.join(dir, p);
    if (!full.startsWith(dir)) continue;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, room.fileText(p));
  }
  return dir;
}

export { sleep };
