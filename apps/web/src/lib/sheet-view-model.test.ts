import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cellKey, createEmptySnapshot, evaluateSheet, type ColumnMeta } from '@deft/sheet-schema';
import {
  buildSheetCommentDraftFromSelection,
  clampSelectionToView,
  computeVisibleRowIndices,
  formatSelectionLabel,
  insertOrReplaceFormulaRef,
  moveSelection,
  type ColumnFilterOp,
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
    const places = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    let sel = { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 };
    assert.equal(formatSelectionLabel(sel, places), 'A1');
    sel = moveSelection(sel, 'up', 10, 5);
    assert.deepEqual(sel, { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 });
    sel = moveSelection(sel, 'down', 10, 5, { extend: true });
    sel = moveSelection(sel, 'right', 10, 5, { extend: true });
    assert.equal(formatSelectionLabel(sel, places), 'A1:B2');
  });

  it('names chosen cells by their own rows in a sorted or filtered view', () => {
    const view = [0, 4, 3, 1];
    const label = (anchorRow: number, focusRow: number) => formatSelectionLabel({ anchorRow, anchorCol: 0, focusRow, focusCol: 1 }, view);
    assert.equal(formatSelectionLabel({ anchorRow: 1, anchorCol: 0, focusRow: 1, focusCol: 0 }, view), 'A5');
    assert.equal(label(1, 2), 'A4:B5');
    assert.equal(label(2, 1), 'A4:B5');
    // Rows that are not next to each other in the sheet have no one address.
    assert.equal(label(0, 1), '4 cells');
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

  it('keeps row 1 at the top of a sort or a filter only while the sheet keeps it fixed', () => {
    const snap = createEmptySnapshot(3, 1);
    const col = snap.cols[0]!;
    ['Beacon', 'Alder', 'Harbor'].forEach((v, r) => { snap.cells[cellKey(snap.rows[r]!, col)] = v; });
    const computed = evaluateSheet(snap);
    const rows = (frozenRows: number) => {
      const sheet = { ...snap, meta: { ...snap.meta, frozenRows } };
      return [
        computeVisibleRowIndices(sheet, computed, [], { colId: col, direction: 'desc' }),
        computeVisibleRowIndices(sheet, computed, [{ colId: col, op: 'contains', value: 'harb' }], null),
        computeVisibleRowIndices(sheet, computed, [], null),
      ];
    };
    assert.deepEqual(rows(1), [[0, 2, 1], [0, 2], [0, 1, 2]]);
    assert.deepEqual(rows(0), [[2, 0, 1], [2], [0, 1, 2]]);
  });

  it('keeps every fixed row at the top of a sort or a filter, as sorting the sheet does', () => {
    const snap = createEmptySnapshot(5, 1);
    const col = snap.cols[0]!;
    ['Title', 'Name', 'Beacon', 'Harbor', 'Alder'].forEach((v, r) => { snap.cells[cellKey(snap.rows[r]!, col)] = v; });
    const computed = evaluateSheet(snap);
    const rows = (frozenRows: number, preserveHeaderRow?: boolean) => {
      const sheet = { ...snap, meta: { ...snap.meta, frozenRows } };
      const sort = { colId: col, direction: 'asc', preserveHeaderRow } as const;
      const filter = { colId: col, op: 'contains', value: 'harb' } as const;
      return [
        computeVisibleRowIndices(sheet, computed, [], sort),
        computeVisibleRowIndices(sheet, computed, [filter], sort),
      ];
    };
    assert.deepEqual(rows(2), [[0, 1, 4, 2, 3], [0, 1, 3]]);
    assert.deepEqual(rows(2, true), rows(2));
    assert.deepEqual(rows(0, true), [[0, 4, 2, 3, 1], [0, 3]]);
    assert.deepEqual(rows(2, false), [[4, 2, 3, 1, 0], [3]]);
    assert.deepEqual(rows(9), [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4]]);
    // Without a sort too.
    const filtered = { ...snap, meta: { ...snap.meta, frozenRows: 2 } };
    assert.deepEqual(computeVisibleRowIndices(filtered, computed, [{ colId: col, op: 'contains', value: 'harb' }], null), [0, 1, 3]);
  });

  /** The values of a column under a heading that a filter shows. */
  const shown = (values: Array<string | number | null>, op: ColumnFilterOp, value: string, meta: Partial<ColumnMeta> = {}) => {
    const snap = createEmptySnapshot(values.length + 1, 1);
    const col = snap.cols[0]!;
    snap.colMeta[col] = { ...snap.colMeta[col]!, ...meta };
    values.forEach((v, r) => { if (v !== null) snap.cells[cellKey(snap.rows[r + 1]!, col)] = v; });
    return computeVisibleRowIndices(snap, evaluateSheet(snap), [{ colId: col, op, value }], null).slice(1).map((r) => values[r - 1]);
  };

  it('leaves empty cells out of "less than" and "greater than"', () => {
    const values = [-5, null, 3, ' ', 12, 'text'];
    assert.deepEqual(shown(values, 'lt', '10'), [-5, 3]);
    assert.deepEqual(shown(values, 'gt', '-1'), [3, 12]);
  });

  it('finds a number by its value, however the cell or the filter writes it', () => {
    const money: Partial<ColumnMeta> = { type: 'number', format: { thousands: true, decimals: 0 } };
    const values = [2400, 24, 12400, 2400.4];
    assert.deepEqual(shown(values, 'equals', '2400', money), [2400]);
    // What the cell shows still finds it.
    assert.deepEqual(shown(values, 'equals', '2,400', money), [2400, 2400.4]);
    assert.deepEqual(shown(values, 'gt', '2,400', money), [12400, 2400.4]);
    assert.deepEqual(shown(['007', 'East', 7], 'equals', '7', { type: 'text' }), [7]);
    assert.deepEqual(shown(['007', 'East'], 'equals', 'east'), ['East']);
  });

  it('shows every row while "greater than" or "less than" has no value yet, as "contains" does', () => {
    const values = [-5, null, 3, 'text'];
    for (const op of ['gt', 'lt', 'contains'] as const) assert.deepEqual(shown(values, op, ''), values, op);
    for (const op of ['gt', 'lt'] as const) assert.deepEqual(shown(values, op, ' '), values, op);
  });

  it('reads an amount of money in the filter as the cell would', () => {
    const money: Partial<ColumnMeta> = { type: 'currency', format: { currency: 'CAD' } };
    const values = [-250, -100, 40, 100];
    assert.deepEqual(shown(values, 'gt', 'CA$40', money), [100]);
    assert.deepEqual(shown(values, 'equals', 'CA$100', money), [100]);
    assert.deepEqual(shown(values, 'lt', 'A$100', { type: 'currency', format: { currency: 'AUD' } }), [-250, -100, 40]);
    assert.deepEqual(shown(values, 'lt', '-$100', { type: 'currency' }), [-250]);
    assert.deepEqual(shown(values, 'equals', '-$100', { type: 'number' }), [-100]);
  });
});
