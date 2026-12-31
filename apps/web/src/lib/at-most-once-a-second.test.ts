import assert from 'node:assert/strict';
import test from 'node:test';
import { atMostOnceEvery } from './at-most-once-a-second';

test('atMostOnceEvery runs leading immediately, coalesces bursts to one trailing run, and reports pending state on cancel', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const throttled = atMostOnceEvery(() => { calls += 1; }, 1_000);

  throttled.trigger();
  assert.equal(calls, 1, 'first call runs immediately');
  t.mock.timers.tick(1_000);
  assert.equal(calls, 1, 'no trailing call without another trigger');

  for (let i = 0; i < 10; i += 1) throttled.trigger();
  assert.equal(calls, 2, 'only leading call runs during burst');
  t.mock.timers.tick(999);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.equal(calls, 3, 'one trailing call runs after interval');
  t.mock.timers.tick(1_500);
  assert.equal(calls, 3);

  throttled.trigger();
  assert.equal(throttled.cancel(), false, 'cancel reports false when nothing is queued');
  throttled.trigger();
  throttled.trigger();
  assert.equal(throttled.cancel(), true, 'cancel reports true when a trailing call was waiting');
  t.mock.timers.tick(1_500);
  assert.equal(calls, 5, 'cancelled trailing call never runs');
});

test('atMostOnceEvery handles trigger() called inside the action', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const throttled = atMostOnceEvery(() => {
    calls += 1;
    if (calls === 1) throttled.trigger();
  }, 1_000);

  throttled.trigger();
  assert.equal(calls, 1, 're-entrant trigger does not recurse immediately');
  t.mock.timers.tick(1_000);
  assert.equal(calls, 2, 're-entrant trigger runs once on trailing edge');
  t.mock.timers.tick(1_000);
  assert.equal(calls, 2);
});

test('atMostOnceEvery handles cancel() called inside the action', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const throttled = atMostOnceEvery(() => {
    calls += 1;
    if (calls === 1) throttled.cancel();
  }, 1_000);

  throttled.trigger();
  assert.equal(calls, 1);
  // Cooldown was cleared by cancel(), so a subsequent trigger runs immediately.
  throttled.trigger();
  assert.equal(calls, 2);
  t.mock.timers.tick(1_500);
  assert.equal(calls, 2);
});

test('atMostOnceEvery keeps working when the action throws on leading or trailing runs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const throttled = atMostOnceEvery(() => {
    calls += 1;
    if (calls === 1 || calls === 2) throw new Error(`boom-${calls}`);
  }, 1_000);

  assert.throws(() => throttled.trigger(), /boom-1/);
  throttled.trigger();
  assert.throws(() => t.mock.timers.tick(1_000), /boom-2/);
  throttled.trigger();
  t.mock.timers.tick(1_000);
  assert.equal(calls, 3, 'next call still runs after both leading and trailing throws');
  t.mock.timers.tick(1_000);
  assert.equal(calls, 3);
});
