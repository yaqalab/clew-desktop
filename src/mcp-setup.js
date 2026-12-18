'use strict';
/**
 * What Settings › General gives to copy once a program is paired for MCP (src/mcp.js): the
 * program's setup, its token in it. Plain Node, so it runs under `node --test`.
 *
 * Two ways in: a program that speaks HTTP reaches `POST /mcp` with the token in a header (Claude
 * Code: `claude mcp add`); a program that only starts a command runs the stdio bridge
 * (src/mcp-stdio.js) with Clew's own executable as Node.
 */
const path = require('node:path');

/** The stdio bridge's path: a packaged app keeps it out of app.asar (package.json asarUnpack). */
function stdioScript(dir) {
  const script = path.join(dir, 'mcp-stdio.js');
  return script.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

/**
 * @param {object} o
 * @param {string} o.name  the name the program was paired under
 * @param {string} o.token
 * @param {number} o.port  the local API's port
 * @param {number} o.defaultPort  the port the bridge uses when told none
 * @param {string} o.command  Clew's executable
 * @param {string} o.script  the stdio bridge (`stdioScript`)
 */
function mcpSetups({ name, token, port, defaultPort, command, script }) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    CLEW_CLIENT_NAME: name,
    CLEW_TOKEN: token,
    ...(port !== defaultPort ? { CLEW_LOCAL_API_PORT: String(port) } : {}),
  };
  return {
    url,
    // The shell's quotes: the token and address hold no quote or space.
    http: `claude mcp add --transport http clew ${url} --header "Authorization: Bearer ${token}"`,
    stdio: JSON.stringify({ mcpServers: { clew: { command, args: [script], env } } }, null, 2),
  };
}

module.exports = { mcpSetups, stdioScript };
