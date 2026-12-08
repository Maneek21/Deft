import assert from 'node:assert/strict';
import test from 'node:test';
import { attentionChipKey, attentionChipKeys } from './attention-chip-key';
import type { DashboardAttention } from './facade';

// Lane SECFIX: the dashboard's attention chips were keyed on kind, link and
// title. Two approvals waiting on one agent for the same action read the same
// and link to the same place, so they shared a key.
const approval = (actionId: string): DashboardAttention => ({
  kind: 'agent_approval', severity: 'critical', title: 'Scout needs approval: note_to_wiki',
  href: '/inbox?tab=approvals', action_id: actionId, at: '2026-12-07T10:00:00.000Z',
});
const failure = (actionId: string): DashboardAttention => ({
  kind: 'agent_error', severity: 'critical', title: 'Scout action failed: note_to_wiki', action_id: actionId, at: '2026-12-07T10:00:00.000Z',
});
const keys = (items: DashboardAttention[]) => items.map((item, position) => attentionChipKey(item, position));

test('two approvals waiting on one agent for the same action have different keys', () => {
  const [first, second] = keys([approval('act-1'), approval('act-2')]);
  assert.notEqual(first, second);
});

test('two failed actions of one agent with no link have different keys', () => {
  const items = [failure('act-1'), failure('act-2')];
  assert.equal(items[0]!.href, undefined);
  const [first, second] = keys(items);
  assert.notEqual(first, second);
});

test('a chip is keyed on the row it stands for: the action, then the task, then the page', () => {
  const task: DashboardAttention = { kind: 'overdue_task', severity: 'warning', title: 'Renew the lease', href: '/tasks?task=STU-1', task_id: 'task-1', at: null };
  const page: DashboardAttention = { kind: 'recent_decision', severity: 'info', title: 'Lease decision', href: '/knowledge', wiki_page_id: 'page-1', at: null };
  const both: DashboardAttention = { ...approval('act-9'), task_id: 'task-9' };
  assert.equal(attentionChipKey(approval('act-1'), 0), 'agent_approval:action:act-1');
  assert.equal(attentionChipKey(task, 1), 'overdue_task:task:task-1');
  assert.equal(attentionChipKey(page, 2), 'recent_decision:page:page-1');
  assert.equal(attentionChipKey(both, 3), 'agent_approval:action:act-9');
  // Its key does not change when its place in the list does.
  assert.equal(attentionChipKey(task, 0), attentionChipKey(task, 2));
  assert.equal(attentionChipKey(approval('act-1'), 5), 'agent_approval:action:act-1');
});

test('an item that names no row falls back to its title with its place, never to its place alone', () => {
  const note = (title: string): DashboardAttention => ({ kind: 'notice', severity: 'info', title, at: null });
  const same = note('Same words');
  // The same words twice, even the same object twice, are two chips.
  const [first, second] = keys([same, same]);
  assert.notEqual(first, second);
  // The title is part of the key: another item at the same place is another chip.
  assert.notEqual(attentionChipKey(note('One'), 0), attentionChipKey(note('Two'), 0));
  assert.ok(attentionChipKey(note('One'), 0).includes('One'));
  // An empty id is no id.
  const blank: DashboardAttention = { ...note('Blank id'), action_id: '', task_id: '  ' };
  assert.ok(attentionChipKey(blank, 0).includes('Blank id'));
});

test('the same row twice in one list is two chips, and the first keeps its own key', () => {
  const task: DashboardAttention = { kind: 'overdue_task', severity: 'warning', title: 'Renew the lease', href: '/tasks?task=STU-1', task_id: 'task-1', at: null };
  const page: DashboardAttention = { kind: 'recent_decision', severity: 'info', title: 'Lease decision', href: '/knowledge', wiki_page_id: 'page-1', at: null };
  const item = approval('act-1');
  const listed = attentionChipKeys([item, { ...item }, item, task, task, page, { ...page }]);
  assert.equal(new Set(listed).size, 7);
  assert.equal(listed[0], 'agent_approval:action:act-1');
  assert.equal(listed[3], 'overdue_task:task:task-1');
  assert.equal(listed[5], 'recent_decision:page:page-1');
  // A row's key does not depend on its place: the same row first in another list has the same key.
  assert.deepEqual(attentionChipKeys([task, item]), ['overdue_task:task:task-1', 'agent_approval:action:act-1']);
  // A count never meets a row whose own id ends in one.
  const counted = attentionChipKeys([item, item, approval('act-1#2'), approval('act-1#2')]);
  assert.equal(new Set(counted).size, 4);
  // And never takes that row's own key: the row keeps it, wherever it stands.
  const suffixed = approval('act-1#2');
  for (const list of [[item, item, suffixed], [item, suffixed, item], [suffixed, item, item]]) {
    const listed = attentionChipKeys(list);
    assert.equal(new Set(listed).size, 3);
    assert.equal(listed[list.indexOf(suffixed)], 'agent_approval:action:act-1#2');
    assert.equal(listed[list.indexOf(item)], 'agent_approval:action:act-1');
  }
  const taskTwice: DashboardAttention = { ...task, task_id: 'task-1#2' };
  assert.equal(attentionChipKeys([task, task, taskTwice])[2], 'overdue_task:task:task-1#2');
});

test('every key in a mixed list is different', () => {
  const items: DashboardAttention[] = [
    approval('act-1'), approval('act-2'), failure('act-3'), failure('act-4'),
    { kind: 'notice', severity: 'info', title: 'Same words', at: null }, { kind: 'notice', severity: 'info', title: 'Same words', at: null },
    { kind: 'notice', severity: 'info', title: 'Same words', href: '/tasks', at: null },
  ];
  assert.equal(new Set(keys(items)).size, items.length);
});
