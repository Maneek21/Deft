import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bucketByDay, type CalEvent } from './calendar';
import { moduleTaskDueLabel } from './module-task-links';
import { getUserTimezone, setUserTimezone } from './time';
import { dueDateAsLocalDay, dueDateKey, dueDateMatches, dueDayOffset, formatDueDate, taskMatchesDue } from './due-date';

// The API sends a due date as midnight UTC of its calendar date.
const STORED = '2026-12-10T00:00:00.000Z';
const ZONES = ['America/New_York', 'America/Los_Angeles', 'UTC', 'Asia/Kolkata', 'Pacific/Kiritimati'];

function inZone<T>(zone: string, run: () => T): T {
  const before = process.env.TZ;
  const viewer = getUserTimezone();
  process.env.TZ = zone;
  setUserTimezone(zone);
  try { return run(); } finally {
    setUserTimezone(viewer);
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

test('a due date is the same calendar date in every time zone', () => {
  for (const zone of ZONES) {
    inZone(zone, () => {
      assert.equal(dueDateKey(STORED), '2026-12-10', zone);
      assert.equal(formatDueDate(STORED), 'Dec 10, 2026', zone);
      assert.equal(formatDueDate(STORED, { month: 'short', day: 'numeric' }), 'Dec 10', zone);
      const day = dueDateAsLocalDay(STORED)!;
      assert.deepEqual([day.getFullYear(), day.getMonth(), day.getDate(), day.getHours()], [2026, 11, 10, 0], zone);
    });
  }
});

test('a bare date and a Date are read the same way, and nothing reads as empty', () => {
  assert.equal(dueDateKey('2026-12-10'), '2026-12-10');
  assert.equal(dueDateKey(new Date(STORED)), '2026-12-10');
  for (const empty of [null, undefined, '', 'not a date']) {
    assert.equal(dueDateKey(empty), null);
    assert.equal(formatDueDate(empty), null);
    assert.equal(dueDayOffset(empty), null);
  }
});

test('due today, tomorrow and overdue are counted from the viewer\'s local today', () => {
  // Late evening of Dec 9 in New York is already Dec 10 in UTC: the task is due tomorrow, not today.
  inZone('America/New_York', () => {
    const evening = new Date(2026, 11, 9, 21, 0);
    assert.equal(dueDayOffset(STORED, evening), 1, 'New York, 9 pm Dec 9: due tomorrow');
    assert.equal(dueDayOffset(STORED, new Date(2026, 11, 10, 8, 0)), 0, 'New York, 8 am Dec 10: due today');
    assert.equal(dueDayOffset(STORED, new Date(2026, 11, 10, 23, 30)), 0, 'New York, 11:30 pm Dec 10: still due today');
    assert.equal(dueDayOffset(STORED, new Date(2026, 11, 11, 0, 30)), -1, 'New York, just after midnight: overdue');
  });
  inZone('Asia/Kolkata', () => {
    assert.equal(dueDayOffset(STORED, new Date(2026, 11, 10, 1, 0)), 0, 'Kolkata, 1 am Dec 10: due today');
    assert.equal(dueDayOffset(STORED, new Date(2026, 11, 9, 23, 0)), 1, 'Kolkata, 11 pm Dec 9: due tomorrow');
  });
});

test('today is the day in the time zone the person chose, not the device\'s', () => {
  // 04:00 UTC on 11 December is still the 10th in Los Angeles and the 11th in Kolkata.
  const now = new Date('2026-12-11T04:00:00.000Z');
  const viewer = getUserTimezone();
  try {
    for (const device of ZONES) {
      inZone(device, () => {
        setUserTimezone('America/Los_Angeles');
        assert.equal(dueDayOffset(STORED, now), 0, device);
        assert.equal(moduleTaskDueLabel({ status: 'todo', dueDate: STORED }, now), 'Due today', device);
        setUserTimezone('Asia/Kolkata');
        assert.equal(dueDateMatches(STORED, 'overdue', now), true, device);
        assert.equal(moduleTaskDueLabel({ status: 'todo', dueDate: STORED }, now), 'Overdue · 2026-12-10', device);
      });
    }
  } finally {
    setUserTimezone(viewer);
  }
});

test('a day with a clock change still counts as one day', () => {
  inZone('America/New_York', () => {
    // New York falls back on 1 Nov 2026 (a 25-hour day) and springs forward on 8 Mar 2026 (23 hours).
    assert.equal(dueDayOffset('2026-11-02T00:00:00.000Z', new Date(2026, 10, 1, 12, 0)), 1);
    assert.equal(dueDayOffset('2026-03-09T00:00:00.000Z', new Date(2026, 2, 8, 12, 0)), 1);
  });
});

test('the due filters count as the server does: this week is today through the next 7 days', () => {
  inZone('America/New_York', () => {
    const thursday = new Date(2026, 11, 10, 12, 0); // Thu 10 Dec 2026, noon in New York
    const due = (key: string) => `${key}T00:00:00.000Z`;
    assert.equal(dueDateMatches(due('2026-12-09'), 'overdue', thursday), true);
    assert.equal(dueDateMatches(due('2026-12-10'), 'overdue', thursday), false);
    assert.equal(dueDateMatches(due('2026-12-10'), 'today', thursday), true);
    assert.equal(dueDateMatches(due('2026-12-10'), 'this_week', thursday), true);
    assert.equal(dueDateMatches(due('2026-12-17'), 'this_week', thursday), true, 'day+7, past Sunday, is this week');
    assert.equal(dueDateMatches(due('2026-12-18'), 'this_week', thursday), false, 'day+8 is not');
    assert.equal(dueDateMatches(due('2026-12-09'), 'this_week', thursday), false, 'yesterday is not');
    assert.equal(dueDateMatches(null, 'today', thursday), false);
  });
});

test('a finished or cancelled task is not overdue, and is still due today or this week', () => {
  inZone('America/New_York', () => {
    const now = new Date(2026, 11, 10, 12, 0);
    const of = (status: string, day: string) => ({ status, due_date: `${day}T00:00:00.000Z` });
    for (const status of ['backlog', 'todo', 'in_progress', 'in_review']) assert.equal(taskMatchesDue(of(status, '2026-12-09'), 'overdue', now), true, status);
    for (const status of ['done', 'cancelled']) {
      assert.equal(taskMatchesDue(of(status, '2026-12-09'), 'overdue', now), false, status);
      assert.equal(taskMatchesDue(of(status, '2026-12-10'), 'today', now), true, status);
      assert.equal(taskMatchesDue(of(status, '2026-12-12'), 'this_week', now), true, status);
    }
    assert.equal(taskMatchesDue({ status: 'todo', due_date: null }, 'overdue', now), false);
  });
});

test('every place that saves a due date sends the calendar date, never an instant', () => {
  // Local midnight as an ISO instant is the day before east of UTC: a task
  // dragged to 10 December in India was saved as 9 December.
  const source = path.resolve(import.meta.dirname, '..');
  const files = fs.readdirSync(source, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  const offenders = files.filter((file) => /due_date: [^,}]*toISOString\(\)/.test(fs.readFileSync(path.join(source, file), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('an all-day event is on its own date in every time zone, and a timed one on the viewer\'s day', () => {
  const event = (id: string, timestamp: string, metadata: Record<string, unknown>): CalEvent =>
    ({ id, title: id, event_type: 'calendar_event', url: null, source: 'ics', timestamp, metadata });
  const events = [
    event('holiday', '2026-12-10T00:00:00.000Z', { all_day: true }),
    event('native all-day', '2026-12-10T00:00:00.000Z', { allDay: true }),
    event('call', '2026-12-10T01:00:00.000Z', { all_day: false }),
  ];
  const before = getUserTimezone();
  try {
    for (const [zone, callDay] of [['America/Los_Angeles', '2026-12-09'], ['UTC', '2026-12-10'], ['Asia/Kolkata', '2026-12-10']] as const) {
      setUserTimezone(zone);
      const buckets = bucketByDay({ tasks: [], events });
      const dayOf = (id: string) => [...buckets].find(([, bucket]) => bucket.events.some((row) => row.id === id))?.[0];
      assert.deepEqual([dayOf('holiday'), dayOf('native all-day'), dayOf('call')], ['2026-12-10', '2026-12-10', callDay], zone);
    }
  } finally {
    setUserTimezone(before);
  }
});
