import assert from 'node:assert/strict';
import test from 'node:test';
import { DO_NOT_DISTURB_STATUS, isDoNotDisturb } from '../src/lib/do-not-disturb.js';

test('Do Not Disturb stops muting at expiry even before the status is cleared', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  assert.equal(isDoNotDisturb(DO_NOT_DISTURB_STATUS, new Date(now - 1), now), false);
  assert.equal(isDoNotDisturb(DO_NOT_DISTURB_STATUS, new Date(now), now), false);
  assert.equal(isDoNotDisturb(DO_NOT_DISTURB_STATUS, new Date(now + 1), now), true);
  assert.equal(isDoNotDisturb(DO_NOT_DISTURB_STATUS, null, now), true);
  assert.equal(isDoNotDisturb('In a meeting', new Date(now + 1), now), false);
});
