/**
 * Unit regression tests for AG bugfixes:
 * - L-2.3 (part 1): Pre-1970 ICS RDATE date-only entries keep non-negative time-of-day.
 * - L-2.3 (part 2): movedDate returns null instead of phantom out-of-bounds dates.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseICS } from '../src/lib/ics.js';
import { movedDate, type EventRepeat } from '../src/lib/event-repeat.js';

const series = (start: string, repeat: Partial<EventRepeat> = {}, minutes = 60) => {
  const timestamp = new Date(start);
  return {
    timestamp,
    metadata: {
      start: timestamp.toISOString(),
      end: new Date(timestamp.getTime() + minutes * 60_000).toISOString(),
      repeat: { frequency: 'weekly', timezone: 'UTC', until: null, count: null, skipped: [], ...repeat },
    },
  };
};

test('L-2.3: pre-1970 timed ICS series preserves positive time-of-day for date-only RDATE', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const buildFeed = (dtstart: string) => [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:pre-1970-rdate',
    'SUMMARY:Apollo Anniversary',
    dtstart,
    'RRULE:FREQ=YEARLY',
    'RDATE;VALUE=DATE:20261225',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

  const utc1969 = parseICS(buildFeed('DTSTART:19690720T150000Z'), now).map((e) => e.start.toISOString());
  const utc1970 = parseICS(buildFeed('DTSTART:19700720T150000Z'), now).map((e) => e.start.toISOString());
  assert.ok(utc1969.includes('2026-12-25T15:00:00.000Z'), `expected 2026-12-25T15:00:00.000Z, got ${JSON.stringify(utc1969)}`);
  assert.ok(!utc1969.includes('2026-12-24T15:00:00.000Z'));
  assert.deepEqual(utc1969, utc1970);

  // America/New_York in December is EST (UTC-5), so 15:00 local is 20:00Z on Dec 25.
  const ny1969 = parseICS(buildFeed('DTSTART;TZID=America/New_York:19690720T150000'), now).map((e) => e.start.toISOString());
  assert.ok(ny1969.includes('2026-12-25T20:00:00.000Z'), `expected 2026-12-25T20:00:00.000Z, got ${JSON.stringify(ny1969)}`);
  assert.ok(!ny1969.includes('2026-12-24T20:00:00.000Z'));

  // Midnight pre-1970 (-0 remainder edge case).
  const midnight1969 = parseICS(buildFeed('DTSTART:19690720T000000Z'), now).map((e) => e.start.toISOString());
  assert.ok(midnight1969.includes('2026-12-25T00:00:00.000Z'), `expected 2026-12-25T00:00:00.000Z, got ${JSON.stringify(midnight1969)}`);
});

test('L-2.3: movedDate returns null when target occurrence is before first date or past count/until', () => {
  const beforeMonDec07 = series('2026-12-07T09:00:00Z');
  const afterTueDec29 = series('2026-12-29T09:00:00Z');

  // Shifting start past earlier occurrences must not fabricate phantom pre-start dates.
  const moveForward = movedDate(beforeMonDec07, afterTueDec29);
  assert.equal(moveForward('2026-12-14'), null);
  assert.equal(moveForward('2026-12-21'), null);
  // Mon Dec 28 shifts by 1 day onto Tue Dec 29 (in-bounds n = 0).
  assert.equal(moveForward('2026-12-28'), '2026-12-29');

  // Shifting forward one full week must not collapse Dec 7 onto Dec 14.
  const moveOneWeek = movedDate(beforeMonDec07, series('2026-12-14T09:00:00Z'));
  assert.equal(moveOneWeek('2026-12-07'), null);
  assert.equal(moveOneWeek('2026-12-14'), '2026-12-14');

  // Truncating count must not map removed trailing occurrences onto phantom post-count dates.
  const beforeCount3 = series('2026-12-07T09:00:00Z', { count: 3 });
  const afterCount2 = series('2026-12-08T09:00:00Z', { count: 2 });
  const moveTruncCount = movedDate(beforeCount3, afterCount2);
  assert.equal(moveTruncCount('2026-12-07'), '2026-12-08');
  assert.equal(moveTruncCount('2026-12-14'), '2026-12-15');
  assert.equal(moveTruncCount('2026-12-21'), null);

  // Truncating until must not map removed trailing occurrences past until.
  const afterUntilDec15 = series('2026-12-08T09:00:00Z', { until: '2026-12-15' });
  const moveTruncUntil = movedDate(beforeCount3, afterUntilDec15);
  assert.equal(moveTruncUntil('2026-12-14'), '2026-12-15');
  assert.equal(moveTruncUntil('2026-12-21'), null);

  // Invalid date strings fail closed.
  assert.equal(moveForward('not-a-date'), null);
  assert.equal(moveForward('2026-02-30'), null);
});
