'use strict';
/**
 * The IPC behind `window.alefaDesktop.projectFolder` (`preload.js`): only Clew's own origin may
 * call it, checked on every call from the frame that sent it. A folder is chosen in the system's
 * dialog, here, and known to the page by an id; its path is remembered in the app's settings.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, shell, dialog, BrowserWindow, app } = require('electron');
const { createProjectFolder, tooWide } = require('./project-folder');

/**
 * @param {object} opts
 * @param {string} opts.origin  the one origin allowed
 * @param {() => Record<string, string>} opts.read  the chosen folders (id → path), as kept
 * @param {(folders: Record<string, string>) => void} opts.write  keeps them
 * @param {() => string[]} [opts.forbidden]  folders that cannot be a project's
 */
function install({ origin, read, write, forbidden = () => [] }) {
  /** Where the last imported file came from: the dialog opens there. Kept for this run only. */
  let lastSeen = '';

  const handle = (channel, fn) =>
    ipcMain.handle(`project-folder:${channel}`, (event, ...args) => {
      if (event.senderFrame?.origin !== origin) throw new Error('not allowed');
      return fn(event, ...args);
    });

  function folderOf(id) {
    const folders = read();
    const dir = typeof id === 'string' && Object.hasOwn(folders, id) ? folders[id] : null;
    if (!dir) throw new Error('no-folder: no folder was chosen for this project on this computer');
    return createProjectFolder(dir);
  }

  function info(id) {
    const folder = folderOf(id);
    return { id, name: folder.name, path: folder.root, there: fs.existsSync(folder.root) };
  }

  ipcMain.on('project-folder:saw', (event, file) => {
    if (event.senderFrame?.origin !== origin) return;
    if (typeof file === 'string' && path.isAbsolute(file)) lastSeen = path.dirname(file);
  });

  /** The system's dialog; null when the person leaves it. `title` and `button`: the page's words. */
  handle('choose', async (event, words) => {
    const say = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : undefined);
    const picked = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender) ?? undefined, {
      title: say(words?.title),
      buttonLabel: say(words?.button),
      defaultPath: lastSeen && fs.existsSync(lastSeen) ? lastSeen : app.getPath('documents'),
      properties: ['openDirectory'],
    });
    const dir = picked.canceled ? null : picked.filePaths[0];
    if (!dir) return null;
    const why = tooWide(dir, { home: app.getPath('home'), forbidden: forbidden() });
    if (why) throw new Error(`too-wide: ${why}`);
    const folders = read();
    const known = Object.keys(folders).find((id) => path.relative(folders[id], dir) === '');
    const id = known ?? crypto.randomBytes(9).toString('base64url');
    if (!known) write({ ...folders, [id]: path.resolve(dir) });
    return info(id);
  });

  handle('info', (_event, id) => {
    try {
      return info(id);
    } catch {
      return null;
    }
  });
  handle('list', (_event, id) => folderOf(id).list());
  handle('read', (_event, id, rel) => folderOf(id).read(rel));
  handle('importable', (_event, id) => folderOf(id).importable());
  handle('read-importable', (_event, id, rel) => folderOf(id).readImportable(rel));
  handle('attachable', (_event, id) => folderOf(id).attachable());
  handle('read-attachable', (_event, id, rel) => folderOf(id).readAttachable(rel));
  handle('save', (_event, id, rel, bytes, was) => folderOf(id).save(rel, bytes, was));
  /** Opens the file in Word, or whatever opens Word files here. */
  handle('open', async (_event, id, rel) => {
    const abs = folderOf(id).locate(rel);
    if (!fs.existsSync(abs)) throw new Error('gone: the file is no longer there');
    const problem = await shell.openPath(abs);
    if (problem) throw new Error(`not-opened: ${problem}`);
  });
  handle('reveal', async (_event, id) => {
    await shell.openPath(folderOf(id).root);
  });
}

module.exports = { install };
