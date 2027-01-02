'use strict';
/**
 * Clew's own tools for the programs the user paired (MCP, `mcp.js`), beside yaqatw's: its updates,
 * a restart that installs what is downloaded, and its settings. They work while yaqatw does not.
 *
 * - `clew_updates` reads; it needs no more than the MCP switch.
 * - `clew_restart` needs "Update and restart Clew", and `clew_settings` and `clew_settings_change`
 *   "See and change Clew's settings" (Settings › General, both off until the user turns them on).
 *   The settings are read under that switch too: they say how a person works.
 *
 * Clew's page brings tools of its own beside these, such as its manuscripts' (`page-tools.js`).
 *
 * The user may be away from the computer, so a restart is refused, unless asked for `anyway`,
 * when it would leave Clew where no program reaches it (a vault this computer does not remember
 * asks its passphrase) or would close something (a Word window, a call still running).
 *
 * Plain Node: the app brings what it knows and does (`main.js`), so it runs under `node --test`.
 */

const TOOLS = [
  {
    name: 'clew_updates',
    title: 'Clew: updates',
    description:
      'The versions of Clew Desktop, Clew and yaqatw in use, the newer ones downloaded and used from the next start, ' +
      'and what came of the last restart a program asked for. Looks for updates first, unless "check" is false. ' +
      'Works also when yaqatw is not open.',
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'boolean', description: 'Look for newer versions now, and download them (default true).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'clew_restart',
    title: 'Clew: update and restart',
    description:
      'Closes Clew as its own "Restart to update" does (what is being typed is saved first), installs the updates that ' +
      'are downloaded, and starts it again with the same vault and tabs. No tool answers for about a minute: then call ' +
      'clew_updates. Only when the user asked for it. Refused when Clew would come back locked, or something would be ' +
      'closed: it then says what, and "anyway" is for the user to decide.',
    inputSchema: {
      type: 'object',
      properties: {
        anyway: { type: 'boolean', description: 'Restart although it was refused with a reason: only when the user, told the reason, says so.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'clew_settings',
    title: 'Clew: settings',
    description:
      'Clew’s settings a program may change (language, look, sessions, planner, writing), each with its value and the ' +
      'values it takes. yaqatw’s settings, such as the language of the data, are among yaqatw’s own tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'clew_settings_change',
    title: 'Clew: change settings',
    description:
      'Changes Clew’s settings at once, by the names clew_settings gives; the answer says each one’s value before, to put ' +
      'it back. Only when the user asked for it.',
    inputSchema: {
      type: 'object',
      properties: {
        settings: { type: 'object', description: 'The settings to change, { "name": value }, such as { "theme": "dark" }.' },
      },
      required: ['settings'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const INSTRUCTIONS =
  'The tools whose names start with "clew_" are Clew’s own: its updates, restarting it, its settings, and the manuscripts ' +
  'the user writes there. A manuscript is the user’s: change only what they asked for, cite only sources they have, and put ' +
  'results in linked (clew_result_insert), so that they stay the ones yaqatw computed.';

/** How long `clew_updates` waits for a check; a large download goes on after it. */
const CHECK_MS = 45000;

const SWITCHES = {
  restart: 'Update and restart Clew',
  settings: 'See and change Clew’s settings',
  manuscripts: 'Read and write manuscripts',
};
const offText = (what) =>
  `The user does not let programs do this now: they can turn on “${SWITCHES[what]}” in Clew, Settings, General ` +
  '(yaqatw’s tools for other programs), at the computer.';

const text = (t) => ({ content: [{ type: 'text', text: t }], isError: false });
const refused = (t) => ({ content: [{ type: 'text', text: t }], isError: true });

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const versionOf = (v) => [v.version, v.commit ? `(${String(v.commit).slice(0, 7)})` : ''].filter(Boolean).join(' ') || 'version unknown';

/** Clew Desktop's own line. */
function appLine(a) {
  const now = `Clew Desktop ${a.current}`;
  switch (a.status) {
    case 'ready':
      return `${now}: ${a.version} is downloaded; a restart installs it.`;
    case 'downloading':
      return `${now}: ${a.version} is being downloaded (${a.percent ?? 0}%).`;
    case 'available':
      return `${now}: ${a.version} is out; on this system the user installs it from ${a.url}.`;
    case 'checking':
      return `${now}: still looking for a newer version.`;
    case 'error':
      return `${now}: could not look for a newer version (${a.error}).`;
    case 'up-to-date':
      return `${now}: up to date.`;
    default:
      return a.enabled ? `${now}.` : `${now}: does not update itself in this run.`;
  }
}

function siteLine(s) {
  const name = s.name === 'clew' ? 'Clew' : s.name;
  const now = `${name} ${versionOf(s)}`;
  if (s.waiting) return `${now}: ${versionOf(s.waiting)} is downloaded; used from the next start.`;
  if (s.last?.status === 'error') return `${now}: could not look for a newer version (${s.last.error}).`;
  if (s.last?.status === 'needs-app') return `${now}: a newer one needs Clew Desktop ${s.last.minDesktop}.`;
  return s.last ? `${now}: up to date.` : `${now}.`;
}

/** What came of the last restart a program asked for, for whoever asks after it. */
function lastLine(last) {
  if (!last) return '';
  const who = `The restart asked for by ${last.by || 'a program'} at ${clock(last.at)}`;
  return last.done ? `${who} is done.` : `${who} did not happen: ${last.why}`;
}

/**
 * @param {object} opts
 * @param {(what: 'restart' | 'settings' | 'manuscripts') => boolean} opts.allowed  the user's switches
 * @param {() => object} opts.updates  main.js `updatesSnapshot`
 * @param {() => Promise<unknown>} opts.check  looks for updates, and downloads them
 * @param {(method: string, args?: unknown) => Promise<unknown>} opts.ask  Clew's page (`ask-page.js`)
 * @param {() => { leaving: boolean, words: number, calls: number }} opts.busy  what a restart would close
 * @param {(by: string, vaultId: string | null) => Promise<void>} opts.restart  restarts once this is answered
 * @param {() => { at: number, by: string, done: boolean, why?: string } | null} opts.last
 * @param {{ list: () => Promise<object[]>, call: (name: string, args: object, client: string) => Promise<{ text: string, isError: boolean }> }} [opts.page]
 *        the tools Clew's page gives (`page-tools.js`)
 */
function createClewTools({ allowed, updates, check, ask, busy, restart, last, page = null, checkMs = CHECK_MS }) {
  async function readUpdates(args) {
    if (args.check !== false) {
      let timer = 0;
      const enough = new Promise((resolve) => {
        timer = setTimeout(resolve, checkMs);
      });
      await Promise.race([Promise.resolve(check()).catch(() => undefined), enough]);
      clearTimeout(timer);
    }
    const u = updates();
    const waits = u.app.status === 'ready' || u.sites.some((s) => s.waiting);
    return text(
      [
        appLine(u.app),
        ...u.sites.map(siteLine),
        lastLine(last()),
        waits
          ? `A restart is needed to use what is downloaded${allowed('restart') ? ' (clew_restart).' : `. ${offText('restart')}`}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  /** Why Clew should not restart now with nobody there, or none; and the vault to open again. */
  async function beforeRestart() {
    const against = [];
    let vaultId = null;
    try {
      const place = await ask('place');
      if (typeof place?.vaultId === 'string') {
        if (place.remembered === true) vaultId = place.vaultId;
        else {
          against.push(
            'this computer does not remember the open vault, so Clew would ask its passphrase there, and no program could ' +
              'use yaqatw until somebody types it (“Remember on this device”, when opening the vault, avoids this)',
          );
        }
      }
    } catch (err) {
      // A vault that is not open is not lost by a restart. A page that cannot tell is said.
      if (err?.code) {
        against.push(
          `Clew cannot say which vault is open (${err.message}), so it would start at its list of vaults, and no program ` +
            'could use yaqatw until somebody opens one there',
        );
      }
    }
    const { words, calls } = busy();
    if (words > 0) against.push(`${words} Word document(s) are open with yaqatw, and their windows would close`);
    // This call is one of them.
    if (calls > 1) against.push('another call from a program is still running, and would stop');
    const u = updates();
    if (u.app.status === 'downloading') {
      against.push(`Clew Desktop ${u.app.version} is still being downloaded (${u.app.percent ?? 0}%), so it would not be installed yet`);
    }
    return { against, vaultId };
  }

  async function askRestart(args, client) {
    if (!allowed('restart')) return refused(offText('restart'));
    if (busy().leaving) return refused('Clew is already closing.');
    const { against, vaultId } = await beforeRestart();
    if (against.length && args.anyway !== true) {
      return refused(`Not restarted: ${against.join('; ')}. Tell the user, and call this again with "anyway" only if they say so.`);
    }
    // Another program may have asked while this one's page was answering.
    if (busy().leaving) return refused('Clew is already closing.');
    const u = updates();
    const installs = [
      u.app.status === 'ready' ? `Clew Desktop ${u.app.version}` : '',
      ...u.sites.filter((s) => s.waiting).map((s) => `${s.name === 'clew' ? 'Clew' : s.name} ${versionOf(s.waiting)}`),
    ].filter(Boolean);
    await restart(client, vaultId);
    return text(
      `Clew is restarting${installs.length ? ` with ${installs.join(', ')}` : '; there is no update to install'}. ` +
        `${vaultId ? 'It opens the same vault and tabs again.' : 'It starts at its list of vaults.'} ` +
        'No tool answers for about a minute, a few more when Clew Desktop itself is installed; then clew_updates says what came of it.',
    );
  }

  const shown = (v) => (Array.isArray(v) ? v.join(', ') : String(v));

  async function readSettings() {
    if (!allowed('settings')) return refused(offText('settings'));
    const list = await ask('settings');
    return text(list.map((s) => `${s.name}: ${shown(s.value)} (${s.about}; takes ${s.takes})`).join('\n'));
  }

  async function changeSettings(args, client) {
    if (!allowed('settings')) return refused(offText('settings'));
    const changed = await ask('changeSettings', args.settings ?? null);
    if (!changed.length) return text('Nothing to change: Clew’s settings are already so.');
    console.log(`[mcp] ${client} changed Clew’s settings: ${changed.map((c) => c.name).join(', ')}`);
    return text(`Changed:\n${changed.map((c) => `${c.name}: ${shown(c.to)} (before: ${shown(c.from)})`).join('\n')}`);
  }

  const RUN = {
    clew_updates: readUpdates,
    clew_restart: askRestart,
    clew_settings: readSettings,
    clew_settings_change: changeSettings,
  };

  return {
    instructions: INSTRUCTIONS,
    tools: async () => [...TOOLS, ...((await page?.list()) ?? [])],
    // No tool of yaqatw starts so; one the page does not have is said by `page-tools.js`.
    has: (name) => Object.hasOwn(RUN, name) || (page !== null && name.startsWith('clew_')),
    /** One call: its answer, as MCP content. */
    async call(name, args, client) {
      try {
        if (Object.hasOwn(RUN, name)) return await RUN[name](args, client);
        const said = await page.call(name, args, client);
        return said.isError ? refused(said.text) : text(said.text);
      } catch (err) {
        return refused(err?.message || 'Clew could not answer.');
      }
    },
  };
}

module.exports = { createClewTools, offText, SWITCHES, TOOLS };
