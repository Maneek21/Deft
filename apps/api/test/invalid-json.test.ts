import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { contentFreeErrorHandler } from '../src/lib/content-free-error-handler.js';
import { bufferedEventsForTest } from '../src/lib/telemetry/error-reporter.js';
import { telemetryResponseCapture } from '../src/lib/telemetry/http-capture.js';
import { HOSTED_ENV, restoreErrorReporter, useErrorReporter } from './fixtures/telemetry.js';
import { invalidJson } from '../src/middleware/invalid-json.js';

const app = new Hono();
app.onError(contentFreeErrorHandler);
app.use('*', cors());
app.use('*', telemetryResponseCapture);
app.use('/api/*', invalidJson);
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('Set-Cookie', 'seen=1', { append: true });
  await next();
});
app.post('/api/caught', async c => {
  try {
    return c.json(await c.req.json());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return c.json({ code: 'INTERNAL_ERROR' }, 500);
  }
});
app.post('/api/uncaught', async c => c.json(await c.req.json()));
app.post('/api/optional', async c => c.json(await c.req.json().catch(() => ({}))));
app.post('/api/retry', async c => {
  await c.req.json().catch(() => ({}));
  try {
    return c.json(await c.req.json());
  } catch {
    return c.json({ code: 'INTERNAL_ERROR' }, 500);
  }
});
app.post('/api/throw', async c => {
  await c.req.json().catch(() => ({}));
  throw new Error('unrelated failure');
});
app.post('/api/attempt', async c => {
  try { await c.req.json(); } catch { /* it goes on without a body */ }
  throw new Error('unrelated failure');
});
app.post('/api/return', async c => {
  await c.req.json().catch(() => ({}));
  return c.json({ code: 'INTERNAL_ERROR' }, 500);
});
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
  try { await c.req.json(); } catch { return c.json({ jsonrpc: '2.0' }, 500); }
  return c.body(null, 204);
});

beforeEach(() => { useErrorReporter(HOSTED_ENV); });
afterEach(restoreErrorReporter);

function post(path: string, body?: string) {
  return app.request('/api/' + path, { method: 'POST', body });
}

for (const [path, body] of [['caught', undefined], ['uncaught', '{'], ['retry', '{']] as const) {
  test(`invalid JSON keeps headers without reporting a server fault (${path})`, async t => {
    const log = t.mock.method(console, 'error', () => {});
    const response = await post(path, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'The request has no readable content.', code: 'VALIDATION_ERROR',
    });
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(response.headers.getSetCookie(), ['seen=1']);
    assert.equal(response.headers.has('X-Deft-Error-Reference'), false);
    assert.equal(log.mock.callCount(), 0);
    assert.deepEqual(bufferedEventsForTest(), []);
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

for (const [path, body] of [['throw', undefined], ['attempt', '{'], ['return', '{'], ['fault', '{}']] as const) {
  test(`a server fault after a recovered or valid body is reported (${path})`, async t => {
    const log = t.mock.method(console, 'error', () => {});
    const response = await post(path, body);
    assert.equal(response.status, 500);
    assert.equal(response.headers.has('X-Deft-Error-Reference'), path !== 'return');
    assert.equal(log.mock.callCount(), path === 'return' ? 0 : 1);
    assert.deepEqual(bufferedEventsForTest().map(event => [event.status, event.count]), [[500, 1]]);
  });
}

test('a broken body stream stays a read failure', async t => {
  t.mock.method(console, 'error', () => {});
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
