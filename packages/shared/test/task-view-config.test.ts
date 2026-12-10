import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_TASK_VIEW_CONFIG, TaskViewConfigV1Schema } from '../src/task-view-config.js';

const valid = {
  v: 1,
  project_id: null,
  filters: { assignee: 'me', status: ['todo', 'in_progress'] },
  sort: { by: 'priority', dir: 'asc' },
  columns: ['status', 'assignee'],
  limit: 20,
} as const;

test('the config schema refuses limit 0 and 51 and unknown columns', () => {
  assert.equal(TaskViewConfigV1Schema.safeParse(valid).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, limit: 1 }).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, limit: 50 }).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, limit: 0 }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, limit: 51 }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, limit: 2.5 }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, columns: ['status', 'title'] }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, columns: ['labels'] }).success, false);
});

test('the config schema refuses other versions, unknown values and extra keys', () => {
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, v: 2 }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, sort: { by: 'title', dir: 'asc' } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, sort: { by: 'priority', dir: 'up' } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { status: ['open'] } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { priority: ['p4'] } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { assignee: '' } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { label_ids: [''] } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, project_id: '' }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, title: 'Open bugs' }).success, false, 'the config names no task or project');
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { ...valid.filters, project_name: 'x' } }).success, false);
  assert.equal(TaskViewConfigV1Schema.safeParse(null).success, false);
});

test('the config schema accepts a person id, no assignee filter and an empty filter set', () => {
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { assignee: 'user-1' } }).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: { assignee: null } }).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, filters: {}, columns: [] }).success, true);
  assert.equal(TaskViewConfigV1Schema.safeParse({ ...valid, project_id: 'project-1', filters: { label_ids: ['label-1'], priority: ['p0'] } }).success, true);
});

test('the default config is the viewer\'s open tasks by priority, and is valid', () => {
  const parsed = TaskViewConfigV1Schema.parse(DEFAULT_TASK_VIEW_CONFIG);
  assert.equal(parsed.project_id, null);
  assert.equal(parsed.filters.assignee, 'me');
  assert.deepEqual(parsed.filters.status, ['backlog', 'todo', 'in_progress', 'in_review']);
  assert.deepEqual(parsed.sort, { by: 'priority', dir: 'asc' });
  assert.equal(parsed.limit, 20);
});
