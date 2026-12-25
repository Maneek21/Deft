import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as Y from 'yjs';
import {
  cellKey, createEmptySnapshot, evaluateSheet, SHEET_LIMITS, SHEET_YDOC_KEYS, SheetEvaluator, snapshotToYDoc, yDocToSnapshot, type CellRawValue,
} from '@deft/sheet-schema';
import { LiveSheetValues, type SheetValues } from '@/lib/sheet-live-values';
import { computeVisibleRowIndices, type ColumnFilter, type SheetSortSpec } from '@/lib/sheet-view-model';

const LOCAL = 'here';

/** The same numbers for the same seed, so a failure can be run again. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** A live sheet that is read after every change. Everything it has given out is frozen: changing it would throw. */
function follow(ydoc: Y.Doc) {
  const live = new LiveSheetValues(ydoc);
  const frozen = (values: SheetValues) => {
    for (const part of [values.snapshot, values.snapshot.cells, values.computed, values.computed.values]) Object.freeze(part);
    Object.values(values.computed.values).forEach(Object.freeze);
    return values;
  };
  const seen = { now: frozen(live.read()), short: 0, whole: 0, refused: 0 };
  ydoc.on('update', (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, change: Y.Transaction) => {
    try {
      const next = frozen(live.read(change));
      if (next.snapshot.rows === seen.now.snapshot.rows) seen.short += 1;
      else seen.whole += 1;
      seen.now = next;
    } catch { seen.refused += 1; }
  });
  return seen;
}

/** The sheet read and calculated from the start, compared with what is shown. */
function assertSame(ydoc: Y.Doc, shown: SheetValues, step: string) {
  const snapshot = yDocToSnapshot(ydoc);
  const computed = evaluateSheet(snapshot, { now: new Date(shown.computed.computedAt) });
  assert.deepEqual(shown.snapshot, snapshot, step);
  assert.deepEqual(shown.computed, computed, step);
  const [a, b] = snapshot.cols as [string, string];
  const filters: ColumnFilter[] = [{ colId: a, op: 'gt', value: '3' }];
  const sort: SheetSortSpec = { colId: b, direction: 'desc' };
  for (const [f, s] of [[filters, null], [[], sort], [filters, sort]] as const) {
    assert.deepEqual(computeVisibleRowIndices(shown.snapshot, shown.computed, f, s), computeVisibleRowIndices(snapshot, computed, f, s), step);
  }
}

function randomChanges(t: TestContext, seed: number, steps: number) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 22) });
  const pick = numbers(seed);
  const start = createEmptySnapshot(14, 6);
  start.colMeta[start.cols[4]!]!.type = 'currency';
  start.colMeta[start.cols[5]!]!.type = 'date';
  const ydoc = snapshotToYDoc(start);
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
  const undo = new Y.UndoManager([ydoc.getArray(SHEET_YDOC_KEYS.rows), ydoc.getMap(SHEET_YDOC_KEYS.deletedRows), ydoc.getMap(SHEET_YDOC_KEYS.cells)], { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
  const seen = follow(ydoc);
  let onlyCells = 0;

  const cellOf = (doc: Y.Doc) => {
    // Now and then a row that is deleted here, but not everywhere: its cells can still be written.
    const rows = pick(12) === 0 ? start.rows : doc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
    return cellKey(rows[pick(rows.length)]!, start.cols[pick(6)]!);
  };
  const ref = () => `${'ABCDEF'[pick(6)]}${1 + pick(15)}`;
  const value = (): CellRawValue => {
    switch (pick(17)) {
      case 0: return 'Tea';
      case 1: return "'=not a formula";
      case 2: return pick(2) === 0;
      case 3: return `=${ref()}+${ref()}`;
      case 4: return `=SUM(${ref()}:${ref()})`;
      case 5: return `=#{${cellOf(ydoc)}}*2`;
      case 6: return `=IF(${ref()}>4, ${ref()}, NOW())`;
      case 7: return `=TODAY()+${pick(5)}`;
      case 8: return `=IFERROR(${ref()}/${ref()}, "none")`;
      case 9: return `=${ref()}/0`;
      case 10: return pick(2) === 0 ? '=SUM(' : '=NOPE(1)';
      case 11: return `=COUNTIF(A1:F${1 + pick(14)}, ">3")`;
      case 12: return `=${ref()}&"-"&${ref()}`;
      case 13: return `=SUM(#{${cellOf(ydoc)}}:#{${cellOf(ydoc)}})`;
      default: return pick(12);
    }
  };
  const write = (doc: Y.Doc, origin: unknown) => doc.transact(() => {
    const cells = doc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
    for (let n = pick(4) === 0 ? 1 + pick(8) : 1; n > 0; n -= 1) {
      const key = cellOf(doc);
      if (pick(5) === 0) cells.delete(key);
      else cells.set(key, pick(25) === 0 ? '' : value());
    }
  }, origin);
  const structure = () => ydoc.transact(() => {
    const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
    const at = pick(rows.length);
    if (pick(3) === 0) rows.insert(at, [`rNew${rows.length}x${pick(100_000)}`]);
    else if (pick(2) === 0 && rows.length > 6) {
      ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(rows.get(at), true);
      rows.delete(at, 1);
    } else {
      const col = start.cols[pick(6)]!;
      ydoc.getMap(SHEET_YDOC_KEYS.colMeta).set(col, { ...start.colMeta[col], type: ['auto', 'currency', 'date', 'number'][pick(4)] });
    }
    if (pick(2) === 0) ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells).set(cellOf(ydoc), value());
  }, LOCAL);

  for (let step = 0; step < steps; step += 1) {
    t.mock.timers.tick(pick(40) === 0 ? 5 * 3_600_000 : 1_000);
    const before = seen.short + seen.whole;
    const kind = pick(20);
    let cellsOnly = false;
    if (kind < 9) { write(ydoc, LOCAL); cellsOnly = true; }
    else if (kind < 11) undo.undo();
    else if (kind < 13) undo.redo();
    // The other copy is not always up to date: its changes meet newer ones here.
    else if (kind < 16) { write(other, 'there'); Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)), 'server'); }
    else if (kind < 19) Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(other)));
    else structure();
    if (cellsOnly && seen.short + seen.whole > before) onlyCells += 1;
    if (seen.short + seen.whole > before) {
      assert.equal(seen.now.computed.computedAt, new Date().toISOString());
      assertSame(ydoc, seen.now, `seed ${seed}, step ${step}`);
    }
  }
  return { ...seen, onlyCells };
}

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`after each of 500 random changes the sheet is the one a full calculation gives (${seed})`, (t) => {
    const seen = randomChanges(t, seed, 500);
    assert.equal(seen.refused, 0);
    assert.ok(seen.short >= seen.onlyCells && seen.short > 200, `${seen.short} short, ${seen.whole} whole`);
    assert.ok(seen.whole > 5);
  });
}

function sheet(cells: Record<string, CellRawValue>, rows = 20, cols = 4) {
  const snap = createEmptySnapshot(rows, cols);
  const at = (a1: string) => cellKey(snap.rows[Number(a1.slice(1)) - 1]!, snap.cols['ABCD'.indexOf(a1[0]!)]!);
  for (const [a1, value] of Object.entries(cells)) snap.cells[at(a1)] = value;
  const ydoc = snapshotToYDoc(snap);
  const map = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  return { snap, ydoc, seen: follow(ydoc), at, map };
}

test('undo, redo and a change of somebody else calculate only what depends on the cell', () => {
  const { ydoc, seen, at, map } = sheet({ A1: 1, B1: '=A1*2', C1: 7 });
  const undo = new Y.UndoManager([map], { trackedOrigins: new Set([LOCAL]) });
  const shows = () => seen.now.computed.values[at('B1')]?.d;
  const untouched = seen.now.computed.values[at('C1')];
  ydoc.transact(() => map.set(at('A1'), 5), LOCAL);
  assert.equal(shows(), '10');
  undo.undo();
  assert.equal(shows(), '2');
  undo.redo();
  assert.equal(shows(), '10');
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
  other.getMap(SHEET_YDOC_KEYS.cells).set(at('A1'), 8);
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
  assert.equal(shows(), '16');
  assert.deepEqual([seen.short, seen.whole], [4, 0]);
  assert.equal(seen.now.computed.values[at('C1')], untouched);
});

test('a change of rows, columns or settings together with a cell is read as a whole', () => {
  const { snap, ydoc, seen, at, map } = sheet({ A1: 1, B1: '=A1*2' });
  ydoc.transact(() => { map.set(at('A1'), 4); ydoc.getArray(SHEET_YDOC_KEYS.rows).insert(0, ['rFirst']); });
  ydoc.transact(() => { map.set(at('A1'), 5); ydoc.getMap(SHEET_YDOC_KEYS.colMeta).set(snap.cols[1]!, { ...snap.colMeta[snap.cols[1]!], type: 'currency' }); });
  ydoc.transact(() => { map.set(at('A1'), 6); ydoc.getMap(SHEET_YDOC_KEYS.meta).set('frozenRows', 3); });
  assert.deepEqual([seen.short, seen.whole], [0, 3]);
  assertSame(ydoc, seen.now, 'after the settings');
});

test('a sheet that is not valid keeps what was shown, and nothing is missing once it is valid again', () => {
  const { ydoc, seen, at, map } = sheet({ A1: 1, B1: '=A1*2' });
  const shown = seen.now;
  map.set(at('A2'), 'x'.repeat(SHEET_LIMITS.maxCellChars + 1));
  map.set(at('A1'), 9);
  assert.equal(seen.refused, 2);
  assert.equal(seen.now, shown);
  map.delete(at('A2'));
  assertSame(ydoc, seen.now, 'valid again');
  assert.equal(seen.now.computed.values[at('B1')]?.d, '18');
});

test('a short calculation that takes too long gives way to a whole one, and is not tried for the next cell', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { snap, ydoc, seen, at, map } = sheet({ A1: 1, B1: '=A1*2' });
  const short = SheetEvaluator.prototype.applyCellChanges;
  const slow = t.mock.method(SheetEvaluator.prototype, 'applyCellChanges', function (this: SheetEvaluator, changes: Parameters<typeof short>[0], opts: Parameters<typeof short>[1]) {
    const deadlineMs = Date.now() + opts!.maxDurationMs!;
    t.mock.timers.tick(600);
    return short.call(this, changes, { ...opts, deadlineMs });
  });
  for (const value of [2, 3]) {
    map.set(at('A1'), value);
    assertSame(ydoc, seen.now, `A1 is ${value}`);
  }
  assert.deepEqual([slow.mock.callCount(), seen.short, seen.whole], [1, 0, 2]);
  ydoc.getMap(SHEET_YDOC_KEYS.colMeta).set(snap.cols[1]!, { ...snap.colMeta[snap.cols[1]!], type: 'currency' });
  slow.mock.restore();
  map.set(at('A1'), 4);
  assertSame(ydoc, seen.now, 'A1 is 4');
  assert.deepEqual([seen.short, seen.whole], [1, 3]);
});

test('one cell too many is refused as before', () => {
  const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, 9);
  for (let i = 0; i < SHEET_LIMITS.maxPopulatedCells; i += 1) snap.cells[cellKey(snap.rows[i % 5_000]!, snap.cols[Math.floor(i / 5_000)]!)] = i;
  const ydoc = snapshotToYDoc(snap);
  const seen = follow(ydoc);
  const map = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  map.set(cellKey(snap.rows[0]!, snap.cols[0]!), 'still full');
  assert.deepEqual([seen.short, seen.refused], [1, 0]);
  map.set(cellKey(snap.rows[0]!, snap.cols[8]!), 1);
  assert.deepEqual([seen.short, seen.refused], [1, 1]);
});

test('a sheet that comes to its limit of calculation steps shows the same #LIMIT! cells as a full calculation', () => {
  const { snap, ydoc, seen, map } = sheet({}, SHEET_LIMITS.maxRows, 4);
  const sum = `=SUM(A1:B${SHEET_LIMITS.maxRows})`;
  let limited = 0;
  for (let i = 0; i < 53; i += 1) {
    map.set(cellKey(snap.rows[i]!, snap.cols[2]!), sum);
    if (i < 44) continue;
    assertSame(ydoc, seen.now, `sum ${i + 1}`);
    limited += Object.values(seen.now.computed.values).filter((value) => value.d === '#LIMIT!').length;
  }
  assert.ok(limited > 0);
  assert.ok(seen.short > 20);
});

test('TODAY() is read in the time zone of the workspace, at first and after every change', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 6, 20, 30) }); // 2:00 on 7 December in Kolkata
  const start = createEmptySnapshot(3, 2);
  const [today, other] = [cellKey(start.rows[0]!, start.cols[0]!), cellKey(start.rows[1]!, start.cols[0]!)];
  start.colMeta[start.cols[0]!]!.type = 'date';
  start.cells[today] = '=TODAY()';
  const ydoc = snapshotToYDoc(start);
  const live = new LiveSheetValues(ydoc, 'Asia/Kolkata');
  assert.equal(live.read().computed.values[today]!.d, '2026-12-07');
  let shown: SheetValues | undefined;
  ydoc.on('update', (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, change: Y.Transaction) => { shown = live.read(change); });
  ydoc.getMap(SHEET_YDOC_KEYS.cells).set(other, 5);
  assert.equal(shown!.computed.values[today]!.d, '2026-12-07');
});
