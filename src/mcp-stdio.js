#!/usr/bin/env node
'use strict';
/**
 * MCP over stdio, for a client that only starts a command: each line read is a JSON-RPC message
 * sent to the app's `POST /mcp` (src/mcp.js); each answer goes out as one line. Plain Node, run
 * apart from the app (`node src/mcp-stdio.js`, or `Clew.exe` with `ELECTRON_RUN_AS_NODE=1`).
 *
 * The token: `CLEW_TOKEN`, else the file `CLEW_TOKEN_FILE` (default
 * `~/.clew-mcp/<name>.token`), else it pairs as `CLEW_CLIENT_NAME` (default "MCP client") on the
 * first message, the app asking the user, and keeps the token in that file. A token the app no
 * longer knows pairs again once. `CLEW_LOCAL_API_PORT` when not 47830.
 */
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const PORT = Number(process.env.CLEW_LOCAL_API_PORT) || 47830;
const NAME = (process.env.CLEW_CLIENT_NAME || 'MCP client').trim().slice(0, 60) || 'MCP client';
const slug = NAME.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'client';
const TOKEN_FILE = process.env.CLEW_TOKEN_FILE || path.join(os.homedir(), '.clew-mcp', `${slug}.token`);

const say = (line) => process.stderr.write(`[clew-mcp] ${line}\n`);

function post(p, body, token) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        method: 'POST',
        path: p,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(data),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

function readToken() {
  if (process.env.CLEW_TOKEN) return process.env.CLEW_TOKEN.trim();
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

let token = readToken();
let pairing = null;

/** Asks the app for a token (the user allows it there) and keeps it. */
function pair() {
  pairing ??= (async () => {
    say(`asking Clew to allow "${NAME}": answer in Clew`);
    const r = await post('/v1/pair', { name: NAME });
    const body = JSON.parse(r.text || '{}');
    if (r.status !== 200 || !body.token) throw new Error(`Clew did not allow "${NAME}" (${body.error || r.status}).`);
    if (!process.env.CLEW_TOKEN) {
      fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
      fs.writeFileSync(TOKEN_FILE, body.token, { mode: 0o600 });
    }
    token = body.token;
  })().finally(() => {
    pairing = null;
  });
  return pairing;
}

const failure = (id, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code: -32000, message } });

/** The answer to one line, or null: none for a notification, even a failed one. */
async function forward(line) {
  let id = null;
  let answerable = true;
  try {
    const m = JSON.parse(line);
    answerable = Array.isArray(m) || (m !== null && typeof m === 'object' && Object.hasOwn(m, 'id'));
    id = Array.isArray(m) ? null : (m?.id ?? null);
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not JSON.' } };
  }
  const out = await send(line, id);
  return out && (answerable || !out.error) ? out : null;
}

async function send(line, id) {
  try {
    if (!token) await pair();
    let r = await post('/mcp', line, token);
    if (r.status === 401 && !process.env.CLEW_TOKEN) {
      await pair();
      r = await post('/mcp', line, token);
    }
    if (r.status === 202) return null;
    if (r.status !== 200) return failure(id, `Clew refused the request (${r.status} ${r.text.slice(0, 80)}).`);
    return JSON.parse(r.text);
  } catch (err) {
    const message = err.code === 'ECONNREFUSED' ? 'Clew is not running: start it, then try again.' : err.message;
    return failure(id, message);
  }
}

const rl = readline.createInterface({ input: process.stdin });
// Side by side: answers carry their ids, and a long tool call holds nothing up.
const running = new Set();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const p = forward(line).then((out) => {
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
  running.add(p);
  p.finally(() => running.delete(p));
});
rl.on('close', () => Promise.allSettled([...running]).then(() => process.exit(0)));
