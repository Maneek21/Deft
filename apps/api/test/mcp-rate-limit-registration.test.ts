import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';

test('each MCP path consumes exactly one of 120 requests', async () => {
  process.env.DEFT_MCP_RATE_LIMIT_PER_MINUTE = '120';
  const { mcpLimiter } = await import('../src/middleware/rate-limit.js');
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const HERMES_MCP_ENDPOINT_PATH = '/api/mcp/hermes/v1';
  const app = new Hono();
  for (const match of source.matchAll(/app.use\((.+), mcpLimiter\);/g)) {
    const expression = match[1];
    const path = expression === 'HERMES_MCP_ENDPOINT_PATH' ? HERMES_MCP_ENDPOINT_PATH
      : expression.startsWith('`') ? `${HERMES_MCP_ENDPOINT_PATH}/*` : expression.slice(1, -1);
    app.use(path, mcpLimiter);
  }
  app.all('*', c => c.text('ok'));
  let address = 0;
  for (const path of ['/mcp', '/mcp/tools', '/api/mcp/v1', '/api/mcp/v1/', '/api/mcp/v1/tools', HERMES_MCP_ENDPOINT_PATH, `${HERMES_MCP_ENDPOINT_PATH}/tools`]) {
    const peer = `192.0.2.${++address}`;
    for (let i = 1; i <= 121; i++) {
      const response = await app.fetch(new Request(`http://test${path}`), { incoming: { socket: { remoteAddress: peer } } });
      assert.equal(response.status, i <= 120 ? 200 : 429, `${path} request ${i}`);
      if (i <= 120) assert.match(response.headers.get('ratelimit') ?? '', new RegExp(`remaining=${120 - i}(?:,|;|$)`));
    }
  }
});

