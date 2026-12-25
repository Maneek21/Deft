import assert from 'node:assert/strict';
import test from 'node:test';
import { byPlace as byPlaceOnServer, createTaskListChanges, createTaskMarks, TASK_CHANGES_FIRST_MS, TASK_CHANGES_MAX, TASK_CHANGES_WINDOW_MS, TASK_TABLE_WINDOW_MS, withChangedTasks } from '../lib/task-list-changes';
import type { RefetchClock } from '../lib/task-view-refresh';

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

test('tasks nobody has dragged share a place: they stand in the order they were made in', () => {
  const pasted = [1, 2, 4].map((number) => ({ id: `t${number}`, sort_order: 0, number }));
  assert.deepEqual(withChangedTasks(pasted, ['t3'], [{ id: 't3', sort_order: 0, number: 3 }], byPlaceOnServer).map((task) => task.id), ['t1', 't2', 't3', 't4']);
  assert.deepEqual(withChangedTasks(pasted, ['t9'], [{ id: 't9', sort_order: -1, number: 9 }], byPlaceOnServer).map((task) => task.id), ['t9', 't1', 't2', 't4']);
});

test('the same row and a task the list never held change nothing; a server clock that was set back holds no row fast', () => {
  const shown = [row('a', 1, 9, 'Newest')];
  assert.deepEqual(withChangedTasks(shown, ['a'], [row('a', 1, 3, 'After the clock went back')], byPlace), [row('a', 1, 3, 'After the clock went back')]);
  assert.equal(withChangedTasks(shown, ['a'], [row('a', 1, 9, 'Newest')], byPlace), shown);
  assert.equal(withChangedTasks(shown, ['x'], [], byPlace), shown);
});

test('an answer brings back no task deleted since it was asked for, and puts nothing over a change of this person', () => {
  const marks = createTaskMarks();
  const server = [row('a', 1, 0, 'Old'), row('b', 2, 0, 'Old'), row('c', 3, 0, 'Old')];
  const shown = [row('a', 1, 0, 'Mine'), row('c', 3)];
  const early = marks.begin();
  marks.deleted(['b']);
  const [first, second] = [marks.changing('a'), marks.changing('a')];
  const during = marks.begin();
  const titles = (began: number) => marks.rows(began, shown, server).map((task) => task.title);
  assert.deepEqual([titles(early), titles(during)], [['Mine', 'Old'], ['Mine', 'Old', 'Old']]);
  assert.deepEqual(marks.again(early, server), ['a']);
  first();
  assert.equal(marks.isChanging('a'), true, 'the second change is still on its way');
  second();
  assert.deepEqual([marks.isChanging('a'), marks.again(during, server)], [false, ['a']], 'answered, but asked for before that');
  assert.deepEqual(titles(marks.begin()), ['Old', 'Old', 'Old'], 'a read that began afterwards is the server\'s word');
  marks.changed('c');
  assert.deepEqual(marks.again(during, server), ['a', 'c']);
});

function setup(answer: () => Promise<boolean> | boolean = () => true, windowMs?: number) {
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
  /** When each read began. */
  const times: number[] = [];
  const changes = createTaskListChanges({
    readChanged: async (ids) => { reads.push(ids.join(',')); times.push(now); return answer(); },
    readAll: async () => { reads.push('all'); times.push(now); },
  }, windowMs, clock);
  const pass = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    await settle();
  };
  /** The time the clock shows goes back; what waits still waits as long. */
  const setBack = (ms: number) => {
    now -= ms;
    for (const timer of timers.values()) timer.at -= ms;
  };
  return { changes, reads, times, pass, setBack };
}

test('a single change is read after a tenth of a second, and again after a quiet time', async () => {
  const { changes, reads, pass } = setup();
  changes.changed(['a']);
  await pass(TASK_CHANGES_FIRST_MS - 1);
  changes.changed(['b', 'a']);
  assert.deepEqual(reads, []);
  await pass(1);
  assert.deepEqual(reads, ['a,b'], 'what came with the first change does not put it off');
  await pass(TASK_CHANGES_WINDOW_MS);
  changes.changed(['c']);
  await pass(TASK_CHANGES_FIRST_MS);
  assert.deepEqual(reads, ['a,b', 'c']);
});

test('while changes keep coming, reads begin one window apart and each has everything that came meanwhile', async () => {
  const { changes, reads, pass, times } = setup();
  for (let n = 0; n < 40; n += 1) { changes.changed([`t${n}`]); await pass(100); }
  assert.deepEqual(times, [100, 1100, 2100, 3100]);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads.join(',').split(','), Array.from({ length: 40 }, (_, n) => `t${n}`), 'every change once');
  assert.equal(times.length, 5);
});

test('the table reads its page at once and then at most every two seconds', async () => {
  const { changes, times, pass } = setup(() => true, TASK_TABLE_WINDOW_MS);
  for (let n = 0; n < 40; n += 1) { changes.everything(); await pass(100); }
  assert.deepEqual(times, [100, 2100]);
});

test('a change during a read is read after it, never beside it, and not sooner than a window after its start', async () => {
  const answers: ((read: boolean) => void)[] = [];
  const { changes, reads, times, pass } = setup(() => new Promise<boolean>((resolve) => { answers.push(resolve); }));
  changes.changed(['a']);
  await pass(TASK_CHANGES_FIRST_MS);
  changes.changed(['b']);
  await pass(300);
  answers[0](true);
  await pass(0);
  await pass(TASK_CHANGES_WINDOW_MS - 301);
  assert.deepEqual(reads, ['a']);
  await pass(1);
  assert.deepEqual(reads, ['a', 'b']);
  // This read takes longer than a window.
  changes.changed(['c']);
  await pass(TASK_CHANGES_WINDOW_MS * 3);
  changes.changed(['d']);
  assert.deepEqual(reads, ['a', 'b'], 'one read at a time');
  answers[1](true);
  await pass(0);
  await pass(TASK_CHANGES_FIRST_MS);
  answers[2](true);
  await pass(TASK_CHANGES_WINDOW_MS * 3);
  assert.deepEqual([reads, times], [['a', 'b', 'c,d'], [100, 1100, 4200]], 'and nothing is left over');
});

test('a clock that was set back holds a change no longer than a window', async () => {
  const { changes, reads, pass, setBack } = setup();
  changes.changed(['a']);
  await pass(TASK_CHANGES_FIRST_MS);
  setBack(3_600_000);
  changes.changed(['b']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['a', 'b']);
});

test('the whole list is read when asked, for more tasks than one answer holds, and after a read that failed', async () => {
  const { changes, reads, pass } = setup();
  changes.changed(['a']);
  changes.everything();
  await pass(TASK_CHANGES_FIRST_MS);
  changes.changed(Array.from({ length: TASK_CHANGES_MAX + 1 }, (_, index) => `t${index}`));
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['all', 'all']);
  const failing = setup(() => false);
  failing.changes.changed(['a']);
  await failing.pass(TASK_CHANGES_FIRST_MS);
  assert.deepEqual(failing.reads, ['a', 'all']);
  const left = setup(() => { left.changes.cancel(); return false; });
  left.changes.changed(['a']);
  await left.pass(TASK_CHANGES_FIRST_MS);
  assert.deepEqual(left.reads, ['a'], 'nothing more once the list is closed');
});

test('a read that broke off does not stop the ones after it', async () => {
  const { changes, reads, pass } = setup(() => { throw new Error('offline'); });
  changes.changed(['a']);
  await pass(TASK_CHANGES_FIRST_MS);
  changes.changed(['b']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['a', 'b']);
});

test('a deleted task is not read; after cancel nothing is read', async () => {
  let answer!: (read: boolean) => void;
  const { changes, reads, pass } = setup(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  changes.changed(['a']);
  changes.deleted(['a']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, []);
  changes.changed(['b']);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['b']);
  // Closed during a read, with a change waiting for it.
  changes.changed(['c']);
  changes.cancel();
  answer(true);
  await pass(0);
  await pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(reads, ['b']);
  const waiting = setup();
  waiting.changes.changed(['d']);
  waiting.changes.cancel();
  await waiting.pass(TASK_CHANGES_WINDOW_MS);
  assert.deepEqual(waiting.reads, []);
});

test('a wake with nothing left to read does not count: the next change is read soon', async () => {
  for (const nothing of ['deleted', 'none named'] as const) {
    const { changes, reads, times, pass } = setup();
    changes.changed(nothing === 'deleted' ? ['a'] : []);
    changes.deleted(['a']);
    await pass(TASK_CHANGES_FIRST_MS);
    changes.changed(['b']);
    await pass(TASK_CHANGES_FIRST_MS);
    assert.deepEqual([reads, times], [['b'], [200]], nothing);
    // The read before it still counts.
    changes.changed(['c']);
    await pass(TASK_CHANGES_FIRST_MS);
    changes.deleted(['c']);
    changes.changed(['d']);
    await pass(TASK_CHANGES_WINDOW_MS - TASK_CHANGES_FIRST_MS - 1);
    assert.deepEqual(reads, ['b'], nothing);
    await pass(1);
    assert.deepEqual(reads, ['b', 'd'], nothing);
  }
});
