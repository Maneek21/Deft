import assert from 'node:assert/strict';
import test from 'node:test';
import { CANCELLED_COLLAPSED_KEY, FOLDED_COLUMNS_KEY, boardDrop, readFoldedColumns, setFoldedColumn, writeFoldedColumns } from '@/lib/task-board-columns';
import { projectPrefixFrom } from '@/lib/project-prefix';
import { taskCountNote } from '@/lib/task-count-note';

function storage(values: Record<string, string> = {}) {
  const map = new Map(Object.entries(values));
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), map };
}

test('only Cancelled starts folded, and a choice made before 170 is kept', () => {
  assert.deepEqual([...readFoldedColumns(storage())], ['cancelled']);
  assert.deepEqual([...readFoldedColumns(null)], ['cancelled']);
  assert.deepEqual([...readFoldedColumns(storage({ [CANCELLED_COLLAPSED_KEY]: 'false' }))], []);
  assert.deepEqual([...readFoldedColumns(storage({ [CANCELLED_COLLAPSED_KEY]: 'true' }))], ['cancelled']);
});

test('any column can be folded, and the choice is remembered', () => {
  const kept = storage({ [CANCELLED_COLLAPSED_KEY]: 'true' });
  let folded = setFoldedColumn(readFoldedColumns(kept), 'backlog', true);
  folded = setFoldedColumn(folded, 'cancelled', false);
  writeFoldedColumns(kept, folded);
  assert.deepEqual([...readFoldedColumns(kept)], ['backlog']);
  writeFoldedColumns(kept, setFoldedColumn(folded, 'backlog', false));
  assert.deepEqual([...readFoldedColumns(kept)], [], 'nothing folded is remembered too, not read as the default');
});

test('damaged or refused storage falls back to the default', () => {
  assert.deepEqual([...readFoldedColumns(storage({ [FOLDED_COLUMNS_KEY]: '{oops' }))], ['cancelled']);
  assert.deepEqual([...readFoldedColumns({ getItem: () => { throw new Error('blocked'); } })], ['cancelled']);
  assert.doesNotThrow(() => writeFoldedColumns({ setItem: () => { throw new Error('full'); } }, new Set(['done'])));
});

const columns = { todo: [{ id: 'a', sort_order: 1000 }, { id: 'b', sort_order: 3000 }, { id: 'c', sort_order: 5000 }], done: [], cancelled: [{ id: 'z', sort_order: 10 }] };

test('a card dropped on a folded column, or on an empty one, changes status', () => {
  assert.deepEqual(boardDrop({ originalStatus: 'todo', overId: 'cancelled', columns }), { status: 'cancelled', sortOrder: null });
  assert.deepEqual(boardDrop({ originalStatus: 'todo', overId: 'done', columns }), { status: 'done', sortOrder: null });
});

test('a card dropped on a card takes its place, and keeps its status in its own column', () => {
  assert.deepEqual(boardDrop({ originalStatus: 'todo', overId: 'b', columns }), { status: null, sortOrder: 3000 });
  assert.deepEqual(boardDrop({ originalStatus: 'backlog', overId: 'c', columns }), { status: 'todo', sortOrder: 4000 });
  assert.deepEqual(boardDrop({ originalStatus: 'todo', overId: 'nowhere', columns }), { status: null, sortOrder: null });
});

test('a prefix takes two to six letters, typed or pasted', () => {
  assert.equal(projectPrefixFrom('beacon'), 'BEACON');
  assert.equal(projectPrefixFrom('  Beacon launch '), 'BEACON', 'spaces around a pasted word cost no letters');
  assert.equal(projectPrefixFrom('q4'), 'Q4');
});

test('the line under the project name counts tasks and names the most pressing dates', () => {
  const now = new Date(2026, 11, 14, 12);
  const task = (due_date: string | null, status = 'todo') => ({ due_date, status });
  assert.equal(taskCountNote([], 0, now), '0 tasks');
  assert.equal(taskCountNote([task(null)], 1, now), '1 task');
  assert.equal(taskCountNote([task('2026-12-15'), task('2026-12-15', 'in_review'), task('2026-12-20')], 3, now), '3 tasks, 2 due tomorrow');
  assert.equal(taskCountNote([task('2026-12-15'), task('2026-12-14')], 2, now), '2 tasks, 1 due today');
  assert.equal(taskCountNote([task('2026-12-14'), task('2026-12-10')], 2, now), '2 tasks, 1 overdue');
  assert.equal(taskCountNote([task('2026-12-10', 'done'), task('2026-12-10', 'cancelled')], 2, now), '2 tasks', 'finished work is not late');
  assert.equal(taskCountNote([task('2026-12-10')], 340, now), '340 tasks', 'one page of many does not speak for the rest');
});
