'use strict';
/**
 * `window.alefaDesktop`, exposed only to the bundled origins (also inside frames, so a yaqatw
 * frame in Clew gets it). Sandboxed: no Node here, just a narrow bridge.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const PREFIX = '--alefa-desktop=';
const arg = process.argv.find((a) => a.startsWith(PREFIX));
const info = arg ? JSON.parse(decodeURIComponent(arg.slice(PREFIX.length))) : null;

/**
 * One folder on this computer (`Documents/Clew`), for Clew only: it keeps an encrypted copy of
 * each vault there (Clew's `docs/44`). Paths are relative to that folder and `/`-separated.
 */
const folder = Object.freeze({
  /** Where the folder is, as a person would find it. */
  root: () => ipcRenderer.invoke('folder:root'),
  /** `[{ path, dir, size, modified }]` under `dir`; every file below it unless `{ recursive: false }`. */
  list: (dir, opts) => ipcRenderer.invoke('folder:list', dir, opts),
  read: (path) => ipcRenderer.invoke('folder:read', path),
  /** Whole or not at all; makes the folders on the way. */
  write: (path, bytes) => ipcRenderer.invoke('folder:write', path, bytes),
  remove: (path) => ipcRenderer.invoke('folder:remove', path),
  /** Shows the file or folder in the system's file manager. */
  reveal: (path) => ipcRenderer.invoke('folder:reveal', path),
});

/**
 * The folder a yaqatw project's Word files are in (Clew's `docs/62`), for Clew only. The person
 * chooses it in the system's dialog; Clew knows it by the `id` that gives, and reaches its `.docx`
 * files by paths relative to it and `/`-separated. An error starts with its code (`changed: …`):
 * `no-folder`, `folder-gone`, `too-wide`, `gone`, `not-word`, `too-large`, `in-use`, `read-only`,
 * `changed`, `no-backup`, `not-opened`.
 */
const projectFolder = Object.freeze({
  /** Says where an imported file came from: the dialog opens there. Its path stays in the app. */
  saw: (file) => {
    const path = file instanceof File ? webUtils.getPathForFile(file) : '';
    if (path) ipcRenderer.send('project-folder:saw', path);
  },
  /** `{ id, name, path, there }`, or null when the person leaves the dialog. */
  choose: (words) => ipcRenderer.invoke('project-folder:choose', words),
  /** The same for a folder chosen before; null when this computer knows none by that id. */
  info: (id) => ipcRenderer.invoke('project-folder:info', id),
  /** `[{ path, size, modified, open }]`: `open` when Word has it open. */
  list: (id) => ipcRenderer.invoke('project-folder:list', id),
  /** `{ bytes, hash, modified }` */
  read: (id, path) => ipcRenderer.invoke('project-folder:read', id, path),
  /** `[{ path, size, modified }]`: every file Clew can import, a PDF or a text too. */
  importable: (id) => ipcRenderer.invoke('project-folder:importable', id),
  /** The bytes of one of them. */
  readImportable: (id, path) => ipcRenderer.invoke('project-folder:read-importable', id, path),
  /** `[{ path, size, modified }]`: every file that can be attached to an artifact, an image or a recording. */
  attachable: (id) => ipcRenderer.invoke('project-folder:attachable', id),
  /** The bytes of one of them. */
  readAttachable: (id, path) => ipcRenderer.invoke('project-folder:read-attachable', id, path),
  /**
   * Replaces a file that is still the one whose hash is `was`, and that no program has open; the
   * file as it was is kept in the folder's `Clew backups`. `{ hash, modified, backup }`.
   */
  save: (id, path, bytes, was) => ipcRenderer.invoke('project-folder:save', id, path, bytes, was),
  /** Opens the file in Word. */
  open: (id, path) => ipcRenderer.invoke('project-folder:open', id, path),
  reveal: (id) => ipcRenderer.invoke('project-folder:reveal', id),
});

/**
 * Text recognition for a scanned PDF, for Clew only (its import): `recognizePage(png, langs)`
 * gives a page image's lines, `addTextLayer(pdf, pages)` the PDF with an invisible text layer
 * over them (`src/ocr.js`), `done()` lets the engine go. The models are downloaded on first use.
 */
const ocr = Object.freeze({
  /** Tesseract's models Clew can ask for (French and English by default; none for Malagasy). */
  languages: Object.freeze(['fra', 'eng', 'deu', 'spa', 'por', 'ita']),
  recognizePage: (png, langs) => ipcRenderer.invoke('alefa:ocr-page', png, langs),
  addTextLayer: (pdf, pages) => ipcRenderer.invoke('alefa:ocr-pdf', pdf, pages),
  done: () => ipcRenderer.invoke('alefa:ocr-done'),
});

/**
 * The site's encrypted databases (SQLCipher), for any bundled site; there only when the
 * database works. A site has its own folder of databases; the page names a database and brings
 * its key (32 bytes) to open it.
 *
 * Errors start with their code, `wrong-key: wrong key`, because only an error's message
 * reaches the page (the bridge drops other properties); `db.codeOf(err)` gives the code:
 * `locked`, `wrong-key`, `bad-name`, `bad-key`, `bad-args`, `in-use`, `refused`, `sqlite`,
 * `crashed`.
 */
async function dbCall(op, ...args) {
  const answer = await ipcRenderer.invoke('db:call', op, ...args);
  if (answer.ok) return answer.value;
  throw new Error(`${answer.code}: ${answer.message}`);
}

/** The handle `open` gives: the database's statements, until `close()`. */
function dbHandle(name) {
  return Object.freeze({
    name,
    /** One statement that gives rows: `[{ column: value }]`. */
    query: (sql, params) => dbCall('query', name, sql, params),
    /** One statement that changes things: `{ changes, lastInsertRowid }`. */
    run: (sql, params) => dbCall('run', name, sql, params),
    /** `[{ sql, params }]` in one transaction, all or nothing: each gives `{ rows }` or `{ changes, lastInsertRowid }`. */
    batch: (items) => dbCall('batch', name, items),
    /** Re-encrypts the database with a new key. */
    rekey: (key) => dbCall('rekey', name, key),
    close: () => dbCall('close', name),
  });
}

const db = Object.freeze({
  /** `{ api, engine, sqlite, cipher }` */
  info: () => dbCall('info'),
  /** The site's databases: `[{ name, size, modified, open }]`. */
  list: () => dbCall('list'),
  /** Opens (or, the first time, creates) a database with its key; gives a handle. */
  open: async (name, key) => {
    await dbCall('open', name, key);
    return dbHandle(name);
  },
  /** Deletes a database; it must be closed. */
  remove: (name) => dbCall('remove', name),
  /** The code an error from here starts with (`'wrong-key'`), or null for any other error. */
  codeOf: (err) => /^([a-z-]+): /.exec(String(err?.message ?? ''))?.[1] ?? null,
});

/**
 * The main window's tabs (`src/tabs`), for Clew's top page only: Clew goes to the tab already
 * showing a project, or opens a tab with Shift (Clew's `docs/47`). Answers where it went:
 * `"here"` (nowhere else: the page goes itself), `"shown"` or `"opened"`.
 */
const tabs = Object.freeze({
  open: (hash, opts) =>
    ipcRenderer.invoke('tabs:open', String(hash), { newTab: Boolean(opts && opts.newTab) }),
  /**
   * The tabs as they are: `{ tabs: [{ hash, title }], active, writer }`, `writer` true for the
   * one page that keeps the layout (Clew saves it in the vault, to bring back next time).
   */
  state: () => ipcRenderer.invoke('tabs:state'),
  /** Runs `fn` with the same, each time the tabs change; returns the stop. */
  onState: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const heard = (_event, state) => fn(state);
    ipcRenderer.on('tabs:pages', heard);
    return () => ipcRenderer.off('tabs:pages', heard);
  },
  /** Brings back a saved layout, asked by the only tab once its vault is open. */
  restore: (saved, activeAt) => ipcRenderer.invoke('tabs:restore', saved, Number(activeAt)),
});

/**
 * What the page asked to finish before the app quits, restarts or reloads it: Clew writes out
 * the edits it still holds (`src/settle.js`). The main process sends `alefa:settle`; the answer
 * goes back once every handler has finished, whatever it did. With no handler — yaqatw, a
 * sign-in popup, an older Clew — the answer is immediate.
 */
const beforeQuit = new Set();
ipcRenderer.on('alefa:settle', (_event, id) => {
  Promise.allSettled([...beforeQuit].map((fn) => Promise.resolve().then(fn))).then(() =>
    ipcRenderer.send('alefa:settled', id),
  );
});

/**
 * For the programs the user paired (MCP), Clew's top page only: the desktop asks the page which
 * vault is open, and its settings (`src/ask-page.js`), and after a restart one of them asked for,
 * tells it once which vault was open (`src/reopen-note.js`).
 */
let answerPrograms = null;
const programs = Object.freeze({
  /** `fn(method, args)` answers; what it throws is said to the program. */
  answer: (fn) => {
    if (typeof fn === 'function') answerPrograms = fn;
  },
  reopen: () => ipcRenderer.invoke('programs:reopen'),
});
ipcRenderer.on('programs:ask', async (_event, id, method, args) => {
  let answer;
  try {
    answer = answerPrograms ? { ok: true, value: await answerPrograms(method, args) } : { ok: false, old: true };
  } catch (err) {
    answer = { ok: false, error: String(err?.message ?? err) };
  }
  ipcRenderer.send('programs:answer', id, answer);
});

if (info && info.origins.includes(location.origin)) {
  contextBridge.exposeInMainWorld(
    'alefaDesktop',
    Object.freeze({
      isDesktop: true,
      version: info.version,
      platform: process.platform,
      /** Commit and build time of each bundled site. */
      buildInfo: () => ipcRenderer.invoke('alefa:build-info'),
      /** Opens the About dialog. */
      about: () => ipcRenderer.invoke('alefa:about'),
      /**
       * Registers work to finish before the app quits, restarts or reloads the page: `fn` may
       * return a promise, which is waited for (a few seconds at most).
       */
      onBeforeQuit: (fn) => {
        if (typeof fn === 'function') beforeQuit.add(fn);
      },
      ...(location.origin === info.folderOrigin ? { folder, ocr, projectFolder } : {}),
      ...(info.tabs && location.origin === info.folderOrigin && process.isMainFrame ? { tabs } : {}),
      ...(location.origin === info.folderOrigin && process.isMainFrame ? { programs } : {}),
      ...(info.db ? { db } : {}),
    }),
  );

  /*
   * Ctrl+wheel zooms the page, as in a browser (Electron leaves it to the app). Heard last, on
   * the window, so a wheel the page took for itself is left alone: over Clew's editor text it
   * zooms only the text. A mouse sends about 100 per notch, a trackpad's pinch many small
   * amounts, so they are added up and a step is asked for at each half notch.
   */
  let wheelSum = 0;
  window.addEventListener(
    'wheel',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.defaultPrevented) return;
      wheelSum += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      if (Math.abs(wheelSum) < 50) return;
      ipcRenderer.send('alefa:wheel-zoom', wheelSum < 0 ? 1 : -1);
      wheelSum = 0;
    },
    { passive: true },
  );
}
