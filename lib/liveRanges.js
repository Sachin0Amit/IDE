'use client';

// CodeMirror decorations for live, per-author change highlighting.
// Remote edits arrive as line ranges; we paint them with the author's
// colour and drop a name chip at the first changed line.

import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';

export const setLiveRanges = StateEffect.define();

export const liveRangesField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setLiveRanges)) next = e.value;
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

class AuthorChip extends WidgetType {
  constructor(name, color) {
    super();
    this.name = name;
    this.color = color;
  }

  eq(other) {
    return other.name === this.name && other.color === this.color;
  }

  toDOM() {
    const el = document.createElement('span');
    el.className = 'live-chip show';
    el.style.setProperty('--live-color', this.color);
    el.textContent = this.name;
    return el;
  }
}

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function safeHex(hex, fallback = '#7c6bff') {
  return typeof hex === 'string' && HEX_COLOR_RE.test(hex) ? hex : fallback;
}

function rgba(hex, alpha) {
  const h = safeHex(hex).slice(1);
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return `rgba(124,107,255,${alpha})`;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** Paint one peer's latest edit on the editor. */
export function applyLiveRanges(view, edit) {
  if (!view) return;
  const ranges = edit?.ranges || [];
  const peer = edit?.peer || {};
  const color = safeHex(peer.color, '#7c6bff');
  const name = peer.name || 'peer';

  const state = view.state;
  const maxLine = state.doc.lines;
  const lines = new Set();
  for (const r of ranges) {
    const from = Math.max(1, Math.trunc(Number(r?.from)));
    const to = Math.min(maxLine, Math.trunc(Number(r?.to)));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) continue;
    for (let l = from; l <= to; l++) lines.add(l);
  }
  const sorted = [...lines].sort((a, b) => a - b);
  if (!sorted.length) {
    view.dispatch({ effects: setLiveRanges.of(Decoration.none) });
    return;
  }

  const deco = [];
  const style = [
    `--live-color:${color}`,
    `--live-tint:${rgba(color, 0.1)}`,
    `--live-tint-strong:${rgba(color, 0.19)}`,
  ].join(';');

  for (const ln of sorted) {
    if (ln > maxLine) continue;
    const line = state.doc.line(ln);
    deco.push(Decoration.line({ attributes: { class: 'live-line is-fresh', style } }).range(line.from));
    if (ln === sorted[0]) {
      deco.push(Decoration.widget({ side: 1, widget: new AuthorChip(name, color) }).range(line.to));
    }
  }
  view.dispatch({ effects: setLiveRanges.of(Decoration.set(deco, true)) });
}

export function clearLiveRanges(view) {
  if (!view) return;
  view.dispatch({ effects: setLiveRanges.of(Decoration.none) });
}

export function liveRanges() {
  return liveRangesField;
}
