import assert from 'node:assert/strict';
import { test } from 'node:test';
import { minuteTable, type MixedResult } from './minute-table.mjs';
import { highest, MINUTE_MS, mixedSchedule, Minutes, parseRunOptions } from './mixed.mjs';

const NEEDED = ['--requests', 'x', '--out', 'r.json'];

test('without a new option a run is the six phases with everybody', () => {
  const { people, minutes, seconds, seed, commands, out, requests } = parseRunOptions(NEEDED);
  assert.deepEqual({ people, minutes, seconds, seed, commands, out, requests }, { people: 25, minutes: null, seconds: 60, seed: 1, commands: [], out: 'r.json', requests: 'x' });
});

test('--at takes a minute and a command, repeatedly, and leaves the other options alone', () => {
  const { people, minutes, commands, options } = parseRunOptions(
    ['--mixed', '10', '--at', '5', 'echo --people 3', ...NEEDED, '--at', '1.5', 'true', '--people=6', '--label', 'long']);
  assert.deepEqual({ people, minutes, label: options.get('label') }, { people: 6, minutes: 10, label: 'long' });
  assert.deepEqual(commands, [{ minute: 1.5, command: 'true' }, { minute: 5, command: 'echo --people 3' }]);
});

test('wrong options are refused', () => {
  for (const wrong of [['--people', '0'], ['--people', '26'], ['--people', '2.5'], ['--mixed', '0'], ['--mixed', '121'], ['--mixed', 'x'], ['--seconds', '81'],
    ['--mixed', '5', '--seconds', '10'], ['--at', '1', 'true'], ['--mixed', '5', '--at', '5', 'true'], ['--mixed', '5', '--at', 'true'],
    ['--mixed', '5', '--at', '1'], ['--mixed', '5', '--at', '1', 'docker', 'ps'], ['--mixed', '5', '--at=1', 'true']]) {
    assert.throws(() => parseRunOptions([...NEEDED, ...wrong]), /Usage/, wrong.join(' '));
  }
  assert.throws(() => parseRunOptions(['--mixed', '5']), /Usage/);
});

test('the schedule comes from the seed', () => {
  assert.deepEqual(mixedSchedule(1, 6, 10), mixedSchedule(1, 6, 10));
  assert.notDeepEqual(mixedSchedule(1, 6, 10), mixedSchedule(2, 6, 10));
});

test('the schedule is in order, inside the run, and has everybody doing everything', () => {
  const steps = mixedSchedule(1, 25, 60);
  assert.ok(steps.every(({ at }, index) => at >= 0 && at < 60 * MINUTE_MS && (index === 0 || at >= steps[index - 1]!.at)));
  assert.equal(new Set(steps.map(({ person }) => person)).size, 25);
  assert.deepEqual([...new Set(steps.map(({ kind }) => kind))].sort(), ['away', 'back', 'direct', 'mention', 'moveCard', 'openBoard', 'openRoom', 'say']);
});

test('the rate follows the number of people, and people read more than they write', () => {
  const count = (people: number, ...kinds: string[]) => mixedSchedule(1, people, 120).filter(({ kind }) => kinds.includes(kind)).length;
  const screens = count(24, 'openRoom', 'openBoard');
  const messages = count(24, 'say', 'direct', 'mention');
  assert.ok(Math.abs(screens / count(6, 'openRoom', 'openBoard') - 4) < 0.4);
  assert.ok(Math.abs(messages / count(6, 'say', 'direct', 'mention') - 4) < 0.4);
  assert.ok(screens > messages * 1.5 && messages > count(24, 'moveCard'));
});

test('requests count in the minute they started in', () => {
  const minutes = new Minutes(1_000);
  minutes.request('GET /a', 1_000, 10, null);
  minutes.request('GET /a', 60_999, 90_000, null);
  minutes.request('GET /a', 61_000, 30, null);
  minutes.request('GET /a', 2_000, 5, '500');
  minutes.request('GET /a', 2_000, 30_000, 'timeout');
  minutes.request('GET /a', 2_000, 1, 'connection');
  minutes.sample('send', 2_000, 7);
  const first = minutes.close(0);
  assert.deepEqual({ requests: first.requests, unanswered: first.unanswered, failed: first.failed }, { requests: 5, unanswered: 2, failed: 1 });
  assert.deepEqual(first.milliseconds.all, { count: 2, p50: 10, p95: 90_000, p99: 90_000, max: 90_000 });
  assert.equal(first.milliseconds.send?.p50, 7);
  assert.deepEqual(first.errorList, { 'GET /a 500': 1, 'GET /a timeout': 1, 'GET /a connection': 1 });
  assert.equal(minutes.close(1).requests, 1);
});

test('a closed minute stays closed, and nothing counts before the start or after the end', () => {
  const minutes = new Minutes(0);
  minutes.request('GET /a', -1, 1, null);
  minutes.close(0);
  minutes.request('GET /a', 5, 1, null);
  minutes.sample('send', 5, 1);
  minutes.end = 70_000;
  minutes.request('GET /a', 69_999, 1, null);
  minutes.request('GET /a', 70_000, 1, null);
  assert.equal(minutes.close(0).requests, 0);
  assert.equal(minutes.close(1).requests, 1);
  assert.deepEqual(minutes.close(2), { requests: 0, unanswered: 0, failed: 0, milliseconds: { all: { count: 0, p50: null, p95: null, p99: null, max: null } }, errorList: {} });
});

test('highest leaves out what was not measured', () => {
  assert.deepEqual(highest([{ a: 1 }, {}, { a: 3, b: null }], ['a', 'b']), { a: 3, b: null });
});

test('the table has a row per minute, both results in a cell, and says what is incomplete', () => {
  const result = (label: string, minutes: number): MixedResult => ({
    label, seed: 1, people: 6, minutes: 2, complete: minutes === 2, ...(minutes === 2 ? {} : { incompleteBecause: 'stopped by hand' }),
    commands: [{ minute: 1, command: 'true', startSecond: 60, endSecond: 61, exitCode: 0 }],
    perMinute: Array.from({ length: minutes }, (_, minute) => ({ minute, seconds: 60, ...new Minutes(0).close(0), api: null, database: { cpuSeconds: 2, peakConnections: 1 }, jobs: { peakWaiting: 0, oldestWaitingSeconds: null } })),
  });
  const one = minuteTable([result('x', 2)]);
  assert.equal(one.rows.length, 3);
  assert.deepEqual(one.notes, ['x, 6 people, 2 of 2 minutes', '  60 s to 61 s, exit code 0: true']);
  const two = minuteTable([result('x', 2), result('y', 1)]);
  assert.deepEqual([two.rows[1]![1], two.rows[2]![1], two.rows[1]![7]], ['0 | 0', '0 | -', '- | -']);
  assert.match(two.notes[2]!, /^B: y.*1 of 2 minutes, INCOMPLETE: stopped by hand/);
  assert.throws(() => minuteTable([result('x', 2), { ...result('y', 2), people: 5 }]), /people/);
});
