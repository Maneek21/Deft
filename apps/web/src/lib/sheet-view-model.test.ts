import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cellKey, createEmptySnapshot, evaluateSheet } from '@deft/sheet-schema';
import {
  computeVisibleRowIndices,
  formatSelectionLabel,
  moveSelection,
} from './sheet-view-model';

describe('sheet-view-model', () => {
  it('filters and sorts rows view-locally while pinning header row and empty cells last', () => {
    const snap = createEmptySnapshot(5, 2);
    const c0 = snap.cols[0]!;
    const c1 = snap.cols[1]!;
    // Row 0: header
    snap.cells[cellKey(snap.rows[0]!, c0)] = 'Region';
    snap.cells[cellKey(snap.rows[0]!, c1)] = 'Revenue';
    // Row 1..4
    snap.cells[cellKey(snap.rows[1]!, c0)] = 'East';
    snap.cells[cellKey(snap.rows[1]!, c1)] = 300;
    snap.cells[cellKey(snap.rows[2]!, c0)] = 'West';
    snap.cells[cellKey(snap.rows[2]!, c1)] = 100;
    snap.cells[cellKey(snap.rows[3]!, c0)] = 'East';
    // Row 3 Revenue is empty -> must sort last!
    snap.cells[cellKey(snap.rows[4]!, c0)] = 'East';
    snap.cells[cellKey(snap.rows[4]!, c1)] = 200;

    const computed = evaluateSheet(snap);

    const filteredSorted = computeVisibleRowIndices(
      snap,
      computed,
      [{ colId: c0, op: 'equals', value: 'east' }],
      { colId: c1, direction: 'asc', preserveHeaderRow: true },
    );
    // Header row 0 stays first, then 200 (row 4), 300 (row 1), empty (row 3)
    assert.deepEqual(filteredSorted, [0, 4, 1, 3]);

    const desc = computeVisibleRowIndices(
      snap,
      computed,
      [],
      { colId: c1, direction: 'desc', preserveHeaderRow: true },
    );
    // Header row 0, then 300 (1), 200 (4), 100 (2), empty (3)
    assert.deepEqual(desc, [0, 1, 4, 2, 3]);
  });

  it('clamps selection moves and formats A1 range labels', () => {
    let sel = { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 };
    assert.equal(formatSelectionLabel(sel), 'A1');
    sel = moveSelection(sel, 'up', 10, 5);
    assert.deepEqual(sel, { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 });
    sel = moveSelection(sel, 'down', 10, 5, { extend: true });
    sel = moveSelection(sel, 'right', 10, 5, { extend: true });
    assert.equal(formatSelectionLabel(sel), 'A1:B2');
  });
});
