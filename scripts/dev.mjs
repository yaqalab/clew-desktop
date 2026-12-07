#!/usr/bin/env node
// `npm run dev`: each app's own dev server (with hot reload) behind its real origin, then
// Electron. Electron restarts when main-process code or config changes; closing the app
// window stops everything.
//
// Sources come from the same place as for a build: `.sources/<name>` (run `npm run sources`
// first), or a local checkout (`CLEW_PATH=../ariadne`, `sites.local.json`). Install the app's
// dependencies there first (`npm run build:sites` does, or `npm ci` in the app). A clone in
// `.sources/` is first brought to the tip of its ref, and reinstalled when its lockfile changed
// (`--no-update` skips that); a local checkout is used as it is.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { ROOT, childEnv, fail, git, loadSites, run, updateClone, upperDrive } from './lib.mjs';
import { launchElectron } from './electron.mjs';

const RUNNERS = {
  vite: (site) => [join(ROOT, 'dev', 'vite-dev.mjs'), site.dir, site.devRoot || '.', String(site.devPort)],
  webpack: (site) => [join(ROOT, 'dev', 'webpack-dev.cjs'), site.dir, String(site.devPort)],
};

const children = new Set();
let electron = null;
let stopping = false;

function prefixed(stream, label) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) console.log(`[${label}] ${line}`);
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, 'localhost');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function waitForPort(site, child, timeoutMs = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) fail(`[${site.name}] dev server exited (${child.exitCode})`);
    if (await portOpen(site.devPort)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`[${site.name}] dev server did not open port ${site.devPort}`);
}

function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  if (electron) electron.kill();
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), 500);
}

function startElectron() {
  electron = launchElectron(electronArgs, { CLEW_DESKTOP_DEV: '1' });
  const self = electron;
  self.on('exit', () => {
    if (electron === self && !stopping) {
      console.log('[dev] app closed, stopping dev servers');
      stopAll(0);
    }
  });
}

let restartTimer = null;
function restartElectron(reason) {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    console.log(`[dev] ${reason} changed, restarting Electron`);
    const old = electron;
    electron = null;
    if (old) {
      old.once('exit', startElectron);
      old.kill();
    } else startElectron();
  }, 300);
}

process.on('SIGINT', () => stopAll(130));
process.on('SIGTERM', () => stopAll(143));

/**
 * A clone in `.sources/` follows its ref: brought to its tip before the dev server starts.
 * Offline, the clone is used as it is.
 */
function freshen(site) {
  try {
    const { before, after } = updateClone(site);
    console.log(
      before === after
        ? `[${site.name}] ${site.ref} @ ${after.slice(0, 12)} (up to date)`
        : `[${site.name}] ${site.ref}: ${before ? before.slice(0, 12) : 'new clone'} → ${after.slice(0, 12)}`,
    );
  } catch (err) {
    console.warn(`[${site.name}] ⚠ could not update .sources/${site.name}, using it as it is: ${err.message.split('\n')[0]}`);
  }
}

/**
 * The clone's dependencies match its lockfile: installed again when the lockfile is not the one
 * the last install finished with (an update moved it, or an install stopped halfway). The mark
 * is written only once the install has finished; `npm ci` removes node_modules, mark included.
 */
async function installIfStale(site) {
  const lock = join(site.dir, 'package-lock.json');
  if (!existsSync(lock)) return;
  const want = createHash('sha256').update(readFileSync(lock)).digest('hex');
  const mark = join(site.dir, 'node_modules', '.clew-desktop-lock');
  if (existsSync(mark) && readFileSync(mark, 'utf8').trim() === want) return;
  console.log(`[${site.name}] dependencies do not match package-lock.json: installing`);
  await run(site.installCommand || 'npm ci', { cwd: site.dir, label: site.name });
  writeFileSync(mark, `${want}\n`);
}

const args = process.argv.slice(2);
// Other flags go to Electron, e.g. `npm run dev -- --user-data-dir=<folder>` for a profile of its own.
const electronArgs = args.filter((a) => a.startsWith('--') && a !== '--no-update');
const sites = loadSites(args.filter((a) => !a.startsWith('--')));
// Before anything moves: a dev run already going uses these clones, and an update or install
// under its servers would break it.
for (const site of sites) {
  if (await portOpen(site.devPort)) fail(`[${site.name}] port ${site.devPort} is already in use (is a dev run still going?)`);
}
for (const site of sites) {
  if (site.local) {
    const sha = git(['rev-parse', 'HEAD'], site.dir, { check: false });
    console.log(`[${site.name}] local checkout ${site.dir}${sha ? ` @ ${sha.slice(0, 12)}` : ''}`);
  } else if (!args.includes('--no-update')) {
    freshen(site);
    await installIfStale(site);
  }
}
for (const site of sites) {
  if (!existsSync(join(site.dir, 'node_modules'))) {
    fail(`[${site.name}] no node_modules in ${site.dir}: run "npm run sources && npm run build:sites" or install it.`);
  }
  const runner = RUNNERS[site.devServer];
  if (!runner) fail(`[${site.name}] unknown devServer "${site.devServer}"`);
  if (site.devPrepare) await run(site.devPrepare, { cwd: site.dir, label: site.name });

  console.log(`[dev] starting ${site.name} (${site.devServer}) on http://localhost:${site.devPort} → https://${site.host}`);
  const child = spawn(process.execPath, runner(site), {
    cwd: upperDrive(site.dir),
    env: childEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  prefixed(child.stdout, site.name);
  prefixed(child.stderr, site.name);
  child.on('exit', (code) => {
    children.delete(child);
    if (!stopping) {
      console.error(`[${site.name}] dev server exited (${code})`);
      stopAll(1);
    }
  });
  await waitForPort(site, child);
}

startElectron();

for (const target of ['src', 'sites.config.json', 'desktop.config.json']) {
  const full = join(ROOT, target);
  watch(full, { recursive: target === 'src' }, (_event, file) => restartElectron(file ? `${target}/${file}` : target));
}
