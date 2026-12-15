import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMonthCells, DAY_MIN_HEIGHT, isInCursorMonth, parseLocalISO, tasksShownOnDay, toLocalISO } from './task-calendar-helpers';

test('builds complete month rows including leap day', () => {
  const cells = buildMonthCells(new Date(2028, 1, 1));
  assert.equal(cells.length % 7, 0);
  assert.equal(cells.filter((cell) => cell.date).length, 29);
  assert.ok(cells.some((cell) => cell.iso === '2028-02-29'));
});

test('parses date-only values in local time and rejects impossible dates', () => {
  assert.equal(toLocalISO(parseLocalISO('2026-07-14')!), '2026-07-14');
  assert.equal(parseLocalISO('2026-02-30'), null);
});

test('a day shows as many tasks as fit, and one fewer where the rest need their "+2 more"', () => {
  const low = DAY_MIN_HEIGHT * 5;
  assert.deepEqual([1, 2, 3, 4, 5].map((count) => tasksShownOnDay(count, low, 5)), [1, 2, 1, 1, 1]);
  // 160 px a day: four fit, five do not.
  assert.deepEqual([4, 5, 9].map((count) => tasksShownOnDay(count, 800, 5)), [4, 3, 3]);
  // Before the month is measured it has its smallest rows.
  assert.equal(tasksShownOnDay(4, 0, 6), 1);
});

test('checks cursor month across year boundaries', () => {
  assert.equal(isInCursorMonth('2026-12-31', new Date(2026, 11, 1)), true);
  assert.equal(isInCursorMonth('2027-01-01', new Date(2026, 11, 1)), false);
});
