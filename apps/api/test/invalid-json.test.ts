import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { invalidJson } from '../src/middleware/invalid-json.js';

const app = new Hono();
app.onError((_, c) => c.json({ code: 'INTERNAL_ERROR' }, 500));
app.use('*', cors());
app.use('/api/*', invalidJson);
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
app.post('/api/caught', async c => {
  try {
    return c.json(await c.req.json());
  } catch {
    return c.json({ code: 'INTERNAL_ERROR' }, 500);
  }
});
app.post('/api/uncaught', async c => c.json(await c.req.json()));
app.post('/api/optional', async c => c.json(await c.req.json().catch(() => ({}))));
app.post('/api/custom', async c => {
  await c.req.json().catch(() => null);
  return c.json({ code: 'CUSTOM' }, 422);
});
app.post('/api/fault', async c => {
  await c.req.json();
  throw new SyntaxError('unrelated failure');
});
app.post('/api/raw', async c => c.text(await c.req.text()));
app.post('/api/limited', bodyLimit({ maxSize: 2, onError: c => c.text('Too large', 413) }),
  async c => c.json(await c.req.json()));
app.post('/api/mcp/*', async c => {
  await c.req.json().catch(() => null);
  return c.json({ jsonrpc: '2.0' }, 500);
});

function post(path: string, body?: string) {
  return app.request('/api/' + path, { method: 'POST', body });
}

for (const [path, body] of [['caught', undefined], ['uncaught', '{']] as const) {
  test(`invalid JSON returns 400 with existing headers (${path})`, async () => {
    const response = await post(path, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'The request has no readable content.', code: 'VALIDATION_ERROR',
    });
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  });
}

test('routes can recover or return their own error', async () => {
  const fallback = await post('optional');
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), {});
  const custom = await post('custom', '{');
  assert.equal(custom.status, 422);
  assert.deepEqual(await custom.json(), { code: 'CUSTOM' });
});

test('a syntax error after reading valid JSON stays a server error', async () => {
  assert.equal((await post('fault', '{}')).status, 500);
});

test('a broken body stream stays a read failure', async () => {
  const body = new ReadableStream({ start(controller) { controller.error(new TypeError('disconnected')); } });
  const response = await app.request('/api/caught', { method: 'POST', body, duplex: 'half' } as RequestInit);
  assert.equal(response.status, 500);
});

test('raw bodies and size limits keep their own behavior', async () => {
  assert.equal(await (await post('raw', 'not json')).text(), 'not json');
  assert.equal((await post('limited', 'too long')).status, 413);
});

test('both MCP endpoints keep their error format', async () => {
  for (const path of ['mcp/v1', 'mcp/hermes/v1']) {
    const response = await post(path, '{');
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { jsonrpc: '2.0' });
  }
});
