import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import { Hono } from 'hono';
import { db } from '../src/lib/db.js';
import { publicFetchDeps } from '../src/lib/public-http-fetch.js';
import { icsPublicRoutes, icsRoutes } from '../src/routes/ics.js';

const TOKEN_ID = 'PUBLISHTOKEN'.repeat(4);
const FEED = 'https://calendar.example.test/private/SECRETTOKEN123/basic.ics?key=QUERYSECRET456';

function mount() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: 'user-1', org_id: 'org-1' } as never);
    await next();
  });
  app.route('/', icsRoutes);
  app.route('/pub', icsPublicRoutes);
  return app;
}

function failingChain(): unknown {
  const boom = () => Promise.reject(new Error(`insert into ics_subscriptions params: ${FEED}`));
  const chain: Record<string, unknown> = {};
  for (const k of ['values', 'set', 'where', 'from', 'innerJoin', 'limit', 'returning']) chain[k] = () => chain;
  chain.then = (res: unknown, rej: unknown) => boom().then(res as never, rej as never);
  return chain;
}

test('deleting a missing calendar subscription returns 404', async (t) => {
  const empty = { delete: () => ({ where: () => ({ returning: async () => [] }) }) };
  t.mock.method(db, 'transaction', (run: (tx: typeof empty) => Promise<unknown>) => run(empty));
  const res = await mount().request('/subscriptions/sub-1', { method: 'DELETE' });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Not found', code: 'NOT_FOUND' });
});

test('calendar feed route failures return and log a neutral message', async (t) => {
  // Subscription removal and feed rotation write through the transaction's own methods.
  const writes = { delete: t.mock.fn(failingChain), update: t.mock.fn(failingChain) };
  t.mock.method(db, 'transaction', (run: (tx: typeof writes) => Promise<unknown>) => run(writes));
  const logged: unknown[][] = [];
  const origs = { error: console.error, warn: console.warn, log: console.log, insert: db.insert, update: db.update, del: db.delete, select: db.select, deps: { ...publicFetchDeps } };
  // The feed's name resolves to a public address and gives a calendar, so
  // saving it passes both checks and reaches the failing insert.
  const server = createServer((_, res) => res.end('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise((closed) => server.close(closed)));
  publicFetchDeps.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  publicFetchDeps.request = (_, options) => httpRequest({ ...options, hostname: '127.0.0.1', port: (server.address() as { port: number }).port });
  console.error = (...a: unknown[]) => void logged.push(a);
  console.warn = (...a: unknown[]) => void logged.push(a);
  console.log = (...a: unknown[]) => void logged.push(a);
  (db as any).insert = failingChain;
  (db as any).update = failingChain;
  (db as any).delete = failingChain;
  (db as any).select = failingChain;
  try {
    const app = mount();
    const json = { 'content-type': 'application/json' };
    const calls: Array<[string, string, string | undefined]> = [
      ['POST', '/subscriptions', JSON.stringify({ ics_url: FEED })],
      ['PATCH', '/subscriptions/sub-1', JSON.stringify({ label: 'x' })],
      ['DELETE', '/subscriptions/sub-1', undefined],
      ['POST', '/subscriptions/sub-1/sync', undefined],
      ['GET', '/subscriptions', undefined],
      ['GET', '/my-feed-url', undefined],
      ['POST', '/my-feed-url/regenerate', undefined],
      ['GET', '/pub/feed/' + 'PUBTOK-'.repeat(3), undefined],
      ['PATCH', '/subscriptions/' + TOKEN_ID, JSON.stringify({ label: 'x' })],
      ['PATCH', '/subscriptions/' + encodeURIComponent(FEED), JSON.stringify({ label: 'x' })],
    ];
    for (const [method, path, body] of calls) {
      const res = await app.request(path, { method, headers: json, body });
      const text = await res.text();
      assert.equal(res.status, 500, `${method} ${path}`);
      assert.deepEqual(JSON.parse(text), { error: 'Calendar feed request failed', code: 'ICS_ROUTE_FAILED' });
      assert.doesNotMatch(text, /SECRETTOKEN123|QUERYSECRET456|PUBLISHTOKEN|PUBTOK-|calendar\.example\.test/);
    }
    assert.equal(writes.delete.mock.callCount(), 1);
    assert.equal(writes.update.mock.callCount(), 1);
    const all = JSON.stringify(logged.map((l) => l.map((x) => (x instanceof Error ? `${x.message}${x.stack}` : x))));
    assert.ok(logged.length >= calls.length, 'failures are logged');
    assert.doesNotMatch(all, /SECRETTOKEN123|QUERYSECRET456|PUBLISHTOKEN|PUBTOK-|calendar\.example\.test/);
    assert.match(all, /\[ics\] Calendar feed request failed/);
    assert.doesNotMatch(all, /user-1|org-1|sub-1/);
  } finally {
    Object.assign(console, { error: origs.error, warn: origs.warn, log: origs.log });
    (db as any).insert = origs.insert; (db as any).update = origs.update; (db as any).delete = origs.del; (db as any).select = origs.select;
    Object.assign(publicFetchDeps, origs.deps);
  }
});
