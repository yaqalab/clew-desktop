'use strict';
/**
 * What a restart a paired program asked for leaves for the next start (`<profile>/restart.json`):
 * which vault was open, for Clew to open again, the place in the strip of the tab yaqatw was in,
 * for it to run again, and who asked, for the program to be told what came of it. The vault's id
 * only: no name, no key, no passphrase, nor what a tab shows. Clew opens the vault only if this
 * computer remembers it (its `desktopPrograms.ts`).
 *
 * Read once, at the start, and removed: a later start opens nothing by itself. A note older than
 * `KEPT_MS` was not followed by the start it was for, and opens nothing either.
 *
 * Plain Node, so it runs under `node --test`.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEPT_MS = 15 * 60000;

function createReopenNote(file, { now = Date.now } = {}) {
  return {
    /** @param {{ vaultId: string | null, tab: number | null, by: string }} note */
    write(note) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify({ ...note, at: now() })}\n`);
      fs.renameSync(temp, file);
    },
    /** The restart did not happen. */
    clear() {
      fs.rmSync(file, { force: true });
    },
    /** The note, removed; null when there is none, or one that is broken or too old. */
    take() {
      let note = null;
      try {
        note = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        /* none */
      }
      fs.rmSync(file, { force: true });
      if (!note || typeof note !== 'object' || typeof note.at !== 'number') return null;
      const age = now() - note.at;
      if (age < 0 || age > KEPT_MS) return null;
      return {
        at: note.at,
        by: typeof note.by === 'string' ? note.by : '',
        vaultId: typeof note.vaultId === 'string' && note.vaultId ? note.vaultId : null,
        tab: Number.isInteger(note.tab) ? note.tab : null,
      };
    },
  };
}

module.exports = { createReopenNote, KEPT_MS };
