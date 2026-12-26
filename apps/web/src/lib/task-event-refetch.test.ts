import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescedRefetch, taskEventConcernsList, taskEventIds, taskEventNeedsWholeList, taskEventTouches, taskOnlyMoved } from './task-event-refetch';

const scope = (overrides: Partial<Parameters<typeof taskEventConcernsList>[1]> = {}) => ({
  projectId: 'project-a',
  dependsOnTaskFields: false,
  shownIds: new Set(['shown']),
  countsSubtasks: false,
  ...overrides,
});

test('task event ids are read from id, task_id and task_ids only', () => {
  assert.deepEqual(taskEventIds({ id: 'a', task_ids: ['b', 3, 'c'] }), ['a', 'b', 'c']);
  assert.deepEqual(taskEventIds(null), []);
});

test('an event concerns the list when it names a shown task or the shown project', () => {
  assert.equal(taskEventConcernsList({ id: 'shown', project_id: 'project-b' }, scope()), true);
  assert.equal(taskEventConcernsList({ id: 'new', project_id: 'project-a' }, scope()), true);
  assert.equal(taskEventConcernsList({ id: 'new', project_id: 'project-b' }, scope()), false);
});

test('an event without a project id, or a list that depends on task fields, reloads', () => {
  assert.equal(taskEventConcernsList({ id: 'new' }, scope()), true);
  assert.equal(taskEventConcernsList({ task_ids: ['x'] }, scope()), true);
  assert.equal(taskEventConcernsList({ id: 'new', project_id: 'project-b' }, scope({ dependsOnTaskFields: true })), true);
  assert.equal(taskEventConcernsList({ id: 'new', project_id: 'project-b' }, scope({ projectId: null })), false);
});

test('a list that depends on whose a task is takes one it does not show only when that, or its parent, changed', () => {
  const mine = scope({ projectId: null, dependsOnTaskFields: true });
  const concerns = (id: string, changed_fields?: string[]) => taskEventConcernsList({ id, project_id: 'project-b', changed_fields }, mine);
  assert.deepEqual([concerns('new', ['status', 'title']), concerns('new', ['status', 'assignee_id']), concerns('new', ['parent_task_id']), concerns('new'), concerns('shown', ['status'])],
    [false, true, true, true, true]);
});

test('My Tasks follows the subtasks of a parent it shows, in any project: their status where it counts some, and always who may see them', () => {
  const concerns = (countsSubtasks: boolean, field: string) => taskEventConcernsList({ id: 'child', project_id: 'project-b', changed_fields: [field] }, scope({ projectId: null, dependsOnTaskFields: true, countsSubtasks }));
  assert.deepEqual([concerns(true, 'status'), concerns(false, 'status'), concerns(true, 'title')], [true, false, false]);
  assert.equal(concerns(false, 'metadata'), true);
});

test('the whole list is read for another parent, for a hidden subtask of a shown parent, and when many change hands', () => {
  const whole = (payload: object, countsSubtasks = true) => taskEventNeedsWholeList({ project_id: 'project-b', ...payload }, scope({ countsSubtasks }));
  const fields = (...changed_fields: string[]) => ({ changed_fields });
  assert.deepEqual([whole({}), whole({ id: 'shown', ...fields('parent_task_id') })], [true, true]);
  for (const field of ['metadata', 'assignee_id']) {
    assert.deepEqual([whole({ id: 'child', ...fields(field) }), whole({ id: 'shown', ...fields(field) }), whole({ id: 'child', ...fields(field) }, false)], [true, false, false], field);
    assert.equal(whole({ task_ids: ['shown'], ...fields(field) }, false), true, 'the rest of the change may be hidden from a guest');
  }
  assert.deepEqual([whole({ id: 'child', ...fields('status') }), whole({ task_ids: ['shown', 'child'], ...fields('status') }), whole({ id: 'child' })], [false, false, false]);
});

test('what an event may have changed: the fields it names, or any when it names none', () => {
  assert.deepEqual([['due_date'], ['labels'], [], undefined].map((changed_fields) => taskEventTouches({ changed_fields }, ['due_date', 'title'])), [true, false, true, true]);
  assert.deepEqual([['sort_order'], ['sort_order', 'status'], [], undefined].map((changed_fields) => taskOnlyMoved({ changed_fields })), [true, false, false, false]);
});

test('a burst of events triggers a single reload', async () => {
  let runs = 0;
  const refetch = createCoalescedRefetch(() => { runs += 1; }, 20);
  for (let i = 0; i < 200; i += 1) refetch.schedule();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(runs, 1);
  refetch.schedule();
  refetch.cancel();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(runs, 1, 'a cancelled reload does not run');
});

test('events that keep arriving past the first deadline still cause one reload', async () => {
  let runs = 0;
  const refetch = createCoalescedRefetch(() => { runs += 1; }, 40, 5000);
  for (let i = 0; i < 6; i += 1) {
    refetch.schedule();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(runs, 0, 'nothing runs while events keep arriving');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(runs, 1);
});

test('a burst that never pauses still reloads once the maximum wait has passed', async () => {
  let runs = 0;
  const refetch = createCoalescedRefetch(() => { runs += 1; }, 40, 60);
  const until = Date.now() + 220;
  while (Date.now() < until) {
    refetch.schedule();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(runs >= 1, 'the reload is not postponed for ever');
  refetch.cancel();
});

test('no list reads again for a new comment', () => {
  const comment = { id: 'shown', project_id: 'project-a', changed_fields: ['comments'] };
  assert.equal(taskEventConcernsList(comment, scope()), false);
  assert.equal(taskOnlyMoved(comment), true);
  assert.equal(taskEventConcernsList({ ...comment, changed_fields: ['comments', 'status'] }, scope()), true);
});
