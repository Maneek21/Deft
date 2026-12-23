import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskListChanges, TASK_CHANGES_MAX, TASK_CHANGES_WINDOW_MS, withChangedTasks } from './task-list-changes';
import type { RefetchClock } from './task-view-refresh';

type Row = { id: string; updated_at: string; sort_order: number; title?: string };
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const row = (id: string, sort_order: number, second = 0, title = id): Row => ({ id, sort_order, updated_at: at(second), title });
const byPlace = (a: Row, b: Row) => a.sort_order - b.sort_order;
const LIST = [row('a', 1), row('b', 2), row('c', 3)];

test('a changed row replaces its own, a new one takes its place, and one that is not answered leaves', () => {
  assert.deepEqual(withChangedTasks(LIST, ['b'], [row('b', 2, 5, 'New')], byPlace), [LIST[0], row('b', 2, 5, 'New'), LIST[2]]);
  assert.deepEqual(withChangedTasks(LIST, ['b'], [row('b', 9, 5)], byPlace).map((task) => task.id), ['a', 'c', 'b']);
  assert.deepEqual(withChangedTasks(LIST, ['d'], [row('d', 1.5)], byPlace).map((task) => task.id), ['a', 'd', 'b', 'c']);
  assert.deepEqual(withChangedTasks(LIST, ['b', 'x'], [], byPlace), [LIST[0], LIST[2]]);
  // A subtask was asked for, and its parent is what the list shows of it.
  assert.deepEqual(withChangedTasks(LIST, ['child'], [row('a', 1, 5)], byPlace)[0], row('a', 1, 5));
});

test('an older row, the same row and a task the list never held change nothing', () => {
  const shown = [row('a', 1, 9, 'Newest')];
  assert.equal(withChangedTasks(shown, ['a'], [row('a', 1, 3, 'Older')], byPlace), shown);
  assert.equal(withChangedTasks(shown, ['a'], [row('a', 1, 9, 'Newest')], byPlace), shown);
  assert.equal(withChangedTasks(shown, ['x'], [], byPlace), shown);
});

function setup(answer: () => Promise<boolean> | boolean = () => true) {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: RefetchClock = {
    now: () => now,
    set: (run, ms) => { timers.set(next, { at: now + ms, run }); return next++; },
    clear: (id) => { timers.delete(id as number); },
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const reads: string[] = [];
  let gone: ReadonlySet<string> = new Set();
  const changes = createTaskListChanges({
    readChanged: async (ids, deleted) => { reads.push(ids.join(',')); gone = deleted; return answer(); },
    readAll: async () => { reads.push('all'); },
  }, clock);
  const pass = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    await settle();
  };
  return { changes, reads, pass, gone: () => [...gone] };
}

test('changes within a second are one read of those tasks, and the first one never waits longer than that', async () => {
  const { changes, reads, pass } = setup();
  changes.changed(['a']);
  await pass(TASK_CHANGES_WINDOW_MS - 1);
  changes.changed(['b', 'a']);
  assert.deepEqual(reads, []);
  await pass(1);
  assert.deepEqual(reads, ['a,b']);
  changes.changed(['c']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['a,b', 'c']);
});

test('the whole list is read when asked, for more tasks than one answer holds, and after a read that failed', async () => {
  const { changes, reads, pass } = setup();
  changes.changed(['a']);
  changes.everything();
  await pass(TASK_CHANGES_WINDOW_MS);
  changes.changed(Array.from({ length: TASK_CHANGES_MAX + 1 }, (_, index) => `t${index}`));
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['all', 'all']);
  const failing = setup(() => false);
  failing.changes.changed(['a']);
  await failing.pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(failing.reads, ['a', 'all']);
  const left = setup(() => { left.changes.cancel(); return false; });
  left.changes.changed(['a']);
  await left.pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(left.reads, ['a'], 'nothing more once the list is closed');
});

test('a deleted task is not read, and is named to a read that is under way; after cancel nothing is read', async () => {
  let answer!: (read: boolean) => void;
  const { changes, reads, pass, gone } = setup(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  changes.changed(['a']);
  changes.deleted(['a']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, []);
  changes.changed(['b']);
  await pass(TASK_CHANGES_WINDOW_MS);
  changes.deleted(['b']);
  assert.deepEqual(gone(), ['b']);
  // A change during a read waits for it, then for its own window.
  changes.changed(['c']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['b']);
  answer(true);
  await pass(0);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['b', 'c']);
  changes.changed(['d']);
  changes.cancel();
  answer(true);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['b', 'c']);
});
