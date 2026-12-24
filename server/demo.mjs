// Simulated collaborators ("demo peers").
//
// Each bot owns a real Y.Doc that is kept in sync with the room doc. When it
// types, its structs are pushed into the shared document *with the bot's own
// client id*, so every viewer sees a genuinely distinct author: a coloured
// cursor, a name label, and per-author change highlights — exactly like a
// second browser tab would produce.
import * as Y from 'yjs';
import { Awareness, removeAwarenessStates } from 'y-protocols/awareness.js';

const BOT_DEFS = [
  { name: 'Nova', color: '#22d3ee' },
  { name: 'Kai', color: '#f472b6' },
  { name: 'Mira', color: '#a3e635' },
];

const NOTES = [
  'reviewing this block',
  'double-checking the edge case',
  'tidying the naming here',
  'adding a note for the team',
  'verifying the return path',
  'checking the null case',
];

const COMMENT_FOR = (ext, text) => {
  if (ext === 'py') return `# ${text}`;
  if (ext === 'html' || ext === 'htm') return `<!-- ${text} -->`;
  if (ext === 'md') return `> ${text}`;
  if (ext === 'json') return null; // no comments in JSON
  return `// ${text}`;
};

class BotPeer {
  constructor(room, def) {
    this.room = room;
    this.name = def.name;
    this.color = def.color;
    this.alive = true;
    this.edits = 0;
    this.file = null;
    this.last = null;
    this.sleepTimer = null;
    this.sleepResolve = null;

    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalStateField('user', { name: def.name, color: def.color, ai: false, bot: true });

    // start from the room's current state
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(room.doc), 'seed');

    this.doc.on('update', (update, origin) => {
      if (origin === 'seed' || origin === 'sync') return;
      this.room.applyExternalUpdate(update, this);
    });
    this.awareness.on('update', () => {
      this.room.broadcastAwareness(this.awareness, [this.awareness.clientID]);
      this.room.sendPresence();
    });

    this.loop = this.loop.bind(this);
    this.loop();
  }

  sleep(ms) {
    if (!this.alive) return Promise.resolve();
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.sleepResolve = null;
        resolve();
      }, ms);
      this.sleepTimer.unref?.();
    });
  }

  cancelSleep() {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.sleepResolve) {
      const r = this.sleepResolve;
      this.sleepResolve = null;
      r();
    }
  }

  syncFromRoom() {
    try {
      const update = Y.encodeStateAsUpdate(this.room.doc, Y.encodeStateVector(this.doc));
      if (update.length) Y.applyUpdate(this.doc, update, 'sync');
    } catch { /* ignore */ }
  }

  setCursor(file, index) {
    if (!this.alive) return;
    const ytext = this.doc.getText(`file:${file}`);
    if (!ytext) return;
    const pos = Y.createRelativePositionFromTypeIndex(
      ytext, Math.max(0, Math.min(index, ytext.length))
    );
    const json = Y.relativePositionToJSON(pos);
    this.awareness.setLocalStateField('file', file);
    this.awareness.setLocalStateField('cursor', { anchor: json, head: json });
  }

  pickFile() {
    const files = this.room.filePaths();
    if (!files.length) return null;
    return files[Math.floor(Math.random() * files.length)];
  }

  async typeLine(file, index, text) {
    const ytext = this.doc.getText(`file:${file}`);
    let pos = Math.max(0, Math.min(index, ytext.length));
    for (let i = 0; i < text.length; i++) {
      if (!this.alive) return;
      this.doc.transact(() => ytext.insert(pos, text[i]));
      pos += 1;
      if (i % 3 === 0) this.setCursor(file, pos);
      await this.sleep(34 + Math.random() * 40);
    }
    this.setCursor(file, pos);
  }

  async loop() {
    await this.sleep(1200 + Math.random() * 2500);
    while (this.alive) {
      try {
        this.syncFromRoom();
        const file = this.pickFile();
        if (file) {
          this.file = file;
          const ext = String(file).split('.').pop().toLowerCase();

          // Retire this bot's previous note so the workspace stays clean and
          // the feed shows a realistic insert -> delete rhythm.
          if (this.last) {
            try {
              const ytext = this.doc.getText(`file:${this.last.path}`);
              const current = ytext.toString();
              const at = current.indexOf(this.last.text);
              if (at !== -1) {
                this.setCursor(this.last.path, at);
                this.doc.transact(() => ytext.delete(at, this.last.text.length));
              }
            } catch { /* ignore */ }
            this.last = null;
          }

          // Re-read after retiring the previous note so offset matches current text.
          const text = this.room.fileText(file);

          if (this.edits < 10 && ext !== 'json') {
            const note = COMMENT_FOR(ext, `${this.name}: ${NOTES[Math.floor(Math.random() * NOTES.length)]}`);
            if (note) {
              // Append at the end of the file: concurrent appends can never
              // split an existing line, so the demo stays readable.
              const prefix = text.length === 0 || text.endsWith('\n') ? '' : '\n';
              const payload = `${prefix}${note}\n`;
              const at = text.length;
              this.setCursor(file, at);
              await this.typeLine(file, at, payload);
              this.last = { path: file, text: payload };
              this.edits += 1;
            }
          } else {
            this.setCursor(file, Math.min(text.length, Math.floor(Math.random() * Math.max(1, text.length))));
          }
        }
      } catch { /* ignore */ }
      await this.sleep(9000 + Math.random() * 7000);
    }
  }

  destroy() {
    this.alive = false;
    this.cancelSleep();
    try {
      removeAwarenessStates(this.awareness, [this.awareness.clientID], 'server');
      this.awareness.destroy();
      this.doc.destroy();
    } catch { /* ignore */ }
  }
}

export function startDemo(room, count = 3) {
  stopDemo(room);
  const n = Math.max(1, Math.min(3, Number(count) || 3));
  for (let i = 0; i < n; i++) {
    const def = BOT_DEFS[i];
    room.bots.set(def.name, new BotPeer(room, def));
  }
  room.appendLog({ type: 'system', text: `${n} simulated peers joined` });
  room.sendPresence();
  return [...room.bots.keys()];
}

export function stopDemo(room) {
  for (const bot of room.bots.values()) {
    try { bot.destroy(); } catch { /* ignore */ }
  }
  room.bots.clear();
  room.sendPresence();
}
