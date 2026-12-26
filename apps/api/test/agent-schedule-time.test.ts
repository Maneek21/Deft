import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextScheduleRun, type ScheduleTiming } from '../src/lib/agent-schedule-time.js';

const daily = (time_of_day: string, timezone: string): ScheduleTiming => ({ repeats: 'daily', weekdays: null, month_day: null, time_of_day, timezone });

function runs(timing: ScheduleTiming, after: string, count: number) {
  const found: string[] = [];
  let at = new Date(after);
  for (let i = 0; i < count; i += 1) {
    at = nextScheduleRun(timing, at);
    found.push(at.toISOString().slice(0, 16));
  }
  return found;
}

test('a daily run keeps its local time when the clocks change', () => {
  assert.deepEqual(runs(daily('09:00', 'America/New_York'), '2026-03-06T20:00:00Z', 3),
    ['2026-03-07T14:00', '2026-03-08T13:00', '2026-03-09T13:00']);
  assert.deepEqual(runs(daily('09:00', 'Europe/Berlin'), '2026-10-24T00:00:00Z', 3),
    ['2026-10-24T07:00', '2026-10-25T08:00', '2026-10-26T08:00']);
});

test('a time the clocks skip runs once, that much later', () => {
  assert.deepEqual(runs(daily('02:30', 'America/New_York'), '2026-03-07T12:00:00Z', 2),
    ['2026-03-08T07:30', '2026-03-09T06:30']);
  assert.deepEqual(runs(daily('02:15', 'Australia/Lord_Howe'), '2026-10-03T00:00:00Z', 2),
    ['2026-10-03T15:45', '2026-10-04T15:15']);
  assert.deepEqual(runs(daily('00:30', 'Africa/Cairo'), '2026-04-23T12:00:00Z', 2),
    ['2026-04-23T22:30', '2026-04-24T21:30'], 'also when midnight itself is skipped');
});

test('a time the clocks repeat runs once, at the first of the two', () => {
  assert.deepEqual(runs(daily('01:30', 'America/New_York'), '2026-10-31T12:00:00Z', 2),
    ['2026-11-01T05:30', '2026-11-02T06:30']);
  assert.deepEqual(runs(daily('01:30', 'America/New_York'), '2026-11-01T06:00:00Z', 1), ['2026-11-02T06:30']);
});

test('weekly runs on the chosen days of the time zone, not of UTC', () => {
  const timing: ScheduleTiming = { repeats: 'weekly', weekdays: [1, 5], month_day: null, time_of_day: '08:00', timezone: 'Asia/Tokyo' };
  assert.deepEqual(runs(timing, '2026-12-23T00:00:00Z', 3), ['2026-12-24T23:00', '2026-12-27T23:00', '2026-12-31T23:00']);
});

test('monthly uses the last day of a shorter month', () => {
  const timing: ScheduleTiming = { repeats: 'monthly', weekdays: null, month_day: 31, time_of_day: '12:00', timezone: 'UTC' };
  assert.deepEqual(runs(timing, '2027-01-30T00:00:00Z', 4), ['2027-01-31T12:00', '2027-02-28T12:00', '2027-03-31T12:00', '2027-04-30T12:00']);
  assert.deepEqual(runs({ ...timing, month_day: 1 }, '2026-12-01T12:00:00Z', 2), ['2027-01-01T12:00', '2027-02-01T12:00']);
});

test('the next run is always later than the time asked about', () => {
  assert.deepEqual(runs(daily('10:00', 'UTC'), '2026-12-23T10:00:00Z', 1), ['2026-12-24T10:00']);
  assert.deepEqual(runs(daily('10:00', 'UTC'), '2026-12-23T09:59:59Z', 1), ['2026-12-23T10:00']);
});
