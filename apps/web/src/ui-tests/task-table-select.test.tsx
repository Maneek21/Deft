// The table's row select box has an edge that can be seen, ticked or not (170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskTable } from '@/components/task-table';
import { DEFAULT_TASK_VIEW_CONFIG } from '@/lib/task-view-config';

const task = (id: string) => ({
  id, number: 1, title: `Task ${id}`, description: null, status: 'todo', priority: 'p2' as const,
  assignee_id: null, assignee_name: null, assignee_avatar: null, created_by: 'u1', creator_name: null,
  due_date: null, start_date: null, sort_order: 0, source_message_id: null, is_deleted: false,
  project_id: 'p', project_prefix: 'BCN', project_name: 'Beacon', project_color: null, labels: [],
  parent_task_id: null, subtask_count: 0, subtask_done_count: 0,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
});

test('the select box edge is the input border when empty, and the ring round the accent fill when ticked', () => {
  const html = renderToStaticMarkup(createElement(TaskTable, {
    tasks: [task('one'), task('two')], projectPrefix: 'BCN', selectionMode: true, selectedTaskIds: new Set(['one']),
    onTaskClick: () => {}, onTaskPatch: async () => true, onToggleSelect: () => {}, members: [], availableLabels: [],
    selectedTaskId: null, viewConfig: DEFAULT_TASK_VIEW_CONFIG, onViewConfigChange: () => {},
  }));
  const box = (name: string) => {
    // The shared Checkbox: the named input, then the box a person sees.
    const found = new RegExp(`<input[^>]*type="checkbox"[^>]*aria-label="${name}"[^>]*><span[^>]*style="([^"]*)"`).exec(html);
    assert.ok(found, name);
    return found[1]!;
  };
  const ticked = box('Select Task one');
  assert.match(ticked, /(^|;)border-color:var\(--primary-container\)/);
  assert.match(ticked, /(^|;)background:var\(--accent-fill\)/);
  const empty = box('Select Task two');
  assert.match(empty, /(^|;)border-color:var\(--input-border\)/);
  assert.match(empty, /(^|;)background:transparent/);
});

test('groups by due date stand from the most pressing to none, or the other way round', () => {
  const day = (days: number) => { const date = new Date(); date.setDate(date.getDate() + days); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T00:00:00.000Z`; };
  const groups = (direction: 'asc' | 'desc') => [...renderToStaticMarkup(createElement(TaskTable, {
    tasks: ([['later', day(30)], ['none', null], ['week', day(3)], ['today', day(0)], ['late', day(-2)]] as const).map(([id, due_date]) => ({ ...task(id), due_date })),
    projectPrefix: 'BCN', onTaskClick: () => {}, onTaskPatch: async () => true, members: [], availableLabels: [], selectedTaskId: null,
    viewConfig: { ...DEFAULT_TASK_VIEW_CONFIG, view: 'table', groupBy: { field: 'due_date', direction } }, onViewConfigChange: () => {},
  })).matchAll(/<td colSpan="\d+"[^>]*>([^<]+)<\/td>/gi)].map((found) => found[1]);
  const names = ['Overdue', 'Today', 'Next 7 days', 'Later', 'No due date'];
  assert.deepEqual([groups('asc'), groups('desc')], [names, [...names].reverse()]);
});

test('grouped by due date, a finished or cancelled task is under Earlier, not Overdue', () => {
  const past = (id: string, status: string) => ({ ...task(id), status, due_date: '2020-01-02T00:00:00.000Z' });
  const html = renderToStaticMarkup(createElement(TaskTable, {
    tasks: [past('open', 'todo'), past('finished', 'done'), past('dropped', 'cancelled')], projectPrefix: 'BCN',
    onTaskClick: () => {}, onTaskPatch: async () => true, members: [], availableLabels: [], selectedTaskId: null,
    viewConfig: { ...DEFAULT_TASK_VIEW_CONFIG, groupBy: { field: 'due_date', direction: 'asc' } }, onViewConfigChange: () => {},
  } as never));
  const order = ['>Earlier', 'Task finished', '>Overdue', 'Task open'].map((words) => html.indexOf(words));
  assert.ok(order.every((at) => at > 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(html.indexOf('Task dropped') < html.indexOf('>Overdue'));
});
