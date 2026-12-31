import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { formatDayLabel, getUserTimezone, setUserTimezone } from './time';
import { taskDue } from './task-due';

const initialZone = getUserTimezone();
afterEach(() => {
  setUserTimezone(initialZone);
});

test('formatDayLabel labels Sunday as Yesterday (not Saturday) on the morning after DST spring-forward in America/New_York', (t) => {
  setUserTimezone('America/New_York');
  // 2027-03-15T04:30:00Z is Monday, March 15, 2027 00:30 EDT in New York.
  // Sunday, March 14, 2027 had 23 hours (spring forward at 02:00 EST -> 03:00 EDT).
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-15T04:30:00.000Z') });
  try {
    assert.equal(
      formatDayLabel('2027-03-14T16:00:00.000Z'),
      'Yesterday',
      'Sunday noon EDT must be labeled Yesterday on Monday 00:30 EDT',
    );
    assert.notEqual(
      formatDayLabel('2027-03-13T17:00:00.000Z'),
      'Yesterday',
      'Saturday noon EST (two days ago) must not be labeled Yesterday',
    );
  } finally {
    t.mock.timers.reset();
  }
});

test('taskDue omits the year for dates in the viewer’s current year and includes it for the prior year across New Year’s Eve', () => {
  // 2026-12-31T20:00:00Z is already 2027-01-01 01:30 in Asia/Kolkata (and 09:00 in Pacific/Auckland),
  // while UTC is still in 2026.
  const now = new Date('2026-12-31T20:00:00.000Z');
  for (const zone of ['Asia/Kolkata', 'Pacific/Auckland'] as const) {
    setUserTimezone(zone);
    const lastYear = taskDue('2026-12-31', 'todo', now);
    const thisYear = taskDue('2027-01-05', 'todo', now);
    assert.ok(lastYear?.overdue, `${zone}: 2026-12-31 is overdue on 2027-01-01`);
    assert.equal(
      lastYear?.date,
      'Dec 31, 2026',
      `${zone}: prior-year due date should include 2026, got ${lastYear?.date}`,
    );
    assert.equal(
      thisYear?.date,
      'Jan 5',
      `${zone}: current-year due date should omit 2027, got ${thisYear?.date}`,
    );
  }
});
