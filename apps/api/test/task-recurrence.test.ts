import assert from 'node:assert/strict';
import test from 'node:test';

import { computeNextRecurrenceDate } from '../src/lib/task-recurrence.js';

// Due dates are calendar dates, stored at midnight UTC.
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const next = (value: string, recurrence: string) => computeNextRecurrenceDate(day(value), recurrence).toISOString().slice(0, 10);

test('a monthly task due on a day the next month does not have falls on that month\'s last day', () => {
  assert.equal(next('2027-01-31', 'monthly'), '2027-02-28');
  assert.equal(next('2028-01-31', 'monthly'), '2028-02-29', 'leap year');
  assert.equal(next('2027-03-31', 'monthly'), '2027-04-30');
  assert.equal(next('2027-05-31', 'monthly'), '2027-06-30');
  assert.equal(next('2027-08-31', 'monthly'), '2027-09-30');
  assert.equal(next('2027-10-31', 'monthly'), '2027-11-30');
  assert.equal(next('2027-01-30', 'monthly'), '2027-02-28');
  assert.equal(next('2028-01-29', 'monthly'), '2028-02-29');
});

test('a monthly task keeps its day when the next month has it, across a year end', () => {
  assert.equal(next('2027-01-15', 'monthly'), '2027-02-15');
  assert.equal(next('2028-02-29', 'monthly'), '2028-03-29');
  assert.equal(next('2027-12-31', 'monthly'), '2028-01-31');
  assert.equal(next('2027-07-31', 'monthly'), '2027-08-31');
});

test('a monthly task goes back to its original day after a shorter month', () => {
  // The whole series from the 31st, each date counted from the two before it.
  const series = (start: string, months: number) => {
    const dates = [start];
    for (let i = 0; i < months; i += 1) {
      const previous = dates.at(-2);
      dates.push(computeNextRecurrenceDate(day(dates.at(-1)!), 'monthly', previous ? day(previous) : null).toISOString().slice(0, 10));
    }
    return dates;
  };
  assert.deepEqual(series('2027-01-31', 13), [
    '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30', '2027-07-31',
    '2027-08-31', '2027-09-30', '2027-10-31', '2027-11-30', '2027-12-31', '2028-01-31', '2028-02-29',
  ]);
  assert.deepEqual(series('2027-01-30', 3), ['2027-01-30', '2027-02-28', '2027-03-30', '2027-04-30']);
  assert.deepEqual(series('2027-01-29', 2), ['2027-01-29', '2027-02-28', '2027-03-29']);
  assert.deepEqual(series('2027-01-28', 2), ['2027-01-28', '2027-02-28', '2027-03-28']);
});

test('a due date someone changed is followed as it is', () => {
  const after = (previous: string, current: string, recurrence = 'monthly') =>
    computeNextRecurrenceDate(day(current), recurrence, day(previous)).toISOString().slice(0, 10);
  assert.equal(after('2027-03-31', '2027-04-15'), '2027-05-15', 'moved to the 15th');
  assert.equal(after('2027-01-31', '2027-02-27'), '2027-03-27', 'moved off the last day');
  assert.equal(after('2027-01-31', '2027-04-30'), '2027-05-30', 'moved to another month');
  assert.equal(after('2027-01-31', '2027-02-28', 'weekly'), '2027-03-07', 'weekly counts days');
});

test('daily, weekly and biweekly tasks move by whole days, across month and year ends', () => {
  assert.equal(next('2027-01-31', 'daily'), '2027-02-01');
  assert.equal(next('2027-12-31', 'daily'), '2028-01-01');
  assert.equal(next('2028-02-28', 'daily'), '2028-02-29');
  assert.equal(next('2027-12-28', 'weekly'), '2028-01-04');
  assert.equal(next('2027-12-25', 'biweekly'), '2028-01-08');
});

test('the time of day is kept, and the date it started from is not changed', () => {
  const base = new Date('2027-01-31T15:30:00.000Z');
  assert.equal(computeNextRecurrenceDate(base, 'monthly').toISOString(), '2027-02-28T15:30:00.000Z');
  assert.equal(base.toISOString(), '2027-01-31T15:30:00.000Z');
});
