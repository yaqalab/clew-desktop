'use strict';
/**
 * yaqatw's tools, reached from the main process: the MCP route's `yaqatw` (src/mcp.js).
 * Plain Node: the app passes the pages to look in.
 *
 * yaqatw runs in a frame of a page (Clew's, or a Word window's host page) and answers that page
 * through its host RPC (yaqatw: src/host/HostRpcServer.ts): `{ type: "yaqatw-host-rpc", id,
 * method, args }` posted to the frame by its parent, `{ type: "yaqatw-host-rpc-response", id,
 * result | error }` posted back. A script run in the page sends the request as the page itself
 * would, under an id of its own (a string: the page's own client only reads number ids), and
 * waits for the answer. Nothing changes in Clew or the host page.
 *
 * Which yaqatw: the first page given (the app gives the focused one first) whose own frame is
 * yaqatw's.
 */

const LIST_MS = 20000;
// A program that connects must not wait long for a yaqatw that does not answer.
const HELLO_MS = 3000;
// How long a yaqatw still loading is waited for: a tool call, and the list a program connects with.
const READY_MS = 45000;
const READY_LIST_MS = 10000;
// A tool can run analyses on the whole project.
const CALL_MS = 10 * 60000;

const UNREACHABLE = 'yaqatw is not open: ask the user to open Clew, unlock it and open a transcript, or to open a Word document with yaqatw, then try again.';
const OUTDATED = 'The yaqatw in Clew has no tools for other programs yet: update it.';
const SILENT = 'yaqatw did not answer in time.';
const STARTING = 'yaqatw is still starting: try again in a moment.';
const CANCELLED = 'Cancelled.';

/** The script run in the page: sends one request to its yaqatw frame, resolves with the answer. */
function rpcScript({ origin, id, method, args, timeoutMs }) {
  const call = JSON.stringify({ type: 'yaqatw-host-rpc', id, method, args });
  return `(() => new Promise((resolve) => {
  const origin = ${JSON.stringify(origin)};
  const frame = Array.from(document.querySelectorAll('iframe')).find((f) => {
    try { return new URL(f.src, location.href).origin === origin; } catch { return false; }
  });
  if (!frame || !frame.contentWindow) { resolve({ error: 'no-frame' }); return; }
  const target = frame.contentWindow;
  const id = ${JSON.stringify(id)};
  let timer = 0;
  const on = (e) => {
    const m = e.data;
    if (e.source !== target || !m || m.type !== 'yaqatw-host-rpc-response' || m.id !== id) return;
    done(m.error !== undefined ? { error: String(m.error) } : { result: m.result });
  };
  const done = (v) => { clearTimeout(timer); window.removeEventListener('message', on); resolve(v); };
  timer = setTimeout(() => done({ error: 'timeout' }), ${Number(timeoutMs) || LIST_MS});
  window.addEventListener('message', on);
  target.postMessage(${call}, origin);
}))()`;
}

/**
 * @param {object} opts
 * @param {string} opts.origin  yaqatw's origin
 * @param {() => Iterable<object>} opts.pages  webContents to look in, preferred first
 * @param {() => string} [opts.newId]
 */
function createYaqatwTools({ origin, pages, newId, listMs = LIST_MS, callMs = CALL_MS, helloMs = HELLO_MS, readyMs = READY_MS }) {
  let n = 0;
  const nextId = newId ?? (() => `mcp-${process.pid}-${++n}`);

  /** The first page with a yaqatw frame of its own. */
  function find() {
    const seen = new Set();
    for (const contents of pages()) {
      if (!contents || seen.has(contents)) continue;
      seen.add(contents);
      if (contents.isDestroyed?.()) continue;
      const top = contents.mainFrame;
      if (top && (top.frames ?? []).some((f) => f.origin === origin)) return top;
    }
    return null;
  }

  /** yaqatw's frame in `top`, as one is told from another. */
  const frameOf = (top) => {
    const f = (top.frames ?? []).find((x) => x.origin === origin);
    return f ? `${f.processId}:${f.routingId}` : '';
  };
  /** The frame whose yaqatw has answered. */
  let answered = null;

  /**
   * Waits until the yaqatw there now has answered once. A request sent while its page still loads
   * is lost, and a tool call would then wait for its answer to the end of its ten minutes.
   */
  async function ready(ms, signal) {
    const end = Date.now() + ms;
    for (;;) {
      if (signal?.aborted) throw new Error(CANCELLED);
      const top = find();
      if (!top) throw new Error(UNREACHABLE);
      const frame = frameOf(top);
      if (frame === answered) return;
      const silent = await rpc('toolInstructions', [], Math.min(helloMs, Math.max(1, end - Date.now()))).then(
        () => false,
        (err) => {
          if (err.message === UNREACHABLE) throw err;
          // Any other error is an answer, also that of a yaqatw which does not know the question.
          return err.message === SILENT;
        },
      );
      if (!silent) {
        answered = frame;
        return;
      }
      if (Date.now() >= end) throw new Error(STARTING);
    }
  }

  async function rpc(method, args, timeoutMs) {
    const top = find();
    if (!top) throw new Error(UNREACHABLE);
    let answer;
    try {
      answer = await top.executeJavaScript(rpcScript({ origin, id: nextId(), method, args, timeoutMs }));
    } catch {
      // The page went away (reloaded, closed) meanwhile.
      throw new Error(UNREACHABLE);
    }
    if (!answer || typeof answer !== 'object') throw new Error(UNREACHABLE);
    if (answer.error === 'no-frame') throw new Error(UNREACHABLE);
    if (answer.error === 'timeout') throw new Error(SILENT);
    if (answer.error !== undefined) {
      if (/^Unknown method/.test(answer.error)) throw new Error(OUTDATED);
      throw new Error(answer.error);
    }
    return answer.result;
  }

  // names: 'wire': yaqatw gives tools, texts and results as the program sees them (mcp.js relays).
  // `pictures`: an answer may bring some (its `mcp`).
  const options = (client) => ({ caller: 'mcp', client, names: 'wire', pictures: true });

  /**
   * One tool call. `signal` stops it: the program went away or cancelled. yaqatw is then asked
   * to stop the call (`cancelTool`, under the call's own id) and the call fails as cancelled; a
   * yaqatw without `cancelTool` lets the tool run to its end, its answer dropped.
   */
  async function callTool(name, args, client, { signal } = {}) {
    await ready(readyMs, signal);
    const callId = nextId();
    const stop = () => {
      rpc('cancelTool', [callId], listMs).catch(() => {});
    };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const result = await rpc('callTool', [name, args, { ...options(client), callId }], callMs);
      if (signal?.aborted) throw new Error(CANCELLED);
      return result;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  return {
    async listTools(client) {
      await ready(Math.min(readyMs, READY_LIST_MS));
      return rpc('listTools', [options(client)], listMs);
    },
    callTool,
    instructions: () => rpc('toolInstructions', [], HELLO_MS),
    find,
  };
}

module.exports = { createYaqatwTools, rpcScript, UNREACHABLE, OUTDATED, STARTING, CANCELLED };
