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
      if (room.filePaths().includes(arg)) return { output: `touch: ${arg}: file exists` };
      try {
        room.createFile(arg);
        return { output: `created ${arg}` };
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
    case 'git': {
      const sub = rest[0] || '';
      if (sub === 'status') {
        const cps = room.checkpoints();
        const base = cps.length ? cps[cps.length - 1].files : {};
        const now = room.filesSnapshot();
        const lines = ['On branch main', 'Your branch is up to date with the CRDT workspace.', ''];
        const paths = [...new Set([...Object.keys(base), ...Object.keys(now)])].sort();
        let changed = 0;
        for (const p of paths) {
          const before = base[p] ?? null;
          const after = now[p] ?? null;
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
  return runCode({ language, path: p, files: room.filesSnapshot() }).then((r) => ({
    output: (r.output || '(no output)') + `\n[exit ${r.exitCode}${r.timedOut ? ', timed out' : ''} in ${r.durationMs}ms]`,
  }));
}

function tokenize(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
