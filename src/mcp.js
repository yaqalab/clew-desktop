'use strict';
/**
 * MCP (the Model Context Protocol) over the local API: `POST /mcp` speaks its Streamable HTTP
 * transport, JSON answers only (no event stream), for the programs the user paired. Plain Node:
 * no Electron here; the app brings `yaqatw`, which reaches the yaqatw open in a window.
 *
 * What a program gets is yaqatw's tools as yaqatw offers them to an outside caller: yaqatw
 * decides which tools it may use, keeps documents not cleared for AI out of reach, and puts
 * what it changes in a review layer the user accepts or not. This side only carries the calls,
 * with the name the program paired under.
 *
 * Methods: `initialize`, `ping`, `tools/list`, `tools/call`; notifications are taken (202), and
 * only `notifications/cancelled` does anything: it stops the program's call it names. A call
 * also stops when the program goes away before its answer (the connection closes). yaqatw is
 * then asked to stop the tool (yaqatw-tools.js).
 *
 * Names, texts and results: yaqatw shapes them as the program sees them when asked
 * (`names: "wire"`, yaqatw 3.13.1 on): names on the wire (`documents_read`), the tools its texts
 * name put the same way, a result as the text to show, older names taken back, and a name it does
 * not know said so (`unknown`). An answer that is more than text (a chart's picture) comes whole, as
 * MCP has it (`mcp`), and what a program is told on `initialize` comes from yaqatw too. This side
 * then relays them as they are, every field of a tool included, so a change there needs no new
 * Clew Desktop. A yaqatw from before answers without `names`: tool names then go out here with
 * `_` for yaqatw's `.` (`documents.read` → `documents_read`), which every client accepts.
 *
 * Clew's own tools (`clew-tools.js`: its updates, a restart, its settings, its manuscripts) are listed after
 * yaqatw's and answered here. The last list yaqatw gave is kept for the next start (`remember`):
 * a program that connects while Clew has just restarted, yaqatw not open yet, still gets it whole.
 */
const { ApiError } = require('./local-api');

/** Newest first: an `initialize` asking for one of these gets it, any other the newest. */
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 1024 * 1024;
const MAX_BATCH = 20;

/** Told on `initialize` when yaqatw does not give its own (not open, or an older one). */
const INSTRUCTIONS =
  'Tools of yaqatw, the qualitative analysis app open in Clew: read the project open there ' +
  '(documents, codes, passages, variables), run its analyses, and propose changes. A change ' +
  'waits in a review layer until the user accepts it; only an import of files is done at once, ' +
  'when the user chose so. Documents the user has not cleared for ' +
  'AI are shown only by a handle; ask the user to de-identify them in Clew.';

// JSON-RPC error codes
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const BAD_PARAMS = -32602;
const INTERNAL = -32603;
// The yaqatw tools cannot be reached (no window with yaqatw, or one without tools).
const UNAVAILABLE = -32000;
// MCP is off in Settings: the program is paired, the user has not let programs use the tools.
const SWITCHED_OFF = -32001;
const OFF_MESSAGE =
  'Clew does not let programs use yaqatw\'s tools now: turn on "Let paired programs use ' +
  'yaqatw\'s tools" in Clew, Settings, General, then try again.';

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** yaqatw's names on the wire: `.` → `_`, at most 64 characters, made unique. */
function wireNames(names) {
  const toWire = new Map();
  const fromWire = new Map();
  for (const name of names) {
    const base = name.replace(/\./g, '_');
    let w = base.slice(0, 64);
    for (let i = 2; fromWire.has(w); i++) w = `${base.slice(0, 60)}_${i}`;
    toWire.set(name, w);
    fromWire.set(w, name);
  }
  return {
    wire: (name) => toWire.get(name) ?? name,
    // A program may also send yaqatw's own dotted name.
    back: (w) => fromWire.get(w) ?? (toWire.has(w) ? w : undefined),
    /** yaqatw's text names tools its way ("use documents.read"): the program's way instead. */
    rename(text) {
      const dotted = [...toWire.keys()].filter((n) => n.includes('.') && text.includes(n));
      if (!dotted.length) return text;
      // Longest first, and whole names only (not inside a word or a longer name).
      dotted.sort((a, b) => b.length - a.length);
      const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![\\w.])(${dotted.map(esc).join('|')})(?![\\w]|\\.\\w)`, 'g');
      return text.replace(re, (n) => toWire.get(n));
    },
  };
}

/** A schema with the tools its descriptions name under the program's names. */
function renamedSchema(schema, rename) {
  if (Array.isArray(schema)) return schema.map((s) => renamedSchema(s, rename));
  if (!isObject(schema)) return schema;
  const entries = Object.entries(schema).map(([k, v]) => [
    k,
    // A property may itself be called "description": its value is then a schema, not a text.
    k === 'description' && typeof v === 'string' ? rename(v) : renamedSchema(v, rename),
  ]);
  return Object.fromEntries(entries);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** yaqatw shaped the names itself (`names: "wire"`): passed on as they are. */
const RELAYED = { wire: (name) => name, back: (w) => w, rename: (text) => text };

/** Whether yaqatw answered as the program sees it (yaqatw 3.13.1 on). */
const relayed = (tools) => tools.length > 0 && tools.every((t) => t.names === 'wire');

/** What a tool's answer says, as MCP content. */
function toolResult(r) {
  if (!isObject(r)) return { content: [{ type: 'text', text: 'The tool gave no answer.' }], isError: true };
  if (r.ok === false) return { content: [{ type: 'text', text: String(r.error || 'The tool failed.') }], isError: true };
  // yaqatw made the whole answer: with pictures, or the text alone, links included.
  if (r.names === 'wire' && isObject(r.mcp) && Array.isArray(r.mcp.content)) return r.mcp;
  if (r.names === 'wire') return { content: [{ type: 'text', text: String(r.text ?? '') }], isError: false };
  let text = typeof r.text === 'string' && r.text ? r.text : String(r.summary || '');
  if (Array.isArray(r.links) && r.links.length) {
    const lines = r.links
      .filter((l) => isObject(l))
      .map((l) => {
        const where = l.path ?? l.handle ?? l.fileId;
        return `- ${l.label ?? l.kind ?? 'link'}${l.kind ? ` [${l.kind}${where ? ` ${where}` : ''}]` : ''}`;
      });
    // Two coded passages of one turn are one place here.
    const once = [...new Set(lines)];
    if (once.length) text += `\n\nLinks:\n${once.join('\n')}`;
  }
  return { content: [{ type: 'text', text }], isError: false };
}

/**
 * @param {object} opts
 * @param {{ listTools: (client: string) => Promise<object[]>,
 *           callTool: (name: string, args: object, client: string,
 *                      o: { signal?: AbortSignal }) => Promise<object>,
 *           instructions?: () => Promise<string> }} opts.yaqatw
 *        reaches yaqatw's host RPC (`listTools` / `callTool`, caller "mcp"); fails with a
 *        readable message when it cannot; stops the call when the signal fires
 * @param {string} [opts.version]  the app's version, for `serverInfo`
 * @param {() => boolean} [opts.enabled]  the user's switch: off, every request is refused
 * @param {{ tools: () => Promise<object[]>, instructions: string, has: (name: string) => boolean,
 *           call: (name: string, args: object, client: string) => Promise<object> }} [opts.own]
 *        Clew's own tools
 * @param {{ read: () => object[] | null, write: (tools: object[]) => void }} [opts.remember]
 *        keeps yaqatw's last list from one start to the next
 */
function createMcp({ yaqatw, version = '0.0.0', log = console, enabled = () => true, own = null, remember = null }) {
  // The last list seen: names to map back, and an answer while yaqatw cannot be reached.
  let listed = null;
  let names = wireNames([]);
  let calls = 0;
  let written = '';

  async function list(client) {
    let tools;
    try {
      tools = await yaqatw.listTools(client);
    } catch (err) {
      if (listed) return listed;
      const before = remember?.read();
      if (Array.isArray(before) && before.length) return take(before);
      throw new RpcError(UNAVAILABLE, err?.message || 'yaqatw cannot be reached.');
    }
    if (!Array.isArray(tools)) throw new RpcError(UNAVAILABLE, 'yaqatw gave no tools.');
    const now = JSON.stringify(tools);
    if (remember && tools.length && now !== written) {
      try {
        remember.write(tools);
        written = now;
      } catch (err) {
        log.warn(`[mcp] the list of tools was not kept: ${err?.message}`);
      }
    }
    return take(tools);
  }

  /** yaqatw's tools as the program sees them, and their names to map back. */
  function take(tools) {
    const valid = tools.filter((t) => isObject(t) && typeof t.name === 'string' && t.name);
    names = relayed(valid) ? RELAYED : wireNames(valid.map((t) => t.name));
    listed = valid.map((t) => {
      // The two fields between yaqatw and this side; the program gets the rest.
      const { names: _names, risk: _risk, ...rest } = t;
      const out = {
        ...(names === RELAYED ? rest : {}),
        name: names.wire(t.name),
        description: typeof t.description === 'string' ? names.rename(t.description) : '',
        inputSchema: isObject(t.inputSchema) ? renamedSchema(t.inputSchema, names.rename) : { type: 'object' },
      };
      if (typeof t.title === 'string' && t.title) out.title = t.title;
      if (isObject(t.annotations)) out.annotations = { ...t.annotations, ...(out.title ? { title: out.title } : {}) };
      return out;
    });
    return listed;
  }

  async function call(params, client, { signal } = {}) {
    if (!isObject(params) || typeof params.name !== 'string' || !params.name) {
      throw new RpcError(BAD_PARAMS, 'tools/call needs a tool name.');
    }
    if (params.arguments !== undefined && !isObject(params.arguments)) {
      throw new RpcError(BAD_PARAMS, 'Tool arguments must be an object.');
    }
    if (own?.has(params.name)) return own.call(params.name, params.arguments ?? {}, client);
    const failed = (err) => ({
      content: [{ type: 'text', text: err?.message || 'yaqatw cannot be reached.' }],
      isError: true,
    });
    let name = names.back(params.name);
    if (!name) {
      // Called before any list, or the tools changed since. No list to be had (Clew still
      // locked): the program is told that, not that the tool does not exist.
      try {
        await list(client);
      } catch (err) {
        return failed(err);
      }
      name = names.back(params.name);
    }
    if (!name) throw new RpcError(BAD_PARAMS, `Unknown tool: ${params.name}`);
    let r;
    try {
      r = await yaqatw.callTool(name, params.arguments ?? {}, client, { signal });
    } catch (err) {
      // Not reached: a tool error the program reads, not a protocol one.
      return failed(err);
    }
    // A name yaqatw does not know is the program's mistake, said as the protocol says.
    if (isObject(r) && r.ok === false && r.unknown === true) {
      throw new RpcError(BAD_PARAMS, String(r.error || `Unknown tool: ${params.name}`));
    }
    const out = toolResult(r);
    for (const c of out.content) if (typeof c?.text === 'string') c.text = names.rename(c.text);
    return out;
  }

  /** What yaqatw says of its tools, or what is known here when it cannot say. */
  async function instructions() {
    const said = await Promise.resolve(yaqatw.instructions?.()).catch(() => '');
    return [typeof said === 'string' && said ? said : INSTRUCTIONS, own?.instructions].filter(Boolean).join(' ');
  }

  const METHODS = {
    initialize: async (params) => {
      const asked = isObject(params) ? params.protocolVersion : undefined;
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'clew-desktop', title: 'Clew', version },
        instructions: await instructions(),
      };
    },
    ping: () => ({}),
    'tools/list': async (_params, client) => ({ tools: [...(await list(client)), ...((await own?.tools()) ?? [])] }),
    'tools/call': async (params, client, ctx) => {
      calls++;
      try {
        return await call(params, client, ctx);
      } finally {
        calls--;
      }
    },
  };

  // Requests being answered, by program and request id: what `notifications/cancelled` stops.
  const running = new Map();
  const runKey = (owner, id) => `${owner}\u0000${typeof id}:${id}`;

  /** `notifications/cancelled`: stops the named request of this program, if it still runs. */
  function cancelled(params, owner) {
    if (!isObject(params)) return;
    const id = params.requestId;
    if (typeof id !== 'string' && typeof id !== 'number') return;
    running.get(runKey(owner, id))?.abort();
  }

  /**
   * One message: its answer, or null for a notification or a response.
   * @param {{ owner?: string, signal?: AbortSignal }} [ctx]  who sent it (the paired program's
   *        id; the name otherwise), and a signal that fires when the program went away
   */
  async function answer(m, client, ctx = {}) {
    const owner = ctx.owner ?? client;
    if (!isObject(m) || m.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'Not a JSON-RPC 2.0 message.' } };
    }
    const hasId = Object.hasOwn(m, 'id');
    if (typeof m.method !== 'string') {
      // A response to a request of ours (none are sent): nothing to answer.
      if (!hasId || Object.hasOwn(m, 'result') || Object.hasOwn(m, 'error')) return null;
      return { jsonrpc: '2.0', id: m.id, error: { code: INVALID_REQUEST, message: 'No method.' } };
    }
    if (!hasId) {
      // notifications/initialized, progress and the rest: taken, nothing to do.
      if (m.method === 'notifications/cancelled') cancelled(m.params, owner);
      return null;
    }
    const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
    if (!enabled()) return { jsonrpc: '2.0', id, error: { code: SWITCHED_OFF, message: OFF_MESSAGE } };
    const fn = Object.hasOwn(METHODS, m.method) ? METHODS[m.method] : null;
    if (!fn) return { jsonrpc: '2.0', id, error: { code: NO_METHOD, message: `Unknown method: ${m.method}` } };
    const stop = new AbortController();
    const gone = () => stop.abort();
    if (ctx.signal?.aborted) stop.abort();
    else ctx.signal?.addEventListener('abort', gone, { once: true });
    const key = id === null ? null : runKey(owner, id);
    // The same id sent twice at once: the later one is the one a cancel names.
    if (key) running.set(key, stop);
    try {
      return { jsonrpc: '2.0', id, result: await fn(m.params, client, { signal: stop.signal }) };
    } catch (err) {
      if (err instanceof RpcError) return { jsonrpc: '2.0', id, error: { code: err.code, message: err.message } };
      log.warn(`[mcp] ${m.method}: ${err?.message}`);
      return { jsonrpc: '2.0', id, error: { code: INTERNAL, message: 'Internal error.' } };
    } finally {
      ctx.signal?.removeEventListener('abort', gone);
      if (key && running.get(key) === stop) running.delete(key);
    }
  }

  /** The route, for `createLocalApi`'s `routes`: programs the user paired (no kind). */
  const route = {
    kind: null,
    maxBody: MAX_BODY,
    async handler({ body, client, res }) {
      const who = String(client?.name || 'A program');
      // The program went away before its answer: its calls stop.
      const away = new AbortController();
      const closed = () => {
        if (!res.writableEnded) away.abort();
      };
      res.on('close', closed);
      const ctx = { owner: String(client?.id || who), signal: away.signal };
      let out;
      try {
        if (Array.isArray(body)) {
          if (!body.length || body.length > MAX_BATCH) throw new ApiError(400, 'bad-batch');
          out = (await Promise.all(body.map((m) => answer(m, who, ctx)))).filter(Boolean);
          if (!out.length) out = null;
        } else {
          out = await answer(body, who, ctx);
        }
      } finally {
        res.off('close', closed);
      }
      if (out === null) {
        // Only notifications or responses: accepted, no body.
        res.writeHead(202, { 'cache-control': 'no-store' });
        res.end();
        return undefined;
      }
      return out;
    },
  };

  return { route, answer, /** Calls being answered now. */ calls: () => calls };
}

module.exports = { createMcp, wireNames, PROTOCOLS, OFF_MESSAGE };
