import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cellKey, createEmptySnapshot, evaluateSheet } from '@deft/sheet-schema';
import {
  buildSheetCommentDraftFromSelection,
  clampSelectionToView,
  computeVisibleRowIndices,
  formatSelectionLabel,
  insertOrReplaceFormulaRef,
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

  it('clamps out-of-range selections after row/col deletion or empty filter views', () => {
    assert.equal(clampSelectionToView({ anchorRow: 3, anchorCol: 1, focusRow: 3, focusCol: 1 }, 0, 5), null);
    assert.deepEqual(
      clampSelectionToView({ anchorRow: 9, anchorCol: 7, focusRow: 12, focusCol: 8 }, 3, 4),
      { anchorRow: 2, anchorCol: 3, focusRow: 2, focusCol: 3 },
    );
  });

  it('inserts formula references at caret and replaces dragged ranges in place', () => {
    // Caret inside `=SUM()` at index 5 -> `=SUM(A1)`
    const first = insertOrReplaceFormulaRef('=SUM()', 5, 5, 'A1');
    assert.equal(first.nextDraft, '=SUM(A1)');
    assert.equal(first.insertStart, 5);
    assert.equal(first.insertEnd, 7);

    // Dragging to C3 replaces `A1` -> `A1:C3` cleanly inside parentheses
    const dragged = insertOrReplaceFormulaRef(first.nextDraft, 0, 0, 'A1:C3', {
      start: first.insertStart,
      end: first.insertEnd,
    });
    assert.equal(dragged.nextDraft, '=SUM(A1:C3)');
    assert.equal(dragged.insertStart, 5);
    assert.equal(dragged.insertEnd, 10);
  });

  it('allows single-row or contiguous sorted/filtered comment drafts and refuses non-contiguous multi-row selections', () => {
    const snap = createEmptySnapshot(5, 2);
    // Filtered/sorted view showing underlying rows [0, 3, 1]
    const visible = [0, 3, 1];

    // Single row (visible row 1 -> underlying row 3): always valid
    const single = buildSheetCommentDraftFromSelection(snap, visible, {
      anchorRow: 1, anchorCol: 0, focusRow: 1, focusCol: 1,
    });
    assert.equal(single.ok, true);
    if (single.ok) {
      assert.equal(single.draft.anchor.startRowId, snap.rows[3]);
      assert.equal(single.draft.anchor.endRowId, snap.rows[3]);
      assert.equal(single.draft.label, 'A4:B4');
    }

    // Multi-row non-contiguous (visible rows 0..1 -> underlying rows [0, 3], skipping 1 & 2): refused
    const nonContiguous = buildSheetCommentDraftFromSelection(snap, visible, {
      anchorRow: 0, anchorCol: 0, focusRow: 1, focusCol: 0,
    });
    assert.equal(nonContiguous.ok, false);

    // Multi-row contiguous even if reversed (visible rows [2, 1] -> underlying [2, 1]): accepted with min..max corners
    const contiguousReversed = buildSheetCommentDraftFromSelection(snap, [2, 1], {
      anchorRow: 0, anchorCol: 0, focusRow: 1, focusCol: 0,
    });
    assert.equal(contiguousReversed.ok, true);
    if (contiguousReversed.ok) {
      assert.equal(contiguousReversed.draft.anchor.startRowId, snap.rows[1]);
      assert.equal(contiguousReversed.draft.anchor.endRowId, snap.rows[2]);
      assert.equal(contiguousReversed.draft.label, 'A2:A3');
    }
  });
});
