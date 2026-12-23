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

class AnnotationWidget extends WidgetType {
  constructor(note) {
    super();
    this.note = note;
  }

  eq(other) {
    return other.note?.id === this.note?.id && other.note?.text === this.note?.text;
  }

  toDOM() {
    const el = document.createElement('span');
    el.className = 'ann-inline';
    el.style.setProperty('--ann-color', this.note.color || '#d99a4e');
    const who = document.createElement('b');
    who.textContent = this.note.name || 'agent';
    const text = document.createElement('span');
    text.textContent = ` ${this.note.text}`;
    el.appendChild(who);
    el.appendChild(text);
    return el;
  }
}

export function applyAnnotations(view, notes = []) {
  if (!view) return;
  if (!notes.length) {
    view.dispatch({ effects: setAnnotations.of(Decoration.none) });
    return;
  }
  const state = view.state;
  const deco = [];
  for (const n of notes) {
    const line = Math.max(1, Math.min(Number(n.line) || 1, state.doc.lines));
    const l = state.doc.line(line);
    deco.push(Decoration.line({
      attributes: { class: 'ann-line', style: `--ann-color:${n.color || '#d99a4e'}` },
    }).range(l.from));
    deco.push(Decoration.widget({ side: 1, widget: new AnnotationWidget(n) }).range(l.to));
  }
  deco.sort((a, b) => a.from - b.from || (a.startSide ?? 0) - (b.startSide ?? 0));
  view.dispatch({ effects: setAnnotations.of(Decoration.set(deco)) });
}

export function annotationsExtension() {
  return annotationsField;
}
