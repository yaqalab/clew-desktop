'use strict';
/** Clew's own tools for paired programs: updates, a restart, settings (src/clew-tools.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAsk } = require('../src/ask-page');
const { createClewTools, TOOLS } = require('../src/clew-tools');
const { createMcp } = require('../src/mcp');
const { createReopenNote, KEPT_MS } = require('../src/reopen-note');

const quiet = { log() {}, warn() {} };
const NOTHING_WAITS = {
  app: { enabled: true, current: '1.0.0', status: 'up-to-date' },
  sites: [
    { name: 'clew', version: '2.0.0', commit: 'aaaaaaaaaa', waiting: null, last: { status: 'current' } },
    { name: 'yaqatw', version: '3.0.0', commit: 'bbbbbbbbbb', waiting: null, last: { status: 'current' } },
  ],
};
const place = (remembered) => async () => ({ vaultId: 'v1', remembered });

/** The tools over an app that only notes what it is told. */
function fresh(over = {}) {
  const app = {
    may: { restart: true, settings: true },
    updates: structuredClone(NOTHING_WAITS),
    checks: 0,
    restarts: [],
    busy: { leaving: false, words: 0, calls: 1 },
    last: null,
    ask: place(true),
    ...over,
  };
  const tools = createClewTools({
    allowed: (what) => app.may[what],
    updates: () => app.updates,
    check: async () => {
      app.checks++;
      await app.onCheck?.();
    },
    ask: (method, args) => app.ask(method, args),
    busy: () => app.busy,
    restart: async (by, vaultId) => app.restarts.push({ by, vaultId }),
    last: () => app.last,
    checkMs: 40,
  });
  const call = async (name, args = {}) => {
    const r = await tools.call(name, args, 'Claude Code');
    return { text: r.content[0].text, isError: r.isError };
  };
  return { app, tools, call };
}

test('updates: what runs, what is downloaded, and how to use it', async () => {
  const { app, call } = fresh();
  const none = await call('clew_updates');
  assert.equal(app.checks, 1);
  assert.equal(none.text, 'Clew Desktop 1.0.0: up to date.\nClew 2.0.0 (aaaaaaa): up to date.\nyaqatw 3.0.0 (bbbbbbb): up to date.');
  app.updates.app = { enabled: true, current: '1.0.0', status: 'ready', version: '1.1.0' };
  app.updates.sites[1].waiting = { version: '3.1.0', commit: 'cccccccccc' };
  const some = (await call('clew_updates', { check: false })).text;
  assert.equal(app.checks, 1);
  assert.match(some, /Clew Desktop 1\.0\.0: 1\.1\.0 is downloaded/);
  assert.match(some, /yaqatw 3\.0\.0 \(bbbbbbb\): 3\.1\.0 \(ccccccc\) is downloaded/);
  assert.match(some, /A restart is needed .*\(clew_restart\)\.$/);
  app.may.restart = false;
  assert.match((await call('clew_updates', { check: false })).text, /turn on “Update and restart Clew”/);
});

test('updates: a check that is long or fails is not waited for, nor an error', async () => {
  const { app, call } = fresh();
  app.updates.app = { enabled: true, current: '1.0.0', status: 'downloading', version: '1.1.0', percent: 40 };
  app.onCheck = () => new Promise(() => {});
  assert.match((await call('clew_updates')).text, /1\.1\.0 is being downloaded \(40%\)/);
  app.onCheck = async () => {
    throw new Error('offline');
  };
  app.updates.app = { enabled: true, current: '1.0.0', status: 'error', error: 'offline' };
  const r = await call('clew_updates');
  assert.equal(r.isError, false);
  assert.match(r.text, /could not look for a newer version \(offline\)/);
});

test('restart: off until the user allows it, whatever is asked', async () => {
  const { app, call } = fresh({ may: { restart: false, settings: true } });
  for (const args of [{}, { anyway: true }]) {
    const r = await call('clew_restart', args);
    assert.equal(r.isError, true);
    assert.match(r.text, /turn on “Update and restart Clew”/);
  }
  assert.deepEqual(app.restarts, []);
});

test('restart: the same vault opens again, and the answer says what is installed', async () => {
  const { app, call } = fresh();
  app.updates.app = { enabled: true, current: '1.0.0', status: 'ready', version: '1.1.0' };
  app.updates.sites[0].waiting = { version: '2.1.0', commit: 'dddddddddd' };
  const r = await call('clew_restart');
  assert.equal(r.isError, false);
  assert.match(r.text, /with Clew Desktop 1\.1\.0, Clew 2\.1\.0 \(ddddddd\)\. It opens the same vault and tabs again/);
  assert.deepEqual(app.restarts, [{ by: 'Claude Code', vaultId: 'v1' }]);
});

test('restart: refused with the reason when Clew would come back out of reach, unless anyway', async () => {
  const silent = async () => {
    throw Object.assign(new Error('Clew did not answer.'), { code: 'silent' });
  };
  const downloading = structuredClone(NOTHING_WAITS);
  downloading.app = { enabled: true, current: '1.0.0', status: 'downloading', version: '1.1.0', percent: 7 };
  for (const [over, why] of [
    [{ ask: place(false) }, /does not remember the open vault/],
    [{ ask: silent }, /cannot say which vault is open/],
    [{ busy: { leaving: false, words: 2, calls: 1 } }, /2 Word document\(s\) are open/],
    [{ busy: { leaving: false, words: 0, calls: 2 } }, /another call from a program/],
    [{ updates: downloading }, /still being downloaded \(7%\)/],
  ]) {
    const { app, call } = fresh(over);
    const r = await call('clew_restart');
    assert.equal(r.isError, true);
    assert.match(r.text, why);
    assert.deepEqual(app.restarts, []);
    assert.equal((await call('clew_restart', { anyway: true })).isError, false);
    assert.equal(app.restarts.length, 1);
  }
  // Only a remembered vault is ever opened again.
  const { app, call } = fresh({ ask: place(false) });
  await call('clew_restart', { anyway: true });
  assert.equal(app.restarts[0].vaultId, null);
});

test('restart: no vault open is no reason against it; closing already is, anyway or not', async () => {
  const locked = fresh({
    ask: async () => {
      throw new Error('No vault is open in Clew.');
    },
  });
  assert.match((await locked.call('clew_restart')).text, /starts at its list of vaults/);
  const closing = fresh({ busy: { leaving: true, words: 0, calls: 1 } });
  assert.equal((await closing.call('clew_restart', { anyway: true })).isError, true);
  assert.deepEqual(closing.app.restarts, []);
});

test('restart: what came of the last one is said', async () => {
  const { app, call } = fresh();
  app.last = { at: Date.now(), by: 'Claude Code', done: true };
  assert.match((await call('clew_updates')).text, /asked for by Claude Code at .* is done\./);
  app.last = { at: Date.now(), by: 'Claude Code', done: false, why: 'a page was kept open.' };
  assert.match((await call('clew_updates')).text, /did not happen: a page was kept open\./);
});

test('settings: seen and changed only when allowed; the value before is said', async () => {
  const asked = [];
  const ask = async (method, args) => {
    asked.push([method, args]);
    if (method === 'settings') return [{ name: 'theme', value: 'dark', takes: 'light, dark', about: 'light or dark' }];
    if (args.theme === 'blue') throw new Error('"theme" takes: light, dark.');
    return args.theme === 'dark' ? [] : [{ name: 'theme', from: 'dark', to: args.theme }];
  };
  const { app, call } = fresh({ ask });
  app.may.settings = false;
  for (const name of ['clew_settings', 'clew_settings_change']) {
    const r = await call(name, { settings: { theme: 'light' } });
    assert.equal(r.isError, true);
    assert.match(r.text, /turn on “See and change Clew’s settings”/);
  }
  assert.deepEqual(asked, []);
  app.may.settings = true;
  assert.equal((await call('clew_settings')).text, 'theme: dark (light or dark; takes light, dark)');
  assert.equal((await call('clew_settings_change', { settings: { theme: 'light' } })).text, 'Changed:\ntheme: light (before: dark)');
  assert.match((await call('clew_settings_change', { settings: { theme: 'dark' } })).text, /^Nothing to change/);
  assert.deepEqual(await call('clew_settings_change', { settings: { theme: 'blue' } }), { text: '"theme" takes: light, dark.', isError: true });
});

test('in MCP: listed after yaqatw’s, also from the last start’s list; they work while yaqatw does not', async () => {
  const { tools } = fresh();
  const yaqatwTools = [{ name: 'documents_list', names: 'wire', inputSchema: { type: 'object' } }];
  const y = {
    up: true,
    listTools: async () => {
      if (!y.up) throw new Error('not open');
      return yaqatwTools;
    },
    callTool: async () => {
      throw new Error('not open');
    },
  };
  let keptList = null;
  const start = () => createMcp({ yaqatw: y, log: quiet, own: tools, remember: { read: () => keptList, write: (l) => (keptList = l) } });
  let mcp = start();
  const rpc = (method, params) => mcp.answer({ jsonrpc: '2.0', id: 1, method, params }, 'Claude Code');
  const names = async () => (await rpc('tools/list')).result.tools.map((t) => t.name);
  const all = ['documents_list', ...TOOLS.map((t) => t.name)];
  y.up = false;
  // Never seen yaqatw: the program tries again rather than keep a list without its tools.
  assert.equal((await rpc('tools/list')).error.code, -32000);
  assert.equal((await rpc('tools/call', { name: 'clew_updates' })).result.isError, false);
  y.up = true;
  assert.deepEqual(await names(), all);
  y.up = false;
  mcp = start();
  assert.deepEqual(await names(), all);
  assert.equal((await rpc('tools/call', { name: 'documents_list' })).result.isError, true);
  assert.match((await rpc('initialize', {})).result.instructions, /^Tools of yaqatw.*clew_/);
  assert.equal(mcp.calls(), 0);
});

test('asking the page: answered by that page only, refused or late said as such', async () => {
  const ipc = new EventEmitter();
  const ask = createAsk(ipc, { timeoutMs: 30 });
  const page = { sent: [], send: (...m) => page.sent.push(m) };
  const answer = (contents, a) => ipc.emit('programs:answer', { sender: contents }, page.sent.at(-1)[1], a);
  const first = ask(page, 'place');
  answer({}, { ok: true, value: 'from another page' });
  answer(page, { ok: true, value: 'v1' });
  assert.equal(await first, 'v1');
  assert.deepEqual(page.sent[0], ['programs:ask', 1, 'place', null]);
  const refusedOne = ask(page, 'place');
  answer(page, { ok: false, error: 'No vault is open in Clew.' });
  await assert.rejects(refusedOne, (e) => e.message === 'No vault is open in Clew.' && e.code === undefined);
  const old = ask(page, 'place');
  answer(page, { ok: false, old: true });
  await assert.rejects(old, { code: 'old' });
  await assert.rejects(ask(page, 'place'), { code: 'silent' });
  await assert.rejects(ask(null, 'place'), { code: 'silent' });
  await assert.rejects(ask({ send: () => {}, isDestroyed: () => true }, 'place'), { code: 'silent' });
});

test('the note for the next start: read once, not when old or broken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clew-note-'));
  const file = path.join(dir, 'restart.json');
  let time = 1000;
  const note = createReopenNote(file, { now: () => time });
  assert.equal(note.take(), null);
  note.write({ vaultId: 'v1', by: 'Claude Code', tab: 2 });
  assert.deepEqual(note.take(), { at: 1000, vaultId: 'v1', by: 'Claude Code', tab: 2 });
  assert.equal(note.take(), null);
  note.write({ vaultId: 'v1', by: 'x', tab: null });
  time += KEPT_MS + 1;
  assert.equal(note.take(), null);
  assert.equal(fs.existsSync(file), false);
  note.write({ vaultId: null, by: 'x', tab: null });
  assert.equal(note.take().vaultId, null);
  note.write({ vaultId: 'v1', by: 'x', tab: null });
  note.clear();
  assert.equal(note.take(), null);
  fs.writeFileSync(file, '{broken');
  assert.equal(note.take(), null);
  fs.rmSync(dir, { recursive: true });
});
