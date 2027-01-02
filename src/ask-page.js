'use strict';
/**
 * Asks one of Clew's pages a question on behalf of a paired program (`clew-tools.js`): which
 * vault is open, Clew's settings, changing them. The page answers through
 * `window.alefaDesktop.programs` (`preload.js`; Clew: `packages/kit/src/shell/desktopPrograms.ts`).
 *
 * `programs:ask` goes out with an id, a method and its arguments; `programs:answer` comes back
 * with the same id. An error's `code` says what kind it is: `old` (a Clew from before, which
 * answers nothing), `silent` (no page, or no answer in time), or none (Clew's own words).
 *
 * Plain Node: `ipcMain` and the web contents are handed in, so it runs under `node --test`.
 */

const DEFAULT_TIMEOUT_MS = 10000;

function failure(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

/**
 * @param {{ on(channel: string, fn: (event: { sender: object }, id: number, answer: object) => void): unknown }} ipcMain
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {(contents: object | null, method: string, args?: unknown, o?: { timeoutMs?: number }) => Promise<unknown>}
 */
function createAsk(ipcMain, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let next = 1;
  /** id → who was asked, and what ends the wait */
  const waiting = new Map();
  ipcMain.on('programs:answer', (event, id, answer) => {
    const w = waiting.get(id);
    if (w && event.sender === w.contents) w.done(answer);
  });

  return function ask(contents, method, args = null, o = {}) {
    return new Promise((resolve, reject) => {
      if (!contents || contents.isDestroyed?.() || contents.isCrashed?.() || contents.isLoadingMainFrame?.()) {
        reject(failure('Clew is not open.', 'silent'));
        return;
      }
      const id = next++;
      const end = () => {
        clearTimeout(timer);
        waiting.delete(id);
      };
      const timer = setTimeout(() => {
        end();
        reject(failure('Clew did not answer.', 'silent'));
      }, o.timeoutMs ?? timeoutMs);
      waiting.set(id, {
        contents,
        done: (answer) => {
          end();
          if (answer?.ok) resolve(answer.value);
          else if (answer?.old) reject(failure('This Clew does not answer programs yet: it needs an update.', 'old'));
          else reject(failure(String(answer?.error || 'Clew could not answer.')));
        },
      });
      try {
        contents.send('programs:ask', id, method, args);
      } catch {
        end();
        reject(failure('Clew is not open.', 'silent'));
      }
    });
  };
}

module.exports = { createAsk };
