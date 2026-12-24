'use client';

// Inline callouts an agent can pin on a specific line — anchored to the line
// itself, so the note sits exactly where the agent is talking about.

import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';

export const setAnnotations = StateEffect.define();

export const annotationsField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setAnnotations)) next = e.value;
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function safeHex(hex, fallback = '#d99a4e') {
  return typeof hex === 'string' && HEX_COLOR_RE.test(hex) ? hex : fallback;
}

class AnnotationWidget extends WidgetType {
  constructor(note) {
    super();
    this.note = note;
  }

  eq(other) {
    return other.note?.id === this.note?.id
      && other.note?.text === this.note?.text
      && other.note?.color === this.note?.color
      && other.note?.name === this.note?.name;
  }

  toDOM() {
    const el = document.createElement('span');
    el.className = 'ann-inline';
    el.style.setProperty('--ann-color', safeHex(this.note?.color, '#d99a4e'));
    const who = document.createElement('b');
    who.textContent = this.note?.name || 'agent';
    const text = document.createElement('span');
    text.textContent = ` ${this.note?.text || ''}`;
    el.appendChild(who);
    el.appendChild(text);
    return el;
  }
}

export function applyAnnotations(view, notes = []) {
  if (!view) return;
  if (!notes?.length) {
    view.dispatch({ effects: setAnnotations.of(Decoration.none) });
    return;
  }
  const state = view.state;
  const deco = [];
  for (const n of notes) {
    const color = safeHex(n?.color, '#d99a4e');
    const line = Math.max(1, Math.min(Math.trunc(Number(n?.line)) || 1, state.doc.lines));
    const l = state.doc.line(line);
    deco.push(Decoration.line({
      attributes: { class: 'ann-line', style: `--ann-color:${color}` },
    }).range(l.from));
    deco.push(Decoration.widget({ side: 1, widget: new AnnotationWidget(n) }).range(l.to));
  }
  view.dispatch({ effects: setAnnotations.of(Decoration.set(deco, true)) });
}

export function annotationsExtension() {
  return annotationsField;
}
