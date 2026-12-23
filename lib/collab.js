'use client';

// ============================================================
// Live collaboration layer
// - attributes every remote CRDT update to a peer (human or AI)
// - turns those updates into line ranges for editor highlights
// - tracks remote cursors per file for presence / follow mode
// ============================================================

import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';

/** Map every client id a peer might write under (awareness id + doc id). */
export function indexPeers(peers) {
  const map = new Map();
  for (const p of peers || []) {
    const entry = { ...p };
    if (p.clientId != null) map.set(p.clientId, entry);
    if (p.ai && p.docClientId != null) map.set(p.docClientId, entry);
  }
  return map;
}

/** Group peers by the file they currently have open. */
export function peersByFile(peers, excludeClientId) {
  const out = {};
  for (const p of peers || []) {
    if (!p?.file) continue;
    if (excludeClientId != null && p.clientId === excludeClientId) continue;
    (out[p.file] ||= []).push(p);
  }
  return out;
}

// ---------- line diff (compact LCS, demo-sized files) ----------
function diffRanges(a, b) {
  const A = String(a ?? '').split('\n');
  const B = String(b ?? '').split('\n');
  const n = A.length;
  const m = B.length;
  if (n * m > 1_600_000) {
    return {
      ranges: m ? [{ from: 1, to: m }] : [],
      added: Math.max(0, m - n),
      removed: Math.max(0, n - m),
    };
  }
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const changed = new Array(m + 1).fill(false);
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { i++; j++; continue; }
    if (dp[i + 1][j] >= dp[i][j + 1]) {
      removed++;
      if (j < m) changed[j] = true; // a deletion sits at this new line
      i++;
    } else {
      added++;
      changed[j] = true;
      j++;
    }
  }
  while (i < n) { removed++; i++; }
  while (j < m) { added++; changed[j] = true; j++; }

  const ranges = [];
  let start = -1;
  for (let k = 0; k < m; k++) {
    if (changed[k]) {
      if (start === -1) start = k;
    } else if (start !== -1) {
      ranges.push({ from: start + 1, to: k });
      start = -1;
    }
  }
  if (start !== -1) ranges.push({ from: start + 1, to: m });
  return { ranges, added, removed };
}

// ---------- live edit tracking ----------
/**
 * Watch the shared doc and report every remote edit as
 * `{ id, ts, path, peer, added, removed, ranges:[{from,to}] }`.
 */
export function useLiveEdits({ doc, files, peers, maxEvents = 80 }) {
  const [events, setEvents] = useState([]);
  const [marks, setMarks] = useState({}); // path -> latest edit
  const [typing, setTyping] = useState({}); // path -> { peer, until }
  const filesRef = useRef(files);
  filesRef.current = files;
  const peersRef = useRef(peers);
  peersRef.current = peers;
  const peerMapRef = useRef(new Map());
  peerMapRef.current = indexPeers(peers);
  const snapRef = useRef(new Map());
  const seqRef = useRef(0);

  // keep snapshots aligned when the workspace changes
  useEffect(() => {
    if (!doc) return;
    for (const p of filesRef.current) {
      if (!snapRef.current.has(p)) snapRef.current.set(p, doc.getText(`file:${p}`).toString());
    }
    for (const p of [...snapRef.current.keys()]) {
      if (!filesRef.current.includes(p)) snapRef.current.delete(p);
    }
  }, [doc, files]);

  useEffect(() => {
    if (!doc) return undefined;
    const selfId = doc.clientID;

    const handler = (update, origin) => {
      if (origin !== 'server') {
        // local edits: just keep snapshots fresh
        for (const p of filesRef.current) snapRef.current.set(p, doc.getText(`file:${p}`).toString());
        return;
      }

      // Who authored this update? A transaction is normally written by a
      // single peer, so the client with the most characters wins. Pure
      // deletions carry no structs, so fall back to the delete set.
      const clients = new Map();
      try {
        const decoded = Y.decodeUpdate(update);
        for (const st of decoded.structs) {
          if (!st.length) continue;
          clients.set(st.id.client, (clients.get(st.id.client) || 0) + st.length);
        }
        if (!clients.size && decoded.ds?.clients) {
          for (const [cid, ranges] of decoded.ds.clients) {
            const len = ranges.reduce((n, r) => n + (r.len || 0), 0);
            if (len) clients.set(cid, len);
          }
        }
      } catch { /* malformed update — ignore */ }

      let author = null;
      let best = -1;
      for (const [cid, chars] of clients) {
        if (cid === selfId) continue;
        if (chars > best) {
          best = chars;
          author = peerMapRef.current.get(cid) || { name: 'Guest', color: '#7c6bff', clientId: cid };
        }
      }

      // Which files actually changed? Comparing the cached snapshots is
      // both cheap (a handful of files) and independent of how Yjs encoded
      // the parent of each struct.
      const changed = [];
      for (const p of filesRef.current) {
        const before = snapRef.current.get(p);
        const after = doc.getText(`file:${p}`).toString();
        snapRef.current.set(p, after);
        // First sight of a file (initial sync, or a file a peer just created)
        // is adopted silently instead of reported as a phantom edit.
        if (before !== undefined && before !== after) changed.push({ p, before, after });
      }
      if (!author || !changed.length) return;

      const now = Date.now();
      const fresh = [];
      for (const { p, before, after } of changed) {
        const d = diffRanges(before, after);
        if (!d.ranges.length && !d.added && !d.removed) continue;
        fresh.push({
          id: ++seqRef.current, ts: now, path: p, peer: author,
          added: d.added, removed: d.removed, ranges: d.ranges,
          beforeText: before, afterText: after,
        });
      }
      if (!fresh.length) return;

      setEvents((prev) => {
        // Coalesce a burst of keystrokes from the same author on the same
        // file into one growing row, so the feed stays readable.
        const next = [...prev];
        for (const e of fresh) {
          const last = next[next.length - 1];
          if (last && last.path === e.path && last.peer?.clientId === e.peer?.clientId && e.ts - last.ts < 1800) {
            // re-diff from the row's original baseline so the +/− stats stay
            // truthful instead of accumulating per-keystroke noise
            const merged = diffRanges(last.beforeText, e.afterText);
            next[next.length - 1] = {
              ...last, ts: e.ts, ranges: merged.ranges,
              added: merged.added, removed: merged.removed,
              afterText: e.afterText,
            };
          } else {
            next.push(e);
          }
        }
        return next.slice(-maxEvents);
      });
      setMarks((prev) => {
        const next = { ...prev };
        for (const e of fresh) next[e.path] = e;
        return next;
      });
      setTyping((prev) => {
        const next = { ...prev };
        for (const e of fresh) next[e.path] = { peer: e.peer, until: now + 2600 };
        return next;
      });
    };

    doc.on('update', handler);
    return () => doc.off('update', handler);
  }, [doc]);

  // prune stale highlights / typing indicators
  useEffect(() => {
    const iv = setInterval(() => {
      const now = Date.now();
      setMarks((prev) => {
        let changed = false;
        const next = {};
        for (const [p, m] of Object.entries(prev)) {
          if (now - m.ts < 6500) next[p] = m;
          else changed = true;
        }
        return changed ? next : prev;
      });
      setTyping((prev) => {
        let changed = false;
        const next = {};
        for (const [p, t] of Object.entries(prev)) {
          if (t.until > now) next[p] = t;
          else changed = true;
        }
        return changed ? next : prev;
      });
    }, 1200);
    return () => clearInterval(iv);
  }, []);

  return { events, marks, typing, diffRanges };
}

// ---------- remote cursors ----------
/**
 * Remote cursors inside the active file, with their line numbers —
 * the data behind the presence rail and follow mode.
 */
export function usePeerCursors(awareness, doc, activePath) {
  const [cursors, setCursors] = useState([]);

  useEffect(() => {
    if (!awareness || !doc || !activePath) { setCursors([]); return undefined; }
    let timer = null;

    const compute = () => {
      const out = [];
      const states = awareness.getStates();
      for (const [cid, st] of states) {
        if (cid === awareness.clientID) continue;
        if (!st?.user) continue;
        if (st.file !== activePath) continue;
        let index = null;
        const head = st.cursor?.head || st.cursor?.anchor;
        if (head) {
          try {
            const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(head), doc);
            if (abs) index = abs.index;
          } catch { /* position from a doc we don't know */ }
        }
        let line = null;
        if (index != null) {
          try {
            const text = doc.getText(`file:${activePath}`).toString().slice(0, index);
            line = text.split('\n').length;
          } catch { /* ignore */ }
        }
        out.push({
          clientId: cid, name: st.user.name, color: st.user.color,
          ai: !!st.user.ai, file: activePath, line, index,
        });
      }
      out.sort((a, b) => (a.ai ? 1 : 0) - (b.ai ? 1 : 0));
      setCursors(out);
    };

    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; compute(); }, 110);
    };

    awareness.on('change', schedule);
    doc.on('update', schedule);
    compute();
    return () => {
      awareness.off('change', schedule);
      doc.off('update', schedule);
      if (timer) clearTimeout(timer);
    };
  }, [awareness, doc, activePath]);

  return cursors;
}
