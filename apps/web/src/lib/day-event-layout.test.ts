import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_DAY_LIMIT, layoutDayEvents, layoutDayEventsCapped, maxDayColumns, moreAllDayLabel, moreEventsLabel } from './day-event-layout';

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

// Fix round 2: the column count is capped by what fits at 44 px wide (each
// box is 100%/columns − 8 px), and the events past the cap in a group
// collapse into one "+N more" box in the last column.

test('round 2: the columns that fit the width, each box at least 44 px wide after its 8 px gap', () => {
  assert.equal(maxDayColumns(293), 5, 'the Day view column at 390 px');
  assert.equal(maxDayColumns(326), 6);
  assert.equal(maxDayColumns(1100), 21);
  assert.equal(maxDayColumns(52), 1);
  // Round 3: the threshold. The width is the column's inner width (what the percentages resolve against).
  assert.equal(maxDayColumns(312), 6, '312 / 6 − 8 = 44 exactly');
  assert.equal(maxDayColumns(311), 5, '311 / 6 − 8 ≈ 43.83 would be under 44');
  assert.ok(311 / maxDayColumns(311) - 8 >= 44);
  assert.equal(maxDayColumns(30), 1, 'never fewer than one');
  assert.equal(maxDayColumns(0), Infinity, 'not measured yet: no cap');
  assert.equal(maxDayColumns(Number.NaN), Infinity);
  for (let width = 52; width <= 1400; width += 1) {
    const columns = maxDayColumns(width);
    assert.ok(width / columns - 8 >= 44, `${width} px: ${columns} columns`);
  }
});

test('round 2: seven simultaneous events with room for five columns show four boxes and "+3 more" in the last column', () => {
  const seven = Array.from({ length: 7 }, () => ({ startMin: 600, durationMin: 30 }));
  const { boxes, more } = layoutDayEventsCapped(seven, ROW, 44, 5);
  assert.deepEqual(boxes, [
    { top: 600, height: 44, column: 0, columns: 5 },
    { top: 600, height: 44, column: 1, columns: 5 },
    { top: 600, height: 44, column: 2, columns: 5 },
    { top: 600, height: 44, column: 3, columns: 5 },
    null, null, null,
  ]);
  assert.deepEqual(more, [{ top: 600, height: 44, column: 4, columns: 5, indices: [4, 5, 6] }]);
});

test('round 2: the "+N more" box spans the hidden events, and only the dense group is capped', () => {
  const events = [
    { startMin: 600, durationMin: 60 }, { startMin: 600, durationMin: 30 }, { startMin: 615, durationMin: 30 }, { startMin: 630, durationMin: 60 },
    { startMin: 900, durationMin: 30 }, { startMin: 900, durationMin: 30 },
  ];
  const { boxes, more } = layoutDayEventsCapped(events, ROW, 44, 2);
  // The 10:00 group needs 3 columns: one box shows (column 0), the rest collapse into column 1.
  assert.deepEqual(boxes.slice(0, 4), [{ top: 600, height: 60, column: 0, columns: 2 }, null, null, null]);
  assert.deepEqual(more, [{ top: 600, height: 90, column: 1, columns: 2, indices: [1, 2, 3] }]);
  // The 15:00 pair fits in two columns: both show.
  assert.deepEqual(boxes.slice(4), [{ top: 900, height: 44, column: 0, columns: 2 }, { top: 900, height: 44, column: 1, columns: 2 }]);
});

test('round 2: under the cap nothing changes; a cap of one leaves only the "+N more" box', () => {
  const events = [{ startMin: 600, durationMin: 30 }, { startMin: 630, durationMin: 30 }];
  assert.deepEqual(layoutDayEventsCapped(events, ROW, 44, 5), { boxes: layoutDayEvents(events, ROW, 44), more: [] });
  assert.deepEqual(layoutDayEventsCapped(events, ROW, 44, Infinity), { boxes: layoutDayEvents(events, ROW, 44), more: [] });
  assert.deepEqual(layoutDayEventsCapped(events, ROW, 44, 1), {
    boxes: [null, null], more: [{ top: 600, height: 74, column: 0, columns: 1, indices: [0, 1] }],
  });
  assert.deepEqual(layoutDayEventsCapped([{ startMin: 600, durationMin: 30 }], ROW, 44, 1).more, [], 'a lone event always shows');
});

test('round 2: the "+N more" box is named for assistive technology', () => {
  assert.equal(moreEventsLabel(3, '10:00'), '3 more events at 10:00');
  assert.equal(moreEventsLabel(1, '9:30 AM'), '1 more event at 9:30 AM');
});

test('DOCS-UI verify V19: the all-day "+N more" button is named, after three items', () => {
  assert.equal(ALL_DAY_LIMIT, 3);
  assert.equal(moreAllDayLabel(17), '17 more all-day items');
  assert.equal(moreAllDayLabel(1), '1 more all-day item');
});
