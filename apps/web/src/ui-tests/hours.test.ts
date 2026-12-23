import assert from 'node:assert/strict';
import test from 'node:test';
import { formatLength, hoursHref, hoursQuery, hoursTaskTitle, hoursView, lengthProblem, parseLength, periodDays } from '@/lib/hours';

test('a length is read in every way people type it', () => {
  for (const [typed, minutes] of [
    ['1:30', 90], ['0:05', 5], ['24:00', 1440], ['1h 30m', 90], ['1h30m', 90], ['1h30', 90], ['1 h 5 min', 65], ['1.5', 90], ['1,5', 90], ['.25', 15], ['2', 120],
    ['90m', 90], ['90 minutes', 90], ['2h', 120], ['1.5h', 90], ['2 hours', 120], [' 1H 30M ', 90], ['0.01', 1], ['0', 0],
  ] as const) assert.equal(parseLength(typed), minutes, typed);
  for (const typed of ['', 'abc', '1:60', '1:5', '-1', '1h 75m', '1.5m', '1h 30m x', '1:30:00', '1..5', 'h', 'm', '1e2', '1.5h 30m']) assert.equal(parseLength(typed), null, typed);
});

test('a length that cannot be saved says why', () => {
  assert.equal(lengthProblem('1:30'), null);
  assert.equal(lengthProblem('24'), null);
  assert.match(lengthProblem(' ')!, /how long/);
  assert.match(lengthProblem('soon')!, /1:30, 1h 30m, 1\.5 or 90m/);
  assert.match(lengthProblem('0m')!, /1 minute/);
  assert.match(lengthProblem('90')!, /at most 24 hours/);
});

test('a length is shown in hours and minutes', () => {
  assert.deepEqual([0, 5, 60, 90, 72_245].map(formatLength), ['0m', '5m', '1h', '1h 30m', '1,204h 5m']);
});

test('periods are whole weeks from Sunday and whole months, over the end of a year', () => {
  assert.deepEqual(periodDays('this_week', '2026-12-23'), { from: '2026-12-20', to: '2026-12-26' });
  assert.deepEqual(periodDays('last_week', '2026-12-23'), { from: '2026-12-13', to: '2026-12-19' });
  assert.deepEqual(periodDays('this_week', '2027-01-01'), { from: '2026-12-27', to: '2027-01-02' });
  assert.deepEqual(periodDays('this_week', '2026-12-20'), { from: '2026-12-20', to: '2026-12-26' });
  assert.deepEqual(periodDays('this_month', '2028-02-10'), { from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(periodDays('last_month', '2027-01-31'), { from: '2026-12-01', to: '2026-12-31' });
});

test('an address opens the page it was made from, and a wrong one opens my own hours of this week', () => {
  const open = (search: string) => hoursView(new URLSearchParams(search), '2026-12-23');
  const plain = open('');
  assert.deepEqual(plain, { scope: 'mine', period: 'this_week', from: '2026-12-20', to: '2026-12-26', project: null, person: null, page: 1 });
  assert.equal(hoursHref(plain), '/tasks/hours');
  const full = open('show=project&period=dates&from=2026-01-01&to=2026-03-31&project=p1&person=u1&page=3');
  assert.deepEqual(open(hoursHref(full).split('?')[1]!), full);
  assert.equal(hoursQuery(full).toString(), 'scope=project&from=2026-01-01&to=2026-03-31&project_id=p1&user_id=u1');
  assert.deepEqual(open('show=all&period=dates&from=x&page=-2'), plain);
  // Nobody else can be chosen in my own hours.
  assert.equal(hoursQuery({ ...plain, person: 'u2' }).get('user_id'), null);
});

test('a task without a name says why', () => {
  assert.equal(hoursTaskTitle({ state: 'open', key: 'A-1', title: 'Ship' }), 'Ship');
  assert.equal(hoursTaskTitle({ state: 'deleted', key: null, title: null }), 'Deleted task');
  assert.equal(hoursTaskTitle({ state: 'hidden', key: null, title: null }), "A task you can't open");
});
