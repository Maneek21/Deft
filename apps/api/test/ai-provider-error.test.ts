import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiProviderError, isAiKeyRefusal } from '../src/lib/ai-provider-error.js';

const refused = (status: number, message: string) =>
  isAiKeyRefusal('label-a', new AiProviderError('label-a', status, message));

test('missing permissions or scopes do not trigger a replacement notice even on 401', () => {
  for (const status of [401, 403]) {
    for (const message of ['Missing scopes: operation.a', 'insufficient_scope', 'permission_error',
      'You have insufficient permissions for this operation.', 'This project lacks the required permissions.']) {
      assert.equal(refused(status, message), false, `${status} ${message}`);
    }
  }
});

test('a project restriction on the selected model does not trigger a replacement notice', () => {
  for (const message of ['The selected model is not allowed for your project', 'model_not_found',
    'Project does not have access to model a']) {
    assert.equal(refused(403, JSON.stringify({ error: { message } })), false, message);
  }
});

test('ordinary refusals still trigger the notice and outages do not', () => {
  assert.equal(refused(401, ''), true);
  assert.equal(refused(401, 'declined'), true);
  assert.equal(refused(403, 'invalid_api_key'), true);
  assert.equal(refused(503, 'outage'), false);
  assert.equal(refused(429, 'busy'), false);
});
