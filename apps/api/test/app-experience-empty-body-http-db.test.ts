import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test, { after } from 'node:test';
import { serve } from '@hono/node-server';
import { closeDb } from '../src/lib/db.js';
import type { AppExperienceService } from '../src/lib/app-experience-service.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { appExperienceRoutes, createAppExperienceRoutes } from '../src/routes/app-experiences.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('over HTTP, opening an app without a body means {}; what is not JSON or too large is refused', { skip: !safeTestDatabaseUrl() }, async (t) => {
  const ws = await createAgentAccessWorkspace('Empty body');
  const owner = await ws.person('Olive Owner', 'owner');
  t.after(() => dropWorkspace(ws.orgId, [owner]));
  const { accessToken } = await createWebSession({ id: owner, email: `${owner}@test.invalid`, org_id: ws.orgId });
  const bodies: unknown[] = [], actions: unknown[] = [];
  const service = {
    create: async (_caller: unknown, _installation: string, _key: string, body: unknown) => { bodies.push(body); return { ok: true }; },
    action: async (_caller: unknown, _session: string, _key: string, body: unknown) => { actions.push(body); return { ok: true }; },
  } as unknown as AppExperienceService;
  const listen = async (routes: { fetch: (request: Request) => Response | Promise<Response> }) => {
    let server!: ReturnType<typeof serve>;
    const port = await new Promise<number>((resolve) => { server = serve({ fetch: routes.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port)); });
    t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
    return port;
  };
  const port = await listen(createAppExperienceRoutes(service));
  const post = (path: string, body?: string, options: { chunked?: boolean; port?: number } = {}) => new Promise<{ status: number; code?: string }>((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port: options.port ?? port, path, method: 'POST', headers: { authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json', ...(options.chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(body ?? '') }) } }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve({ status: response.statusCode!, code: JSON.parse(text).code }));
    });
    outgoing.on('error', reject).end(body);
  });
  const sessions = `/${randomUUID()}/main/sessions`;

  assert.equal((await post(sessions)).status, 200, 'no body');
  assert.equal((await post(sessions, undefined, { chunked: true })).status, 200, 'an empty body of unknown length');
  const plain = await fetch(`http://127.0.0.1:${port}${sessions}`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } });
  assert.equal(plain.status, 200, 'as a browser sends it');
  assert.equal((await post(sessions, '{"target_key":"work"}')).status, 200);
  assert.deepEqual(bodies, [{}, {}, {}, { target_key: 'work' }]);

  for (const body of [' ', 'hello', '{', '\uFEFF', JSON.stringify({ a: 'x'.repeat(65_536) })]) {
    assert.deepEqual(await post(sessions, body), { status: 400, code: 'VALIDATION_ERROR' }, JSON.stringify(body.slice(0, 20)));
  }
  assert.equal(bodies.length, 4, 'nothing refused reached the service');
  // Everywhere else a body is still needed.
  assert.deepEqual(await post(`/sessions/${randomUUID()}/actions/save`), { status: 400, code: 'VALIDATION_ERROR' });
  assert.deepEqual(actions, []);

  // The real service takes it as it takes {}.
  const real = await listen(appExperienceRoutes);
  const [empty, braces] = [await post(sessions, undefined, { port: real }), await post(sessions, '{}', { port: real })];
  assert.deepEqual(empty, braces);
  assert.notEqual(empty.code, 'VALIDATION_ERROR');
});
