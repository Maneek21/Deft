import assert from 'node:assert/strict';
import test from 'node:test';
import { assessSignInSecrets } from '../../../scripts/selfhost-secrets.js';

const good = 'k'.repeat(40);
const other = 'q'.repeat(40);

test('doctor sign-in secrets: accepts two different strong secrets', () => {
  const result = assessSignInSecrets({ JWT_SECRET: good, JWT_REFRESH_SECRET: other }, true);
  assert.equal(result.ok, true);
  assert.notEqual(result.warn, true);
});

test('doctor sign-in secrets: rejects unset, short, template, padded and identical values', () => {
  const cases: Array<[string | undefined, string | undefined, RegExp]> = [
    [undefined, other, /JWT_SECRET/],
    [good, 'short', /JWT_REFRESH_SECRET/],
    ['CHANGE_ME_WITH_AT_LEAST_32_RANDOM_CHARACTERS', other, /JWT_SECRET/],
    [` ${good}`, other, /JWT_SECRET/],
    [good, good, /different/],
  ];
  for (const [access, refresh, expected] of cases) {
    const result = assessSignInSecrets({ JWT_SECRET: access, JWT_REFRESH_SECRET: refresh }, true);
    assert.equal(result.ok, false);
    assert.match(result.detail, expected);
  }
});

test('doctor sign-in secrets: never prints a value', () => {
  const result = assessSignInSecrets({ JWT_SECRET: ` ${good}`, JWT_REFRESH_SECRET: ` ${good}` }, true);
  assert.equal(result.detail.includes(good), false);
});

test('doctor sign-in secrets: unset on a remote check is a warning, not a failure', () => {
  const result = assessSignInSecrets({}, false);
  assert.equal(result.ok, true);
  assert.equal(result.warn, true);
  assert.match(result.detail, /not set here/);
  const bad = assessSignInSecrets({ JWT_SECRET: 'short', JWT_REFRESH_SECRET: other }, false);
  assert.equal(bad.ok, false);
});
