'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, Menu, dialog, ipcMain, net, powerMonitor, protocol, session, shell, webContents } = require('electron');
const desktopConfig = require('../desktop.config.json');
const sites = require('./sites');
const siteUpdates = require('./site-updates');
const network = require('./network');
const policy = require('./policy');
const permissions = require('./permissions');
const screenPicker = require('./screen-picker');
const { createSettler } = require('./settle');
const { Tools } = require('./tools');
const { createAppUpdater, githubLatestRelease } = require('./app-update');
const databases = require('./db');
const localApi = require('./local-api');
const { createWordPlugin } = require('./word-plugin');
const { createWordBridge } = require('./word-bridge');
const { createAppSettings } = require('./app-settings');
const { createMcp } = require('./mcp');
const { createPageTools } = require('./page-tools');
const { createClewTools, offText } = require('./clew-tools');
const { createAsk } = require('./ask-page');
const { createReopenNote } = require('./reopen-note');
const { mcpSetups, stdioScript } = require('./mcp-setup');
const { createYaqatwTools } = require('./yaqatw-tools');
const tabsModule = require('./tabs');

const PARTITION = 'persist:alefa';
// The host page of Word windows (src/word-host/), on an origin of its own.
const WORD_SCHEME = 'clew-word';
protocol.registerSchemesAsPrivileged([{ scheme: WORD_SCHEME, privileges: { standard: true, secure: true } }]);
const SMOKE = process.argv.includes('--smoke');
// A smoke run has a profile of its own: the default one is the installed app's (`%APPDATA%\Clew`),
// with the person's vaults in its storage, and is locked while that app runs. Older smoke
// profiles go; one still in use by another run stays (its files are held open).
if (SMOKE && !app.commandLine.hasSwitch('user-data-dir')) {
  const tmp = require('node:os').tmpdir();
  for (const name of fs.readdirSync(tmp).filter((n) => n.startsWith('clew-smoke-profile-'))) {
    try {
      fs.rmSync(path.join(tmp, name), { recursive: true, force: true, maxRetries: 0 });
    } catch {
      // held by a run still going
    }
  }
  app.setPath('userData', path.join(tmp, `clew-smoke-profile-${process.pid}`));
}
// Started at login: the tray only, no window until asked for.
const HIDDEN = process.argv.includes('--hidden');
// The tools (tray, audio server) stay out of the smoke run unless asked for: it would bind the
// audio server's port, which a running Clew or the standalone tools may hold. CLEW_TOOLS=0 keeps
// them out of any run (a second Clew for tests, beside the one in use).
const WITH_TOOLS = (!SMOKE || process.env.CLEW_SMOKE_TOOLS === '1') && process.env.CLEW_TOOLS !== '0';
// Newer builds of the sites (src/site-updates.js): the installed app only, never dev or smoke
// runs, unless CLEW_SITE_UPDATES=1 asks for them.
const SITE_UPDATES =
  !SMOKE && !sites.DEV && !process.env.CLEW_DESKTOP_SITES && (app.isPackaged || process.env.CLEW_SITE_UPDATES === '1');

// Updates of the app itself (src/app-update.js): the installed app only.
const APP_UPDATES = app.isPackaged && !SMOKE && process.env.CLEW_APP_UPDATES !== '0';

// Clew in tabs in the main window (`src/tabs`): Windows for now; CLEW_TABS=0 or 1 overrides.
const TABS = tabsModule.tabsWanted();
if (TABS) tabsModule.disableNativeOcclusion();

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;
/** The main window's tabs (`src/tabs`), when it holds them. */
let tabs = null;
/** The main window's Clew page: the first tab's, or the window's own without tabs. */
const mainContents = () => (tabs ? tabs.main() : mainWindow?.webContents) ?? null;
/**
 * The page a menu command is for: the one with the keyboard (a popup, DevTools, a tab), else the
 * tab in front when the main window is chosen (its own page is only the tab strip).
 */
function commandTarget(win) {
  const focused = webContents.getFocusedWebContents();
  if (focused && !focused.isDestroyed() && focused !== mainWindow?.webContents) return focused;
  if (tabs && win && win === mainWindow) return tabs.active();
  return win?.webContents ?? null;
}
let appSession = null;
let tools = null;
let quitting = false;
/** The sites' encrypted databases (`src/db`), when they work here. */
const DB = databases.probe();
let db = null;
/** The local API for programs on this computer (`src/local-api.js`). */
let api = null;
/** Yaqatw for Word, the Word template the app installs (`src/word-plugin.js`); Windows only. */
let wordPlugin = null;

/** The app's own preferences (`app-settings.js`); made once the profile folder is known. */
let appSettings = null;
const settingsNow = () => appSettings?.get() ?? require('./app-settings').DEFAULTS;

/** DevTools in the View menu: always in a development run, else when Settings › General allows. */
function devToolsAllowed() {
  return !app.isPackaged || settingsNow().devTools;
}

/** Settings › General's switch: the menu follows, and turning it off closes any open DevTools. */
function setDevTools(on) {
  const next = appSettings.set({ devTools: Boolean(on) });
  if (!devToolsAllowed()) {
    const pages = [...BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.webContents), ...(tabs?.contents() ?? [])];
    for (const c of pages) {
      if (!c.isDestroyed() && c.isDevToolsOpened()) c.closeDevTools();
    }
  }
  buildMenu();
  return appSnapshot(next);
}

/** What Settings › General shows of the app's own preferences. */
function appSnapshot(s = settingsNow()) {
  return { devTools: s.devTools, devToolsAlways: !app.isPackaged };
}

// ---------------------------------------------------------------------------------------------
// Clew's folder (`folder-ipc.js`, `folder-location.js`): where it is, a cloud drive syncing it,
// moving it.

/** Clew's folder (`folder-ipc.js`), once the app is ready. */
let folder = null;
const folderLocation = require('./folder-location');

function defaultFolderRoot() {
  return path.join(app.getPath('documents'), 'Clew');
}

function folderRoot() {
  if (process.env.CLEW_FOLDER_ROOT) return process.env.CLEW_FOLDER_ROOT;
  if (SMOKE) return path.join(require('node:os').tmpdir(), `clew-smoke-folder-${process.pid}`);
  return settingsNow().folderRoot || defaultFolderRoot();
}

/** What Settings › General shows. */
function folderSnapshot() {
  const root = folder?.root ?? folderRoot();
  return {
    root,
    synced: folderLocation.syncedBy(root),
    fixed: Boolean(process.env.CLEW_FOLDER_ROOT) || SMOKE,
    isDefault: folderLocation.samePath(root, defaultFolderRoot()),
  };
}

function folderDialog(opts) {
  const parent = BrowserWindow.getFocusedWindow() ?? (mainWindow?.isVisible() ? mainWindow : null);
  const all = { title: app.name, noLink: true, ...opts };
  return parent ? dialog.showMessageBox(parent, all) : dialog.showMessageBox(all);
}

/** Settings › General › Move…: picks a place, says what will happen, moves, reloads Clew. */
async function moveClewFolder() {
  const snap = folderSnapshot();
  if (snap.fixed) throw new Error('The folder is set by CLEW_FOLDER_ROOT in this run.');
  const parent = BrowserWindow.getFocusedWindow() ?? undefined;
  const picked = await dialog.showOpenDialog(parent, {
    title: 'Choose where Clew’s folder goes',
    buttonLabel: 'Move here',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (picked.canceled || !picked.filePaths[0]) return folderSnapshot();
  let target;
  try {
    target = await folderLocation.moveTarget(snap.root, picked.filePaths[0]);
  } catch (err) {
    await folderDialog({ type: 'warning', message: 'Clew’s folder cannot go there.', detail: err.message });
    return folderSnapshot();
  }
  const syncedThere = folderLocation.syncedBy(target);
  const { response } = await folderDialog({
    type: 'question',
    message: 'Move Clew’s folder?',
    detail:
      `From ${snap.root}\nTo ${target}\n\nEverything in it is copied, checked, then removed from the old place. ` +
      'Clew’s window reloads afterwards.' +
      (syncedThere ? `\n\nThe new place is in ${syncedThere} too: the files’ names and sizes will be seen there.` : ''),
    buttons: ['Move', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return folderSnapshot();
  try {
    await settle(appContents());
    const result = await folder.moveTo(target);
    appSettings.set({
      folderRoot: folderLocation.samePath(target, defaultFolderRoot()) ? '' : target,
      folderWarned: syncedThere ? target : '',
    });
    // Every Clew page, every tab, reads the folder from its new place.
    for (const page of tabs ? tabs.contents() : [mainContents()]) reloadSettled(page);
    await folderDialog({
      type: 'info',
      message: 'Clew’s folder was moved.',
      detail:
        `${result.files} file${result.files === 1 ? '' : 's'} now in ${target}.` +
        (result.leftBehind ? `\n\nThe old folder could not be removed: ${result.leftBehind}. Remove it yourself once Clew is closed.` : ''),
    });
  } catch (err) {
    await folderDialog({ type: 'warning', message: 'Clew’s folder was not moved.', detail: `Nothing was removed. ${err.message}` });
  }
  tools?.send('tools:folder', folderSnapshot());
  return folderSnapshot();
}

/**
 * Once per place: Clew's folder is in a cloud drive. Said when Clew's window first shows, only if
 * the folder exists (Clew made its copy there), never in a smoke run or with CLEW_FOLDER_ROOT.
 */
async function warnSyncedFolder() {
  const snap = folderSnapshot();
  if (snap.fixed || !snap.synced || !fs.existsSync(snap.root)) return;
  if (folderLocation.samePath(settingsNow().folderWarned || '/', snap.root)) return;
  appSettings.set({ folderWarned: snap.root });
  const { response } = await folderDialog({
    type: 'info',
    message: `Clew’s folder is in ${snap.synced}.`,
    detail:
      `Clew keeps an encrypted copy of each vault in ${snap.root}. What the files hold stays encrypted, ` +
      `but ${snap.synced} sees their names, sizes and times, and keeps its own history of them.\n\n` +
      'You can move the folder now, or later in Settings › General.',
    buttons: ['Move it…', 'Keep it there'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0) await moveClewFolder();
}

// ---------------------------------------------------------------------------------------------
// Remove all Clew data from this computer (Settings › General; `wipe.js`, `zip-aes.js`): an
// encrypted backup first if asked, then the app quits and a helper deletes.

const wipe = require('./wipe');
const zipAes = require('./zip-aes');
const MIN_BACKUP_PASSPHRASE = 10;

/** electron-updater's downloads (`<package name>-updater` in the system's cache folder). */
function updaterCacheDir() {
  if (!app.isPackaged) return null;
  const name = `${require('../package.json').name}-updater`;
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || app.getPath('appData'), name);
  if (process.platform === 'darwin') return path.join(app.getPath('home'), 'Library', 'Caches', name);
  return path.join(process.env.XDG_CACHE_HOME || path.join(app.getPath('home'), '.cache'), name);
}

function wipeWhere() {
  return { profile: app.getPath('userData'), folder: folder.root, updaterCache: updaterCacheDir() };
}

/** What Settings shows before asking: what goes, with sizes, and what stays. */
async function wipePlan() {
  /** A short label each, shown in one line; the detail goes in that line's tooltip. */
  const kept = [{ label: 'your own files', detail: 'Your Word documents and other files of your own.' }];
  const toolsSettings = tools?.snapshot().settingsFile;
  if (toolsSettings) {
    kept.push({
      label: 'the audio server’s settings',
      detail: `The audio server’s settings, shared with the standalone Clew tools: ${toolsSettings}`,
    });
  }
  kept.push({ label: 'the app itself', detail: 'The app itself: uninstall it from the system’s settings.' });
  return {
    items: await wipe.plan(wipeWhere()),
    kept,
    word: Boolean(wordPlugin?.status().installed),
    minPassphrase: MIN_BACKUP_PASSPHRASE,
    smoke: SMOKE,
  };
}

function wipeProgress(p) {
  tools?.send('tools:wipe', p);
}

function within(p, places) {
  return places.some((place) => place && folderLocation.inside(p, place));
}

/**
 * @param {{ includeFolder: boolean, passphrase: string | null }} opts  no passphrase: no backup
 * @returns {Promise<{ status: 'cancelled' | 'refused' | 'quitting', message?: string }>}
 */
async function wipeData({ includeFolder, passphrase }) {
  if (SMOKE) throw new Error('not in a smoke run');
  const where = wipeWhere();
  const places = [where.profile, includeFolder ? where.folder : null, where.updaterCache].filter(Boolean);
  const parent = BrowserWindow.getFocusedWindow() ?? undefined;

  // The backup: a passphrase that opens everywhere, a place that survives the removal.
  let backupFile = null;
  if (passphrase !== null) {
    const problem =
      zipAes.passphraseProblem(passphrase) ??
      (passphrase.length < MIN_BACKUP_PASSPHRASE ? `use at least ${MIN_BACKUP_PASSPHRASE} characters` : null);
    if (problem) return { status: 'refused', message: `Passphrase: ${problem}.` };
    const day = new Date().toISOString().slice(0, 10);
    const saved = await dialog.showSaveDialog(parent, {
      title: 'Save the backup',
      defaultPath: path.join(app.getPath('documents'), `Clew backup ${day}.zip`),
      filters: [{ name: 'Encrypted zip', extensions: ['zip'] }],
    });
    if (saved.canceled || !saved.filePath) return { status: 'cancelled' };
    backupFile = saved.filePath;
    if (within(backupFile, places)) {
      return { status: 'refused', message: 'The backup cannot go into a folder that is being removed: choose another place.' };
    }
  }

  const { response } = await folderDialog({
    type: 'warning',
    message: 'Remove all Clew data from this computer?',
    detail:
      `${places.join('\n')}\n\n` +
      (backupFile ? `A backup goes to ${backupFile} first, and is checked before anything is removed.\n\n` : 'No backup is made.\n\n') +
      'Clew closes, then the folders above are deleted. This cannot be undone.',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return { status: 'cancelled' };

  // Word's template first: Word holding it open stops everything here, with nothing changed.
  if (wordPlugin?.status().installed) {
    try {
      await wordPlugin.remove();
    } catch (err) {
      return { status: 'refused', message: err.message };
    }
  }

  // The pages write out and unload; the Settings window stays to show the progress.
  wipeProgress({ phase: 'closing' });
  await settle(appContents());
  const settingsWin = tools?.settingsWin;
  // The other windows, then the main window's tabs but its first (`src/tabs`), close.
  const closed =
    (await closeWindows((w) => w !== mainWindow && w !== settingsWin)) && (tabs ? await tabs.closeExtra() : true);
  let unloaded = closed;
  const page = mainContents();
  if (closed && mainWindow && !mainWindow.isDestroyed() && page) {
    await page.loadURL('about:blank').catch(() => {});
    unloaded = page.getURL() === 'about:blank';
    if (unloaded) mainWindow.hide();
  }
  if (!unloaded) {
    wipeProgress({ phase: 'idle' });
    return { status: 'cancelled', message: 'A page was kept open: nothing was removed.' };
  }
  await wordBridge.closeAll();
  await api?.close();
  await db?.stop();
  await tools?.stop();
  await appSession.flushStorageData?.();

  if (backupFile) {
    try {
      wipeProgress({ phase: 'listing' });
      const { entries, skipped } = await wipe.backupEntries({ profile: where.profile, folder: includeFolder ? where.folder : null });
      entries.unshift({
        name: 'README.txt',
        data: Buffer.from(
          wipe.backupReadme({
            profile: where.profile,
            folder: includeFolder ? where.folder : null,
            made: new Date().toString(),
            appVersion: app.getVersion(),
            skipped,
          }),
        ),
      });
      const written = await zipAes.writeZip(backupFile, entries, passphrase, {
        onProgress: (p) => wipeProgress({ phase: 'backup', ...p }),
      });
      wipeProgress({ phase: 'checking' });
      await zipAes.verifyZip(backupFile, passphrase);
      console.log(`[wipe] backup ${backupFile}: ${written.entries} entries, ${written.bytes} bytes; left out: ${skipped.join(', ') || 'none'}`);
    } catch (err) {
      await folderDialog({
        type: 'error',
        message: 'The backup failed: nothing was removed.',
        detail: `${err.message}\n\nClew starts again.`,
      });
      app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--hidden') });
      readyToQuit = leaving = quitting = true;
      app.quit();
      return { status: 'refused', message: err.message };
    }
  }

  // Nothing of the app's comes back: no start at login (the installed app's: a development run
  // never registers, and must not touch the installed app's entry), no update on the way out.
  if (app.isPackaged) {
    try {
      require('./tools').setLoginItem(false);
    } catch {
      /* not registered */
    }
  }
  appUpdater.skipInstallOnQuit();

  const os = require('node:os');
  const stamp = `${process.pid}-${Date.now()}`;
  const helper = path.join(os.tmpdir(), `clew-remove-${stamp}.js`);
  const job = path.join(os.tmpdir(), `clew-remove-${stamp}.json`);
  fs.writeFileSync(helper, wipe.HELPER);
  fs.writeFileSync(
    job,
    JSON.stringify({ pid: process.pid, paths: places, log: path.join(os.tmpdir(), `clew-removed-${stamp}.log`), notify: true }),
  );
  require('node:child_process')
    .spawn(process.execPath, [helper, job], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    .unref();
  wipeProgress({ phase: 'quitting' });
  readyToQuit = leaving = quitting = true;
  setTimeout(() => app.quit(), 300);
  return { status: 'quitting' };
}

/** Asks pages to write out what they still hold, and waits for it (`settle.js`). */
const settle = createSettler(ipcMain);

/**
 * The app's own pages: the main window's (or its tabs'), its in-app popups, not the Settings
 * window. The tab strip has a session of its own and is left out.
 */
function appContents() {
  return [...BrowserWindow.getAllWindows().map((w) => w.webContents), ...(tabs?.contents() ?? [])].filter(
    (c) => c && !c.isDestroyed() && c.session === appSession,
  );
}

/** Reloads a page once it has written out what it holds. */
function reloadSettled(contents, ignoreCache = false) {
  if (!contents || contents.isDestroyed()) return;
  const reload = () => {
    if (contents.isDestroyed()) return;
    if (ignoreCache) contents.reloadIgnoringCache();
    else contents.reload();
  };
  if (contents.session === appSession) settle([contents]).then(reload);
  else reload();
}

const preloadArg = `--alefa-desktop=${encodeURIComponent(
  JSON.stringify({ version: app.getVersion(), origins: sites.origins, folderOrigin: sites.main.origin, db: DB, tabs: TABS }),
)}`;

/** The webPreferences every app window and in-app popup gets. */
function webPreferences() {
  return {
    session: appSession,
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    // The preload also runs in frames (it exposes nothing to non-bundled origins), so a
    // yaqatw frame inside Clew sees `window.alefaDesktop` too.
    nodeIntegrationInSubFrames: true,
    additionalArguments: [preloadArg],
  };
}

function childWindowOptions() {
  return { autoHideMenuBar: true, webPreferences: webPreferences() };
}

// ---------------------------------------------------------------------------------------------
// Site updates

const siteUpdatesDir = () => path.join(app.getPath('userData'), 'site-updates');
/** name → build info of a newer build, downloaded and used from the next start. */
const waiting = new Map();

/** At start, before anything is served: a newer downloaded build replaces the installer's. */
function activateSiteUpdates() {
  for (const site of sites.list) {
    try {
      const active = siteUpdates.activate(siteUpdatesDir(), site.name, sites.buildInfo(site), app.getVersion());
      if (active) {
        site.root = active.root;
        console.log(`[updates] ${site.name}: using ${active.id} (downloaded update)`);
      }
    } catch (err) {
      console.warn(`[updates] ${site.name}: ${err.message}`);
    }
  }
}

/** The last check: when, whether one is running, and per site `{ status, id?, minDesktop?, error? }`. */
const lastCheck = { at: null, results: {} };
let checking = null;

const appUpdater = createAppUpdater({
  enabled: APP_UPDATES,
  onChange: () => updatesChanged(),
  // macOS builds carry no Developer ID signature, so they cannot install an update: they say
  // which release is the latest, and the person downloads it (src/app-update.js, "tell only").
  ...(process.platform === 'darwin'
    ? { currentVersion: app.getVersion(), latestRelease: () => githubLatestRelease('yaqalab/clew-desktop', net.fetch) }
    : {}),
});

/** What Settings › General shows. */
function updatesSnapshot() {
  return {
    enabled: SITE_UPDATES,
    app: { current: app.getVersion(), ...appUpdater.snapshot() },
    checking: Boolean(checking),
    checkedAt: lastCheck.at,
    // Where to get the app by hand when updates do not work (Settings › General).
    releasesUrl: `${REPO_URL}/releases/latest`,
    intervalHours: desktopConfig.siteUpdates.intervalHours || 4,
    sites: sites.list.map((site) => {
      const info = sites.buildInfo(site);
      const next = waiting.get(site.name);
      return {
        name: site.name,
        host: site.host,
        version: info?.version ?? null,
        commit: info?.commit ?? null,
        committedAt: info?.committedAt ?? null,
        builtAt: info?.builtAt ?? null,
        from: site.root.startsWith(siteUpdatesDir()) ? 'update' : 'installer',
        waiting: next ? { version: next.version ?? null, commit: next.commit, committedAt: next.committedAt } : null,
        last: lastCheck.results[site.name] ?? null,
      };
    }),
  };
}

function updatesChanged() {
  buildMenu();
  tools?.updateTray();
  tools?.send('tools:updates', updatesSnapshot());
}

/** Checks every site; a check asked for while one runs joins it. */
function checkSiteUpdates() {
  if (!SITE_UPDATES) return Promise.resolve();
  if (!checking) {
    checking = runSiteUpdateCheck().finally(() => {
      checking = null;
      updatesChanged();
    });
    updatesChanged();
  }
  return checking;
}

async function runSiteUpdateCheck() {
  // The live sites, through the default session: it is not diverted to the bundled files.
  const base = process.env.CLEW_SITE_UPDATES_BASE;
  for (const site of sites.list) {
    let result;
    try {
      const current = waiting.get(site.name) ?? sites.buildInfo(site);
      const r = await siteUpdates.check(siteUpdatesDir(), site.name, {
        at: base ? `${base}/${site.name}/desktop` : `${site.origin}/desktop`,
        appVersion: app.getVersion(),
        current,
        fetchImpl: (url, opts) => net.fetch(url, opts),
        keys: desktopConfig.siteUpdates.publicKeys || [],
        requireSignature: Boolean(desktopConfig.siteUpdates.requireSignature),
      });
      result = { status: r.status, id: r.build?.id, minDesktop: r.build?.minDesktop, signed: r.build?.signed ?? null };
      if (r.status === 'ready') {
        waiting.set(site.name, r.info);
        console.log(`[updates] ${site.name}: ${r.build.id} downloaded, used from the next start`);
      } else if (r.status === 'needs-app') {
        console.log(`[updates] ${site.name}: ${r.build.id} needs Clew Desktop ${r.build.minDesktop}`);
      }
    } catch (err) {
      result = { status: 'error', error: err.message };
      console.warn(`[updates] ${site.name}: ${err.message}`);
    }
    lastCheck.results[site.name] = result;
  }
  lastCheck.at = new Date().toISOString();
}

/** The sites and the app itself, side by side. */
function checkAllUpdates() {
  return Promise.all([checkSiteUpdates(), appUpdater.check()]).then(updatesSnapshot);
}

function startUpdates() {
  const hours = desktopConfig.siteUpdates.intervalHours || 4;
  if (SITE_UPDATES) setTimeout(checkSiteUpdates, 15000);
  if (APP_UPDATES) setTimeout(() => appUpdater.check(), 30000);
  setInterval(checkAllUpdates, hours * 3600 * 1000);
}

/** "Restart to update", in the Help menu and the tray, once an update is waiting. */
function restartItems() {
  if (!waiting.size && !appUpdater.ready()) return [];
  return [{ label: 'Restart to update', click: () => restartApp() }, { type: 'separator' }];
}

/** Help › Check for updates: Settings › General shows the check and its result. */
function checkFromMenu() {
  tools?.openSettings('general');
  checkAllUpdates();
}

/**
 * The pages write out what they hold and the tools stop, as on any quit, and only then does the
 * app start again: a downloaded release's installer does it (it closes whatever is still open, and
 * the new version picks up the site updates already downloaded), else Electron. Not before: a page
 * the user keeps (Stay) cancels the restart, and a later quit must not start the app again.
 */
function restartApp() {
  if (leaving) return;
  leaving = true;
  quitting = true;
  leaveApp(() => {
    if (appUpdater.install()) return;
    app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--hidden') });
    app.quit();
  });
}

// A restart a paired program asked for (`clew-tools.js`): the user may be away from the computer,
// so nothing waits for an answer there.

/** Long enough for the program to get its answer before the local API stops. */
const PROGRAM_RESTART_MS = 1500;
/** The one under way: `{ at, by }`. */
let programRestart = null;
/** What came of the last one: `{ at, by, done, why? }`. */
let lastProgramRestart = null;
/** The vault that was open before it, told to Clew's page once (`programs:reopen`). */
let vaultToReopen = null;
/** The tab yaqatw was in, loaded again even behind another (`tabs.restore`). */
let yaqatwTab = null;
let reopenNote = null;

async function restartForProgram(by, vaultId) {
  programRestart = { at: Date.now(), by };
  try {
    // yaqatw may be parked behind another screen of its tab: that tab goes back to it first. A
    // page that does not know the question has it on screen, or is from before.
    const top = yaqatwTools.find();
    const page = top ? webContents.fromFrame(top) ?? null : null;
    if (page) await askPage(page, 'showYaqatw').catch(() => {});
    // Before anything closes: a disk that refuses it is said to the program, and nothing restarts.
    reopenNote.write({ vaultId, tab: page ? tabs?.placeOf(page) ?? null : null, by });
  } catch (err) {
    programRestart = null;
    throw err;
  }
  console.log(`[mcp] ${by} asked for a restart`);
  setTimeout(restartApp, PROGRAM_RESTART_MS);
}

/** A page kept the app from closing: the program is told when it asks (`clew_updates`). */
function programRestartRefused(why) {
  console.warn(`[mcp] the restart ${programRestart.by} asked for did not happen: ${why}`);
  lastProgramRestart = { ...programRestart, done: false, why };
  programRestart = null;
  reopenNote.clear();
}

/** At start: whether a program asked for it, and what was open then. */
function startedForProgram() {
  reopenNote = createReopenNote(path.join(app.getPath('userData'), 'restart.json'));
  const note = reopenNote.take();
  if (!note) return;
  vaultToReopen = note.vaultId;
  yaqatwTab = note.tab;
  lastProgramRestart = { at: note.at, by: note.by, done: true };
}

ipcMain.handle('programs:reopen', (event) => {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || frame.origin !== sites.main.origin) return null;
  const id = vaultToReopen;
  vaultToReopen = null;
  return id;
});

// ---------------------------------------------------------------------------------------------
// About

function aboutText() {
  const lines = [
    `Version ${app.getVersion()}`,
    `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    '',
  ];
  for (const site of sites.list) {
    const info = sites.buildInfo(site);
    if (sites.DEV) lines.push(`${site.name}: dev server ${site.devUrl}`);
    else if (!info) lines.push(`${site.name}: no build info`);
    else {
      lines.push(
        `${site.name}${info.version ? ` ${info.version}` : ''} (${site.host})`,
        `  ${info.ref} @ ${info.commit.slice(0, 12)}${info.dirty ? ' (local changes)' : ''}`,
        `  built ${info.builtAt}${site.root.startsWith(siteUpdatesDir()) ? ' (update)' : ' (installer)'}`,
      );
    }
    const next = waiting.get(site.name);
    if (next) {
      const v = next.version ? `${next.version} (${next.commit.slice(0, 12)})` : next.commit.slice(0, 12);
      lines.push(`  update ready: ${v}, used from the next start`);
    }
  }
  return lines.join('\n');
}

function showAbout() {
  const opts = { type: 'info', title: `About ${app.name}`, message: app.name, detail: aboutText() };
  return mainWindow ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts);
}

function fromBundledFrame(event) {
  return sites.isBundledOrigin(event.senderFrame?.origin);
}

ipcMain.handle('alefa:about', (event) => {
  if (!fromBundledFrame(event)) throw new Error('not allowed');
  return showAbout().then(() => undefined);
});

/**
 * Ctrl+wheel and a trackpad's pinch, from the preload (`src/preload.js`) once the page let the
 * wheel go: one menu step (0.5 of Chromium's zoom level, about 10 %), inside Chrome's own range.
 * Not Electron's `zoom-changed`: that is raised even for a wheel the page took for itself (over
 * Clew's editor text, which zooms only the text), and twice for one notch elsewhere (measured
 * on Electron 45.3.2).
 */
ipcMain.on('alefa:wheel-zoom', (event, direction) => {
  if (!fromBundledFrame(event) || (direction !== 1 && direction !== -1)) return;
  const contents = event.sender;
  const level = contents.getZoomLevel() + direction * 0.5;
  contents.setZoomLevel(Math.min(5, Math.max(-3, level)));
});

ipcMain.handle('alefa:build-info', (event) => {
  if (!fromBundledFrame(event)) throw new Error('not allowed');
  return Object.fromEntries(sites.list.map((s) => [s.name, sites.buildInfo(s)]));
});

// ---------------------------------------------------------------------------------------------
// Text recognition (src/ocr.js), for Clew's import of a scanned PDF: Clew draws each page and
// sends it here, then asks for the PDF with its text layer. Clew's origin only.

let ocrEngine = null;

function fromClew(event) {
  return event.senderFrame?.origin === sites.main.origin;
}

ipcMain.handle('alefa:ocr-page', (event, png, langs) => {
  if (!fromClew(event)) throw new Error('not allowed');
  if (!(png instanceof Uint8Array) || png.length === 0) throw new Error('no page image');
  const ocr = require('./ocr');
  ocrEngine ??= ocr.createOcr({ cacheDir: ocr.cacheDirIn(app.getPath('userData')) });
  return ocrEngine.recognize(png, langs);
});

ipcMain.handle('alefa:ocr-pdf', (event, pdf, pages) => {
  if (!fromClew(event)) throw new Error('not allowed');
  if (!(pdf instanceof Uint8Array) || pdf.length === 0) throw new Error('no PDF');
  return require('./ocr').addTextLayer(pdf, Array.isArray(pages) ? pages : []);
});

// The document is done (or stopped): Tesseract's worker goes until the next one.
ipcMain.handle('alefa:ocr-done', async (event) => {
  if (!fromClew(event)) throw new Error('not allowed');
  const engine = ocrEngine;
  ocrEngine = null;
  await engine?.close();
});

// ---------------------------------------------------------------------------------------------
// Local API

/** `CLEW_LOCAL_API_PORT`, or the fixed port programs expect. */
function localApiPort() {
  const n = Number(process.env.CLEW_LOCAL_API_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : localApi.DEFAULT_PORT;
}

/**
 * A program on this computer asks to pair. The question closes by itself when the program gives
 * up or the wait times out (`signal`). The name is the program's own: shown, never trusted.
 */
async function approveLocalClient({ name, signal }) {
  // The program asking is usually in front (Word) and Clew behind, or in the tray, and Windows
  // keeps a program behind from coming forward. The one in front allows it first (the Word
  // template calls AllowSetForegroundWindow with the pid from /v1/hello); then a window of
  // Clew's takes the front and holds the question: Clew's own window when it is open, else a
  // tiny always-on-top one.
  const shown = mainWindow?.isVisible() && !mainWindow.isMinimized();
  const holder = shown
    ? null
    : new BrowserWindow({
        width: 1,
        height: 1,
        frame: false,
        transparent: true,
        resizable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        title: app.name,
      });
  const parent = holder ?? mainWindow;
  if (holder) {
    holder.center();
    holder.show();
  }
  parent.focus();
  parent.flashFrame(true);
  const opts = {
    type: 'question',
    title: app.name,
    message: `Allow “${name}” to connect to ${app.name}?`,
    detail:
      'A program on this computer is asking to connect. Allow it only if you have just set up ' +
      'a program you trust and it told you to confirm here.',
    buttons: ['Allow', 'Don’t allow'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal,
  };
  try {
    const { response } = await dialog.showMessageBox(parent, opts);
    const yes = response === 0 && !signal.aborted;
    // Settings lists the connected programs: the new one is added once this has returned.
    if (yes) setTimeout(wordChanged, 100);
    return yes;
  } finally {
    if (holder) holder.destroy();
    else if (!mainWindow?.isDestroyed()) mainWindow.flashFrame(false);
  }
}

// MCP: yaqatw's tools for the programs the user paired (src/mcp.js), from the yaqatw of the
// page in front, else of any page (src/yaqatw-tools.js).
const appPages = () =>
  [webContents.getFocusedWebContents(), tabs?.active(), ...webContents.getAllWebContents()].filter(
    (c) => c && appSession && c.session === appSession,
  );
const askPage = createAsk(ipcMain);
/** Clew's page in front, else its first: every tab has the same vault open. */
const clewPage = () => {
  const pages = tabs ? [tabs.active(), tabs.main()] : [mainContents()];
  return pages.find((c) => c && !c.isDestroyed() && !c.isLoadingMainFrame()) ?? null;
};
/** Clew's pages that answer, the one `clewPage` gives first. */
const clewPages = () => {
  const first = clewPage();
  const origin = sites.main.origin;
  const others = appPages().filter((c) => !c.isDestroyed() && !c.isLoadingMainFrame() && c.getURL().startsWith(`${origin}/`));
  return first ? [...new Set([first, ...others])] : [];
};
/** What programs may do in Clew itself (`clew-tools.js`), and the setting that keeps each. */
const MCP_MAY = { restart: 'mcpRestart', settings: 'mcpSettings', manuscripts: 'mcpManuscripts' };
const mcpMay = (what) => Object.hasOwn(MCP_MAY, what) && settingsNow()[MCP_MAY[what]] === true;
const clewTools = createClewTools({
  allowed: mcpMay,
  page: createPageTools({
    known: (may) => Object.hasOwn(MCP_MAY, String(may)),
    allowed: mcpMay,
    offText,
    pages: clewPages,
    ask: askPage,
    downloads: () => app.getPath('downloads'),
    remember: seenTools('clew-tools.json'),
  }),
  updates: updatesSnapshot,
  check: checkAllUpdates,
  ask: (method, args) => askPage(clewPage(), method, args),
  busy: () => ({ leaving: leaving || programRestart !== null, words: wordWindows.size, calls: mcp.calls() }),
  restart: restartForProgram,
  last: () => lastProgramRestart,
});
/** A list of tools as it was last given, for the first moments of the next start. */
function seenTools(name) {
  const file = () => path.join(app.getPath('userData'), 'local-api', name);
  return {
    read() {
      try {
        return JSON.parse(fs.readFileSync(file(), 'utf8'));
      } catch {
        return null;
      }
    },
    write(list) {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      fs.writeFileSync(`${file()}.tmp`, JSON.stringify(list));
      fs.renameSync(`${file()}.tmp`, file());
    },
  };
}
const yaqatwTools = createYaqatwTools({ origin: sites.list.find((s) => s.name === 'yaqatw')?.origin, pages: appPages });
const mcp = createMcp({
  own: clewTools,
  remember: seenTools('yaqatw-tools.json'),
  version: app.getVersion(),
  yaqatw: yaqatwTools,
  // Off until the user turns it on (Settings › General).
  enabled: () => settingsNow().mcp,
});

/** What Settings › General shows of MCP: the switches and the address. */
function mcpSnapshot() {
  const port = api?.status().port || localApiPort();
  const may = Object.fromEntries(Object.keys(MCP_MAY).map((what) => [what, mcpMay(what)]));
  return { on: settingsNow().mcp, ...may, url: `http://127.0.0.1:${port}/mcp` };
}

function setMcpMay(what, on) {
  if (Object.hasOwn(MCP_MAY, what)) appSettings.set({ [MCP_MAY[what]]: Boolean(on) });
  return mcpSnapshot();
}

function setMcp(on) {
  appSettings.set({ mcp: Boolean(on) });
  return mcpSnapshot();
}

/**
 * Settings › General › Pair a program: the user, at this computer, pairs a program by its name.
 * Its token is given once, in the setups to copy, and never kept (only its hash is).
 */
function pairMcpProgram(name) {
  const clean = localApi.cleanName(name);
  if (!clean) throw new Error('Type the program’s name (at most 60 characters).');
  if (!api) throw new Error('Clew’s connection for programs is not running: restart Clew.');
  const { token } = api.clients.add(clean);
  console.log(`[local-api] paired "${clean}" from Settings`);
  wordChanged();
  const port = api.status().port || localApiPort();
  return {
    name: clean,
    ...mcpSetups({
      name: clean,
      token,
      port,
      defaultPort: localApi.DEFAULT_PORT,
      command: process.execPath,
      script: stdioScript(__dirname),
    }),
  };
}

async function startLocalApi() {
  const dir = SMOKE
    ? path.join(require('node:os').tmpdir(), `clew-smoke-local-api-${process.pid}`)
    : path.join(app.getPath('userData'), 'local-api');
  api = localApi.createLocalApi({
    port: SMOKE ? 0 : localApiPort(),
    clients: localApi.createClients(path.join(dir, 'clients.json')),
    approve: approveLocalClient,
    routes: { ...wordBridge.routes, '/mcp': mcp.route },
  });
  try {
    const port = await api.listen();
    console.log(`[local-api] on http://127.0.0.1:${port}`);
  } catch {
    console.warn(`[local-api] not started: ${api.status().error}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Word windows: yaqatw working on a Word document, through Yaqatw for Word (src/word-bridge.js,
// src/word-host/). One window per document; closing it ends the session, and a document closed
// in Word says so in its window.

const WORD_HOST_DIR = path.join(__dirname, 'word-host');
const WORD_HOST_FILES = {
  'index.html': 'text/html',
  'host.js': 'text/javascript',
  'figures.js': 'text/javascript',
  'host.css': 'text/css',
  'colors.js': 'text/javascript',
  'picker.html': 'text/html',
  'picker.js': 'text/javascript',
  'picker.css': 'text/css',
  'insert.html': 'text/html',
  'insert.js': 'text/javascript',
  'info.html': 'text/html',
  'info.js': 'text/javascript',
  'form.html': 'text/html',
  'form.js': 'text/javascript',
  'relate.html': 'text/html',
  'relate.js': 'text/javascript',
  'review.html': 'text/html',
  'review.js': 'text/javascript',
};
const WORD_HOST_URL = `${WORD_SCHEME}://bridge/index.html`;
/** session id → its window; webContents id → session id. */
const wordWindows = new Map();
const wordSessionByContents = new Map();
/** session id → its code picker; webContents id → session id. */
const pickerWindows = new Map();
const pickerSessionByContents = new Map();
/** Actions sent to a host page, waiting for its answer: id → { resolve, reject, timer, contentsId }. */
const wordActions = new Map();
let nextWordAction = 1;
const WORD_ACTION_MS = 60000;
// Refreshing or unlinking every citation of a long document takes longer.
// So does a translation (an AI provider's answer).
const WORD_LONG_ACTIONS = new Set(['refreshCitations', 'unlinkCitations', 'translateHighlight']);
const WORD_LONG_ACTION_MS = 300000;

const wordBridge = createWordBridge({
  onOpen: (s, again, { show } = {}) => openWordWindow(s, show !== false),
  onClose: (s, by) => {
    if (by === 'word') wordWindows.get(s.id)?.webContents.send('word:event', 'closed', null);
    pickerWindows.get(s.id)?.close();
  },
  onEvent: (id, event, payload) => wordWindows.get(id)?.webContents.send('word:event', event, payload),
  onAction: (s, action, args) => wordAction(s, action, args),
  onStall: () => restartWordTick(),
});

// Word's tick restarted from here, as a click in Word would (Bridge.BridgeKeepTicking): Word keeps
// one OnTime timer and something can take it, and with nobody clicking in Word nothing there sets
// it again. Through COM, in the running Word; a Word in a dialog does not answer, and the attempt
// gives up. Windows only, never in a smoke run (it would reach a Word the user has open).
const WORD_TICK_SCRIPT =
  "$w = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application'); [void]$w.Run('BridgeKeepTicking')";
let restartingTick = false;
function restartWordTick() {
  if (process.platform !== 'win32' || SMOKE || restartingTick) return;
  restartingTick = true;
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WORD_TICK_SCRIPT],
    { timeout: 15000, windowsHide: true },
    (err) => {
      restartingTick = false;
      console.log(`[word] Word had stopped asking for work: tick ${err ? `not restarted (${String(err.message).split('\n')[0]})` : 'restarted'}`);
    },
  );
}

/**
 * A ribbon action (Yaqatw for Word): shown here (the window, the code picker), or carried out by
 * yaqatw in the document's window (its host page answers, host.js `actions`).
 */
function wordAction(s, action, args) {
  if (action === 'showWindow') {
    openWordWindow(s, true);
    return null;
  }
  if (action === 'openPicker') {
    const forCode = FORM_MODES.has(args.mode);
    const forPassage = PASSAGE_MODES.has(args.mode);
    if (forPassage && !ENTRY_ID.test(String(args.hid ?? ''))) throw new Error('No coded passage at the cursor.');
    if (forCode && !ENTRY_ID.test(String(args.code ?? ''))) throw new Error(`No code for the new ${args.mode}.`);
    const mode = ['new', 'insert', ...PASSAGE_MODES, ...FORM_MODES].includes(args.mode) ? args.mode : 'find';
    // A new relationship may hold a category (args.item "category") instead of the code.
    const source = forPassage ? String(args.hid) : forCode ? String(args.code) : args.source;
    openPicker(s, mode, source, { category: forCode && args.item === 'category' });
    return null;
  }
  // Highlight info › a code's relationships: Add to relationship's window takes its place.
  if (action === 'openRelate') {
    if (!ENTRY_ID.test(String(args.hid ?? ''))) throw new Error('No coded passage.');
    openPicker(s, 'relate', String(args.hid));
    return null;
  }
  // Show passages (Highlight info): yaqatw opens the code's passages, then its window comes up.
  if (action === 'showPassages') {
    return hostAction(s.id, action, args).then((value) => {
      openWordWindow(s, true);
      return value;
    });
  }
  return hostAction(s.id, action, args);
}

/** Asks the host page of a session's window to carry out an action; resolves with its answer. */
async function hostAction(sessionId, action, args) {
  const win = wordWindows.get(sessionId);
  if (!win || win.isDestroyed()) throw new Error('This document has no Yaqatw window.');
  // A window just opened (hidden, for this very action) is still loading: a message sent now
  // would be lost. Its page says when it listens.
  await Promise.race([
    hostPageReady(win),
    new Promise((_, reject) => setTimeout(() => reject(new Error('The Yaqatw window did not load.')), 30000)),
  ]);
  if (win.isDestroyed()) throw new Error('The Yaqatw window was closed.');
  const id = nextWordAction++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      wordActions.delete(id);
      reject(new Error('Yaqatw did not answer in time.'));
    }, WORD_LONG_ACTIONS.has(action) ? WORD_LONG_ACTION_MS : WORD_ACTION_MS);
    wordActions.set(id, { resolve, reject, timer, contentsId: win.webContents.id });
    win.webContents.send('word:action', id, action, args);
  });
}

/** Resolves once the window's host page listens for actions (word:host-ready). */
const hostPagesReady = new WeakMap();
function hostPageReady(win) {
  let entry = hostPagesReady.get(win);
  if (!entry) {
    entry = {};
    entry.promise = new Promise((resolve) => (entry.resolve = resolve));
    hostPagesReady.set(win, entry);
  }
  return entry.promise;
}

ipcMain.on('word:host-ready', (event) => {
  if (!isWordHostPage(event)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  hostPageReady(win);
  hostPagesReady.get(win).resolve();
});

ipcMain.on('word:action-result', (event, id, ok, value) => {
  const pending = wordActions.get(id);
  // Only the page it was asked of answers it.
  if (!pending || pending.contentsId !== event.sender.id || !isWordHostPage(event)) return;
  wordActions.delete(id);
  clearTimeout(pending.timer);
  if (ok) pending.resolve(value);
  else pending.reject(new Error(String(value)));
});

function serveWordHost(ses) {
  ses.protocol.handle(WORD_SCHEME, (request) => {
    const url = new URL(request.url);
    const name = url.pathname.replace(/^\//, '') || 'index.html';
    if (url.host !== 'bridge' || !Object.hasOwn(WORD_HOST_FILES, name)) return new Response('Not found', { status: 404 });
    return new Response(fs.readFileSync(path.join(WORD_HOST_DIR, name)), {
      headers: { 'content-type': `${WORD_HOST_FILES[name]}; charset=utf-8`, 'cache-control': 'no-store' },
    });
  });
}

/**
 * The Word window of a session: shown, or (`show` false, for the ribbon's actions) loaded hidden,
 * yaqatw running in it all the same, until it is asked to show.
 */
function openWordWindow(s, show = true) {
  const known = wordWindows.get(s.id);
  if (known && !known.isDestroyed()) {
    if (!show) return;
    if (known.isMinimized()) known.restore();
    known.show();
    known.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    title: `Yaqatw – ${s.title}`,
    autoHideMenuBar: true,
    show,
    webPreferences: {
      session: appSession,
      preload: path.join(WORD_HOST_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      nodeIntegrationInSubFrames: false,
      // A hidden window keeps yaqatw working at full speed for the ribbon.
      backgroundThrottling: false,
    },
  });
  const contentsId = win.webContents.id;
  wordWindows.set(s.id, win);
  wordSessionByContents.set(contentsId, s.id);
  // The host page stays put; yaqatw navigates inside its frame.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.on('page-title-updated', (event) => event.preventDefault());
  // CLEW_WORD_DEBUG=1: the window's console (yaqatw's included) in the app's log.
  if (process.env.CLEW_WORD_DEBUG === '1') {
    win.webContents.on('console-message', (event) => {
      console.log(`[word ${s.id.slice(0, 6)}] ${event.level ?? ''} ${event.message ?? ''}`);
    });
  }
  win.on('closed', () => {
    wordWindows.delete(s.id);
    wordSessionByContents.delete(contentsId);
    for (const [id, pending] of wordActions) {
      if (pending.contentsId !== contentsId) continue;
      wordActions.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('The Yaqatw window was closed.'));
    }
    pickerWindows.get(s.id)?.close();
    wordBridge.close(s.id);
  });
  win.loadURL(WORD_HOST_URL);
  if (show) win.focus();
}

const PICKER_TITLES = {
  new: 'New code',
  find: 'Apply a code',
  insert: 'Insert',
  info: 'Highlight info',
  category: 'New category',
  relationship: 'New relationship',
  relate: 'Add to relationship',
};
/** The small forms (form.html) that create something for a code: `source` is the code's id. */
const FORM_MODES = new Set(['category', 'relationship']);
/** The windows about a coded passage: `source` is its highlight id. */
const PASSAGE_MODES = new Set(['info', 'relate']);
/** A yaqatw id: a highlight's as Word's tags hold it (or Word's own number for a control), a code's. */
const ENTRY_ID = /^[\w.:-]{1,120}$/;
const INSERT_SOURCES = new Set(['all', 'highlights', 'artifacts', 'notes', 'tables', 'figures']);

/**
 * The small window of a session, in front, one per document: the code picker (Find code… / New
 * code…), the insert window (a quote, an artifact… found and inserted, `source` what it
 * searches first), a coded passage's Highlight info or Add to relationship (`source` its
 * highlight id) or a new category or relationship for a code (`source` the code's id, form.html;
 * `category`: the relationship is for a category of that id instead).
 */
function openPicker(s, mode, source, { category = false } = {}) {
  const known = pickerWindows.get(s.id);
  if (known && !known.isDestroyed()) known.destroy();
  const win = new BrowserWindow({
    width: mode === 'relate' ? 680 : mode === 'insert' || mode === 'info' ? 560 : 440,
    height: mode === 'info' ? 640 : FORM_MODES.has(mode) ? 360 : 520,
    minWidth: 320,
    minHeight: 300,
    title: `${PICKER_TITLES[mode]} – ${s.title}`,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      session: appSession,
      preload: path.join(WORD_HOST_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const contentsId = win.webContents.id;
  pickerWindows.set(s.id, win);
  pickerSessionByContents.set(contentsId, s.id);
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.on('page-title-updated', (event) => event.preventDefault());
  win.on('closed', () => {
    if (pickerWindows.get(s.id) === win) pickerWindows.delete(s.id);
    pickerSessionByContents.delete(contentsId);
  });
  win.loadURL(
    PASSAGE_MODES.has(mode)
      ? `${WORD_SCHEME}://bridge/${mode === 'info' ? 'info' : 'relate'}.html?hid=${encodeURIComponent(source)}`
      : mode === 'insert'
        ? `${WORD_SCHEME}://bridge/insert.html?source=${INSERT_SOURCES.has(source) ? source : 'all'}`
        : FORM_MODES.has(mode)
          ? `${WORD_SCHEME}://bridge/form.html?kind=${mode}&code=${encodeURIComponent(source)}${category ? '&item=category' : ''}`
          : `${WORD_SCHEME}://bridge/picker.html?mode=${mode}`,
  );
  win.focus();
}

/** From the main frame of one of this scheme's pages. */
function fromWordScheme(event, page) {
  if (event.senderFrame !== event.sender.mainFrame) return false;
  const url = String(event.senderFrame?.url || '');
  return url.startsWith(`${WORD_SCHEME}://bridge/${page}`);
}

function isWordHostPage(event) {
  return fromWordScheme(event, 'index.html') && wordSessionByContents.has(event.sender.id);
}

/** The session of a Word window's host page, or null for anyone else. */
function wordSessionOf(event) {
  return isWordHostPage(event) ? wordSessionByContents.get(event.sender.id) : null;
}

/** The session of a code picker, insert, Highlight info or form window, or null for anyone else. */
function pickerSessionOf(event) {
  if (!['picker.html', 'insert.html', 'info.html', 'form.html', 'relate.html'].some((page) => fromWordScheme(event, page))) return null;
  return pickerSessionByContents.get(event.sender.id) ?? null;
}

ipcMain.handle('word:info', (event) => {
  const id = wordSessionOf(event) ?? pickerSessionOf(event);
  if (!id) throw new Error('not allowed');
  const s = wordBridge.get(id);
  return { session: id, title: s?.title ?? '', path: s?.path ?? '', open: Boolean(s) };
});

ipcMain.handle('word:call', (event, op, args) => {
  const id = wordSessionOf(event);
  if (!id) throw new Error('not allowed');
  if (typeof op !== 'string' || !/^[A-Za-z]{1,40}$/.test(op)) throw new Error('not allowed');
  return wordBridge.call(id, op, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
});

/**
 * The small windows' few actions: the codes, apply one, a new one; find and insert; a coded
 * passage's details, its codes (editing one, its categories, managing it), its translation,
 * removing it; a new category or relationship; its codes and categories in relationships
 * (relate.html); the full window.
 */
const PICKER_ACTIONS = new Set([
  'codes',
  'features',
  'applyCode',
  'newCode',
  'searchCites',
  'insertCite',
  'highlightInfo',
  'saveHighlightInfo',
  'removeHighlight',
  'detachCode',
  'attachCode',
  'editCode',
  'addToCategory',
  'removeFromCategory',
  'editCategory',
  'openRelate',
  'newCategory',
  'newRelationship',
  'categories',
  'relateItems',
  'itemRelationships',
  'addToRelationship',
  'removeFromRelationship',
  'newInstance',
  'codeUsage',
  'deprecateCode',
  'mergeCode',
  'removeCodeFromFile',
  'deleteCode',
  'showPassages',
  'translateProviders',
  'translateHighlight',
  'showWindow',
]);

ipcMain.handle('word:picker-action', async (event, action, args) => {
  const id = pickerSessionOf(event);
  if (!id || !PICKER_ACTIONS.has(action)) throw new Error('not allowed');
  const s = wordBridge.get(id);
  if (!s) throw new Error('The Word document was closed.');
  return wordAction(s, action, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
});

// ---------------------------------------------------------------------------------------------
// Yaqatw's AI requests, reviewed before they go (yaqatw: src/service/ai/aiGate.ts). The host page
// of a Word window asks; a window in front shows the request (review.html) and answers Send or
// Cancel. Closing it, or the Word window going away, is Cancel: nothing is sent unseen.

/** Open reviews by the review window's webContents id: what it shows, and how it answers. */
const reviews = new Map();

/** What a review window may show: the fields it reads, each a plain value, the text bounded. */
function reviewData(data, title) {
  const d = data && typeof data === 'object' ? data : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const texts = Array.isArray(d.texts) ? d.texts.filter((x) => typeof x === 'string').slice(0, 50) : [];
  return {
    feature: str(d.feature, 80) || 'AI request',
    provider: str(d.provider, 80),
    model: str(d.model, 120),
    host: str(d.host, 200),
    kind: d.kind === 'audio' ? 'audio' : 'json',
    bytes: typeof d.bytes === 'number' ? d.bytes : 0,
    texts: texts.map((x) => x.slice(0, 20000)),
    title,
  };
}

ipcMain.handle('word:review', (event, data) => {
  const id = wordSessionOf(event);
  if (!id) throw new Error('not allowed');
  const s = wordBridge.get(id);
  const shown = reviewData(data, s?.title ?? '');
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 620,
      height: 560,
      minWidth: 360,
      minHeight: 320,
      title: `Send to ${shown.host || 'an AI model'}? – ${shown.title}`,
      autoHideMenuBar: true,
      alwaysOnTop: true,
      minimizable: false,
      maximizable: false,
      webPreferences: {
        session: appSession,
        preload: path.join(WORD_HOST_DIR, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const contentsId = win.webContents.id;
    let done = false;
    const finish = (send) => {
      if (done) return;
      done = true;
      reviews.delete(contentsId);
      resolve(send === true);
      if (!win.isDestroyed()) win.close();
    };
    reviews.set(contentsId, { data: shown, finish });
    // The Word window closing takes its question with it.
    event.sender.once('destroyed', () => finish(false));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('page-title-updated', (e) => e.preventDefault());
    win.on('closed', () => finish(false));
    win.loadURL(`${WORD_SCHEME}://bridge/review.html`);
    win.focus();
  });
});

ipcMain.handle('word:review-data', (event) => {
  if (!fromWordScheme(event, 'review.html')) throw new Error('not allowed');
  return reviews.get(event.sender.id)?.data ?? null;
});

ipcMain.on('word:review-answer', (event, send) => {
  if (!fromWordScheme(event, 'review.html')) return;
  reviews.get(event.sender.id)?.finish(send === true);
});

ipcMain.on('word:picker-close', (event) => {
  const id = pickerSessionOf(event);
  if (id) pickerWindows.get(id)?.close();
});

// ---------------------------------------------------------------------------------------------
// Yaqatw for Word (`src/word-plugin.js`): Windows, never in a smoke run.

function startWordPlugin() {
  if (process.platform !== 'win32' || SMOKE || !api) return;
  wordPlugin = createWordPlugin({
    template: app.isPackaged
      ? path.join(process.resourcesPath, 'word-plugin', 'yaqatw.dotm')
      : path.join(__dirname, '..', 'word-plugin', 'dist', 'yaqatw.dotm'),
    startupDir: process.env.CLEW_WORD_STARTUP_DIR || path.join(app.getPath('appData'), 'Microsoft', 'Word', 'STARTUP'),
    clients: api.clients,
    port: () => api.status().port,
    defaultPort: localApi.DEFAULT_PORT,
    // An update that waited for Word to let go of the template is in: Settings says so.
    onChange: () => wordChanged(),
  });
  wordPlugin.refresh().then(() => wordChanged());
}

/** Over the window in use (Settings, when asked from there), else Clew's. */
function wordDialog(opts) {
  const parent = BrowserWindow.getFocusedWindow() ?? (mainWindow?.isVisible() ? mainWindow : null);
  const all = { title: app.name, noLink: true, ...opts };
  return parent ? dialog.showMessageBox(parent, all) : dialog.showMessageBox(all);
}

/** What Settings › General shows: the template, and the programs connected to the local API. */
function wordSnapshot() {
  return {
    plugin: wordPlugin?.status() ?? { available: false, installed: false, connected: false, waiting: false },
    clients: api ? api.clients.list() : [],
  };
}

function wordChanged() {
  buildMenu();
  tools?.send('tools:word', wordSnapshot());
}

/** Disconnects a program; the template's own connection goes with Remove instead. */
function forgetLocalClient(id) {
  const client = api?.clients.list().find((c) => c.id === id);
  if (!client || client.kind === 'word-template') throw new Error('not allowed');
  api.clients.remove(id);
  wordChanged();
  return wordSnapshot();
}

async function installWordPlugin() {
  try {
    await wordPlugin.install();
    await wordDialog({
      type: 'info',
      message: 'Yaqatw for Word is installed.',
      detail: 'Word shows the Yaqatw tab the next time it starts. If Word is open, close it and open it again.',
    });
  } catch (err) {
    await wordDialog({ type: 'warning', message: 'Yaqatw for Word could not be installed.', detail: err.message });
  }
  wordChanged();
  return wordSnapshot();
}

async function removeWordPlugin() {
  const { response } = await wordDialog({
    type: 'question',
    message: 'Remove Yaqatw for Word?',
    detail: 'Word will no longer show the Yaqatw tab. Your documents and their marks stay as they are.',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return wordSnapshot();
  try {
    await wordPlugin.remove();
  } catch (err) {
    await wordDialog({ type: 'warning', message: 'Yaqatw for Word could not be removed.', detail: err.message });
  }
  wordChanged();
  return wordSnapshot();
}

/** File › Install / Remove Yaqatw for Word, when this build carries the template. */
function wordPluginItems() {
  const s = wordPlugin?.status();
  if (!s?.available && !s?.installed) return [];
  return [
    s.installed
      ? { label: 'Remove Yaqatw for Word…', click: () => removeWordPlugin() }
      : { label: 'Install Yaqatw for Word…', click: () => installWordPlugin() },
    { type: 'separator' },
  ];
}

// ---------------------------------------------------------------------------------------------
// Menu and window

/** The same three zooms on the keys the shown rows cannot list: Shift's +, the keypad's. */
function hiddenZoomKeys() {
  const hidden = { visible: false, acceleratorWorksWhenHidden: true };
  return [
    { role: 'zoomIn', accelerator: 'CommandOrControl+Plus', ...hidden },
    { role: 'zoomIn', accelerator: 'CommandOrControl+numadd', ...hidden },
    { role: 'zoomOut', accelerator: 'CommandOrControl+numsub', ...hidden },
    { role: 'resetZoom', accelerator: 'CommandOrControl+num0', ...hidden },
  ];
}

/** A menu command for the page in use (`commandTarget`): with tabs, the stock roles would reach the strip. */
function pageCommand(label, accelerator, run, extra = {}) {
  return {
    label,
    ...(accelerator ? { accelerator } : {}),
    click: (_item, win) => {
      const target = commandTarget(win);
      if (target && !target.isDestroyed()) run(target);
    },
    ...extra,
  };
}

/** The page DevTools inspects, when `contents` is DevTools; else `contents` itself. */
function pageOf(contents) {
  return webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.devToolsWebContents === contents) ?? contents;
}

/** Windows' Edit menu, each command for the page in use. */
function editMenuForTabs() {
  return {
    label: 'Edit',
    submenu: [
      pageCommand('Undo', 'CmdOrCtrl+Z', (c) => c.undo()),
      pageCommand('Redo', 'CmdOrCtrl+Y', (c) => c.redo()),
      { type: 'separator' },
      pageCommand('Cut', 'CmdOrCtrl+X', (c) => c.cut()),
      pageCommand('Copy', 'CmdOrCtrl+C', (c) => c.copy()),
      pageCommand('Paste', 'CmdOrCtrl+V', (c) => c.paste()),
      pageCommand('Delete', null, (c) => c.delete()),
      { type: 'separator' },
      pageCommand('Select All', 'CmdOrCtrl+A', (c) => c.selectAll()),
    ],
  };
}

/** The zooms of the View menu, for the page in use; the hidden keys as `hiddenZoomKeys`. */
function zoomItemsForTabs() {
  const zoom = (step) => (c) => {
    const page = pageOf(c);
    page.setZoomLevel(step === 0 ? 0 : Math.min(5, Math.max(-3, page.getZoomLevel() + step)));
  };
  const hidden = { visible: false, acceleratorWorksWhenHidden: true };
  return [
    pageCommand('Actual Size', 'CommandOrControl+0', zoom(0)),
    pageCommand('Zoom In', 'CommandOrControl+=', zoom(0.5)),
    pageCommand('Zoom Out', 'CommandOrControl+-', zoom(-0.5)),
    pageCommand('Zoom In', 'CommandOrControl+Plus', zoom(0.5), hidden),
    pageCommand('Zoom In', 'CommandOrControl+numadd', zoom(0.5), hidden),
    pageCommand('Zoom Out', 'CommandOrControl+numsub', zoom(-0.5), hidden),
    pageCommand('Actual Size', 'CommandOrControl+num0', zoom(0), hidden),
  ];
}

/**
 * The Window menu with tabs: Ctrl+W (and Windows' Ctrl+F4) closes the tab in front, as in a
 * browser, and the window only when it has one tab left; Ctrl+Shift+W closes the window.
 */
function windowMenuForTabs() {
  const closeTab = (_item, win) => {
    if (tabs && win && win === mainWindow && tabs.closeActive()) return;
    win?.close();
  };
  return {
    label: 'Window',
    submenu: [
      { role: 'minimize' },
      { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: closeTab },
      { label: 'Close Tab', accelerator: 'Ctrl+F4', click: closeTab, visible: false, acceleratorWorksWhenHidden: true },
      { role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
    ],
  };
}

const REPO_URL = 'https://github.com/yaqalab/clew-desktop';

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const about = { label: `About ${app.name}`, click: () => showAbout() };
  // Where each platform's own apps keep it: the app menu on macOS, File on Windows and Linux.
  const settings = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', enabled: Boolean(tools), click: () => tools?.openSettings() };
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              about,
              { type: 'separator' },
              settings,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : [
          {
            label: 'File',
            submenu: [
              settings,
              { type: 'separator' },
              ...wordPluginItems(),
              // Windows says "Exit". Closing the window only hides it in the tray.
              { label: process.platform === 'win32' ? 'Exit' : 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => quitApp() },
            ],
          },
        ]),
    TABS ? editMenuForTabs() : { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        // Not the stock roles: those reload at once, in the middle of a save.
        pageCommand('Reload', 'CmdOrCtrl+R', (c) => reloadSettled(pageOf(c))),
        pageCommand('Force Reload', 'CmdOrCtrl+Shift+R', (c) => reloadSettled(pageOf(c), true)),
        // On a shared computer DevTools would show an open vault's data: off unless allowed.
        ...(devToolsAllowed()
          ? [TABS ? pageCommand('Toggle Developer Tools', 'CmdOrCtrl+Shift+I', (c) => pageOf(c).toggleDevTools()) : { role: 'toggleDevTools' }]
          : []),
        { type: 'separator' },
        // Electron's own Zoom In listens for Ctrl+Shift+= ("Plus") only. Ctrl+= first, as in
        // Chrome; the other presses people use follow, unseen. A press the page took for itself
        // (Clew's editors zoom their own text) never reaches these.
        ...(TABS
          ? zoomItemsForTabs()
          : [{ role: 'resetZoom' }, { role: 'zoomIn', accelerator: 'CommandOrControl+=' }, { role: 'zoomOut' }, ...hiddenZoomKeys()]),
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    TABS ? windowMenuForTabs() : { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        ...restartItems(),
        // Always there: in a run where updates are off, Settings › General says so.
        { label: 'Check for updates…', enabled: Boolean(tools), click: () => checkFromMenu() },
        { label: 'Report a problem…', click: () => shell.openExternal(`${REPO_URL}/issues`) },
        // The profile: the pages' storage, settings, the tools' files, the logs.
        { label: 'Open the data folder', click: () => shell.openPath(app.getPath('userData')) },
        ...(isMac ? [] : [{ type: 'separator' }, about]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 480,
    minHeight: 400,
    title: app.name,
    show: false,
    // With tabs the window's own page is the tab strip (`src/tabs`); Clew is in the tabs.
    webPreferences: TABS ? tabsModule.stripPreferences() : webPreferences(),
  });
  const showWhenReady = () => {
    if (!SMOKE && mainWindow && !mainWindow.hiddenAtStart) mainWindow.show();
  };
  // Once the user sees Clew: a word about its folder, if a cloud drive syncs it.
  if (!SMOKE) mainWindow.once('show', () => setTimeout(() => warnSyncedFolder().catch(() => {}), 3000));
  // With the tray, closing the window hides it: Clew stays as it was, and the tools keep running.
  mainWindow.on('close', (event) => {
    if (tools && !quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    tabs = null;
  });
  // Windows shutting down, restarting or signing out: held back while the pages write out what
  // they hold (the quit below), then let go. Windows lists Clew as "preventing shutdown" for those
  // few seconds. `session-end` comes when the system no longer waits: whatever can still be done.
  mainWindow.on('query-session-end', (event) => endingSession(event));
  mainWindow.on('session-end', () => {
    if (!readyToQuit) quitApp();
  });
  if (TABS) {
    // After the tray's close handler above: a close that only hides leaves the tabs alone.
    tabs = tabsModule.createTabs({
      win: mainWindow,
      webPreferences,
      mainUrl: sites.mainUrl,
      alsoLoad: () => {
        const at = yaqatwTab;
        yaqatwTab = null;
        return at;
      },
    });
    tabs.settle = settle;
    tabs.start();
    // Shown once Clew is there, not when the strip is.
    whenLoaded(tabs.main(), showWhenReady);
  } else {
    mainWindow.once('ready-to-show', showWhenReady);
    mainWindow.loadURL(sites.mainUrl);
  }
  return mainWindow;
}

/** Runs `fn` once `contents` has loaded (or failed to), at once if it is not loading. */
function whenLoaded(contents, fn) {
  if (!contents || contents.isDestroyed()) return fn();
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    fn();
  };
  contents.once('did-finish-load', once);
  contents.once('did-fail-load', once);
}

app.on('web-contents-created', (_event, contents) => {
  // However DevTools were opened, they stay closed unless allowed.
  contents.on('devtools-opened', () => {
    if (!devToolsAllowed()) contents.closeDevTools();
  });
  if (contents.session === appSession) {
    contents.on('will-prevent-unload', (event) => askBeforeUnload(contents, event));
  }
  if (contents.getType() !== 'window' || contents.session !== appSession) return;
  // A window opened by another is an in-app popup; a tab of the main window is not.
  const isTab = Boolean(tabs?.owns(contents));
  const isPopup = mainWindow !== null && contents !== mainWindow.webContents && !isTab;
  policy.apply(contents, sites, childWindowOptions, isPopup, isTab ? { openInTab: (url, how) => openLinkInTab(contents, url, how) } : {});
});

/**
 * A link of Clew's opened with Shift (or the middle button) from a tab: a tab of its own rather
 * than a window, as the router's own navigation does (`src/tabs`). A `window.open` that asked
 * for a window's size and shape (`features`) is a popup and stays one.
 */
function openLinkInTab(contents, url, { disposition, features }) {
  if (!tabs || features) return false;
  if (!['new-window', 'foreground-tab', 'background-tab'].includes(disposition)) return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.origin !== sites.main.origin || !target.hash.startsWith('#/')) return false;
  const where = tabs.open(contents, target.hash, true);
  if (where === 'here' && !contents.isDestroyed()) {
    contents.executeJavaScript(`location.hash = ${JSON.stringify(target.hash)}`).catch(() => {});
  }
  return true;
}

// Clew asks for a tab (`alefaDesktop.tabs.open`): see `src/tabs`.
tabsModule.installIpc(() => tabs);

function showMainWindow() {
  if (!mainWindow) createMainWindow();
  mainWindow.hiddenAtStart = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  const page = mainContents();
  if (page && !page.isLoading()) mainWindow.show();
  else whenLoaded(page, () => mainWindow?.show());
  mainWindow.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

/** The system is ending the session: delays it, and quits the way the menu does. */
function endingSession(event) {
  if (readyToQuit) return;
  event.preventDefault();
  quitApp();
}

/**
 * A page that asks before it is left (`beforeunload`): Electron would cancel the close, reload or
 * quit without a word. The user decides instead.
 */
function askBeforeUnload(contents, event) {
  // Nobody may be there to answer: the page stays, and the program is told.
  if (programRestart) {
    programRestartRefused('a page of Clew says some changes may not be saved yet, so it was kept open.');
    unloadRefused?.();
    return;
  }
  const win = BrowserWindow.fromWebContents(contents);
  const opts = {
    type: 'question',
    title: app.name,
    message: 'Leave this page?',
    detail: 'It says some of your changes may not be saved yet.',
    buttons: ['Leave', 'Stay'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const response = win ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts);
  if (response === 0) {
    event.preventDefault();
    return;
  }
  // Staying cancels a quit under way (nothing was stopped yet): the next Exit starts over.
  unloadRefused?.();
}

app.on('second-instance', () => showMainWindow());

// Before the app goes, however it was asked to (the menu, the tray, Restart to update, the
// system): the pages write out what they still hold — an edit inside its save delay was lost
// otherwise. Then the windows close; a page may still refuse (`askBeforeUnload`), which cancels
// the quit with everything still running. Only once they are all gone do the Word sessions, the
// local API, the databases and the audio server stop.
let readyToQuit = false;
let leaving = false;
app.on('before-quit', (event) => {
  quitting = true;
  if (readyToQuit) return;
  event.preventDefault();
  if (leaving) return;
  leaving = true;
  leaveApp(() => app.quit());
});

/** Settles the pages, closes the windows, stops the services, then `done`; or gives up on Stay. */
function leaveApp(done) {
  settle(appContents())
    .then(() => closeWindows())
    .then((closed) => {
      if (!closed) {
        leaving = false;
        quitting = false;
        if (programRestart) programRestartRefused('a window of Clew was kept open.');
        return;
      }
      return stopServices().finally(() => {
        readyToQuit = true;
        done();
      });
    });
}

/** Called when the user keeps a page that refused to unload, during `closeWindows`. */
let unloadRefused = null;

/** Closes every window (or those `which` keeps); false when a page was kept (`askBeforeUnload`, Stay). */
function closeWindows(which = () => true) {
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && which(w));
  if (!wins.length) return Promise.resolve(true);
  return new Promise((resolve) => {
    let left = wins.length;
    let over = false;
    const finish = (closed) => {
      if (over) return;
      over = true;
      unloadRefused = null;
      clearTimeout(timer);
      resolve(closed);
    };
    // A page that hangs in its beforeunload: the rest of the quit goes on without it.
    const timer = setTimeout(() => finish(true), 15000);
    unloadRefused = () => finish(false);
    for (const w of wins) {
      w.once('closed', () => {
        if (--left === 0) finish(true);
      });
      w.close();
    }
  });
}

function stopServices() {
  return Promise.resolve()
    .then(() => wordBridge.closeAll())
    .then(() => api?.close())
    .then(() => db?.stop())
    .then(() => (tools ? tools.stop() : undefined))
    .catch(() => undefined);
}

app.whenReady().then(async () => {
  appSettings = createAppSettings(path.join(app.getPath('userData'), 'desktop-settings.json'));
  // A smoke run's profile is thrown away: MCP on, for its checks (Settings' check turns it off and on).
  if (SMOKE) {
    appSettings.set({ mcp: true, mcpManuscripts: true });
    // An exported manuscript goes there.
    app.setPath('downloads', path.join(app.getPath('userData'), 'downloads'));
  }
  startedForProgram();
  appSession = session.fromPartition(PARTITION);
  serveWordHost(appSession);
  if (SITE_UPDATES) activateSiteUpdates();
  const server = await network.install(appSession, sites);
  permissions.install(appSession, sites);
  screenPicker.install(appSession, sites, () => BrowserWindow.getFocusedWindow() ?? mainWindow);
  // Documents/Clew, for Clew's copy of each vault (`folder.js`), or where Settings moved it; a
  // throwaway one in a smoke run.
  folder = require('./folder-ipc').install({ origin: sites.main.origin, root: folderRoot() });
  require('./project-folder-ipc').install({
    origin: sites.main.origin,
    read: () => settingsNow().projectFolders,
    write: (projectFolders) => appSettings.set({ projectFolders }),
    forbidden: () => [folder.root, app.getPath('userData')],
  });
  // <profile>/db, one folder per site; a throwaway one in a smoke run.
  if (DB) {
    db = databases.install({
      root: SMOKE ? path.join(require('node:os').tmpdir(), `clew-smoke-db-${process.pid}`) : path.join(app.getPath('userData'), 'db'),
      origins: sites.origins,
    });
  }
  await startLocalApi();
  startWordPlugin();
  if (WITH_TOOLS) {
    tools = new Tools({
      openApp: showMainWindow,
      quitApp,
      firstRunLoginItem: app.isPackaged && !SMOKE,
      appItems: restartItems,
      parentWindow: () => (mainWindow?.isVisible() && !mainWindow.isMinimized() ? mainWindow : null),
      updates: {
        snapshot: updatesSnapshot,
        check: checkAllUpdates,
        restart: restartApp,
      },
      word: {
        snapshot: wordSnapshot,
        install: () => (wordPlugin ? installWordPlugin() : wordSnapshot()),
        remove: () => (wordPlugin ? removeWordPlugin() : wordSnapshot()),
        forgetClient: forgetLocalClient,
      },
      mcp: {
        snapshot: mcpSnapshot,
        setOn: setMcp,
        setMay: setMcpMay,
        pair: pairMcpProgram,
      },
      appPrefs: {
        snapshot: () => appSnapshot(),
        setDevTools,
      },
      folder: {
        snapshot: folderSnapshot,
        move: moveClewFolder,
        open: () => {
          fs.mkdirSync(folder.root, { recursive: true });
          return shell.openPath(folder.root);
        },
      },
      wipe: {
        plan: wipePlan,
        run: (opts) =>
          wipeData({
            includeFolder: opts?.includeFolder !== false,
            passphrase: typeof opts?.passphrase === 'string' ? opts.passphrase : null,
          }),
      },
    });
    tools.start();
  }
  buildMenu();
  startUpdates();
  // macOS and Linux shutting down (Windows: the main window's query-session-end).
  if (process.platform !== 'win32') powerMonitor.on('shutdown', (event) => endingSession(event));
  const win = createMainWindow();
  win.hiddenAtStart = HIDDEN;
  if (SMOKE) {
    // The smoke run checks Clew's page: with tabs, the first tab's rather than the strip.
    require('./smoke')
      .run(tabs ? { webContents: tabs.main() } : win, appSession, server, tools, folder, db, api, { tabs, strip: tabs ? win.webContents : null })
      .catch((err) => {
        console.error(err);
        app.exit(1);
      });
  }
});

app.on('window-all-closed', () => {
  // With the tray the app keeps running; without it (the smoke run), closing ends it.
  if (!tools && process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (app.isReady()) showMainWindow();
});
