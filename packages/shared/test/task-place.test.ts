import assert from 'node:assert/strict';
import { test } from 'node:test';
import { middlePlace, nextPlace, placeTask } from '../src/task-place.js';

const column = (...places: number[]) => places.map((sort_order, at) => ({ id: `t${at}`, sort_order }));
/** The column after the task was put in, in its new order. */
const after = (places: number[], at: number) => {
  const { place, moved } = placeTask(column(...places), at);
  const now = new Map(moved.map((task) => [task.id, task.sort_order]));
  return [...column(...places).map((task) => ({ ...task, sort_order: now.get(task.id) ?? task.sort_order })), { id: 'new', sort_order: place }]
    .sort((a, b) => a.sort_order - b.sort_order).map((task) => task.id).join(' ');
};

test('between two places there is a middle, and nothing else moves', () => {
  assert.deepEqual(placeTask(column(1000, 3000), 1), { place: 2000, moved: [] });
  assert.equal(middlePlace(1, 2), 1.5);
  assert.equal(middlePlace(0, 0), null);
  assert.equal(middlePlace(1, 1 + 1e-9), null, 'nearer than the database can tell');
});

test('tasks that share a place make room, and a place that leaves room stays', () => {
  assert.deepEqual(placeTask(column(0, 0, 0, 1000), 1), { place: 1, moved: [{ id: 't1', sort_order: 2 }, { id: 't2', sort_order: 3 }] });
  assert.equal(after([0, 0, 0, 1000], 1), 't0 new t1 t2 t3');
  assert.equal(after([-1000, 0, 0, 0], 2), 't0 t1 new t2 t3');
  assert.deepEqual(placeTask(column(0, 0), 2), { place: 1, moved: [] }, 'at the end');
});

test('the order holds also where places are very large', () => {
  for (const place of [2 ** 24, 2 ** 25, 3e9, -(2 ** 26)]) {
    assert.equal(after([place, place, place, place], 2), 't0 t1 new t2 t3', String(place));
    for (const { sort_order } of placeTask(column(place, place, place), 1).moved) assert.equal(Math.fround(sort_order), sort_order);
  }
});

test('a place that comes back from the database rounded still gets a larger next one', () => {
  // 2 ** 32 + 512 is kept as 4294967808 and written "4.294968e+09".
  for (const place of [4.294968e9, 3.0000005e9]) assert.ok(Math.fround(nextPlace(place)) > Math.fround(place), String(place));
});
