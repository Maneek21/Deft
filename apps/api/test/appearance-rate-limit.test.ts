import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';

// The /api/auth routes answer before the `/api/*` limiter is reached, so each of their paths is limited by name.
test('saving a look is rate limited', async () => {
  const { defaultLimiter } = await import('../src/middleware/rate-limit.js');
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const routes = source.indexOf("app.route('/api/auth', authRoutes);");
  assert.ok(routes > 0);
  const app = new Hono();
  for (const match of source.slice(0, routes).matchAll(/app\.use\('([^']+)', defaultLimiter\);/g)) app.use(match[1]!, defaultLimiter);
  app.all('*', (c) => c.text('ok'));
  const response = await app.fetch(new Request('http://test/api/auth/me/appearance', { method: 'PATCH' }), {
    incoming: { socket: { remoteAddress: '192.0.2.1' } },
  });
  assert.ok(response.headers.get('ratelimit'), 'a limiter is in front of the route');
});
