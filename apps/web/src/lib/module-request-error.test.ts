import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRequestError, isModuleGuestRefusal, moduleRequestErrorFrom } from './module-request-error';

const refused = moduleRequestErrorFrom(403, { error: 'Guests cannot access workspace apps', code: 'MODULE_ACCESS_DENIED' }, 'Unable to load app data.');
const missing = moduleRequestErrorFrom(404, { error: 'App not found', code: 'MODULE_NOT_FOUND' }, 'Unable to load app data.');

test('a failed App request keeps the message, the status and the code', () => {
  assert.ok(refused instanceof ModuleRequestError);
  assert.ok(refused instanceof Error);
  assert.equal(refused.message, 'Guests cannot access workspace apps');
  assert.equal(refused.status, 403);
  assert.equal(refused.code, 'MODULE_ACCESS_DENIED');
});

test('a body with no usable error or code falls back to the given message and no code', () => {
  for (const body of [undefined, null, 'oops', [], {}, { error: 7, code: 7 }, [{ error: 'x', code: 'MODULE_ACCESS_DENIED' }]]) {
    const error = moduleRequestErrorFrom(500, body, 'Unable to load app data.');
    assert.equal(error.message, 'Unable to load app data.');
    assert.equal(error.code, null);
    assert.equal(error.status, 500);
  }
});

test('a guest gets the no-access state for a refused App and for one that is not found', () => {
  assert.equal(isModuleGuestRefusal(refused, 'guest'), true);
  assert.equal(isModuleGuestRefusal(missing, 'guest'), true);
});

test('anyone who is not a guest keeps the ordinary error for the same answers', () => {
  for (const role of ['owner', 'admin', 'member', undefined, null, '', 'Guest']) {
    assert.equal(isModuleGuestRefusal(refused, role), false, String(role));
    assert.equal(isModuleGuestRefusal(missing, role), false, String(role));
  }
});

test('a real failure keeps the ordinary error for a guest too', () => {
  const failures = [
    moduleRequestErrorFrom(500, { error: 'App request failed', code: 'INTERNAL_ERROR' }, 'x'),
    moduleRequestErrorFrom(409, { error: 'This app is turned off', code: 'MODULE_DISABLED' }, 'x'),
    moduleRequestErrorFrom(403, { error: 'Missing MCP scope: read:modules', code: 'MODULE_SCOPE_REQUIRED' }, 'x'),
    // The status and the code must both match: neither alone is the guest answer.
    moduleRequestErrorFrom(403, { error: 'App not found', code: 'MODULE_NOT_FOUND' }, 'x'),
    moduleRequestErrorFrom(404, { error: 'Guests cannot access workspace apps', code: 'MODULE_ACCESS_DENIED' }, 'x'),
    moduleRequestErrorFrom(403, {}, 'x'),
    moduleRequestErrorFrom(404, {}, 'x'),
    new Error('Guests cannot access workspace apps'),
    new TypeError('Failed to fetch'),
    { status: 403, code: 'MODULE_ACCESS_DENIED' },
    'MODULE_ACCESS_DENIED',
    null,
    undefined,
  ];
  for (const failure of failures) assert.equal(isModuleGuestRefusal(failure, 'guest'), false);
});
