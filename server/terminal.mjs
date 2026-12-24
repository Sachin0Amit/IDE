// Virtual terminal over the shared workspace. Commands run against the room's
// CRDT files; code execution goes through the same sandboxed runner.
import { runCode, languageFor } from './runner.mjs';

export async function runTerminalCommand(room, rawCmd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd) return { output: '' };
  const [head, ...rest] = tokenize(cmd);
  const arg = rest.join(' ');

  switch (head) {
    case 'help':
      return { output: [
        'commands:',
        '  ls              list workspace files',
        '  cat <file>      print a file',
        '  run <file>      execute a file in the sandbox',
        '  python <file>   run a python file',
        '  node <file>     run a javascript file',
        '  touch <file>    create an empty file',
        '  rm <file>       delete a file',
        '  mv <src> <dst>  rename or move a file',
        '  cp <src> <dst>  copy a file',
        '  head [-n N] <f> print first lines of a file',
        '  tail [-n N] <f> print last lines of a file',
        '  wc <file>       count lines, words and bytes',
        '  grep <q> [file] search workspace files',
        '  git status      working changes vs last checkpoint',
        '  git log         checkpoint history',
        '  echo <text>     echo text',
        '  pwd | date | whoami',
        '  clear           clear the terminal',
      ].join('\n') };
    case 'ls':
      return { output: room.filePaths().join('\n') || '(empty workspace)' };
    case 'cat': {
      if (!arg) return { output: 'usage: cat <file>' };
      if (!room.filePaths().includes(arg)) return { output: `cat: ${arg}: no such file` };
      return { output: room.fileText(arg).slice(0, 8000) };
    }
    case 'touch': {
      if (!arg) return { output: 'usage: touch <file>' };
      const clean = arg.replace(/^\/+/, '');
      if (room.filePaths().includes(clean)) return { output: `touch: ${clean}: file exists` };
      try {
        const created = room.createFile(clean);
        return { output: `created ${created}` };
      } catch (e) {
        return { output: `touch: ${e.message}` };
      }
    }
    case 'rm': {
      if (!arg) return { output: 'usage: rm <file>' };
      if (!room.filePaths().includes(arg)) return { output: `rm: ${arg}: no such file` };
      room.deleteFile(arg);
      return { output: `removed ${arg}` };
    }
    case 'mv': {
      if (rest.length < 2) return { output: 'usage: mv <src> <dst>' };
      try {
        const to = room.renameFile(rest[0], rest[1]);
        return { output: `moved ${rest[0]} -> ${to}` };
      } catch (e) {
        return { output: `mv: ${e.message}` };
      }
    }
    case 'cp': {
      if (rest.length < 2) return { output: 'usage: cp <src> <dst>' };
      const src = rest[0];
      const dstRaw = String(rest[1] || '').trim().replace(/^\/+/, '');
      if (!room.filePaths().includes(src)) return { output: `cp: ${src}: no such file` };
      if (room.filePaths().includes(dstRaw)) return { output: `cp: ${dstRaw}: destination already exists` };
      try {
        const dst = room.createFile(dstRaw);
        const content = room.fileText(src);
        room.doc.transact(() => {
          const t = room.doc.getText(`file:${dst}`);
          if (t.length > 0) t.delete(0, t.length);
          if (content) t.insert(0, content);
        });
        return { output: `copied ${src} -> ${dst}` };
      } catch (e) {
        return { output: `cp: ${e.message}` };
      }
    }
    case 'head':
    case 'tail': {
      let n = 10;
      let target = null;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '-n') {
          if (i + 1 >= rest.length) return { output: `${head}: option requires an argument -- n` };
          const rawN = rest[i + 1];
          if (!/^\d+$/.test(rawN)) return { output: `${head}: invalid number of lines: '${rawN}'` };
          const parsed = Number.parseInt(rawN, 10);
          n = Math.min(parsed, 500);
          i += 1;
        } else {
          target = rest[i];
        }
      }
      if (!target) return { output: `usage: ${head} [-n N] <file>` };
      if (!room.filePaths().includes(target)) return { output: `${head}: ${target}: no such file` };
      const text = room.fileText(target);
      const lines = text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
      const slice = head === 'head' ? lines.slice(0, n) : (n === 0 ? [] : lines.slice(Math.max(0, lines.length - n)));
      return { output: slice.join('\n').slice(0, 8000) };
    }
    case 'wc': {
      if (!arg) return { output: 'usage: wc <file>' };
      if (!room.filePaths().includes(arg)) return { output: `wc: ${arg}: no such file` };
      const text = room.fileText(arg);
      const lines = text ? text.split('\n').length : 0;
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const bytes = Buffer.byteLength(text, 'utf8');
      return { output: `${lines} lines  ${words} words  ${bytes} bytes  ${arg}` };
    }
    case 'grep': {
      if (!rest.length || !rest[0]) return { output: 'usage: grep <text> [file]' };
      const query = rest[0];
      const files = rest.length > 1 ? [rest[1]] : room.filePaths();
      if (rest.length > 1 && !room.filePaths().includes(rest[1])) {
        return { output: `grep: ${rest[1]}: no such file` };
      }
      const hits = [];
      for (const p of files) {
        const lines = room.fileText(p).split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(query)) {
            hits.push(`${p}:${i + 1}: ${lines[i].slice(0, 160)}`);
            if (hits.length >= 100) break;
          }
        }
        if (hits.length >= 100) break;
      }
      return { output: hits.length ? hits.join('\n') : '(no matches)' };
    }
    case 'git': {
      const sub = rest[0] || '';
      if (sub === 'status') {
        const cps = room.checkpoints();
        const base = cps.length ? (cps[cps.length - 1].files || {}) : {};
        const now = room.filesSnapshot();
        const lines = ['On branch main', 'Your branch is up to date with the CRDT workspace.', ''];
        const paths = [...new Set([...Object.keys(base), ...Object.keys(now)])].sort();
        let changed = 0;
        for (const p of paths) {
          const before = Object.hasOwn(base, p) ? base[p] : null;
          const after = Object.hasOwn(now, p) ? now[p] : null;
          if (before === after) continue;
          changed += 1;
          const status = before == null ? 'new file' : after == null ? 'deleted' : 'modified';
          lines.push(`\t${status}:   ${p}`);
        }
        if (!changed) lines.push('nothing to commit, working tree clean');
        else lines.push('', `${changed} file${changed > 1 ? 's' : ''} changed`);
        return { output: lines.join('\n') };
      }
      if (sub === 'log') {
        const cps = room.checkpoints();
        if (!cps.length) return { output: 'fatal: your current branch does not have any commits yet (Ctrl+S creates one)' };
        return {
          output: [...cps].reverse().slice(0, 15).map((c) =>
            `commit #${String(c.id).padEnd(4)}\nAuthor: ${'room peers'}\nDate:   ${new Date(c.ts).toLocaleString()}\n\n    ${c.label}\n`).join('\n'),
        };
      }
      return { output: `git: '${sub || head}' is not a git command. Try 'git status' or 'git log'.` };
    }
    case 'run': {
      if (!arg) return { output: 'usage: run <file>' };
      return execFile(room, arg);
    }
    case 'python':
    case 'node': {
      if (!arg) return { output: `usage: ${head} <file>` };
      return execFile(room, arg, head === 'python' ? 'python' : 'javascript');
    }
    case 'echo':
      return { output: arg };
    case 'pwd':
      return { output: '/workspace' };
    case 'date':
      return { output: new Date().toString() };
    case 'whoami':
      return { output: 'collaborator' };
    case 'clear':
      return { output: '', clear: true };
    default:
      return { output: `${head}: command not found (try "help")` };
  }
}

function execFile(room, p, forcedLang) {
  if (!room.filePaths().includes(p)) return Promise.resolve({ output: `run: ${p}: no such file` });
  const language = forcedLang || languageFor(p);
  if (!language || language === 'html') return Promise.resolve({ output: `run: ${p}: unsupported file type` });
  return runCode({ language, path: p, files: room.filesSnapshot() }).then((r) => {
    const exitLabel = r.timedOut ? 'timed out' : `exit ${r.exitCode ?? 'unknown'}`;
    return {
      output: (r.output || '(no output)') + `\n[${exitLabel} in ${r.durationMs}ms]`,
    };
  });
}

function tokenize(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
