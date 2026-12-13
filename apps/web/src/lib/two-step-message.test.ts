import assert from 'node:assert/strict';
import test from 'node:test';
import { twoStepMessage } from './two-step';

test('a wrong recovery code points to the saved recovery codes', () => {
  assert.equal(
    twoStepMessage('TWO_STEP_CODE_INVALID', undefined, undefined, 'recovery'),
    'That recovery code is not right. Check your saved recovery codes and try again.',
  );
});

test('a wrong authenticator code keeps the app instructions', () => {
  assert.equal(
    twoStepMessage('TWO_STEP_CODE_INVALID'),
    'That code is not right. Check your authenticator app and try again.',
  );
});
