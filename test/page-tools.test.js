'use strict';
/** The tools Clew's page gives paired programs (src/page-tools.js): listed, allowed, carried. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClewTools, offText, SWITCHES } = require('../src/clew-tools');
const { createMcp } = require('../src/mcp');
const { createPageTools, saveBeside } = require('../src/page-tools');

const quiet = { log() {}, warn() {} };
const tool = (name, more = {}) => ({
  name,
  title: `T ${name}`,
  description: 'd',
  inputSchema: { type: 'object' },
  annotations: { readOnlyHint: false },
  may: 'manuscripts',
  ...more,
});

function fresh(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clew-page-tools-'));
  const app = {
    on: true,
    locked: false,
    kept: null,
    tools: [tool('clew_read', { annotations: { readOnlyHint: true } }), tool('clew_write')],
    pages: [{ id: 'a' }],
    holds: null,
    asked: [],
    answer: async () => ({ text: 'done' }),
    dir,
    ...over,
  };
  const page = createPageTools({
    known: (may) => Object.hasOwn(SWITCHES, String(may)),
    allowed: () => app.on,
    offText,
    pages: () => app.pages,
    async ask(p, method, args) {
      if (app.locked || !p) throw new Error('No vault is open in Clew.');
      if (method === 'programTools') return app.tools;
      if (method === 'programHolds') return p.id === app.holds;
      app.asked.push([p.id, args]);
      return app.answer(args);
    },
    downloads: () => dir,
    remember: { read: () => app.kept, write: (l) => (app.kept = l) },
    log: quiet,
  });
  return { app, page };
}

test('the list: Clew’s own, without what this app has no switch for, and kept while it is locked', async () => {
  const { app, page } = fresh();
  app.tools.push(tool('clew_other', { may: 'something-new' }), tool('documents_read'), tool('clew_bare', { may: undefined }), 'x');
  const list = await page.list();
  assert.deepEqual(list.map((t) => t.name), ['clew_read', 'clew_write']);
  assert.equal(Object.hasOwn(list[0], 'may'), false);
  assert.deepEqual(list[0].annotations, { readOnlyHint: true, title: 'T clew_read' });
  // The next start, before the vault is open.
  const next = fresh({ kept: app.kept, locked: true });
  assert.deepEqual((await next.page.list()).map((t) => t.name), ['clew_read', 'clew_write']);
  await assert.rejects(next.page.call('clew_read', {}, 'Chat'), /No vault is open/);
  // A Clew from before, never seen with any.
  assert.deepEqual(await fresh({ locked: true }).page.list(), []);
});

test('a call: refused until the user allows it, then carried with who asks', async () => {
  const { app, page } = fresh({ on: false });
  await assert.rejects(page.call('clew_read', {}, 'Chat'), /turn on “Read and write manuscripts”/);
  assert.deepEqual(app.asked, []);
  app.on = true;
  assert.deepEqual(await page.call('clew_write', { section: 's' }, 'Chat'), { text: 'done', isError: false });
  assert.deepEqual(app.asked, [['a', { name: 'clew_write', args: { section: 's' }, client: 'Chat' }]]);
  await assert.rejects(page.call('clew_nope', {}, 'Chat'), /no tool named clew_nope/);
});

test('a call goes to the page where the section is open', async () => {
  const { app, page } = fresh({ pages: [{ id: 'a' }, { id: 'b' }], holds: 'b' });
  await page.call('clew_write', {}, 'Chat');
  app.holds = null;
  await page.call('clew_write', {}, 'Chat');
  assert.deepEqual(app.asked.map(([p]) => p), ['b', 'a']);
});

test('no answer in time: a change may have been made, and that is said', async () => {
  const late = async () => {
    throw Object.assign(new Error('Clew did not answer.'), { code: 'silent' });
  };
  const { page } = fresh({ answer: late });
  await assert.rejects(page.call('clew_write', {}, 'Chat'), /may have been made all the same/);
  await assert.rejects(page.call('clew_read', {}, 'Chat'), { message: 'Clew did not answer.' });
});

test('a file goes to Downloads, never over another, and never elsewhere', async () => {
  const file = { name: 'tea.docx', bytes: new Uint8Array([1, 2]) };
  const { app, page } = fresh({ answer: async () => ({ text: 'The manuscript.', file }) });
  assert.match((await page.call('clew_write', {}, 'Chat')).text, /as “tea\.docx”/);
  assert.match((await page.call('clew_write', {}, 'Chat')).text, /as “tea \(2\)\.docx”/);
  assert.deepEqual([...fs.readFileSync(path.join(app.dir, 'tea (2).docx'))], [1, 2]);
  assert.equal(saveBeside(app.dir, '../../out.md', file.bytes), 'out.md');
  assert.equal(saveBeside(app.dir, '...docx', file.bytes).endsWith('.docx'), true);
  assert.throws(() => saveBeside(app.dir, 'run.exe', file.bytes), /kind of file/);
  assert.equal(fs.existsSync(path.join(app.dir, '..', '..', 'out.md')), false);
  fs.rmSync(app.dir, { recursive: true });
});

test('in MCP: after the app’s own tools, and a refusal is an answer the program reads', async () => {
  const { app, page } = fresh();
  const own = createClewTools({ allowed: () => true, page });
  const y = { listTools: async () => [{ name: 'documents_list', names: 'wire', inputSchema: {} }], callTool: async () => ({}) };
  const mcp = createMcp({ yaqatw: y, log: quiet, own });
  const rpc = async (method, params) => (await mcp.answer({ jsonrpc: '2.0', id: 1, method, params }, 'Chat')).result;
  const names = (await rpc('tools/list')).tools.map((t) => t.name);
  assert.deepEqual([names[0], ...names.slice(-3)], ['documents_list', 'clew_settings_change', 'clew_read', 'clew_write']);
  assert.deepEqual(await rpc('tools/call', { name: 'clew_write', arguments: { a: 1 } }), {
    content: [{ type: 'text', text: 'done' }],
    isError: false,
  });
  app.answer = async () => {
    throw new Error('No section sec-1.');
  };
  assert.deepEqual(await rpc('tools/call', { name: 'clew_write' }), {
    content: [{ type: 'text', text: 'No section sec-1.' }],
    isError: true,
  });
});
