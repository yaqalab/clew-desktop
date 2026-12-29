'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createLocalApi, createClients } = require('../src/local-api');
const { createMcp, wireNames, PROTOCOLS, OFF_MESSAGE } = require('../src/mcp');
const { createYaqatwTools, rpcScript, UNREACHABLE, OUTDATED, STARTING, CANCELLED } = require('../src/yaqatw-tools');

const quiet = { log() {}, warn() {} };

const TOOLS = [
  {
    name: 'documents.list',
    title: 'List documents',
    description: 'The documents of the project.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    risk: 'read',
  },
  {
    name: 'codes.propose',
    description: 'Proposes a code. Read documents.list first.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Not in documents.list yet.' } } },
    risk: 'write',
  },
];

/** yaqatw's tools as it gives them on the wire (yaqatw 3.13.1 on, `names: 'wire'`). */
const WIRE_TOOLS = [
  { ...TOOLS[0], name: 'documents_list', names: 'wire' },
  { ...TOOLS[1], name: 'codes_propose', description: 'Proposes a code. Read documents_list first.', names: 'wire' },
];

/**
 * A yaqatw that answers like HostRpcServer's listTools / callTool; `wire`: as yaqatw 3.13.1 on,
 * which shapes names and results itself and takes older names back.
 */
function fakeYaqatw({ wire = false } = {}) {
  const seen = { lists: [], calls: [], signals: [] };
  const y = {
    reachable: true,
    // Set: a call waits until it is stopped, as a long analysis would.
    hold: false,
    async listTools(client) {
      seen.lists.push(client);
      if (!y.reachable) throw new Error(UNREACHABLE);
      return wire ? WIRE_TOOLS : TOOLS;
    },
    async callTool(name, args, client, { signal } = {}) {
      seen.calls.push({ name, args, client });
      seen.signals.push(signal);
      if (!y.reachable) throw new Error(UNREACHABLE);
      if (y.hold) {
        await new Promise((resolve) => {
          if (signal?.aborted) resolve();
          signal?.addEventListener('abort', resolve);
        });
        throw new Error(CANCELLED);
      }
      if (wire && !['documents_list', 'codes_propose', 'codes_add'].includes(name)) {
        return { ok: false, error: `Unknown tool: ${name}`, unknown: true, names: 'wire' };
      }
      if (wire) {
        return { ok: true, text: `ran ${name}\n\nLinks:\n- Interview 1 [document p01]`, summary: 'done', names: 'wire' };
      }
      if (name === 'codes.propose' && !args.name) return { ok: false, error: 'Arguments of codes.propose not valid: name is required. See documents.list.' };
      return {
        ok: true,
        text: `ran ${name}`,
        summary: 'done',
        links: [{ kind: 'document', fileId: 'p01', label: 'Interview 1' }],
        truncated: false,
      };
    },
  };
  return { y, seen };
}

async function fresh(t, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clew-mcp-test-'));
  const clients = createClients(path.join(dir, 'clients.json'));
  const { y, seen } = fakeYaqatw(o);
  const mcp = createMcp({ yaqatw: y, version: '9.9.9', log: quiet, enabled: () => y.on !== false });
  const api = createLocalApi({ port: 0, clients, approve: async () => false, routes: { '/mcp': mcp.route }, log: quiet });
  const port = await api.listen();
  t.after(async () => {
    await api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const program = clients.add('Claude Code').token;
  const template = clients.add('Yaqatw for Word', { kind: 'word-template' }).token;
  const post = (body, token = program, raw) =>
    new Promise((resolve, reject) => {
      const data = raw ?? JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/mcp',
          headers: {
            host: `127.0.0.1:${port}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': Buffer.byteLength(data),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  let id = 0;
  const rpc = async (method, params) => (await post({ jsonrpc: '2.0', id: ++id, method, params })).body;
  return { post, rpc, y, seen, template, port, clients, program };
}

test('initialize: the protocol asked for when known, else the newest; tools only', async (t) => {
  const { rpc } = await fresh(t);
  const a = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.equal(a.result.protocolVersion, '2025-03-26');
  assert.deepEqual(a.result.capabilities, { tools: { listChanged: false } });
  assert.equal(a.result.serverInfo.version, '9.9.9');
  assert.match(a.result.instructions, /review layer/);
  const b = await rpc('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(b.result.protocolVersion, PROTOCOLS[0]);
  assert.deepEqual((await rpc('ping')).result, {});
  assert.equal((await rpc('resources/list')).error.code, -32601);
});

test('only programs the user paired; not the Word template, not without a token', async (t) => {
  const { post, template } = await fresh(t);
  const init = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(init, template)).status, 403);
  assert.equal((await post(init, null)).status, 401);
  assert.equal((await post(init, 'not-a-token')).status, 401);
  assert.equal((await post(null, undefined, '{oops')).status, 400);
});

test('switched off in Settings: every request refused with what to turn on, yaqatw not asked', async (t) => {
  const { post, rpc, y, seen } = await fresh(t);
  y.on = false;
  for (const method of ['initialize', 'tools/list', 'tools/call']) {
    const r = await rpc(method, method === 'tools/call' ? { name: 'documents_list' } : {});
    assert.deepEqual(r.error, { code: -32001, message: OFF_MESSAGE });
  }
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal(seen.lists.length + seen.calls.length, 0);
  y.on = true;
  assert.equal((await rpc('tools/list')).result.tools.length, 2);
});

test('a notification is taken with 202 and no body', async (t) => {
  const { post } = await fresh(t);
  const r = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(r.status, 202);
  assert.equal(r.body, null);
});

test('tools/list: yaqatw’s tools under wire names, asked for in the program’s name', async (t) => {
  const { rpc, seen } = await fresh(t);
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(
    tools.map((x) => x.name),
    ['documents_list', 'codes_propose'],
  );
  assert.equal(tools[0].title, 'List documents');
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[0].risk, undefined);
  assert.deepEqual(tools[1].inputSchema.properties.name, { type: 'string', description: 'Not in documents_list yet.' });
  assert.equal(tools[1].description, 'Proposes a code. Read documents_list first.');
  assert.deepEqual(seen.lists, ['Claude Code']);
});

test('tools/call: the name mapped back, the answer as text, a failure as isError', async (t) => {
  const { rpc, seen } = await fresh(t);
  // Called before any list: the list is read first.
  const ok = (await rpc('tools/call', { name: 'documents_list', arguments: {} })).result;
  assert.equal(ok.isError, false);
  assert.match(ok.content[0].text, /^ran documents_list/);
  assert.match(ok.content[0].text, /Interview 1 \[document p01\]/);
  assert.deepEqual(seen.calls[0], { name: 'documents.list', args: {}, client: 'Claude Code' });
  // yaqatw's own dotted name is taken too.
  assert.equal((await rpc('tools/call', { name: 'documents.list' })).result.isError, false);
  const failed = (await rpc('tools/call', { name: 'codes_propose', arguments: {} })).result;
  assert.equal(failed.isError, true);
  // Tools named the program's way, a sentence's full stop kept.
  assert.equal(failed.content[0].text, 'Arguments of codes_propose not valid: name is required. See documents_list.');
  assert.equal((await rpc('tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal((await rpc('tools/call', { name: 'documents_list', arguments: [1] })).error.code, -32602);
  assert.equal((await rpc('tools/call', {})).error.code, -32602);
});

test('relayed: yaqatw shapes names, texts and results, and this side passes them on', async (t) => {
  const { rpc, seen } = await fresh(t, { wire: true });
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(
    tools.map((x) => x.name),
    ['documents_list', 'codes_propose'],
  );
  assert.equal(tools[1].description, 'Proposes a code. Read documents_list first.');
  assert.equal(tools[0].names, undefined);
  assert.equal(tools[0].risk, undefined);
  // An older name it never listed reaches yaqatw as the program sent it.
  const ok = (await rpc('tools/call', { name: 'codes_add', arguments: { name: 'Rain' } })).result;
  assert.deepEqual(ok, { content: [{ type: 'text', text: 'ran codes_add\n\nLinks:\n- Interview 1 [document p01]' }], isError: false });
  assert.deepEqual(seen.calls.at(-1), { name: 'codes_add', args: { name: 'Rain' }, client: 'Claude Code' });
  const unknown = (await rpc('tools/call', { name: 'nope' })).error;
  assert.deepEqual(unknown, { code: -32602, message: 'Unknown tool: nope' });
});

test('relayed: a tool’s other fields and an answer with a picture go on as they are', async (t) => {
  const { rpc, y } = await fresh(t, { wire: true });
  y.listTools = async () => [{ ...WIRE_TOOLS[0], later: { added: 1 } }];
  const [tool] = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tool.later, { added: 1 });
  assert.ok(!('names' in tool) && !('risk' in tool));
  const mcp = {
    content: [
      { type: 'text', text: 'See documents.list.' },
      { type: 'image', data: 'QUJD', mimeType: 'image/png' },
    ],
    isError: false,
    later: true,
  };
  y.callTool = async () => ({ ok: true, text: 'See documents.list.', names: 'wire', mcp });
  assert.deepEqual((await rpc('tools/call', { name: 'documents_list' })).result, mcp);
});

test('initialize: yaqatw says what its tools are; its silence is no obstacle', async (t) => {
  const { rpc, y } = await fresh(t);
  const known = (await rpc('initialize', {})).result.instructions;
  assert.match(known, /^Tools of yaqatw/);
  y.instructions = async () => 'What yaqatw says.';
  assert.equal((await rpc('initialize', {})).result.instructions, 'What yaqatw says.');
  y.instructions = async () => {
    throw new Error(OUTDATED);
  };
  assert.equal((await rpc('initialize', {})).result.instructions, known);
});

test('yaqatw out of reach: an error at first, then the last list; a call says so', async (t) => {
  const { rpc, y } = await fresh(t);
  y.reachable = false;
  const first = await rpc('tools/list');
  assert.equal(first.error.code, -32000);
  assert.equal(first.error.message, UNREACHABLE);
  // A call before any list says the same, not that the tool is unknown.
  const early = (await rpc('tools/call', { name: 'documents_list' })).result;
  assert.equal(early.isError, true);
  assert.equal(early.content[0].text, UNREACHABLE);
  y.reachable = true;
  await rpc('tools/list');
  y.reachable = false;
  assert.equal((await rpc('tools/list')).result.tools.length, 2);
  const call = (await rpc('tools/call', { name: 'documents_list' })).result;
  assert.equal(call.isError, true);
  assert.equal(call.content[0].text, UNREACHABLE);
});

test('notifications/cancelled stops the program\u2019s call it names, and no other program\u2019s', async (t) => {
  const { post, y, seen, clients } = await fresh(t);
  const other = clients.add('Another program').token;
  await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  y.hold = true;
  const call = post({ jsonrpc: '2.0', id: 'c7', method: 'tools/call', params: { name: 'documents_list' } });
  await new Promise((r) => setTimeout(r, 30));
  const signal = seen.signals.at(-1);
  // Another program naming the same id, or this one naming another: nothing stops.
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c7' } }, other)).status, 202);
  await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
  assert.equal(signal.aborted, false);
  await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c7', reason: 'user' } });
  assert.equal(signal.aborted, true);
  const done = (await call).body;
  assert.equal(done.id, 'c7');
  assert.deepEqual(done.result, { content: [{ type: 'text', text: CANCELLED }], isError: true });
});

test('a program gone before its answer: its call stops', async (t) => {
  const { post, y, seen, port, program } = await fresh(t);
  await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  y.hold = true;
  // The same request as post() sends, dropped before the answer.
  const data = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'documents_list' } });
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/mcp',
    headers: {
      host: `127.0.0.1:${port}`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(data),
      authorization: `Bearer ${program}`,
    },
  });
  req.on('error', () => {});
  req.end(data);
  await new Promise((r) => setTimeout(r, 30));
  const signal = seen.signals.at(-1);
  assert.equal(signal.aborted, false);
  req.destroy();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(signal.aborted, true);
});

test('a batch: answers for the requests only; bad messages answered as such', async (t) => {
  const { post } = await fresh(t);
  const r = await post([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { id: 'b', method: 'ping' },
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((x) => x.id), ['a', null]);
  assert.equal(r.body[1].error.code, -32600);
  assert.equal((await post([])).status, 400);
});

test('wireNames: unique, at most 64 characters, and back again', () => {
  const long = `a.${'b'.repeat(70)}`;
  const n = wireNames(['x.y', 'x_y', long]);
  assert.equal(n.wire('x.y'), 'x_y');
  assert.equal(n.wire('x_y'), 'x_y_2');
  assert.equal(n.back('x_y_2'), 'x_y');
  assert.equal(n.wire(long).length, 64);
  assert.equal(n.back(n.wire(long)), long);
  assert.equal(n.back('x.y'), 'x.y');
  assert.equal(n.back('nope'), undefined);
  assert.equal(n.rename('use x.y, not x.y.z or ax.y; x.y.'), 'use x_y, not x.y.z or ax.y; x_y.');
});

// ─── The bridge to yaqatw's frame ──────────────────────────────────────────────────────────────

const ORIGIN = 'https://yaqatw.alefa.net';

/** A page with a yaqatw frame whose HostRpcServer answers with `serve(method, args)`. */
function fakePage(serve, { frame = true } = {}) {
  const listeners = new Set();
  const page = {
    location: { href: 'https://clew.alefa.net/' },
    addEventListener: (type, fn) => type === 'message' && listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    setTimeout,
    clearTimeout,
    Promise,
    Array,
    URL,
    String,
  };
  const target = {
    postMessage(m, origin) {
      assert.equal(origin, ORIGIN);
      if (m.type !== 'yaqatw-host-rpc') return;
      Promise.resolve()
        .then(() => serve(m.method, m.args))
        .then(
          (result) => ({ type: 'yaqatw-host-rpc-response', id: m.id, result }),
          (err) => ({ type: 'yaqatw-host-rpc-response', id: m.id, error: err.message }),
        )
        .then((data) => {
          // Clew's own client sees it too, and an answer to someone else goes by.
          for (const fn of [...listeners]) fn({ source: target, data: { ...data, id: 999 } });
          for (const fn of [...listeners]) fn({ source: target, data });
        });
    },
  };
  page.document = {
    querySelectorAll: () => (frame ? [{ src: 'https://clew.alefa.net/x' }, { src: `${ORIGIN}/embed?x=1`, contentWindow: target }] : []),
  };
  page.window = page;
  const ctx = vm.createContext(page);
  const contents = {
    isDestroyed: () => false,
    mainFrame: {
      frames: frame ? [{ origin: ORIGIN }] : [],
      executeJavaScript: (code) => vm.runInContext(code, ctx),
    },
  };
  return { contents, listeners };
}

test('the bridge asks the first page with a yaqatw frame, as the program', async () => {
  const asked = [];
  const without = fakePage(() => assert.fail('no frame here'), { frame: false });
  const withFrame = fakePage((method, args) => {
    if (method === 'toolInstructions') return '';
    // Made in the page's context: compared as data.
    asked.push(JSON.parse(JSON.stringify({ method, args })));
    return method === 'listTools' ? TOOLS : { ok: true, text: 'fine', summary: '', truncated: false };
  });
  const tools = createYaqatwTools({ origin: ORIGIN, pages: () => [null, without.contents, withFrame.contents] });
  assert.equal((await tools.listTools('Claude Code')).length, 2);
  assert.equal((await tools.callTool('documents.list', { a: 1 }, 'Claude Code')).text, 'fine');
  // Each call goes under an id of its own, to stop it by.
  assert.match(asked[1].args[2].callId, /^mcp-\d+-\d+$/);
  delete asked[1].args[2].callId;
  assert.deepEqual(asked, [
    { method: 'listTools', args: [{ caller: 'mcp', client: 'Claude Code', names: 'wire', pictures: true }] },
    { method: 'callTool', args: ['documents.list', { a: 1 }, { caller: 'mcp', client: 'Claude Code', names: 'wire', pictures: true }] },
  ]);
  assert.equal(withFrame.listeners.size, 0, 'the listener goes once answered');
});

test('the bridge: readable failures', async () => {
  const none = createYaqatwTools({ origin: ORIGIN, pages: () => [] });
  await assert.rejects(none.listTools('x'), { message: UNREACHABLE });

  const old = fakePage((method) => {
    throw new Error(`Unknown method: ${method}`);
  });
  await assert.rejects(createYaqatwTools({ origin: ORIGIN, pages: () => [old.contents] }).listTools('x'), {
    message: OUTDATED,
  });

  const failing = fakePage(() => {
    throw new Error('No project is open.');
  });
  await assert.rejects(createYaqatwTools({ origin: ORIGIN, pages: () => [failing.contents] }).callTool('a', {}, 'x'), {
    message: 'No project is open.',
  });

  const silent = fakePage((method) => (method === 'toolInstructions' ? '' : new Promise(() => {})));
  await assert.rejects(createYaqatwTools({ origin: ORIGIN, pages: () => [silent.contents], listMs: 30 }).listTools('x'), {
    message: /did not answer in time/,
  });

  const gone = { isDestroyed: () => false, mainFrame: { frames: [{ origin: ORIGIN }], executeJavaScript: () => Promise.reject(new Error('Render frame was disposed')) } };
  await assert.rejects(createYaqatwTools({ origin: ORIGIN, pages: () => [gone] }).listTools('x'), { message: UNREACHABLE });
});

test('the bridge: a call made while yaqatw still loads waits for it, and is not lost', async () => {
  let up = false;
  const asked = [];
  const page = fakePage((method) => {
    // Nobody listens yet in a page still loading: what is sent then is never answered.
    if (!up) return new Promise(() => {});
    asked.push(method);
    return method === 'callTool' ? { ok: true, text: 'fine' } : '';
  });
  const over = { origin: ORIGIN, pages: () => [page.contents], helloMs: 20 };
  setTimeout(() => (up = true), 70);
  const tools = createYaqatwTools({ ...over, readyMs: 5000 });
  assert.equal((await tools.callTool('a', {}, 'x')).text, 'fine');
  // Asked once only: the next call goes straight.
  await tools.callTool('a', {}, 'x');
  assert.deepEqual(asked, ['toolInstructions', 'callTool', 'callTool']);
  up = false;
  await assert.rejects(createYaqatwTools({ ...over, readyMs: 60 }).callTool('a', {}, 'x'), { message: STARTING });
});

test('the bridge: a stopped call asks yaqatw to stop it, under the call\u2019s id', async () => {
  const asked = [];
  let letGo;
  const page = fakePage((method, args) => {
    if (method === 'toolInstructions') return '';
    asked.push(JSON.parse(JSON.stringify({ method, args })));
    if (method === 'callTool') return new Promise((resolve) => (letGo = resolve));
    if (method === 'cancelTool') {
      letGo({ ok: false, error: 'Cancelled: the program that asked went away.' });
      return true;
    }
    return undefined;
  });
  const tools = createYaqatwTools({ origin: ORIGIN, pages: () => [page.contents] });
  const stop = new AbortController();
  const call = tools.callTool('documents.list', {}, 'Claude Code', { signal: stop.signal });
  await new Promise((r) => setTimeout(r, 10));
  stop.abort();
  await assert.rejects(call, { message: CANCELLED });
  assert.deepEqual(asked.map((a) => a.method), ['callTool', 'cancelTool']);
  assert.deepEqual(asked[1].args, [asked[0].args[2].callId]);

  // Already stopped: yaqatw is not asked at all.
  asked.length = 0;
  await assert.rejects(tools.callTool('documents.list', {}, 'x', { signal: AbortSignal.abort() }), { message: CANCELLED });
  assert.equal(asked.length, 0);

  // A yaqatw without cancelTool: the tool runs to its end, its answer dropped.
  let finish;
  const old = fakePage((method) => {
    if (method === 'callTool') return new Promise((resolve) => (finish = resolve));
    throw new Error(`Unknown method: ${method}`);
  });
  const oldStop = new AbortController();
  const oldCall = createYaqatwTools({ origin: ORIGIN, pages: () => [old.contents] }).callTool('a', {}, 'x', {
    signal: oldStop.signal,
  });
  await new Promise((r) => setTimeout(r, 10));
  oldStop.abort();
  await new Promise((r) => setTimeout(r, 10));
  finish({ ok: true, text: 'late', summary: '', truncated: false });
  await assert.rejects(oldCall, { message: CANCELLED });
});

test('rpcScript: the arguments travel as data', () => {
  const code = rpcScript({ origin: ORIGIN, id: 'mcp-1', method: 'callTool', args: ['x', { s: '`${x} </script>' }], timeoutMs: 5 });
  assert.doesNotThrow(() => new vm.Script(code));
  assert.ok(code.includes(JSON.stringify('`${x} </script>')));
});

// ─── The stdio bridge ──────────────────────────────────────────────────────────────────────────

/** Starts src/mcp-stdio.js; `send(msg)` writes a line, `next()` reads the next answer. */
function stdio(t, env) {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'mcp-stdio.js')], {
    env: { ...process.env, CLEW_TOKEN: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const lines = [];
  const waiting = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const p of parts) (waiting.length ? waiting.shift() : (x) => lines.push(x))(JSON.parse(p));
  });
  return {
    send: (m) => child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`),
    next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiting.push(r))),
    end: () => new Promise((r) => {
      child.on('exit', r);
      child.stdin.end();
    }),
  };
}

test('stdio: pairs on the first message, keeps the token, pairs again once it is gone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clew-mcp-stdio-test-'));
  const clients = createClients(path.join(dir, 'clients.json'));
  const asked = [];
  const { y } = fakeYaqatw();
  const mcp = createMcp({ yaqatw: y, log: quiet });
  const api = createLocalApi({
    port: 0,
    clients,
    approve: async ({ name }) => (asked.push(name), true),
    routes: { '/mcp': mcp.route },
    log: quiet,
  });
  const port = await api.listen();
  t.after(async () => {
    await api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const tokenFile = path.join(dir, 'tokens', 'claude.token');
  const env = { CLEW_LOCAL_API_PORT: String(port), CLEW_CLIENT_NAME: 'Claude Desktop', CLEW_TOKEN_FILE: tokenFile };

  const a = stdio(t, env);
  a.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal((await a.next()).result.serverInfo.name, 'clew-desktop');
  a.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  a.send('not json');
  assert.equal((await a.next()).error.code, -32700);
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual((await a.next()).result.tools.map((x) => x.name), ['documents_list', 'codes_propose']);
  await a.end();
  assert.deepEqual(asked, ['Claude Desktop']);
  assert.ok(fs.readFileSync(tokenFile, 'utf8').length > 20);

  // Started again: the kept token, no question.
  const b = stdio(t, env);
  b.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual((await b.next()).result, {});
  await b.end();
  assert.equal(asked.length, 1);

  // The user removed it in Clew: asked again, once.
  for (const c of clients.list()) clients.remove(c.id);
  const c = stdio(t, env);
  c.send({ jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.deepEqual((await c.next()).result, {});
  await c.end();
  assert.equal(asked.length, 2);
});

test('stdio: Clew not running is said in the answer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clew-mcp-stdio-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A port nothing listens on.
  const free = await new Promise((r) => {
    const s = require('node:net').createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  const s = stdio(t, { CLEW_LOCAL_API_PORT: String(free), CLEW_TOKEN: 'x'.repeat(30) });
  s.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
  const r = await s.next();
  assert.equal(r.id, 7);
  assert.match(r.error.message, /Clew is not running/);
  await s.end();
});
