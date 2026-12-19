'use strict';
/**
 * The folders of a person's projects: where the Word files of a yaqatw project are, so Clew can
 * show them, open them in Word and, when the person turns it on, keep a transcript and its Word
 * file the same (Clew's `docs/62`).
 *
 * A folder is known only by having been chosen in the system's own dialog
 * (`project-folder-ipc.js`): the page gets an id for it and can name no other place. In it, Clew
 * reaches `.docx` files only, by a path relative to it (`folder.js` keeps every one inside), and
 * can make none: `save` replaces a file that is there. Files Clew can import (a PDF, a text…) are
 * listed and read too, never written (`importable`, `readImportable`), and so are files that can be
 * kept beside a project as evidence (a photo, a recording, a table: `attachable`, `readAttachable`).
 *
 * `save` is the one thing here that changes a person's file. It happens only when
 * - the file is still the one Clew read (its hash), so an edit made meanwhile is never lost;
 * - no program has it open (Word would lose the change, or the person's);
 * - the file as it was is copied first to `Clew backups`, in the same folder, and read back;
 * and the new file takes the place of the old whole or not at all.
 *
 * Plain Node: no Electron here.
 */
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createFolder } = require('./folder');

const BACKUPS = 'Clew backups';
/** Backups kept for each file. */
const KEPT = 10;
const MAX_FILE = 64 * 1024 * 1024;
/**
 * The most of one attachment. It reaches yaqatw as one text (base64), and the browser holds no text
 * longer than about 536 million characters, or 400 MB of file; this stays well under it.
 */
const MAX_ATTACHMENT = 256 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_DEPTH = 5;

/** An error the page can tell apart: its message starts with the code, as the database's do. */
function refuse(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const isWordFile = (name) => /\.docx$/i.test(name) && !name.startsWith('~$') && !name.startsWith('.');

/** What Clew's import reads as one document; no archive and no spreadsheet. */
const isImportFile = (name) =>
  /\.(?:docx|odt|rtf|txt|md|markdown|html?|pdf|vtt|srt)$/i.test(name) &&
  !name.startsWith('~$') &&
  !name.startsWith('.');

/** What can be attached to an artifact: images, sound, video and office files; no program, page or archive. */
const isAttachable = (name) =>
  /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|pdf|docx?|odt|rtf|txt|md|csv|xlsx?|ods|pptx?|odp|mp3|m4a|wav|ogg|flac|mp4|mov|webm)$/i.test(
    name,
  ) &&
  !name.startsWith('~$') &&
  !name.startsWith('.');

/**
 * The file Word keeps beside a document while it is open: the name with `~$` before it, in place
 * of its first two letters when it has eight or more, of the first when it has seven.
 */
function ownerFile(name) {
  const base = name.replace(/\.[^.]+$/, '');
  return `~$${name.slice(base.length >= 8 ? 2 : base.length === 7 ? 1 : 0)}`;
}

/** Whether `inner` is `outer` or inside it. */
function holds(outer, inner) {
  const rel = path.relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Why a folder cannot be a project's, or null. */
function tooWide(dir, { home, forbidden = [] } = {}) {
  const real = path.resolve(dir);
  if (path.parse(real).root === real) return 'That is a whole disk. Choose the folder of this project.';
  if (home && holds(real, home)) return 'That folder holds everything of yours. Choose the folder of this project.';
  if (forbidden.some((f) => f && holds(f, real))) {
    return 'That folder is Clew’s own. Choose the folder your Word files are in.';
  }
  return null;
}

function createProjectFolder(rootDir, { now = () => new Date(), platform = process.platform } = {}) {
  const folder = createFolder(rootDir);
  const root = folder.root;

  /** A `.docx` of this folder, not a backup and not Word's own temporary one. */
  function wordFile(rel) {
    const abs = folder.locate(rel);
    if (!isWordFile(path.basename(abs))) throw refuse('not-word', 'only .docx files are reached here');
    if (holds(path.join(root, BACKUPS), abs)) throw refuse('not-word', 'a backup is not a project file');
    return abs;
  }

  /** Every file `wanted` keeps, in the folder and those inside it. */
  async function find(wanted) {
    const out = [];
    const walk = async (abs, rel, depth) => {
      const entries = await fs.readdir(abs, { withFileTypes: true });
      const names = new Set(entries.map((e) => e.name));
      for (const entry of entries) {
        if (out.length >= MAX_FILES) return;
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const childAbs = path.join(abs, entry.name);
        if (entry.isDirectory()) {
          // A folder that cannot be read does not hide the others.
          if (depth < MAX_DEPTH && childRel !== BACKUPS) await walk(childAbs, childRel, depth + 1).catch(() => {});
        } else if (entry.isFile() && wanted(entry.name)) {
          const st = await fs.stat(childAbs).catch(() => null);
          if (!st) continue;
          const open = names.has(ownerFile(entry.name));
          out.push({ path: childRel, size: st.size, modified: st.mtime.toISOString(), open });
        }
      }
    };
    try {
      await walk(root, '', 1);
    } catch (err) {
      if (err.code === 'ENOENT') throw refuse('folder-gone', 'the folder is no longer there');
      throw err;
    }
    return out;
  }

  /** Every Word file of the folder: `[{ path, size, modified, open }]`. */
  const list = () => find(isWordFile);

  const plain = async (wanted) =>
    (await find(wanted)).map(({ path: rel, size, modified }) => ({ path: rel, size, modified }));

  /** The bytes of a file `wanted` keeps, up to `max`; `not`: the refusal for another kind. */
  async function readKind(rel, wanted, max, not) {
    const abs = folder.locate(rel);
    if (!wanted(path.basename(abs)) || holds(path.join(root, BACKUPS), abs)) throw not;
    const st = await fs.stat(abs).catch(() => null);
    if (!st) throw refuse('gone', 'the file is no longer there');
    if (st.size > max) throw refuse('too-large', 'the file is too large');
    return folder.read(rel);
  }

  /** Every file Clew can import: `[{ path, size, modified }]`. */
  const importable = () => plain(isImportFile);

  /** One of them, to import: its bytes. */
  const readImportable = (rel) =>
    readKind(rel, isImportFile, MAX_FILE, refuse('not-importable', 'this kind of file cannot be imported from here'));

  /** Every file that can be attached to an artifact; one over the limit is listed, with `tooLarge`. */
  const attachable = async () =>
    (await plain(isAttachable)).map((f) => (f.size > MAX_ATTACHMENT ? { ...f, tooLarge: true } : f));

  /** One of them, to attach: its bytes. */
  const readAttachable = (rel) =>
    readKind(rel, isAttachable, MAX_ATTACHMENT, refuse('not-attachable', 'this kind of file cannot be attached from here'));

  async function read(rel) {
    const abs = wordFile(rel);
    const st = await fs.stat(abs).catch(() => null);
    if (!st) throw refuse('gone', 'the file is no longer there');
    if (st.size > MAX_FILE) throw refuse('too-large', 'the file is too large');
    const bytes = await folder.read(rel);
    return { bytes, hash: sha256(bytes), modified: st.mtime.toISOString() };
  }

  /** Refuses a file another program has open (Word denies writing to it), or a read-only one. */
  async function mustBeFree(abs) {
    try {
      const handle = await fs.open(abs, 'r+');
      await handle.close();
    } catch (err) {
      if (err.code === 'ENOENT') throw refuse('gone', 'the file is no longer there');
      if (err.code === 'EBUSY') throw refuse('in-use', 'the file is open in another program');
      throw refuse('read-only', 'the file cannot be written to');
    }
    // Elsewhere nothing keeps two programs apart, so Word's own mark beside the file decides.
    if (platform === 'win32') return;
    const mark = path.join(path.dirname(abs), ownerFile(path.basename(abs)));
    const marked = await fs.stat(mark).then(
      () => true,
      () => false,
    );
    if (marked) throw refuse('in-use', 'the file is open in Word');
  }

  const two = (n) => String(n).padStart(2, '0');

  /** The file's bytes kept aside, read back to be sure; the oldest beyond `KEPT` go. */
  async function backUp(rel, bytes) {
    const d = now();
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    const stamp = `${day} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
    const base = rel
      .replace(/\.docx$/i, '')
      .split('/')
      .join(' - ');
    const nameOf = (n) => `${base} (${stamp}${n ? ` ${n}` : ''}).docx`;
    const dir = path.join(root, BACKUPS);
    await fs.mkdir(dir, { recursive: true });
    const there = new Set(await fs.readdir(dir));
    let n = 0;
    while (there.has(nameOf(n))) n++;
    const kept = `${BACKUPS}/${nameOf(n)}`;
    await folder.write(kept, bytes);
    if (sha256(await folder.read(kept)) !== sha256(bytes)) {
      throw refuse('no-backup', 'the copy of the file could not be made');
    }
    // Only names made here, for this very file.
    const stamped = /^\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d( \d+)?\)\.docx$/;
    const mine = [...there, nameOf(n)]
      .filter((f) => f.startsWith(`${base} (`) && stamped.test(f.slice(base.length + 2)))
      .sort();
    for (const old of mine.slice(0, -KEPT)) await fs.rm(path.join(dir, old), { force: true });
    return kept;
  }

  /**
   * Puts `bytes` in place of the file, if it is still the one whose hash is `was`. Answers the new
   * hash and where the file as it was is kept.
   */
  async function save(rel, bytes, was) {
    const abs = wordFile(rel);
    // A .docx is a zip: anything else would leave a file Word cannot open.
    const zip = bytes instanceof Uint8Array && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!zip || bytes.length > MAX_FILE) throw refuse('not-word', 'not a Word file');
    await mustBeFree(abs);
    const before = await read(rel);
    if (before.hash !== was) throw refuse('changed', 'the file was changed meanwhile');
    const backup = await backUp(rel, before.bytes);
    // Asked again after the copy, which can take time on a slow disk.
    await mustBeFree(abs);
    if ((await read(rel)).hash !== was) throw refuse('changed', 'the file was changed meanwhile');
    await folder.write(rel, bytes);
    return { hash: sha256(bytes), modified: (await fs.stat(abs)).mtime.toISOString(), backup };
  }

  return {
    root,
    name: path.basename(root),
    list,
    importable,
    readImportable,
    attachable,
    readAttachable,
    read,
    save,
    locate: wordFile,
  };
}

module.exports = { createProjectFolder, tooWide, ownerFile, sha256, BACKUPS, KEPT, MAX_ATTACHMENT };
