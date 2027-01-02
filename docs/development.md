# Clew Desktop: development

How the app is built and how it works inside. For installing and using it, see the
[README](../README.md).

Clew and yaqatw as one installable desktop app (Electron). Both apps run **under their real
production origins** (`https://clew.alefa.net`, `https://yaqatw.alefa.net`) but are served from
files bundled in the app, so CORS rules, origin-restricted API keys and OAuth "authorized
JavaScript origins" keep working unchanged, offline included.

This repo owns the whole pipeline: it fetches both apps' sources, builds them, embeds their
output and packages the installer. Nothing has to be checked out by hand.

| App | Repo | Ref | Build | Output |
|---|---|---|---|---|
| Clew | `yaqalab/clew` | `main` | `npm run build:hub` | `apps/hub/dist` |
| yaqatw | `yaqalab/yaqatw` | `main` | `npm run build` (webpack) | `addin` |

All of it is in [sites.config.json](../sites.config.json). A third app is one more entry there.

## How it works

```
 Electron window (session "persist:alefa")
   │  https://clew.alefa.net/…  ──┐  PAC: only the bundled hosts
   │  https://yaqatw.alefa.net/… ─┤        go to the in-app proxy
   │                              ▼
   │                   127.0.0.1:<random>  (src/local-server.js)
   │                     CONNECT host:443 → TLS with the app's own certificate
   │                     → src/pages-server.js  (Cloudflare Pages rules, from sites/<name>/)
   │                     http://<bundled host>  → 308 to https
   │
   │  every other host (Google, signaling, STUN/TURN, CDNs, other *.alefa.net) ──► DIRECT
   ▼  (or the system proxy): ordinary Chromium networking, WebSockets and WebRTC included
```

- **Only the two hosts are diverted.** The session's proxy setting is a PAC script that sends
  `clew.alefa.net` and `yaqatw.alefa.net` to a loopback proxy inside the app; every other host
  gets the system's proxy setting (resolved at start-up) or goes direct. Origin, Referer, CORS,
  cookies and redirects therefore behave exactly as in Chrome.
- **The certificate** for the two names is generated on first run (`userData/tls/`, 825 days,
  renewed automatically) and accepted **only inside the app's session, only for those two
  hostnames, and only that exact certificate**. Nothing is added to the system trust store.
- **`src/pages-server.js`** answers like Cloudflare Pages: clean URLs and their 308 redirects,
  nearest `404.html` or SPA fallback, `_redirects` (splats, placeholders, 301/302/303/307/308,
  200 rewrites), `_headers` (joining, `!` detach, absolute-URL rules), Pages' default headers,
  ETag/304, HEAD, single `Range` requests (206), case-sensitive paths and path-traversal
  protection. The top of the file lists each rule and where it comes from.
- **Window security**: `contextIsolation`, `sandbox`, no Node integration. Bundled hosts open
  in the app; sign-in hosts on the `inAppPopupHosts` list ([desktop.config.json](../desktop.config.json))
  open as in-app popups (they report back to their opener); everything else opens in the
  system browser.
- **Permissions** (camera, microphone, screen, clipboard, notifications, …) are granted only to
  the two bundled origins, a yaqatw frame inside Clew included. Screen sharing uses the macOS
  system picker, elsewhere a small window/screen chooser.
- **`window.alefaDesktop`** (preload, bundled origins only): `isDesktop`, `version`, `platform`,
  `buildInfo()`, `about()`, `onBeforeQuit(fn)`.
- **Quitting waits for unsaved work.** Before the app quits, restarts for an update or reloads a
  page, it asks each app page to finish what it registered with `onBeforeQuit` and waits, five
  seconds at most ([src/settle.js](../src/settle.js)). Clew writes out the edits it still holds
  there, so the last words typed are not lost to Quit. Then the windows close, and only once
  they are all gone do the local API, the databases and the tools stop. A page that asks before
  it is left (`beforeunload`) gets a Leave / Stay question; Stay cancels the quit with everything
  still running, and the tabs already closed come back. Windows shutting down or signing out is held back for the same steps
  (`query-session-end`; `powerMonitor` `shutdown` on macOS and Linux).
- **Writes to the folder are flushed** to disk before the temporary file is renamed over the
  real one ([src/folder.js](../src/folder.js)).
- **`window.alefaDesktop.folder`** (Clew's origin only, checked again in the main process on
  every call): one folder on this computer, `Documents\Clew`, where Clew keeps an encrypted copy
  of each vault beside its cloud (Clew's `docs/44`). `root()`, `list(dir, { recursive })`,
  `read(path)`, `write(path, bytes)` (whole or not at all), `remove(path)`, `reveal(path)`.
  Paths are relative and `/`-separated; `..`, absolute paths, drives, backslashes and links
  leading out are refused ([src/folder.js](../src/folder.js)). `CLEW_FOLDER_ROOT` points it
  elsewhere; a smoke run uses a throwaway folder.
- **Clew's folder can move** (Settings › General, kept as `folderRoot` in
  `<profile>/desktop-settings.json`): the pages settle, folder calls wait, every file is copied
  and checked by size, the old folder is removed, Clew's window reloads
  ([src/folder-location.js](../src/folder-location.js), `moveTo` in
  [src/folder-ipc.js](../src/folder-ipc.js)). A folder in OneDrive (from its environment
  variables), iCloud Drive, Dropbox or Google Drive (by folder name) is said once per place, when
  Clew's window first shows and the folder exists.
- **Tabs** (Windows; [src/tabs/](../src/tabs/)): the main window shows Clew in tabs, so two
  places can be open at once (a manuscript and a transcript). The window's own page is the tab
  strip ([strip.html](../src/tabs/strip.html)), in a session of its own with nothing in it; each
  tab is a whole Clew page in a `WebContentsView` over it, in the app's session, stacked with the
  active one raised. With one tab the strip is out of sight. Clew asks for a tab through
  **`window.alefaDesktop.tabs.open(hash, { newTab })`** (Clew's top page only): Shift with a
  click, or a project another tab shows; it answers `"here"`, `"shown"` or `"opened"`. A
  project is shown in one tab only; Clew keeps the other rules (one vault in every tab, Lock
  locks them all; Clew's `docs/47`). A Clew link opened with Shift becomes a tab too
  ([src/policy.js](../src/policy.js) `openInTab`).
  - Stacked views report visible and hidden as a browser's tabs do only with Chromium's
    `CalculateNativeWinOcclusion` off: with it, the active tab was left "hidden" about one switch
    in two, and a hidden Clew page ends its work session. So the app turns it off; a window that
    another program covers no longer counts as hidden.
  - Closing the window closes the tabs first, each as a page closes (settled, its
    `beforeunload` asked): a view's page is otherwise destroyed with its window unasked.
  - The View and Edit menus act on the page in use (`commandTarget` in main.js): the stock
    roles would reach the strip.
  - Ctrl+Tab / Ctrl+Shift+Tab (Ctrl+PageDown / PageUp) switch tabs; the middle button or × on
    the strip closes one, and so does Ctrl+W (or Ctrl+F4) for the tab in front, the Window
    menu's Close Tab (`windowMenuForTabs`): with one tab left it closes the window, as
    Ctrl+Shift+W does. A tab dragged along the strip (pointer events, not HTML drag and drop:
    nothing can be dropped outside the strip) moves when let go, the others sliding aside
    meanwhile; Ctrl+Shift+PageDown / PageUp moves the tab in front. The first tab is the one
    the app treats as Clew's page (shown, wiped), whichever it is after a move.
  - **Kept per vault.** Each tab page is told the tabs (`alefaDesktop.tabs.state()` and
    `onState(fn)`: every tab's hash and title in order, the one in front, and `writer`, true for
    the first loaded tab only). Clew keeps that layout in the vault (encrypted, local, never
    synced) and, when the vault opens in the only tab, asks for it back with
    `alefaDesktop.tabs.restore(saved, activeAt)`: the other tabs come back unvisited (no page
    loaded) and load the first time they come to the front. Pages are not told while every tab
    closes (quit, wipe), so a quit does not save a shrinking layout. Clew's `docs/47` §4.
  - **A tab whose page stops** (a crash, out of memory) is loaded again by itself, once a minute
    at most: Electron draws no "page stopped" screen, so it otherwise stayed on its last picture
    and looked frozen. The log says why (`[tabs] tab N (#/…): page stopped, oom`), and when a
    page stops or starts answering. A page being replaced (a reload, a crash) is not sent the
    tabs; it asks for them once it is there. In dev mode a tab takes about 380 MB, against about
    140 MB with the built Clew.
  - `CLEW_TABS=0` turns tabs off (the window holds Clew itself, as on macOS and Linux for now);
    `CLEW_TABS=1` turns them on anywhere.
- **`window.alefaDesktop.db`** (any bundled origin; absent when the database cannot load, so a
  page checks for it and otherwise works as on the web): encrypted SQLite databases (SQLCipher 4
  format, through `better-sqlite3-multiple-ciphers`). Each site has its own folder,
  `userData/db/<host>/`, one file per database, `<name>.db` (`a-z`, `0-9`, `_`, `-`). The
  calling frame's origin picks the folder, checked in the main process on every call, so a
  yaqatw frame inside Clew gets yaqatw's databases. The page brings the key: 32 bytes, held only
  while the database is open; the app stores none.
  - `info()`, `list()`, `open(name, key)` (creates it the first time) gives a handle with
    `query(sql, params)`, `run(sql, params)`, `batch([{ sql, params }])` (one transaction, all
    or nothing), `rekey(key)` and `close()`; `remove(name)` deletes a closed database.
  - Only the window that opened a database may use it, until it closes it, reloads or
    navigates away; the last one to let go closes it. Opening an open database checks the key.
  - Refused before SQLite sees them ([src/db/guard.js](../src/db/guard.js)): ATTACH, DETACH,
    VACUUM, BEGIN/COMMIT/ROLLBACK/SAVEPOINT (`batch` is the transaction), and every PRAGMA but
    a short read-only list plus `user_version` and `foreign_keys`. The cipher library acts on
    `PRAGMA key`/`rekey` while preparing a statement, so the text is checked first; SQLite's
    compiled program is checked second.
  - Errors start with a code (`wrong-key: …`) because only an error's message crosses the
    bridge; `db.codeOf(err)` gives it.
  - The databases live in a utility process ([src/db/worker.js](../src/db/worker.js)); quitting
    closes them after the pages have settled. A smoke run uses a throwaway folder.
- **The local API** ([src/local-api.js](../src/local-api.js)): plain HTTP on `127.0.0.1:47830`
  (`CLEW_LOCAL_API_PORT`; a smoke run takes any free port) for programs on this computer, not
  web pages. `Host` must be `127.0.0.1:<port>` or `localhost:<port>`; a request with an `Origin`
  or a browser's `Sec-Fetch-Site` is refused. `GET /v1/hello` answers anyone (with the app's
  `pid`, which a program in front can allow to come forward); `POST /v1/pair { name }` asks the
  user, in the app, whether to allow that program, and returns a token once;
  every other route needs `Authorization: Bearer <token>` (`GET /v1/me`). Only a SHA-256 of each
  token is kept, in `userData/local-api/clients.json`. If the port is taken, the app runs
  without it and says so in its log.
- **`window.alefaDesktop.projectFolder`** (Clew's own origin only; [src/project-folder.js](../src/project-folder.js),
  [src/project-folder-ipc.js](../src/project-folder-ipc.js)): the folder holding the Word files of a
  yaqatw project. The page knows a folder by the id that choosing it in the system's dialog gave
  (kept in `projectFolders` of `desktop-settings.json`), and these reach only the `.docx` files inside:
  `choose`, `info`, `list`, `read`, `save`, `open`, `reveal`, and `saw` (a file the user dropped or
  picked). `save` replaces a file that is there, never makes one, and only when it is still the
  file Clew read (its SHA-256), no program has it open, and a copy of it is in `Clew backups`
  beside it (the ten newest of each file are kept). Errors start with a code (`in-use: …`).
  `importable` and `readImportable` list and read, never write, every file Clew can import there (a
  PDF, a text, subtitles…): Clew uses them when the user lets AI programs import files. `attachable` and `readAttachable` do
  the same for files to attach to an artifact of yaqatw (images, sound, video, office files); one over
  256 MB is listed with `tooLarge` and not read (`MAX_ATTACHMENT` says why).
- **MCP** ([src/mcp.js](../src/mcp.js), [src/yaqatw-tools.js](../src/yaqatw-tools.js)):
  `POST /mcp` on the local API speaks the Model Context Protocol (Streamable HTTP, JSON answers,
  no event stream) for the programs the user paired (not the Word template): `initialize`,
  `ping`, `tools/list`, `tools/call`. The tools are yaqatw's, as yaqatw offers them to an outside
  caller (its host RPC `listTools` / `callTool`, caller `mcp`, with the name the program paired
  under): yaqatw decides which tools, keeps documents not cleared for AI out of reach, and puts
  changes in a review layer. The app asks the yaqatw of the page in front, else of any page
  (Clew's, or a Word window's), by running a script in that page that posts the request to its
  yaqatw frame, as the page itself would; Clew is not changed. A yaqatw whose page still loads is waited for (45 s
  at most) before its first call: a request sent then would be lost. Names go out with `_` for `.`
  (`documents_list`), in the descriptions and answers too. With no yaqatw open (Clew still locked,
  say), `tools/list` gives the last list seen, also by an earlier start (`local-api/yaqatw-tools.json`
  in the profile), or fails when there is none, and a call says what to open. A call stops when the program cancels it (`notifications/cancelled`)
  or goes away before its answer (the connection closes): the app asks yaqatw to stop it
  (`cancelTool`, under the call's own id; a yaqatw without it lets the tool finish, its answer
  dropped).
  **Clew's own tools** ([src/clew-tools.js](../src/clew-tools.js)) are listed after yaqatw's and
  answered here, so they work with no yaqatw open:
  - `clew_updates`: the versions, what is downloaded, and what came of the last restart a program
    asked for. It looks for updates first.
  - `clew_restart`, only with *Update and restart Clew* ticked: the same steps as *Restart to
    update*, installing what is downloaded. The user may be away, so it never waits at a question:
    a page that asks before it is left keeps Clew open, and `clew_updates` says so. It is refused,
    unless called with `anyway`, when Clew would come back out of reach of programs (the open
    vault is not remembered on this computer) or something would be closed or missed (a Word
    window, another call, a release still downloading). `restart.json` in the profile
    ([src/reopen-note.js](../src/reopen-note.js)) holds, for the next start only, the id of the
    open vault and which tab yaqatw was in; Clew opens that vault again only if this computer
    remembers it. No key or passphrase is kept.
  - `clew_settings` and `clew_settings_change`, only with *See and change Clew’s settings* ticked:
    Clew's preferences, by name. Which ones, and what each takes, is Clew's to say (its
    `docs/47` §7); the app asks its page through `window.alefaDesktop.programs`
    ([src/ask-page.js](../src/ask-page.js)).
  - **Those Clew's page gives** ([src/page-tools.js](../src/page-tools.js)), only with *Read and
    write manuscripts* ticked: the manuscripts, their linked results and their references. Clew
    says what they are and does them (its `docs/65`), so a new one needs no new app. The last list
    is kept in `local-api/clew-tools.json` in the profile. A call goes to the tab where what it
    changes is open. A file it makes (Word or Markdown) is saved in Downloads, never over another,
    and the program is told only its name.

  MCP is **off by default**: until the user ticks *Let paired programs use yaqatw's tools* in
  Settings › General (`mcp` in `desktop-settings.json`), every request gets error `-32001`
  saying where to turn it on. The three ticks above are in the same section, off by default too
  (`mcpRestart`, `mcpSettings`, `mcpManuscripts`). There also the user pairs a program by its name; its
  token is shown once, inside the setups to copy ([src/mcp-setup.js](../src/mcp-setup.js)). A
  client that takes a URL and a header:
  `claude mcp add --transport http clew http://127.0.0.1:47830/mcp --header "Authorization: Bearer <token>"`.
  One that only starts a command runs [src/mcp-stdio.js](../src/mcp-stdio.js) (with Node, or
  `Clew.exe` and `ELECTRON_RUN_AS_NODE=1`; packaged, it lies outside `app.asar`, in
  `resources/app.asar.unpacked/src`). Given `CLEW_TOKEN`, it uses that token; without one it pairs
  on its first message (the app asks the user) and keeps the token in `~/.clew-mcp/<name>.token`.

## Data on the user's computer

What the app stores and what is encrypted is in the README's
[Your data on this computer](../README.md#your-data-on-this-computer).

## Setup

Node 22 (Clew wants ≥ 20.19, yaqatw builds on 20 or 22) and Git with access to both private
repos (your usual credentials locally; `GIT_TOKEN` in CI).

```sh
npm install
cp ../ariadne/.env env/clew.env          # build settings: see env/README.md
cp ../yaqatw/.env  env/yaqatw.env
```

## Everyday commands

| Command | What it does |
|---|---|
| `npm run sources` | Clone or update both apps into `.sources/<name>/` at their configured ref (shallow) |
| `npm run build:sites` | For each app: `.env` from `env/`, `npm ci`, its build, output copied to `sites/<name>/` with `.build-info.json` |
| `npm start` | Run the app against the already-built `sites/` |
| `npm run dev` | Each app's dev server with hot reload, behind the real origins, then Electron |
| `npm run build:tools` | Builds Clew's local tools (audio server, analysis) from `tools/` into `tools-dist/` |
| `npm test` | Unit tests (resolver, local server, certificate, tools engine, dictation install, site updates) |
| `npm run smoke` | Opens the app hidden and checks origin, local serving, iframe, network passthrough, CORS, redirects, permissions, service worker (`CLEW_SMOKE_TOOLS=1`: the tools, tray and settings window too) |
| `npm run dist` | `sources` → `build:sites` → `build:tools` → electron-builder: the installer for this OS in `release/` |
| `npm run package:dictation` | Packs a built dictation server for the clew-tools release (see below) |
| `npm run smoke:dictation` | Checks a built (or packed) dictation server: models, a file, live transcription (see below) |

`npm run build:sites -- clew` builds one app; `--install` forces `npm ci` in a local checkout, `--no-install` skips it wherever `node_modules` exists (e.g. while `npm run dev` is using it).

The installer: electron-builder's one-click NSIS, per user. [build/after-pack.cjs](../build/after-pack.cjs)
fails a build whose `app.asar` holds more than `src`, `node_modules` and the three config files
(a platform's `files` list that only excludes gets an implicit `**/*`, which once packed the
whole working folder). [build/installer.nsh](../build/installer.nsh) adds to the uninstaller,
not when it runs for an update (`${isUpdated}`): Yaqatw for Word's template and registry key,
and the start-at-login entry, go; the data folder and `Documents\Clew` stay. Tested on Windows
11 with a silent install, an install over it (all kept) and a silent uninstall (all removed).

### Using your own checkouts

To build or develop against the checkouts you already work in, instead of `.sources/`:

```sh
CLEW_PATH=../ariadne YAQATW_PATH=../../MSOFFICE/yaqatw npm run dev
```

or, permanently, a `sites.local.json` (ignored by Git):

```json
{
  "clew": { "path": "../ariadne" },
  "yaqatw": { "path": "C:/DEV/MSOFFICE/yaqatw" }
}
```

A local checkout is never cloned over or cleaned. It builds with its own `.env`, and `npm ci`
runs there only if it has no `node_modules` yet (or with `--install`). `<NAME>_REF` overrides a
ref (e.g. `YAQATW_REF=v3.0 npm run sources`).

### Traceability

Every build writes `sites/<name>/.build-info.json` (repo, ref, commit, its date, local changes,
time). **Help → About** shows it for each app (and whether it came with the installer or as an
update), and so does `window.alefaDesktop.buildInfo()`.

## Site updates (between installers)

Clew and yaqatw change far more often than the app around them, so the installed app also picks
up their newer builds by itself, **straight from the live sites** ([src/site-updates.js](../src/site-updates.js)):

1. **Cloudflare Pages builds each site on every push to `main`**, as before. The build now ends
   with `scripts/desktop-package.mjs` in each app's repo (npm's `postbuild:hub` in Clew,
   `postbuild` in yaqatw). On Cloudflare (`CF_PAGES=1`), for `main` only, it adds to the
   deployed site:
   - `/desktop/<name>-site-<commit12>.part1…N`: the whole output, with its `.build-info.json`,
     as one `.tar.gz` cut in parts of at most 20 MiB (Cloudflare Pages refuses files over
     25 MiB; today each site is one part, 17–20 MB);
   - `/desktop/version.json`: commit, commit date, size, SHA-256, the parts, `minDesktop`, and
     `version` (the repo's root package.json, or `DESKTOP_SITE_VERSION`): Settings shows it,
     the short commit for a build without one; builds are still ordered by commit date;
   - `/desktop/version.json.sig`: the Ed25519 signature (base64) of version.json's bytes, when
     the Cloudflare project has `DESKTOP_SIGNING_KEY` (`DESKTOP_REQUIRE_SIGNING=1` fails the
     build without it).

   Local builds, this repo's included, are unchanged.
2. **The app** reads `https://<host>/desktop/version.json` 15 s after start, then every 4 hours
   (`siteUpdates` in [desktop.config.json](../desktop.config.json)), through the default session,
   which is not diverted to the bundled files. It takes a build only if it names that site, is
   newer than what the app has (commit date) and allows this app version; the part addresses are
   built from the site and commit, and every part and the whole must match their size and
   SHA-256. It unpacks into `userData/site-updates/<name>/`.
3. **It switches at the next start** (a running page never has its files swapped underneath it);
   **Restart to update** appears in the tray and the Help menu meanwhile. **Settings › General ›
   Updates** shows which build of each site is running and what is waiting, and has **Check for
   updates** (also in the Help menu). A downloaded build is
   used only while it is newer than the installer's own, so a newer installer wins.

The trust is the site's own, as in a browser, **plus a signature**: `siteUpdates.publicKeys`
in [desktop.config.json](../desktop.config.json) holds two Ed25519 public keys (one the sites
sign with, one spare kept offline). A signature that matches neither is always refused; a
missing one is refused too (`siteUpdates.requireSignature`, on since both sites sign). A lost key stops site
updates only: installed apps keep the build they have, and an app release carrying a new public
key (it updates itself from GitHub, a separate channel) takes them up again. Settings › General
links to the releases page for anyone whose updates stop. Keys:
`node scripts/site-signing-key.mjs new <folder>` (prints the public key);
`node scripts/site-signing-key.mjs check` reads the live sites and says whether they are signed.
`DESKTOP_MIN_VERSION`, set in a Cloudflare project's
environment variables, marks builds that need a newer app (for a site that starts using
something new in `window.alefaDesktop`).

Updates are off in development and smoke runs; `CLEW_SITE_UPDATES=1` turns them on in a
development run, and `CLEW_SITE_UPDATES_BASE=<url>` reads `<url>/<name>/desktop/` instead of
the live sites.

## App updates and releases

The app updates itself from this repository's GitHub releases ([src/app-update.js](../src/app-update.js),
`electron-updater`). `build.publish` in `package.json` names the repository; electron-builder
writes it into the installed app (`resources/app-update.yml`) and writes `latest.yml` beside the
installer.

- The installed app checks 30 s after start, then with the site updates (every 4 hours), and on
  **Check for updates**. A newer release is downloaded in the background (only the changed
  blocks, from the old installer's `.blockmap`) and checked against the SHA-512 in `latest.yml`.
- **Restart to update** settles the pages and stops the tools first, as Quit does, then runs the
  installer silently and starts the new version. Quitting installs it without starting again.
- Off in development and smoke runs; `CLEW_APP_UPDATES=0` turns it off in an installed app,
  `CLEW_APP_UPDATES_URL=<url>` reads `<url>/latest.yml` instead of GitHub (a local test).
- The installer is unsigned, so the updater checks the SHA-512 only, not a publisher.
- A private repository's releases cannot be read without a token: the check then fails quietly
  (Settings shows "no release found").
- **macOS: tell only.** The Mac app is signed ad hoc, without a Developer ID, and macOS refuses
  to install an update over it. It asks GitHub's API for the latest release instead and Settings
  says "Version x is out: download it", linking to the release. Nothing is downloaded.
- Linux: the AppImage updates itself (`latest-linux.yml`); the deb is installed by hand.

**Releasing**:

1. Bump `version` in `package.json` and merge to `main`.
2. Windows, here: `npm run dist` gives `release/Clew-Setup-<version>.exe`, its `.blockmap` and
   `latest.yml`. `gh release create v<version> --title "Clew Desktop <version>" --notes-file
   <notes>` with the three files. All three are needed: `latest.yml` is what installed apps read,
   the `.blockmap` makes the next update a partial download.
3. macOS and Linux, on GitHub's machines: `gh workflow run build.yml -f release=v<version>`
   ([.github/workflows/build.yml](../.github/workflows/build.yml)). It builds the Mac app for
   Apple silicon and Intel (`Clew-<version>-mac-arm64.dmg`, `…-mac-x64.dmg`, and their zips)
   and the Linux AppImage and deb, runs `npm test` and the smoke run with the tools on each, and
   attaches the packages and `latest-linux.yml` to the release. Without `-f release=…` it only
   keeps them as the run's artifacts. Its secrets: `GIT_TOKEN` (read-only access to the private
   Clew and yaqatw repositories), `CLEW_ENV` and `YAQATW_ENV` (as in [env/README.md](../env/README.md)).

## Dev mode

`npm run dev` starts, for each app, its own dev server from its source folder, without editing
the app's repo. A clone in `.sources/` is first brought to the tip of its ref, and `npm ci`
runs again whenever its `package-lock.json` is not the one the last finished install used
(`node_modules/.clew-desktop-lock`): after an update, or after an install that stopped halfway.
`npm run dev -- --no-update` skips both; offline, the clone is used as it is. A local checkout is
used as it is. It stops before touching anything when a dev port is taken, since a dev run
still going uses those folders. Other flags go to Electron: `npm run dev --
--user-data-dir=<folder>` runs with a profile of its own.

- **Clew**: Vite, through [dev/vite-dev.mjs](../dev/vite-dev.mjs): the app's own `vite.config.ts`,
  with the port fixed (5173) and HMR pointed at `ws://localhost:5173`.
- **yaqatw**: webpack-dev-server, through [dev/webpack-dev.cjs](../dev/webpack-dev.cjs): the app's
  own `webpack.config.js` in development mode, served over plain http on port 3000 (no Office
  dev certificate needed) with HMR at `ws://localhost:3000/ws`.

The in-app server then forwards `https://clew.alefa.net/*` and `https://yaqatw.alefa.net/*` to
those dev servers, so the origin stays the real one. HMR goes straight to `localhost`
(WebSockets are not diverted). In dev, a 404 on an extension-less path is retried as `.html`,
as Pages would (`/embed` → `embed.html`). Electron restarts when anything in `src/` or the two
config files changes. Closing the window stops the dev servers.

Note that yaqatw's development build talks to a local signaling server (`ws://localhost:4444`),
as it does outside the desktop app.

## Clew's local tools (audio server, dictation, analysis)

The desktop app includes what used to be the separate "Clew tools" download: **one install, one
tray icon, one settings window.**

Their sources are in [tools/](../tools/) ([tools/README.md](../tools/README.md)), with their own
version (`tools/VERSION`) and tests.

- **The audio server** (`clew-audio-server`, C++, [tools/native](../tools/native/)) runs
  hidden as a child of the app: `clew-audio-server --control`, driven over its stdin/stdout, one
  JSON object per line (its `src/core/control.h` documents the commands). It ends when its stdin
  closes, so it never outlives the app. [src/tools/engine.js](../src/tools/engine.js) is the client.
- **Analysis** (`clew-analysis-server`, ~19 MB, [tools/analysis-server](../tools/analysis-server/))
  ships beside it and is started by it.
- **Dictation** (`clew-stt-server`, ~200 MB, [tools/stt-server](../tools/stt-server/)) is
  **downloaded on demand**, the first time someone
  presses *Install dictation* in Settings ([src/tools/dictation-install.js](../src/tools/dictation-install.js)):
  `dictation.json` from the latest public `yaqalab/clew-tools` release, the package address built
  from its version (never read from the file), size and SHA-256 checked, unpacked into
  `userData/dictation/<version>/`. When Settings opens, a newer version in the latest release is offered
  (**Update dictation**): the running speech server stops, the new one replaces it, and it starts
  again if it was on (2026-11-16; clew-tools 1.4 added the words Clew places training cuts by).
- **Same settings as the standalone tools**: `clew-audio-server/settings.json` in the user's config
  folder, so folders, the secret Clew already knows and both keys carry over. Clew in the window
  talks to `http://127.0.0.1:47821`, `:47822` and `:47823` exactly as the website does.
- **Tray**: a click opens Clew; the menu has the standalone tray's entries (copy the secret, audio
  folders, start/stop, dictation, analysis, start at login, quit). Closing Clew's window hides it;
  *Quit Clew* stops everything. The installed app starts at login from its first run (in the
  tray, `--hidden`); a development or test run never registers itself.
- **Settings window** ([src/tools/settings/](../src/tools/settings/)): General (start at login,
  developer tools, Clew's folder, connected programs, updates, activity), then Audio,
  Conversion, Dictation, Analysis. The audio server's problem banner shows on those four only.
- **Remove all Clew data from this computer** (Settings › General; [src/wipe.js](../src/wipe.js)):
  the profile, Clew's folder (optional) and the updater's downloads. An optional backup first:
  an AES-256 zip ([src/zip-aes.js](../src/zip-aes.js), WinZip AE-2, ZIP64 when needed; printable
  ASCII passphrases only, since 7-Zip reads others in the system code page), written after the
  pages are unloaded and the services stopped, then read back and checked before anything goes.
  Then Yaqatw for Word is removed, the login item cleared (installed app only), and a helper run
  by the app's executable as Node (`ELECTRON_RUN_AS_NODE`) deletes once the app has quit, logs to
  the temp folder and says how it went. A failed backup removes nothing and restarts Clew.
- **Developer tools** are not in the installed app's View menu unless Settings › General allows
  them (`<profile>/desktop-settings.json`, [src/app-settings.js](../src/app-settings.js)): on a
  shared computer they would show an open vault's data. DevTools opened any other way close again.
  A development run always has them.

Building the tools needs, on Windows, Visual Studio or Build Tools with the C++ workload (CMake
and Ninja come with it) and Python 3.10+. `npm run build:tools` builds this repository's `tools/`
as it is in the working tree (`tools-dist/build-info.json` names the commit, with `-dirty` when
`tools/` has uncommitted changes); `TOOLS_REF=<ref>` builds `tools/` at that ref (exported with
`git archive`; the working tree is not touched); `TOOLS_PATH=<dir>` builds another tools folder.
The tools' own tests run on GitHub for every push that changes them
(`.github/workflows/tools-native.yml`, `tools-python.yml`).

macOS and Linux (`CLEW_TOOLS_POSIX=1`): a C++17 compiler, CMake (Ninja when it is there, Make
otherwise) and Python 3.10+ with `venv`. On Linux (Ubuntu 24.04) the tools build, `npm test`
passes and the smoke run passes with the tools (`CLEW_SMOKE_TOOLS=1`); `electron-builder --linux`
makes an AppImage and a deb; macOS (arm64, x64) builds the same way on GitHub's machines
(`.github/workflows/build.yml`). On both, the audio server keeps its secret
in its settings file, readable by the user only, and converts with FFmpeg.

For development: `CLEW_STT_PROGRAM=<…/clew-stt-server.exe>` uses a dictation server you built,
`CLEW_TOOLS_CONFIG=<file>` another settings file, `CLEW_TOOLS_DIR=<dir>` other tool binaries.

**Publishing dictation** (once per release and system): build `tools/stt-server`
(`build_exe.ps1` on Windows, `build_dist.sh` on macOS and Linux), then
`npm run package:dictation`. It writes
`release-dictation/clew-stt-server-<version>-<platform>-<arch>.tar.gz` and adds it to
`release-dictation/dictation.json`; attach both to the `v<version>` release of
`yaqalab/clew-tools`. The package carries the dictation server's `THIRD-PARTY-NOTICES.txt` (its
GPL parts, with where to get their source). `npm run smoke:dictation` checks a built server (the tiny
model, a file, live transcription with voices); `-- --release release-dictation` installs the
package first, as the app does.

macOS and Linux are built on GitHub's machines by `.github/workflows/dictation.yml` (dispatch;
no secret needed): build, the server's tests, pack, the smoke from the installed package, then
the artifact `dictation-release`: the new packages and the release's live `dictation.json` with
them added ([scripts/merge-dictation.mjs](../scripts/merge-dictation.mjs)). Attach its files to
the clew-tools release by hand. A Linux package runs on systems with a glibc at least as new as
the build machine's (Ubuntu 24.04).

## The Word template (`word-plugin/`)

Yaqatw for Word, `yaqatw.dotm`: a Word template that talks to the app through the local API. A
**Yaqatw** tab with a **Coding** group (**Apply code ▾**, **Find code**, **New code**, **In
vivo**, **Highlight info**) and **Open Yaqatw** (yaqatw in an app window, working on this
document) and
**Connection** (says whether it is connected to the app). Windows only.

- **Installed by the app**: File › Install Yaqatw for Word… ([src/word-plugin.js](../src/word-plugin.js))
  copies it to Word's Startup folder (`%APPDATA%\Microsoft\Word\STARTUP`, where Word loads it
  at its next start, macros enabled: a trusted location), registers it with the local API as a
  client of kind `word-template` and writes its token to
  `HKCU\Software\VB and VBA Program Settings\yaqatw\Clew` (`Token`, and `Port` when not 47830).
  Installing is the consent: no pairing question. At each start the app replaces an installed
  template older than its own and reconnects one whose client is gone. Word holds the template
  while it runs: the update then waits, tried again every minute until Word is closed, and
  Settings › General says an update is waiting.
  File › Remove Yaqatw for Word… takes away the file, the key and the client. Settings › General
  shows the same (Word: install / remove) and lists the programs connected to the local API,
  each but the template's own with Disconnect.
  `CLEW_WORD_STARTUP_DIR` points it at another folder.
- **When the token is lost**, Connection offers to pair (the app asks the user). The template
  first allows the app to come to the front (`AllowSetForegroundWindow` with the `pid` from
  `/v1/hello`), and the app shows the question over a small always-on-top window: otherwise
  Windows keeps it behind Word.
- **Word windows** (Open Yaqatw): one app window per document, yaqatw's own `/embed` in a
  frame, unchanged, as Clew and Euro-Office embed it. The frame's host page
  ([src/word-host/](../src/word-host/), on its own origin `clew-word://bridge/`, the only page
  with `window.clewWord`) answers yaqatw's host calls (its `WebAdapter`): document operations go
  to Word, the rest (key/value storage, sync) stays in the page.
  - Another document of the project opens at a passage
    ([OtherDocs.bas](../word-plugin/src/OtherDocs.bas)): a `.docx` on this computer, or on the
    server the open document came from, in this Word or the window it already has. It is opened
    and read, never changed. yaqatw's Settings lists the Word files in the open one's folder.
  - The app cannot call into Word, so Word asks for work ([src/word-bridge.js](../src/word-bridge.js),
    local API routes `/v1/word/open|next|event|close`, for the template's client only): while a
    session is open a tick runs once a second (`Application.OnTime`), and a burst of operations
    runs back to back. Work that waits while Word is in a dialog fails after 30 s ("Word did
    not answer"), work taken and not answered after 60 s.
  - Operations ([WordOps.bas](../word-plugin/src/WordOps.bas), [Highlights.bas](../word-plugin/src/Highlights.bas)):
    custom XML parts (yaqatw's entities, the same parts as the web add-in), text, paragraphs
    (a table cell is a paragraph), selection, document variables (per-document settings),
    highlights as the web add-in makes them (content control, `yaqatw:id=<uuid>`, the overlap
    rules of its `WordDocumentHost`), Word's search (≤ 255 characters, as Office.js), the first
    table as metadata, comments. Each edit is one undo step, "Yaqatw".
  - Quotes, notes, figures and tables in a writing document ([Citations.bas](../word-plugin/src/Citations.bas)),
    as the web add-in inserts them: a linked one is a content control tagged `yaqat-cite-tag`
    whose id yaqatw keeps to refresh it. Ids are given as the web add-in gives them (`w:id`,
    signed); VBA's unsigned form is accepted too. A quote is text in the control (block quotes in
    the Quote style). A figure or a table is Word XML (flat OPC) in a paragraph of its own: the
    host page builds a figure's package (caption, picture at 96 pixels an inch, source;
    [figures.js](../src/word-host/figures.js)), yaqatw renders a table's and passes it as
    `ooxml`. Pictures wider than the text column are made to fit it; caption numbers (SEQ
    fields) are updated after each insert.
  - Colours: Word highlights come in 16 colours, which are yaqatw's swatch colours. A code's
    colour reaches Word as one of them, by yaqatw's own rule (its `wordColor`, copied in the host
    page): a palette colour is itself, any other the Word colour of its hue. The template only
    names the 16 as Word does (`HighlightIndex`) and decides no colour itself; a test keeps its
    list equal to the host page's palette.
  - The highlight under the cursor goes to yaqatw (`selectionchange`) through Word's
    `WindowSelectionChange` event, sent right after it, never from inside it.
  - The bridge's quick exchanges wait without `DoEvents`: letting Word do its background work
    there made each one take over a second in large documents.
  - Word keeps one `OnTime` timer, and the tick can be lost (seen once with nothing else setting
    one); a click in Word sets it again, but with nobody in Word nothing would. So when work has
    waited 4 s without Word asking (`onStall` in word-bridge.js), the app sets it again itself,
    as the click would: `Run("BridgeKeepTicking")` in the running Word through COM (PowerShell;
    never in a smoke run). Again at 8 and 16 s, three times at most until Word asks again: a
    Word that quit does not answer, and reaching into one that is shutting down can keep it
    running.
  - Word quitting ends its sessions at once (`App_Quit` → `Bridge.BridgeQuit`, which tells the
    app through `/v1/word/close`): otherwise they would live on in the app, their work waiting
    for a Word that no longer asks.
- **The ribbon's actions** ([Ribbon.bas](../word-plugin/src/Ribbon.bas)) are carried out by the
  document's yaqatw, through its host channel (`HostRpcServer`, as Euro-Office's menu uses it):
  `POST /v1/word/action { session, action, args }` → the app → the window's host page → yaqatw.
  A document without a session gets one with a hidden window (`show: false`); Open Yaqatw shows
  it. While an action waits, the template carries out the Word operations it needs
  (`Bridge.BridgeAction`), so the two never wait on each other. Actions: `codes`, `applyCode`,
  `newCode`, `inVivo`, `searchCites`, `insertCite`, `refreshCitations`, `unlinkCitations` (host
  page, after yaqatw is ready and the document's type known), and `showWindow`, `openPicker`
  (the app). Refresh and unlink of a whole document may take up to 5 minutes, the others 60 s.
  - **Per document type**: the host page asks yaqatw for the document's type (`getFileType`, then
    its `fileType` events) and copies it into the document variable `yaqatw.fileType`; the
    Coding group shows for `analyze`, the Writing group for `write`, neither for a document
    without a type (Clew Desktop alone, until the type is chosen in Yaqatw), and the ribbon
    refreshes when another document comes to the front. Coding in a writing document, inserting
    in an analysis one, or either without a type, says so instead of failing silently.
  - **Writing**: Insert quote, Insert artifact and Find and insert open the insert window
    ([insert.html](../src/word-host/insert.html)), searching highlights, artifacts or everything
    first: type to find (yaqatw's Writing › Cite search, `searchCiteSources`), Enter or a click
    inserts the result its usual way, the arrow (or →) shows the others (block quote, translation,
    a picture, not linked…; `insertCiteSource`). Refresh and Unlink all are Cite's own
    (`refreshAllCitations`, `unlinkAllCitations`); Unlink all asks first.
  - **Apply code ▾** is filled when it opens: the codes as the host page's `codes` gives them
    (yaqatw's live codes, neither deprecated nor merged; those applied lately first, one list
    with the picker's, kept in the host pages' storage), at most 25, each with a square of its
    Word colour ([CodeImages.bas](../word-plugin/src/CodeImages.bas), bitmaps in
    `%TEMP%\yaqatw-colors`), then Find code and New code. Why codes cannot be applied (the
    document's type) is the host page's `note`, shown as it is by the menu and the picker.
  - **What the template decides, and what it does not**: it knows Word (is the cursor in a
    highlight mark, the document's type and features as the host page copied them into document
    variables); what a passage, a code or a colour is, yaqatw decides, through the host page.
    The right-click entries show on any highlight mark, without asking yaqatw (that would hold
    up every right-click); Highlight info then asks, and for a mark yaqatw has no passage for,
    offers to remove the mark (`deleteHighlight`).
  - **Find code / New code**: the code picker, a small always-on-top app window
    ([picker.html](../src/word-host/picker.html)): type to find, Enter applies, Esc closes; New code
    with Word's 16 colours; Open Yaqatw for everything else. It only asks the document's own
    yaqatw (`word:picker-action`: codes, applyCode, newCode, searchCites, insertCite, the
    Highlight info actions, newCategory, newRelationship, showWindow; the insert window,
    Highlight info and the form window use the same channel).
  - **Highlight info**: the coded passage at the cursor (`HighlightAt`) in a small app window
    ([info.html](../src/word-host/info.html)), as yaqatw shows it when a highlight is clicked: its
    text; translation and notes, saved together (Save & close, Ctrl+Enter; yaqatw's
    `getHighlightDetails`, `updateHighlightDetails`); its codes, detached (×) or added at once
    (`detachCodeFromHighlight`, `attachCodeToHighlight`; detaching the last one removes the
    highlight, after asking); Translate when yaqatw has a translator set up
    (`getTranslateProviders`, `translateHighlightText`). A click (or right-click) on a code's chip
    edits the code: name, Word's colours, description (yaqatw's `updateCode`, which repaints the
    document's highlights when the name or colour changes; the colour is sent only when another
    one is chosen, so a code keeps its exact colour otherwise; the description only when it was
    changed).
    Under each code: its categories as tags (a click on the name edits the category's name and
    description, yaqatw's `updateCategory`; × takes the code out, **+ Category…** puts it in
    one), the relationships it is in with **Add…** / **Change…** (Add to relationship's window
    takes the place of Highlight info), **Passages** (yaqatw's
    `showHighlightsForCode`, then its window comes up) and **Manage ▾**: Deprecate…, Merge
    into…, Remove from this document…, Delete…. Each one first says what it reaches (yaqatw's
    `getCodeUsage`: passages here, elsewhere, in how many other files), what happens to the
    passages and where to undo it in Yaqatw (Reactivate, Unmerge, Trash), then its button
    (`deprecateCode` with a reason, `mergeCode` into a code picked from a list,
    `removeCodeFromFile`, `deleteCode`, which is a soft delete). Nothing final is done from Word.
    **Remove highlight** (footer, after asking) sends the passage to yaqatw's Trash
    (`deleteHighlight`); its text stays.
  - **What the open yaqatw can do**: the host page asks yaqatw's `getCapabilities` once per
    connection and turns its method list into features (`FEATURES` in host.js: categories,
    editCode, editCategory, relationships, relationshipCategories, removeHighlight, manage,
    showPassages).
    Highlight info shows only
    those; the list also goes into the document variable `yaqatw.features`, which the template
    reads to show Add to relationship (`HasFeature`). A yaqatw without `getCapabilities` gets
    what Word offered before (categories, code editing).
    [test/word-yaqatw-rpc.test.js](../test/word-yaqatw-rpc.test.js) checks every yaqatw method
    host.js names against a yaqatw checkout: `YAQATW_PATH=../yaqatw npm test` before a release
    (Clew bundles yaqatw `main`, so a method must be there).
  - **Yaqatw's AI requests, reviewed**: on connect the host page tells yaqatw it reviews them
    (`setHostFeatures({ aiGate: true })`), and yaqatw then asks before each request that carries
    text (yaqatw's `service/ai/aiGate.ts`; host.js's `aiGate_review`). A model on this computer
    passes; anything else is shown in a window in front
    ([review.html](../src/word-host/review.html), through `word:review` in main.js) once per run:
    the feature, the provider and model, where it goes, and the text without the request's
    settings. It goes only on Send; Cancel, Esc, closing the window or the Word window going
    away sends nothing, and a cancelled run is not asked about again. A Word document has no
    Clew names list, so nothing is replaced (the window says so) and `aiGate_restore` gives the
    answer back as it is.
  - **Right-click**: **Apply code ▸** (the ribbon's menu, with In vivo); in a coded passage only
    (`Ribbon_PassageVisible`), **Add to category ▸**, **Add to relationship ▸** (when the
    document's yaqatw can, `Ribbon_RelationsVisible`) and **Highlight info**. In analysis
    documents only, before Cut in Word's menus on text, in a list and on a misspelled word (there
    after Word's Spelling submenu, which holds the suggestions), then a separator before Cut.
    Add to category is about the passage's codes, since a category holds codes: with one code,
    every category, ticked when the code is in it (a click adds or removes it), then New
    category… (the small form window, form.html?kind=category: name and description; a name
    already taken puts the code in that category); with several, a submenu of those for each
    code (host actions `categoryMenu`, `addToCategory`, `removeFromCategory`, `newCategory`;
    yaqatw's `getCategoryMenuItems`, `getCategoriesForCode`, `attachCategoryToCode`,
    `detachCategoryFromCode`, `createCategoryAndAttach`).
    Add to relationship works the same way, a relationship holding codes and categories in its
    instances. Its items are the passage's codes, then the categories they are directly in (once
    each; a submenu per item when there are several). For each: every relationship, a tick when
    it has one instance, otherwise a submenu of its instances' ticks and New instance (named by
    yaqatw, "<relationship> N"); then New relationship… (form.html?kind=relationship, with
    `&item=category` for a category; its first instance holds the item). **More…** opens the
    window ([relate.html](../src/word-host/relate.html)): the codes, each with its categories and
    their parents as a tree, and the relationships of the one chosen, with ticks, New instance
    and New relationship; parent categories are only there, as a menu is no place for a tree.
    Host actions `relationshipMenu`, `relateItems`, `itemRelationships`, `addToRelationship`,
    `removeFromRelationship`, `newInstance`, `newRelationship` (each takes `{ itemId, kind }`, or
    a code's `codeId`); yaqatw's `getRelationshipMenu`, `addCodeToInstance`,
    `removeCodeFromInstance`, `addInstanceWithCode`, `createRelationshipAndAttach`, and for
    categories `addItemToInstance`, `addInstanceWithItem`, `createRelationshipWithItem`
    (feature `relationshipCategories`: an older yaqatw offers codes only).
    After an action from these menus, Word's status bar says what was done ("“Calm” added to
    “Feelings”."): the host action answers `{ status }` and the template's `Act` shows it.
    Each Apply code, Add to category and Add to relationship menu has ids of its own
    (`Ribbon_CodesMenu`, `Ribbon_CategoriesMenu`, `Ribbon_RelationshipsMenu`);
    [test/word-ribbon.test.js](../test/word-ribbon.test.js) checks ids and callbacks against the
    VBA.
  - `CLEW_WORD_DEBUG=1` copies a Word window's console (yaqatw's included) to the app's log.
    `CLEW_TOOLS=0` keeps the tools out of a run (a second Clew for tests beside the one in use).
- Sources: VBA modules in `word-plugin/src/*.bas` and `*.cls` (ASCII only; project name
  `Yaqatw`), the ribbon in `word-plugin/customUI/customUI14.xml`, its own pictures in
  `word-plugin/customUI/images/<name>.png` (named `image="<name>"`; Open Yaqatw has yaqatw's
  logo, a copy of yaqatw's `assets/icon-64.png`). No VBScript components
  (Windows is retiring VBScript). Module-level declarations go at the top of a module (VBA
  refuses them anywhere else).
- Build, on Windows with Word: `npm run build:word` (part of `npm run dist`; skipped on other
  systems), or `word-plugin\build.ps1` itself → `word-plugin/dist/yaqatw.dotm`, which the Windows
  installer ships as `resources/word-plugin/yaqatw.dotm`; `build.ps1 -Install` also copies it to
  the Startup folder. The build runs a hidden Word of its own, which needs "Trust access to the
  VBA project object model" (`AccessVBOM`): the script turns it on for the build only and puts
  the old value back once that Word has exited, also when the build fails or hangs (90 s). It
  compiles the VBA there: a compile error fails the build with Word's message (read off the
  dialog), and leaves no template behind.
