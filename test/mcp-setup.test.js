'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mcpSetups, stdioScript } = require('../src/mcp-setup');

test('the setups to copy: the HTTP command and the stdio command, the token in both', () => {
  const s = mcpSetups({
    name: 'Claude Desktop',
    token: 'tok_123',
    port: 47830,
    defaultPort: 47830,
    command: 'C:\\Program Files\\Clew\\Clew.exe',
    script: 'C:\\Program Files\\Clew\\resources\\app.asar.unpacked\\src\\mcp-stdio.js',
  });
  assert.equal(s.url, 'http://127.0.0.1:47830/mcp');
  assert.equal(
    s.http,
    'claude mcp add --transport http clew http://127.0.0.1:47830/mcp --header "Authorization: Bearer tok_123"',
  );
  assert.deepEqual(JSON.parse(s.stdio), {
    mcpServers: {
      clew: {
        command: 'C:\\Program Files\\Clew\\Clew.exe',
        args: ['C:\\Program Files\\Clew\\resources\\app.asar.unpacked\\src\\mcp-stdio.js'],
        env: { ELECTRON_RUN_AS_NODE: '1', CLEW_CLIENT_NAME: 'Claude Desktop', CLEW_TOKEN: 'tok_123' },
      },
    },
  });
  // Another port: the bridge is told it.
  const other = mcpSetups({ name: 'x', token: 't', port: 5000, defaultPort: 47830, command: 'c', script: 's' });
  assert.equal(JSON.parse(other.stdio).mcpServers.clew.env.CLEW_LOCAL_API_PORT, '5000');
  assert.match(other.http, /127\.0\.0\.1:5000\/mcp/);
});

test('the stdio bridge out of app.asar when packaged, as it is in a development run', () => {
  assert.equal(
    stdioScript('C:\\Clew\\resources\\app.asar\\src'),
    'C:\\Clew\\resources\\app.asar.unpacked\\src\\mcp-stdio.js'.replace(/\\/g, require('node:path').sep),
  );
  assert.equal(stdioScript('/dev/clew/src'), require('node:path').join('/dev/clew/src', 'mcp-stdio.js'));
});
