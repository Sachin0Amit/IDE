// Virtual terminal over the shared workspace. Commands operate on the
// room's CRDT files; code execution goes through the sandboxed runner.

use crate::room::Room;
use crate::runner::{is_runnable, language_for, run_code};
use serde_json::json;

pub async fn run_terminal_command(room: &Room, raw_cmd: &str) -> serde_json::Value {
    let cmd = raw_cmd.trim();
    if cmd.is_empty() {
        return json!({ "output": "" });
    }
    let tokens = tokenize(cmd);
    let head = tokens.first().cloned().unwrap_or_default();
    let rest: Vec<String> = tokens.iter().skip(1).cloned().collect();
    let arg = rest.join(" ");

    match head.as_str() {
        "help" => {
            let help_text = [
                "commands:",
                "  ls              list workspace files",
                "  cat <file>      print a file",
                "  run <file>      execute a file in the sandbox",
                "  python <file>   run a python file",
                "  node <file>     run a javascript file",
                "  touch <file>    create an empty file",
                "  rm <file>       delete a file",
                "  mv <src> <dst>  rename or move a file",
                "  cp <src> <dst>  copy a file",
                "  head [-n N] <f> print first lines of a file",
                "  tail [-n N] <f> print last lines of a file",
                "  wc <file>       count lines, words and bytes",
                "  grep <q> [file] search workspace files",
                "  git status      working changes vs last checkpoint",
                "  git log         checkpoint history",
                "  echo <text>     echo text",
                "  pwd | date | whoami",
                "  clear           clear the terminal",
            ].join("\n");
            json!({ "output": help_text })
        }
        "ls" => {
            let files = room.file_paths();
            let out = if files.is_empty() {
                "(empty workspace)".to_string()
            } else {
                files.join("\n")
            };
            json!({ "output": out })
        }
        "cat" => {
            if arg.is_empty() {
                return json!({ "output": "usage: cat <file>" });
            }
            if !room.file_paths().contains(&arg) {
                return json!({ "output": format!("cat: {}: no such file", arg) });
            }
            json!({ "output": crate::util::truncate_chars(&room.file_text(&arg), 8000) })
        }
        "touch" => {
            if arg.is_empty() {
                return json!({ "output": "usage: touch <file>" });
            }
            let clean = arg.trim().trim_start_matches('/');
            if room.file_paths().contains(&clean.to_string()) {
                return json!({ "output": format!("touch: {}: file exists", clean) });
            }
            match room.create_file(clean) {
                Ok(p) => json!({ "output": format!("created {}", p) }),
                Err(e) => json!({ "output": format!("touch: {}", e) }),
            }
        }
        "rm" => {
            if arg.is_empty() {
                return json!({ "output": "usage: rm <file>" });
            }
            if !room.file_paths().contains(&arg) {
                return json!({ "output": format!("rm: {}: no such file", arg) });
            }
            room.delete_file(&arg);
            json!({ "output": format!("removed {}", arg) })
        }
        "mv" => {
            if rest.len() < 2 {
                return json!({ "output": "usage: mv <src> <dst>" });
            }
            match room.rename_file(&rest[0], &rest[1]) {
                Ok(to) => json!({ "output": format!("moved {} -> {}", rest[0], to) }),
                Err(e) => json!({ "output": format!("mv: {}", e) }),
            }
        }
        "cp" => {
            if rest.len() < 2 {
                return json!({ "output": "usage: cp <src> <dst>" });
            }
            let src = &rest[0];
            match room.copy_file(src, &rest[1]) {
                Ok(dst) => json!({ "output": format!("copied {} -> {}", src, dst) }),
                Err(e) => json!({ "output": format!("cp: {}", e) }),
            }
        }
        "head" | "tail" => {
            let mut n: usize = 10;
            let mut target = None;
            let mut i = 0;
            while i < rest.len() {
                if rest[i] == "-n" {
                    if i + 1 >= rest.len() {
                        return json!({ "output": format!("{}: option requires an argument -- 'n'", head) });
                    }
                    match rest[i + 1].parse::<usize>() {
                        Ok(parsed) => n = parsed.min(500),
                        Err(_) => {
                            return json!({ "output": format!("{}: invalid number of lines: '{}'", head, rest[i + 1]) });
                        }
                    }
                    i += 2;
                } else {
                    target = Some(rest[i].as_str());
                    i += 1;
                }
            }
            let path = match target {
                Some(p) => p,
                None => return json!({ "output": format!("usage: {} [-n N] <file>", head) }),
            };
            if !room.file_paths().contains(&path.to_string()) {
                return json!({ "output": format!("{}: {}: no such file", head, path) });
            }
            let text = room.file_text(path);
            let lines: Vec<&str> = text.lines().collect();
            let slice = if head == "head" {
                &lines[..lines.len().min(n)]
            } else {
                &lines[lines.len().saturating_sub(n)..]
            };
            json!({ "output": crate::util::truncate_chars(&slice.join("\n"), 8000) })
        }
        "wc" => {
            if arg.is_empty() {
                return json!({ "output": "usage: wc <file>" });
            }
            if !room.file_paths().contains(&arg) {
                return json!({ "output": format!("wc: {}: no such file", arg) });
            }
            let text = room.file_text(&arg);
            let lines = text.lines().count();
            let words = text.split_whitespace().count();
            let bytes = text.len();
            json!({ "output": format!("{} lines  {} words  {} bytes  {}", lines, words, bytes, arg) })
        }
        "grep" => {
            if rest.is_empty() {
                return json!({ "output": "usage: grep <text> [file]" });
            }
            let query = &rest[0];
            if query.is_empty() {
                return json!({ "output": "grep: empty pattern" });
            }
            let target_files: Vec<String> = if rest.len() > 1 {
                if !room.file_paths().contains(&rest[1]) {
                    return json!({ "output": format!("grep: {}: no such file", rest[1]) });
                }
                vec![rest[1].clone()]
            } else {
                room.file_paths()
            };
            let mut hits = Vec::new();
            for p in target_files {
                let text = room.file_text(&p);
                for (idx, line) in text.split('\n').enumerate() {
                    if line.contains(query.as_str()) {
                        hits.push(format!("{}:{}: {}", p, idx + 1, crate::util::truncate_chars(line, 160)));
                        if hits.len() >= 100 {
                            break;
                        }
                    }
                }
                if hits.len() >= 100 {
                    break;
                }
            }
            json!({ "output": if hits.is_empty() { "(no matches)".into() } else { hits.join("\n") } })
        }
        "git" => {
            let sub = rest.first().cloned().unwrap_or_default();
            match sub.as_str() {
                "status" => {
                    let cps = room.checkpoints();
                    let base = cps
                        .last()
                        .and_then(|c| c.get("files"))
                        .and_then(|f| f.as_object().cloned())
                        .unwrap_or_default();
                    let now = room.files_snapshot();
                    let mut lines = vec![
                        "On branch main".to_string(),
                        "Your branch is up to date with the CRDT workspace.".to_string(),
                        String::new(),
                    ];
                    let mut paths: Vec<&String> = base.keys().collect();
                    for k in now.keys() {
                        if !base.contains_key(k) {
                            paths.push(k);
                        }
                    }
                    paths.sort();
                    paths.dedup();
                    let mut changed = 0;
                    for p in paths {
                        let before: Option<String> = base.get(p).and_then(|v| v.as_str()).map(str::to_string);
                        let after: Option<String> = now.get(p).cloned();
                        if before.is_some() && before == after {
                            continue;
                        }
                        changed += 1;
                        let status = if before.is_none() {
                            "new file"
                        } else if after.is_none() {
                            "deleted"
                        } else {
                            "modified"
                        };
                        lines.push(format!("\t{}:   {}", status, p));
                    }
                    if changed == 0 {
                        lines.push("nothing to commit, working tree clean".to_string());
                    } else {
                        lines.push(String::new());
                        lines.push(format!(
                            "{} file{} changed",
                            changed,
                            if changed > 1 { "s" } else { "" }
                        ));
                    }
                    json!({ "output": lines.join("\n") })
                }
                "log" => {
                    let cps = room.checkpoints();
                    if cps.is_empty() {
                        return json!({ "output": "fatal: your current branch does not have any commits yet (Ctrl+S creates one)" });
                    }
                    let entries: Vec<String> = cps
                        .iter()
                        .rev()
                        .take(15)
                        .map(|c| {
                            format!(
                                "commit #{}\nAuthor: room peers\nDate:   {}\n\n    {}\n",
                                c["id"],
                                crate::util::js_date_string(c["ts"].as_u64().unwrap_or(0)),
                                c["label"].as_str().unwrap_or("checkpoint")
                            )
                        })
                        .collect();
                    json!({ "output": entries.join("\n") })
                }
                other => json!({ "output": format!(
                    "git: '{}' is not a git command. Try 'git status' or 'git log'.",
                    if other.is_empty() { &head } else { other }
                ) }),
            }
        }
        "run" => {
            if arg.is_empty() {
                return json!({ "output": "usage: run <file>" });
            }
            exec_file(room, &arg, None).await
        }
        "python" | "node" => {
            if arg.is_empty() {
                return json!({ "output": format!("usage: {} <file>", head) });
            }
            let forced = if head == "python" { "python" } else { "javascript" };
            exec_file(room, &arg, Some(forced)).await
        }
        "echo" => json!({ "output": arg }),
        "pwd" => json!({ "output": "/workspace" }),
        "date" => json!({ "output": crate::util::js_date_string(crate::util::now_ms()) }),
        "whoami" => json!({ "output": "collaborator" }),
        "clear" => json!({ "output": "", "clear": true }),
        other => json!({ "output": format!("{}: command not found (try \"help\")", other) }),
    }
}

async fn exec_file(room: &Room, path: &str, forced: Option<&str>) -> serde_json::Value {
    if !room.file_paths().contains(&path.to_string()) {
        return json!({ "output": format!("run: {}: no such file", path) });
    }
    let language = match forced {
        Some(l) => {
            if let Some(detected) = language_for(path) {
                if detected != l {
                    return json!({
                        "output": format!("run: {}: expected a {} file (detected {})", path, l, detected)
                    });
                }
            }
            l.to_string()
        }
        None => match language_for(path) {
            Some(l) if l != "html" => l.to_string(),
            _ => return json!({ "output": format!("run: {}: unsupported file type", path) }),
        },
    };
    if !is_runnable(path) && forced.is_none() {
        return json!({ "output": format!("run: {}: unsupported file type", path) });
    }
    let snapshot = room.files_snapshot();
    let r = run_code(&language, path, &snapshot).await;
    let exit = r["exitCode"].clone();
    let timed = r["timedOut"].as_bool().unwrap_or(false);
    let duration = r["durationMs"].clone();
    json!({
        "output": format!(
            "{}\n[exit {}{} in {}ms]",
            r["output"].as_str().unwrap_or("(no output)"),
            exit,
            if timed { ", timed out" } else { "" },
            duration
        )
    })
}

/// Quote-aware tokenizer mirroring the Node regex `/"([^"]*)"|'([^']*)'|(\S+)/g`.
fn tokenize(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' || c == '\'' {
            let mut j = i + 1;
            let mut buf = String::new();
            while j < chars.len() && chars[j] != c {
                buf.push(chars[j]);
                j += 1;
            }
            out.push(buf);
            i = j + 1;
        } else if !c.is_whitespace() {
            let mut j = i;
            let mut buf = String::new();
            while j < chars.len() && !chars[j].is_whitespace() {
                buf.push(chars[j]);
                j += 1;
            }
            out.push(buf);
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizer_matches_node() {
        assert_eq!(
            tokenize("git status"),
            vec!["git".to_string(), "status".to_string()]
        );
        assert_eq!(
            tokenize("echo \"hello world\""),
            vec!["echo".to_string(), "hello world".to_string()]
        );
        assert_eq!(tokenize("echo 'a b'"), vec!["echo".to_string(), "a b".to_string()]);
    }
}
