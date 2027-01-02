'use strict';
/**
 * The tools Clew's own page gives paired programs (MCP, `mcp.js`), such as writing in its
 * manuscripts. Clew says what they are (`programTools`) and does them (`programCall`; in Clew,
 * `packages/kit/src/programs.ts` and its docs/65); this side lists them, asks the user's switch each one
 * needs (`may`, Settings › General), and carries the calls. So a tool added there needs no new
 * Clew Desktop. The last list is kept for when Clew is locked or only starting.
 *
 * A file a tool makes (an exported manuscript) is saved in the user's Downloads folder, beside
 * what is there, and the program is told only its name.
 *
 * Plain Node: the app brings the pages and the switches (`main.js`), so it runs under `node --test`.
 */
const fs = require('node:fs');
const path = require('node:path');

/** A list is asked on every `tools/list`: it does not wait long for a page that hangs. */
const LIST_MS = 3000;
const HOLDS_MS = 2000;
/** An export or a refresh from Zotero may take a while. */
const CALL_MS = 120000;
const KINDS = new Set(['.docx', '.md']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Writes `bytes` in `dir` under `name`, or "name (2)" and so on: never over a file. */
function saveBeside(dir, name, bytes) {
  const ext = path.extname(name).toLowerCase();
  if (!KINDS.has(ext)) throw new Error('Clew gave a kind of file that is not saved this way.');
  const stem =
    path
      .basename(name, path.extname(name))
      // What Windows refuses in a name, and a path's own signs.
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/, '') || 'manuscript';
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; n < 1000; n++) {
    const file = path.join(dir, `${stem}${n > 1 ? ` (${n})` : ''}${ext}`);
    try {
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      return path.basename(file);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('The Downloads folder has too many files of this name.');
}

/**
 * @param {object} opts
 * @param {(may: unknown) => boolean} opts.known  whether this app has that switch
 * @param {(may: string) => boolean} opts.allowed  whether the user turned it on
 * @param {(may: string) => string} opts.offText  what a program is told when it is off
 * @param {() => object[]} opts.pages  Clew's pages, the one to ask first at the front
 * @param {(page: object | null, method: string, args: unknown, o: { timeoutMs: number }) => Promise<unknown>} opts.ask
 * @param {() => string} opts.downloads  the folder a file is saved in
 * @param {{ read: () => object[] | null, write: (tools: object[]) => void }} [opts.remember]
 */
function createPageTools({ known, allowed, offText, pages, ask, downloads, remember = null, log = console }) {
  let listed = null;
  let written = '';

  const valid = (tools) =>
    (Array.isArray(tools) ? tools : []).filter(
      (t) => isObject(t) && typeof t.name === 'string' && /^clew_\w+$/.test(t.name) && isObject(t.inputSchema) && known(t.may),
    );

  /** Clew's tools now, else as it last gave them; none from a Clew that has none. */
  async function current() {
    try {
      const tools = valid(await ask(pages()[0] ?? null, 'programTools', null, { timeoutMs: LIST_MS }));
      listed = tools;
      const now = JSON.stringify(tools);
      if (remember && now !== written) {
        written = now;
        try {
          remember.write(tools);
        } catch (err) {
          log.warn(`[mcp] the list of Clew's tools was not kept: ${err?.message}`);
        }
      }
    } catch {
      // Locked, starting, or a Clew from before.
      listed ??= valid(remember?.read());
    }
    return listed;
  }

  /** The page where what the call changes is open, as only it has the newest text; else the first. */
  async function pageFor(question) {
    const all = pages();
    if (all.length < 2) return all[0] ?? null;
    const holds = await Promise.all(
      all.map((p) => ask(p, 'programHolds', question, { timeoutMs: HOLDS_MS }).catch(() => false)),
    );
    return all[Math.max(0, holds.indexOf(true))];
  }

  return {
    /** As the program sees them: without the switch they need. */
    async list() {
      return (await current()).map(({ may: _may, title, annotations, ...t }) => ({
        ...t,
        ...(title ? { title } : {}),
        annotations: { ...annotations, ...(title ? { title } : {}) },
      }));
    },

    /** One call's text; what it throws is said to the program. */
    async call(name, args, client) {
      let tool = listed?.find((t) => t.name === name);
      tool ??= (await current()).find((t) => t.name === name);
      if (!tool) throw new Error(`Clew has no tool named ${name} now: it may need an update, or its vault opened.`);
      if (!allowed(tool.may)) throw new Error(offText(tool.may));
      const question = { name, args, client };
      const reads = tool.annotations?.readOnlyHint === true;
      let answer;
      try {
        answer = await ask(await pageFor(question), 'programCall', question, { timeoutMs: CALL_MS });
      } catch (err) {
        if (err?.code === 'silent' && !reads) {
          throw new Error(`${err.message} The change may have been made all the same: read it again before another try.`);
        }
        throw err;
      }
      if (!isObject(answer) || typeof answer.text !== 'string') throw new Error('Clew gave no answer.');
      if (!reads) log.log(`[mcp] ${client} used ${name}`);
      let text = answer.text;
      if (isObject(answer.file)) {
        const { name: fileName, bytes } = answer.file;
        if (typeof fileName !== 'string' || !ArrayBuffer.isView(bytes)) throw new Error('Clew gave a file that cannot be read.');
        text += `\nSaved in the user’s Downloads folder as “${saveBeside(downloads(), fileName, bytes)}”.`;
      }
      return { text, isError: answer.isError === true };
    },
  };
}

module.exports = { createPageTools, saveBeside };
