import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { setActiveSessionCacheScope } from '../lib/session-cache';
import { clearSessionLocalData } from '../lib/session-local-data';
import { announceProjectChange } from '../lib/project-changes';
import { boardsGeneration, forgetBoard, forgetBoards, keepBoard, keepProjects, KEPT_BOARDS_MAX, keptBoard, keptProjects, MY_TASKS_BOARD, onBoardsForgotten } from '../lib/task-board-memory';

const [HERE, THERE] = ['org-1:priya', 'org-2:priya'];
beforeEach(() => { clearSessionLocalData(); setActiveSessionCacheScope(HERE); });

test('a board is kept for its person and workspace only', () => {
  keepProjects(HERE, [{ id: 'p1' }]);
  keepBoard(HERE, 'p1', [{ id: 'a' }]);
  assert.deepEqual([keptProjects(HERE), keptBoard(HERE, 'p1'), keptBoard(HERE, 'p2')], [[{ id: 'p1' }], [{ id: 'a' }], null]);
  assert.deepEqual([keptProjects(THERE), keptBoard(THERE, 'p1'), keptBoard(null, 'p1')], [[], null, null]);
  setActiveSessionCacheScope(THERE);
  assert.equal(keptBoard(HERE, 'p1'), null);
  setActiveSessionCacheScope(HERE);
  assert.equal(keptBoard(HERE, 'p1'), null, 'the switch emptied it');
});

test('the end of a session empties it, and nothing of that session is kept afterwards', () => {
  keepBoard(HERE, 'p1', [{ id: 'a' }]);
  clearSessionLocalData();
  assert.equal(keptBoard(HERE, 'p1'), null);
  setActiveSessionCacheScope(null);
  keepBoard(HERE, 'p1', [{ id: 'a' }]);
  setActiveSessionCacheScope(HERE);
  assert.equal(keptBoard(HERE, 'p1'), null);
});

test('the last five boards are kept', () => {
  for (let n = 1; n <= KEPT_BOARDS_MAX; n += 1) keepBoard(HERE, `p${n}`, []);
  keepBoard(HERE, 'p1', []);
  keepBoard(HERE, 'p6', []);
  assert.deepEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].filter((id) => keptBoard(HERE, id)), ['p1', 'p3', 'p4', 'p5', 'p6']);
});

test('the board of a project this person no longer has is dropped', () => {
  for (const board of ['p1', 'p2', MY_TASKS_BOARD]) keepBoard(HERE, board, []);
  keepProjects(HERE, [{ id: 'p2' }]);
  assert.deepEqual(['p1', 'p2', MY_TASKS_BOARD].filter((board) => keptBoard(HERE, board)), ['p2', MY_TASKS_BOARD]);
  forgetBoard(HERE, 'p2');
  assert.equal(keptBoard(HERE, 'p2'), null);
});

test('when what a person may see has changed everything goes, whoever listens is told, and what was read before is not kept', () => {
  let told = 0;
  const stop = onBoardsForgotten(() => { told += 1; });
  keepProjects(HERE, [{ id: 'p1' }]);
  keepBoard(HERE, 'p1', []);
  const before = boardsGeneration();
  forgetBoards();
  keepBoard(HERE, 'p1', [], before);
  keepProjects(HERE, [{ id: 'p1' }], before);
  assert.deepEqual([keptProjects(HERE), keptBoard(HERE, 'p1'), told], [[], null, 1]);
  keepBoard(HERE, 'p1', [], boardsGeneration());
  assert.deepEqual(keptBoard(HERE, 'p1'), []);
  stop();
  forgetBoards();
  assert.equal(told, 1);
});

test('a project that is archived or deleted leaves every board across projects, also those of other people', () => {
  for (const action of ['archived', 'deleted'] as const) {
    for (const board of ['p1', 'p2', MY_TASKS_BOARD, 'person:rahul']) keepBoard(HERE, board, [{ id: 'a', project_id: 'p1' }]);
    announceProjectChange({ id: 'p1', action: 'updated' });
    assert.ok(keptBoard(HERE, 'person:rahul'));
    announceProjectChange({ id: 'p1', action });
    assert.deepEqual(['p1', 'p2', MY_TASKS_BOARD, 'person:rahul'].filter((board) => keptBoard(HERE, board)), ['p2'], action);
  }
});
