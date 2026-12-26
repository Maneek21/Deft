import assert from 'node:assert/strict';
import test from 'node:test';
import { bothReadings, importOptions, NO_CHOICES, stillToMatch, undoneText, withColumn, type ImportCheck } from './task-import';

test('a field is on one column, except labels and other assignees', () => {
  assert.deepEqual(withColumn(['title', null, 'status'], 1, 'title'), [null, 'title', 'status']);
  assert.deepEqual(withColumn(['labels', null], 1, 'labels'), ['labels', 'labels']);
  assert.deepEqual(withColumn(['title', 'labels'], 1, null), ['title', null]);
});

test('says what still has to be matched', () => {
  const check = { missing: ['title', 'statuses', 'dates'], statuses: [{ value: 'A', count: 1, to: null }, { value: 'B', count: 1, to: 'done' }] } as unknown as ImportCheck;
  assert.match(stillToMatch(check, NO_CHOICES)!, /title/);
  const titled = { ...check, missing: ['statuses', 'dates'] as ImportCheck['missing'] };
  assert.equal(stillToMatch(titled, NO_CHOICES), 'Choose a status for 1 value.');
  assert.match(stillToMatch(titled, { ...NO_CHOICES, statuses: { A: 'todo' } })!, /dates/);
  assert.equal(stillToMatch(titled, { ...NO_CHOICES, statuses: { A: 'todo' }, dateOrder: 'dmy' }), null);
});

test('a date in both readings, and the sentences', () => {
  assert.deepEqual(bothReadings('03/04/2026').map((r) => r.label), ['3 April 2026 (day first)', '4 March 2026 (month first)']);
  assert.equal(undoneText({ removed: 1, kept: 0 }), 'Import undone. 1 task deleted.');
  assert.equal(undoneText({ removed: 1200, kept: 2 }), 'Import undone. 1,200 tasks deleted. 2 tasks changed since and were kept.');
});

test('only what was chosen is sent', () => {
  assert.deepEqual(importOptions({ project_id: 'p' }, { ...NO_CHOICES, people: { Ana: null } }),
    { project_id: 'p', statuses: [], priorities: [], people: [{ value: 'Ana', to: null }], skip_existing: true });
});
