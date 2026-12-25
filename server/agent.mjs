// The AI peer: an LLM agent that participates in the room like a human peer.
// It edits the shared CRDT documents (so every client sees the edits live),
// moves a visible "AI Agent" cursor, runs code in the sandbox, and reports
// back in the shared chat.
import { runCode, languageFor } from './runner.mjs';
import { isValidPath } from './rooms.mjs';
import { composeContext } from './rag.mjs';

let zaiPromise = null;
function getZai() {
  if (!zaiPromise) {
    zaiPromise = import('z-ai-web-dev-sdk')
      .then((m) => m.default.create())
      .catch((e) => { zaiPromise = null; throw e; });
  }
  return zaiPromise;
}

const MAX_ITERATIONS = 3;
const MAX_ACTIONS = 8;
const MAX_FILE_CHARS = 3500;

export async function agentTurn(room, message, { mode = 'agent' } = {}) {
  const files = room.filePaths();
  const active = files.includes(room.lastActiveFile) ? room.lastActiveFile : (files[0] || null);
  if (active) room.setAiCursor(active, 0);
  room.appendLog({ type: 'ai-action', actor: 'ai', tool: 'turn-start', path: active || '' });
  broadcastAction(room, 'turn-start', active || '');

  const history = room.log
    .filter((m) => m.type === 'chat')
    .slice(-12)
    .map((m) => `${m.role === 'ai' ? 'AI' : m.author}: ${m.text}`)
    .join('\n');

  // RAG context (mirrored in the Rust backend): the active file in full
  // + the workspace file index + the BM25-ranked chunks most relevant to
  // this request — instead of blindly truncating every file in path order.
  const rag = composeContext(room.filesSnapshot(), `${message} ${active || ''}`, { activeFile: active });
  if (!rag.small) {
    const s = rag.stats;
    status(room, `retrieved ${s.retrieved}/${s.indexed} chunks from ${s.files} files (${s.ms}ms, coverage ${(s.coverage * 100).toFixed(0)}%, confidence ${(s.confidence * 100).toFixed(0)}%)`);
  }
  const userPrompt = buildUserPrompt(message, history, rag);
  const system = mode === 'ask' ? ASK_PROMPT : SYSTEM_PROMPT;
  const conversation = [{ role: 'system', content: system }, { role: 'user', content: userPrompt }];

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    const raw = await chat(conversation);
    const parsed = parseJson(raw);
    if (!parsed) {
      const text = raw?.trim() || '(no response)';
      say(room, text.length > 500 ? text.slice(0, 500) + '…' : text);
      break;
    }
    if (parsed.say) say(room, String(parsed.say));
    if (mode === 'ask') break; // hard-enforce read-only Ask mode
    const actions = Array.isArray(parsed.actions) ? parsed.actions.slice(0, MAX_ACTIONS) : [];
    if (actions.length === 0) break;

    const results = [];
    for (const action of actions) {
      const r = await runAction(room, action).catch((e) => ({ tool: action?.tool, path: action?.path, error: e.message }));
      results.push(r);
    }
    const needsFollowUp = results.some((r) => r.error || r.followUp);
    if (!needsFollowUp || iter === MAX_ITERATIONS - 1) break;
    conversation.push({ role: 'assistant', content: raw });
    conversation.push({ role: 'user', content: `Tool results:\n${JSON.stringify(results, null, 2)}\n\nContinue if needed (same JSON format). If you just wrote runnable code, run it now with run_file. If everything is done, reply with {"say": "...", "actions": []}.` });
  }
  room.appendLog({ type: 'ai-action', actor: 'ai', tool: 'turn-end', path: active || '' });
  broadcastAction(room, 'turn-end', active || '');
  room.broadcastJson({ t: 'agent-done' });
}

function say(room, text) {
  const e = room.appendLog({ type: 'chat', role: 'ai', author: 'AI Agent', text });
  room.broadcastJson({ t: 'chat', msg: { id: e.id, ts: e.ts, type: 'chat', role: 'ai', author: 'AI Agent', text } });
}

function status(room, text) {
  room.broadcastJson({ t: 'agent-status', text });
}

// Tell every viewer what the agent just did, so the live feed can show its
// work alongside human edits (same shape as a CRDT-attributed change).
function broadcastAction(room, tool, p, extra = {}) {
  room.broadcastJson({
    t: 'agent-action',
    action: { id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now(), tool, path: p, ...extra },
  });
}

const SYSTEM_PROMPT = `You are an AI coding agent embedded as a live peer in a real-time collaborative code editor (CloudStudio). Humans see your cursor moving and your edits appearing character by character as you work.

You share a small workspace. You can read every file (the file index and the most relevant excerpts are provided below — use read_file for anything else), rewrite files, apply exact string edits, and run code in a sandboxed runner (10s timeout, no network).

Reply with ONLY a JSON object — no markdown, no code fences, no commentary outside the JSON:
{"say": "<one short sentence telling the human what you are doing>", "actions": [{"tool": "write_file", "path": "app.js", "content": "<full new content>"}]}

Tools:
- write_file {path, content} — create or fully replace a file with the given content.
- edit_file {path, find, replace} — replace one exact string occurrence (prefer this for small changes).
- run_file {path} — execute a file (javascript, python, c, c++, perl, or rust) in the sandbox and get its output.
- read_file {path} — contents are already in your context, so you rarely need this.

Rules:
- Keep code short and runnable. After writing code that can execute, add a run_file action for it.
- Use \\n for newlines inside JSON strings. Never truncate file content.
- If the user asks a question or wants an explanation, use {"say": "<answer>", "actions": []}.
- If a tool result shows an error, fix the code and try again.`;

const ASK_PROMPT = `You are an AI assistant in "Ask" mode inside a collaborative code editor (CloudStudio). You can see the workspace file index and the most relevant excerpts below, but you MUST NOT modify or run anything.

Answer the user's question about the codebase clearly and concretely, referencing file names and line-level details when useful.

Reply with ONLY a JSON object — no markdown, no code fences:
{"say": "<your full answer>", "actions": []}`;

function buildUserPrompt(message, history, rag) {
  return [
    rag.context,
    history ? `Recent chat:\n${history}` : '',
    `The human says: ${message}`,
  ].filter(Boolean).join('\n\n');
}

async function chat(messages) {
  const zai = await getZai();
  let timer;
  try {
    const completion = await Promise.race([
      zai.chat.completions.create({ messages, thinking: { type: 'disabled' } }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('LLM timeout')), 120_000);
        timer.unref?.();
      }),
    ]);
    return completion.choices?.[0]?.message?.content ?? '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let searchFrom = 0;
  while (searchFrom < raw.length) {
    const start = raw.indexOf('{', searchFrom);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matched = false;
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
          matched = true;
          try {
            const parsed = JSON.parse(raw.slice(start, i + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
          } catch { /* retry next '{' */ }
          break;
        }
      }
    }
    searchFrom = start + 1;
    if (!matched && searchFrom >= raw.length) return null;
  }
  return null;
}

// ---------- tools ----------

async function runAction(room, action) {
  const tool = action?.tool;
  const p = String(action?.path || '').trim().replace(/^\/+/, '');
  if (!isValidPath(p)) return { tool, path: p, error: 'invalid path' };

  if (tool === 'write_file' || tool === 'create_file') {
    const content = String(action.content ?? '');
    if (content.length > 20000) return { tool, path: p, error: 'content too large (max 20k chars)' };
    status(room, `writing ${p}`);
    await typeWrite(room, p, content);
    room.appendLog({ type: 'ai-action', actor: 'ai', tool: 'write_file', path: p });
    broadcastAction(room, 'write_file', p, { bytes: content.length });
    // follow up so the agent can chain run_file after writing
    return { tool, path: p, ok: true, bytes: content.length, followUp: true };
  }

  if (tool === 'edit_file') {
    if (!room.filePaths().includes(p)) return { tool, path: p, error: 'file not found' };
    const find = String(action.find ?? '');
    const replace = String(action.replace ?? '');
    if (!find) return { tool, path: p, error: 'empty find string' };
    const ytext = room.doc.getText(`file:${p}`);
    const current = ytext.toString();
    const idx = current.indexOf(find);
    if (idx === -1) return { tool, path: p, error: `find string not found in ${p}` };
    status(room, `editing ${p}`);
    room.doc.transact(() => {
      ytext.delete(idx, find.length);
      ytext.insert(idx, replace);
    }, 'ai');
    room.setAiCursor(p, idx + replace.length);
    room.appendLog({ type: 'ai-action', actor: 'ai', tool: 'edit_file', path: p });
    broadcastAction(room, 'edit_file', p, {
      line: current.slice(0, idx).split('\n').length,
      bytes: replace.length,
    });
    return { tool, path: p, ok: true, replaced: find.length };
  }

  if (tool === 'run_file') {
    const language = languageFor(p);
    if (!language || language === 'html') {
      return { tool, path: p, error: 'only javascript/python/c/c++/perl/rust files can run' };
    }
    if (!room.filePaths().includes(p)) return { tool, path: p, error: 'file not found' };
    status(room, `running ${p}`);
    const r = await runCode({ language, path: p, files: room.filesSnapshot() });
    broadcastExec(room, p, r);
    room.appendLog({ type: 'ai-action', actor: 'ai', tool: 'run_file', path: p });
    broadcastAction(room, 'run_file', p, { bytes: (r.output || '').length });
    return {
      tool, path: p, ok: r.ok, exitCode: r.exitCode, timedOut: !!r.timedOut,
      output: (r.output || '(no output)').slice(0, 1500),
      followUp: true, // let the agent see the output and react to it
    };
  }

  if (tool === 'read_file') {
    if (!room.filePaths().includes(p)) return { tool, path: p, error: 'file not found' };
    return { tool, path: p, ok: true, content: room.fileText(p).slice(0, MAX_FILE_CHARS), followUp: true };
  }

  return { tool, path: p, error: `unknown tool: ${tool}` };
}

// Replace a file's content progressively so humans can watch the AI type.
async function typeWrite(room, p, content) {
  if (!room.filePaths().includes(p)) room.createFile(p);
  const ytext = room.doc.getText(`file:${p}`);
  const existing = ytext.toString();
  if (existing === content) { room.setAiCursor(p, content.length); return; }
  room.doc.transact(() => { if (ytext.length > 0) ytext.delete(0, ytext.length); }, 'ai');
  const chunks = chunk(content, 48);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    room.doc.transact(() => { ytext.insert(pos, chunks[i]); }, 'ai');
    pos += chunks[i].length;
    if (i % 4 === 0) room.setAiCursor(p, pos);
    if (i < chunks.length - 1) await sleep(35);
  }
  room.setAiCursor(p, pos);
}

function chunk(s, size) {
  const chars = Array.from(s);
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out.length ? out : [''];
}

function broadcastExec(room, p, r) {
  const timedOut = !!r.timedOut;
  const e = room.appendLog({
    type: 'exec', actor: 'ai', path: p, ok: r.ok, timedOut,
    output: (r.output || '').slice(0, 8000), durationMs: r.durationMs,
  });
  room.broadcastJson({
    t: 'exec',
    msg: { id: e.id, ts: e.ts, type: 'exec', actor: 'ai', path: p, ok: r.ok, timedOut, output: e.output, durationMs: r.durationMs },
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
