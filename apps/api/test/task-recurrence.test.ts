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
