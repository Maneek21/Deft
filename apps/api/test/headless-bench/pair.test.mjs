import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, subset, metricRows } from '../../../../scripts/headless-bench/pair.mjs';
import { evaluate } from '../../../../scripts/headless-bench/gates.mjs';

const row = { key: 'member/quick/sparse/legacy/tools-list/catalog/1/tokens', value: 21, limit: 18, owner: 'platform' };
const proof = metrics => ({ metrics, invalid: [], fixture: 'member/quick/sparse', schema: 'same' });
const check = (value, entries = [row], owner = 'split', prior = [row], base = row) =>
  compare(proof([base]), proof([{ ...row, value }]), prior, entries, owner);

test('only exact unchanged known misses can remain, and only off-owner', () => {
  assert.deepEqual(check(20).failures, []);
  assert.ok(check(22).failures.length);
  assert.ok(check(20, [], 'split').failures.length);
  assert.ok(check(20, [row], 'platform').failures.length);
  assert.ok(check(18, [row], 'platform').failures.length);
  assert.equal(check(18, [], 'platform').removed.length, 1);
  assert.ok(check(20, [row], 'final').failures.length);
  assert.ok(check(20, [row], 'split', [row], { ...row, value: 22 }).failures.length);
  assert.ok(check(15, [], 'split', [], { ...row, value: 14 }).failures.length);
  for (const change of [{ limit: 19 }, { key: 'other' }, { value: 22 }, { owner: 'auth' }]) {
    assert.throws(() => subset([row], [{ ...row, ...change }]));
  }
  assert.throws(() => subset([row], [row, row]));
});
test('bad base or missing, incomparable or nonfinite measurements are fatal', () => {
  for (const changes of [{ invalid: ['wrong record'] }, { schema: 'other' }, { fixture: 'other' },
    { metrics: [] }, { metrics: [{ ...row, value: NaN }] }, { metrics: [row, row] }]) {
    assert.ok(compare({ ...proof([row]), ...changes }, proof([row]), [row], [row], 'split').failures.length);
  }
});
test('compare every quick byte, token and query count even under budget', () => {
  const make = values => metricRows('member/quick/sparse', [{ name: 'task_get', stage: 'warmup',
    profile: 'legacy', concurrency: 1, bytes: 21, tokens: 9, maxTokens: 600, reads: 3,
    statements: 5, oauthReads: 1, taskReads: 2, authWrites: 1, ...values }], []);
  for (const key of ['bytes','tokens','reads','statements','oauthReads','taskReads','authWrites']) {
    assert.ok(compare(proof(make({})), proof(make({ [key]: 25 })), [], [], 'auth').failures.length);
  }
});
test('median regression fails even when only one pair regresses', () => {
  const runs = values => values.map(ms => Array.from({length:200}, () => ({ ok:true, ms })));
  assert.ok(evaluate(runs([10, 40, 40]), 'point', 'small', runs([10, 20, 40])).failures.includes('regression-p50'));
});
