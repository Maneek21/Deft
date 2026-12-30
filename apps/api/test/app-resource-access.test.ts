import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { AppRunError } from '../src/lib/app-run-errors.js';

mock.module('../src/lib/app-resource-sync-web-authority.js', { namedExports: {
  resourceSyncWebAuthority: async () => ({ actor: { kind: 'human' }, web_session: {} }),
  ResourceSyncWebAuthenticationError: class extends Error {},
} });
mock.module('../src/lib/app-resource-access-service.js', { namedExports: {
  AppResourceAccessService: class {},
} });
mock.module('../src/lib/app-private-mcp-service.js', { namedExports: { AppPrivateMcpService: class {} } });
mock.module('../src/lib/app-private-defty-service.js', { namedExports: { AppPrivateDeftyService: class {} } });
mock.module('../src/lib/app-resource-private-read.js', { namedExports: {
  AppResourcePrivateReadService: class {},
  AppResourcePrivateReadError: class extends Error {},
} });
mock.module('../src/lib/app-resource-private-search-db.js', { namedExports: { privateSearchDatabase: () => {} } });
mock.module('../src/lib/env.js', { namedExports: { isAppResourceSyncChannelEnabled: () => true } });
let failure: Error;
mock.module('../src/lib/app-run-runtime.js', { namedExports: {
  getAppRunRuntime: async () => { throw failure; },
} });
const { appResourceAccessRoutes } = await import('../src/routes/app-resource-access.js');

const { appPrivateMcpRoutes } = await import('../src/routes/app-private-mcp.js');
const { appPrivateDeftyRoutes } = await import('../src/routes/app-private-defty.js');
const { appResourcePrivateReadRoutes } = await import('../src/routes/app-resource-private-read.js');

const post = { method: 'POST', body: '{}' };
for (const [name, routes, path, init] of [
  ['private access', appResourceAccessRoutes, '/inventory', post],
  ['private MCP', appPrivateMcpRoutes, '/inventory', post],
  ['private Defty', appPrivateDeftyRoutes, '/review', post],
  ['private read', appResourcePrivateReadRoutes, '/bindings/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/records', {}],
] as const) {
  test(`${name} reports disabled App runs`, async () => {
    failure = new AppRunError('APP_RUNS_DISABLED');
    const response = await routes.request(path, init);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'App Run execution is disabled', code: 'APP_RUNS_DISABLED',
    });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  });
}

test('other runtime failures stay private', async () => {
  failure = new AppRunError('APP_RUN_KEYRING_INVALID');
  const response = await appResourceAccessRoutes.request('/inventory', { method: 'POST', body: '{}' });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'Private access unavailable', code: 'APP_RESOURCE_ACCESS_FAILURE',
  });
});
