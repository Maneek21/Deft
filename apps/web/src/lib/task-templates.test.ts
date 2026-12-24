import assert from 'node:assert/strict';
import test from 'node:test';
import { appliedMessage, applySummary, countTasks, dueOn } from './task-templates';

const TASKS = [{ title: 'A', due_offset_days: 3, subtasks: [{ title: 'A1', due_offset_days: -1 }] }, { title: 'B' }];

test('days from the start become dates, over a month and a leap day', () => {
  assert.equal(dueOn('2028-02-28', 1), '2028-02-29');
  assert.equal(dueOn('2027-01-01', -1), '2026-12-31');
  assert.equal(dueOn('2027-01-01', 0), '2027-01-01');
  assert.equal(dueOn('2027-01-01', null), null);
  assert.equal(dueOn('', 2), null);
});

test('the summary counts subtasks and names the first and the last due date', () => {
  assert.equal(countTasks(TASKS), 3);
  assert.equal(applySummary(TASKS, '2027-01-05'), '3 tasks, due Jan 4, 2027 to Jan 8, 2027');
  assert.equal(applySummary([{ title: 'B' }], '2027-01-05'), '1 task, none with a due date');
  assert.equal(applySummary([{ title: 'B', due_offset_days: 0 }], '2027-01-05'), '1 task, due Jan 5, 2027');
});

test('what was applied is said, with the labels that were left out', () => {
  assert.equal(appliedMessage('Launch', { count: 1 }), '1 task created from “Launch”.');
  assert.equal(appliedMessage('Launch', { count: 2, labels_not_added: ['x', 'y'] }, 'Atlas'), '2 tasks created from “Launch” in Atlas. Labels left out: x, y.');
});
