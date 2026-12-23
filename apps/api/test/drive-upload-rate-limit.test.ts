import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';

test('drive uploads count once and share the minute limit with versions and document imports', async (t) => {
  const previous = process.env.DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE;
  process.env.DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE = '20';
  t.after(() => {
    if (previous === undefined) delete process.env.DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE;
    else process.env.DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE = previous;
  });
  const { registerUploadLimits } = await import('../src/middleware/rate-limit.js');
  const app = new Hono();
  registerUploadLimits(app);
  app.all('*', c => c.text('ok'));
  const upload = '/api/drive-files';
  const version = '/api/drive-files/example/versions';
  const send = (path: string, method = 'POST') =>
    app.fetch(new Request(`http://test${path}`, { method }), {
      incoming: { socket: { remoteAddress: '192.0.2.1' } },
    });

  assert.equal((await send('/api/drive-files/example', 'GET')).status, 200);
  for (let attempt = 1; attempt <= 20; attempt++) {
    assert.equal((await send(upload)).status, 200, `upload ${attempt}`);
  }
  for (const path of [upload, version, '/api/documents/import']) {
    const response = await send(path);
    assert.equal(response.status, 429, path);
    assert.equal((await response.json() as { code: string }).code, 'UPLOAD_RATE_LIMITED');
  }
});

test('an Excel preview, import and export each count once towards the same limit', async () => {
  const { registerUploadLimits } = await import('../src/middleware/rate-limit.js');
  const app = new Hono();
  registerUploadLimits(app);
  app.all('*', c => c.text('ok'));
  const send = (path: string, method: string, address: string) =>
    app.fetch(new Request(`http://test/api/documents/example/sheet/${path}`, { method }), { incoming: { socket: { remoteAddress: address } } });
  const routes = [['import-xlsx/preview', 'POST'], ['import-xlsx', 'POST'], ['export.xlsx', 'GET']] as const;
  for (const [n, [path, method]] of routes.entries()) {
    for (let attempt = 1; attempt <= 20; attempt++) assert.equal((await send(path, method, `192.0.2.${n + 10}`)).status, 200, `${path} ${attempt}`);
    for (const [other, otherMethod] of routes) assert.equal((await send(other, otherMethod, `192.0.2.${n + 10}`)).status, 429, `${other} after ${path}`);
  }
});
