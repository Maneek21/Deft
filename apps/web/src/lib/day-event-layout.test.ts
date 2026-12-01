import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutDayEvents } from './day-event-layout';

// The Day view's event boxes (U15 fix round 1, O1): never shorter than the
// floor (44 px on phones and coarse pointers), and boxes that would overlap
// share the width in columns, so each stays reachable on its own.

const ROW = 60; // px per hour, as in day-view.tsx

test('a lone 30-minute event is 44 px tall under the touch floor, and keeps its 30 px under the 28 px desktop floor', () => {
  assert.deepEqual(layoutDayEvents([{ startMin: 600, durationMin: 30 }], ROW, 44), [{ top: 600, height: 44, column: 0, columns: 1 }]);
  assert.deepEqual(layoutDayEvents([{ startMin: 600, durationMin: 30 }], ROW, 28), [{ top: 600, height: 30, column: 0, columns: 1 }]);
  assert.deepEqual(layoutDayEvents([{ startMin: 600, durationMin: 90 }], ROW, 44), [{ top: 600, height: 90, column: 0, columns: 1 }], 'a long event keeps its duration');
});

test('back-to-back 30-minute events: on touch the grown boxes would overlap, so they sit side by side, each 44 px tall', () => {
  const events = [{ startMin: 600, durationMin: 30 }, { startMin: 630, durationMin: 30 }];
  assert.deepEqual(layoutDayEvents(events, ROW, 44), [
    { top: 600, height: 44, column: 0, columns: 2 },
    { top: 630, height: 44, column: 1, columns: 2 },
  ]);
  // On desktop they don't overlap: full width, one under the other, as before.
  assert.deepEqual(layoutDayEvents(events, ROW, 28), [
    { top: 600, height: 30, column: 0, columns: 1 },
    { top: 630, height: 30, column: 0, columns: 1 },
  ]);
});

test('three back-to-back 15-minute events: the third reuses the first column once it is free', () => {
  const events = [{ startMin: 600, durationMin: 15 }, { startMin: 615, durationMin: 15 }, { startMin: 630, durationMin: 15 }, { startMin: 645, durationMin: 15 }];
  const placed = layoutDayEvents(events, ROW, 44);
  assert.deepEqual(placed.map((p) => [p.top, p.height, p.column, p.columns]), [
    [600, 44, 0, 3], [615, 44, 1, 3], [630, 44, 2, 3], [645, 44, 0, 3],
  ]);
  // No two boxes in the same column overlap.
  for (const a of placed) for (const b of placed) {
    if (a === b || a.column !== b.column) continue;
    assert.ok(a.top + a.height <= b.top || b.top + b.height <= a.top, JSON.stringify([a, b]));
  }
});

test('events at the same time share the width, the longer on the left; a later separate event takes the full width again', () => {
  const events = [{ startMin: 540, durationMin: 30 }, { startMin: 540, durationMin: 60 }, { startMin: 720, durationMin: 30 }];
  assert.deepEqual(layoutDayEvents(events, ROW, 28), [
    { top: 540, height: 30, column: 1, columns: 2 },
    { top: 540, height: 60, column: 0, columns: 2 },
    { top: 720, height: 30, column: 0, columns: 1 },
  ]);
  assert.deepEqual(layoutDayEvents([], ROW, 44), []);
});
