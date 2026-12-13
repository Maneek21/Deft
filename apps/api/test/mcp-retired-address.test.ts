import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/index.js';
import { closeDb } from '../src/lib/db.js';

after(async () => { await closeDb(); });

const token = { Authorization: 'Bearer deft_any_employee_token', 'Content-Type': 'application/json' };

test('the old /mcp address answers 410 and names the address to use, with or without a token', async () => {
  for (const [method, path, init] of [
    ['GET', '/mcp', {}],
    ['GET', '/mcp/tools', { headers: token }],
    ['POST', '/mcp/call', { headers: token, body: JSON.stringify({ tool: 'deft_search_tasks', params: {} }) }],
    ['GET', '/mcp/actions/some-id/status', { headers: token }],
    ['DELETE', '/mcp/anything', {}],
  ] as const) {
    const response = await app.request(path, { method, ...init });
    assert.equal(response.status, 410, `${method} ${path}`);
    assert.deepEqual(await response.json(), { error: 'This address is switched off. Use /api/mcp/v1.', code: 'MCP_ADDRESS_RETIRED' });
    assert.equal(response.headers.get('Deprecation'), 'true');
    assert.equal(response.headers.get('Sunset'), 'Sun, 19 Jul 2026 00:00:00 GMT');
    assert.match(response.headers.get('Link') ?? '', /^<\/api\/mcp\/v1>; rel="successor-version"/);
  }
});

test('the current MCP address is not affected', async () => {
  const response = await app.request('/api/mcp/v1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Sunset'), null);
});
