import assert from 'node:assert/strict';
import test from 'node:test';
import { CANCELLED_COLLAPSED_KEY, FOLDED_COLUMNS_KEY, boardDrop, createFoldedColumns, readFoldedColumns, setFoldedColumn, writeFoldedColumns } from '@/lib/task-board-columns';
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

test('every board has the same folded columns, also when the browser refuses to remember them', () => {
  const refused = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  for (const place of [storage(), refused, null]) {
    const folded = createFoldedColumns(() => place);
    const boards: string[][] = [[], []];
    folded.subscribe(() => { boards[0] = [...folded.get()]; });
    const leave = folded.subscribe(() => { boards[1] = [...folded.get()]; });
    folded.set('backlog', true);
    folded.set('done', true);
    assert.deepEqual(boards, [['cancelled', 'backlog', 'done'], ['cancelled', 'backlog', 'done']], 'the second fold keeps the first');
    assert.equal(folded.get(), folded.get(), 'nothing new is made while nothing changes');
    leave();
    folded.set('backlog', false);
    assert.deepEqual(boards, [['cancelled', 'done'], ['cancelled', 'backlog', 'done']]);
  }
});

const columns = { todo: [{ id: 'a', sort_order: 1000 }, { id: 'b', sort_order: 3000 }, { id: 'c', sort_order: 5000 }], done: [], cancelled: [{ id: 'z', sort_order: 10 }] };

test('a card dropped on a folded column, or on an empty one, changes status', () => {
  assert.deepEqual(boardDrop({ draggedId: 'a', originalStatus: 'todo', overId: 'cancelled', columns }), { status: 'cancelled', sortOrder: null });
  assert.deepEqual(boardDrop({ draggedId: 'a', originalStatus: 'todo', overId: 'done', columns }), { status: 'done', sortOrder: null });
});

test('a card dropped on a card takes its place, and keeps its status in its own column', () => {
  const drop = (draggedId: string, overId: string) => boardDrop({ draggedId, originalStatus: 'todo', overId, columns });
  /** The column as it is shown after the drop. */
  const after = (draggedId: string, overId: string) => columns.todo
    .map((card) => ({ ...card, sort_order: card.id === draggedId ? drop(draggedId, overId).sortOrder ?? card.sort_order : card.sort_order }))
    .sort((a, b) => a.sort_order - b.sort_order).map((card) => card.id).join('');
  assert.deepEqual(drop('a', 'b'), { status: null, sortOrder: 4000 });
  assert.equal(after('a', 'b'), 'bac', 'down by one');
  assert.equal(after('a', 'c'), 'bca', 'to the end');
  assert.equal(after('c', 'b'), 'acb', 'up by one');
  assert.equal(after('c', 'a'), 'cab', 'to the top');
  assert.deepEqual(boardDrop({ draggedId: 'x', originalStatus: 'backlog', overId: 'c', columns }), { status: 'todo', sortOrder: 4000 }, 'from another column it goes before the card it is over');
  assert.deepEqual(drop('a', 'nowhere'), { status: null, sortOrder: null });
});

test('between two cards that follow each other there is room', () => {
  const close = { todo: [{ id: 'a', sort_order: 1 }, { id: 'b', sort_order: 2 }, { id: 'c', sort_order: 3 }] };
  assert.deepEqual(boardDrop({ draggedId: 'a', originalStatus: 'todo', overId: 'b', columns: close }), { status: null, sortOrder: 2.5 });
  assert.deepEqual(boardDrop({ draggedId: 'c', originalStatus: 'todo', overId: 'b', columns: close }), { status: null, sortOrder: 1.5 });
});

test('between two cards that share a place it names the card it goes after', () => {
  const same = { todo: ['a', 'b', 'c'].map((id) => ({ id, sort_order: 0 })), done: [] };
  assert.deepEqual(boardDrop({ draggedId: 'a', originalStatus: 'todo', overId: 'b', columns: same }), { status: null, sortOrder: null, afterId: 'b' });
  assert.deepEqual(boardDrop({ draggedId: 'x', originalStatus: 'done', overId: 'b', columns: same }), { status: 'todo', sortOrder: null, afterId: 'a' });
  assert.deepEqual(boardDrop({ draggedId: 'c', originalStatus: 'todo', overId: 'a', columns: same }), { status: null, sortOrder: -1000 }, 'the top is free');
  assert.deepEqual(boardDrop({ draggedId: 'a', originalStatus: 'todo', overId: 'c', columns: same }), { status: null, sortOrder: 1000 }, 'and so is the end');
});

test('a card let go over itself keeps its order', () => {
  assert.deepEqual(boardDrop({ draggedId: 'b', originalStatus: 'todo', overId: 'b', columns }), { status: null, sortOrder: null });
  // Shown in its new column while it is dragged, and let go there.
  assert.deepEqual(boardDrop({ draggedId: 'b', originalStatus: 'backlog', overId: 'b', columns }), { status: 'todo', sortOrder: null });
});

test('a prefix takes two to six letters, typed or pasted', () => {
  assert.equal(projectPrefixFrom('beacon'), 'BEACON');
  assert.equal(projectPrefixFrom('  Beacon launch '), 'BEACON', 'spaces around a pasted word cost no letters');
  assert.equal(projectPrefixFrom('q4'), 'Q4');
  assert.equal(projectPrefixFrom('r&d-x'), 'RDX', 'only letters and digits');
  assert.equal(projectPrefixFrom('été'), 'ETE');
  assert.equal(projectPrefixFrom('((--'), '');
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
  assert.equal(taskCountNote([task('2026-12-14')], 1, now, true), '1 task', 'a list filtered to dates already says which');
});
