import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { AppRunError } from '../src/lib/app-run-errors.js';

mock.module('../src/lib/app-resource-sync-web-authority.js', { namedExports: {
  resourceSyncWebAuthority: async () => ({ actor: {}, web_session: {} }),
  ResourceSyncWebAuthenticationError: class extends Error {},
} });
mock.module('../src/lib/app-resource-access-service.js', { namedExports: {
  AppResourceAccessService: class {},
} });
let failure: Error;
mock.module('../src/lib/app-run-runtime.js', { namedExports: {
  getAppRunRuntime: async () => { throw failure; },
} });
const { appResourceAccessRoutes } = await import('../src/routes/app-resource-access.js');

test('private access reports disabled App runs like the other App routes', async () => {
  failure = new AppRunError('APP_RUNS_DISABLED');
  const response = await appResourceAccessRoutes.request('/inventory', { method: 'POST', body: '{}' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: 'App Run execution is disabled', code: 'APP_RUNS_DISABLED',
  });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('other runtime failures stay private', async () => {
  failure = new AppRunError('APP_RUN_KEYRING_INVALID');
  const response = await appResourceAccessRoutes.request('/inventory', { method: 'POST', body: '{}' });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'Private access unavailable', code: 'APP_RESOURCE_ACCESS_FAILURE',
  });
});
