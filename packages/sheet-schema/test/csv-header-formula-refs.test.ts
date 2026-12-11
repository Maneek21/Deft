import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  a1ToCanonical,
  cellKey,
  csvToSheetSnapshot,
  evaluateSheet,
  formatStableRef,
  type SheetSnapshotV1,
} from '../src/index.js';

// A CSV file counts its header line as row 1, so with a header row `A2` names
// the first data row, which is sheet row 0. These tests pin that translation.

const importCsv = (csv: string, hasHeader: boolean): SheetSnapshotV1 =>
  csvToSheetSnapshot(csv, { hasHeader, importFormulas: true });

const raw = (snap: SheetSnapshotV1, row: number, col: number) => snap.cells[cellKey(snap.rows[row]!, snap.cols[col]!)];

const shown = (snap: SheetSnapshotV1, row: number, col: number) => {
  const value = evaluateSheet(snap).values[cellKey(snap.rows[row]!, snap.cols[col]!)];
  if (!value) return undefined;
  if (value.t === 'number') return value.v;
  if (value.t === 'error') return value.e;
  return value.d;
};

const ref = (snap: SheetSnapshotV1, row: number, col: number, absRow = false, absCol = false) =>
  formatStableRef(snap.rows[row]!, snap.cols[col]!, absRow, absCol);

describe('CSV import with formulas and a header row', () => {
  it('maps a reference to the data row the file means', () => {
    const snap = importCsv('Item,Qty,Price,Total\r\nA,2,3,=B2*C2\r\nB,4,5,=B3*C3\r\n', true);
    assert.equal(raw(snap, 0, 3), `=${ref(snap, 0, 1)}*${ref(snap, 0, 2)}`);
    assert.equal(raw(snap, 1, 3), `=${ref(snap, 1, 1)}*${ref(snap, 1, 2)}`);
    assert.equal(shown(snap, 0, 3), 6);
    assert.equal(shown(snap, 1, 3), 20);
  });

  it('does not turn a running total into a cycle', () => {
    const snap = importCsv('N\r\n1\r\n=A2+1\r\n=A3+1\r\n', true);
    assert.equal(shown(snap, 1, 0), 2);
    assert.equal(shown(snap, 2, 0), 3);
  });

  it('keeps the last data row in range and the row after it out of range', () => {
    const snap = importCsv('N,Ref\r\n1,\r\n2,\r\n3,=A4\r\n4,=A6\r\n', true);
    assert.equal(snap.rows.length, 4);
    assert.equal(raw(snap, 2, 1), `=${ref(snap, 2, 0)}`);
    assert.equal(shown(snap, 2, 1), 3);
    assert.equal(raw(snap, 3, 1), '=#REF!');
    assert.equal(shown(snap, 3, 1), '#REF!');
  });

  it('translates absolute and mixed references and keeps their $ flags', () => {
    const snap = importCsv('V,Out\r\n5,=$A$2*2\r\n7,=$A3+A$2\r\n', true);
    assert.equal(raw(snap, 0, 1), `=${ref(snap, 0, 0, true, true)}*2`);
    assert.equal(raw(snap, 1, 1), `=${ref(snap, 1, 0, false, true)}+${ref(snap, 0, 0, true, false)}`);
    assert.equal(shown(snap, 0, 1), 10);
    assert.equal(shown(snap, 1, 1), 12);
  });

  it('translates both ends of a range, in either order and with $ ends', () => {
    const snap = importCsv('V,Sum\r\n1,=SUM(A2:A4)\r\n2,=SUM(A4:A2)\r\n3,=SUM($A$2:$A$4)\r\n', true);
    assert.equal(raw(snap, 0, 1), `=SUM(${ref(snap, 0, 0)}:${ref(snap, 2, 0)})`);
    assert.equal(raw(snap, 1, 1), `=SUM(${ref(snap, 2, 0)}:${ref(snap, 0, 0)})`);
    assert.equal(raw(snap, 2, 1), `=SUM(${ref(snap, 0, 0, true, true)}:${ref(snap, 2, 0, true, true)})`);
    assert.equal(shown(snap, 0, 1), 6);
    assert.equal(shown(snap, 1, 1), 6);
    assert.equal(shown(snap, 2, 1), 6);
  });

  it('turns a single reference to the header row into #REF!', () => {
    const snap = importCsv('Name,Copy,Abs\r\nx,=A1,=$A$1\r\n', true);
    assert.equal(raw(snap, 0, 1), '=#REF!');
    assert.equal(raw(snap, 0, 2), '=#REF!');
    assert.equal(shown(snap, 0, 1), '#REF!');
    assert.equal(shown(snap, 0, 2), '#REF!');
  });

  it('starts a range that includes the header row at the first data row', () => {
    const snap = importCsv('V,Sum\r\n1,=SUM(A1:A3)\r\n2,=SUM(A3:A1)\r\n4,=SUM($A$1:$A$4)\r\n', true);
    assert.equal(raw(snap, 0, 1), `=SUM(${ref(snap, 0, 0)}:${ref(snap, 1, 0)})`);
    assert.equal(raw(snap, 1, 1), `=SUM(${ref(snap, 1, 0)}:${ref(snap, 0, 0)})`);
    assert.equal(raw(snap, 2, 1), `=SUM(${ref(snap, 0, 0, true, true)}:${ref(snap, 2, 0, true, true)})`);
    assert.equal(shown(snap, 0, 1), 3);
    assert.equal(shown(snap, 1, 1), 3);
    assert.equal(shown(snap, 2, 1), 7);
  });

  // A range end that cannot be placed stays #REF! in place, as when the formula is typed. The cell then shows
  // an error in every function: a whole-range #REF! would be counted as a one-cell range by SUMIF, COUNTIF and
  // others, which would show 0 instead of an error.
  it('keeps each end of a range wholly in the header row as #REF!, so the cell shows an error', () => {
    const snap = importCsv('A,B,C,Sum,If\r\n1,2,3,=SUM(A1:C1),"=SUMIF(A1:C1,"">0"")"\r\n', true);
    assert.equal(raw(snap, 0, 3), '=SUM(#REF!:#REF!)');
    assert.equal(shown(snap, 0, 3), '#PARSE!');
    assert.equal(shown(snap, 0, 4), '#PARSE!');
  });

  it('keeps a range end past the last row as #REF!, as a typed formula does', () => {
    const snap = importCsv('V,Past,Header and past\r\n1,=SUM(A2:A100),=SUM(A1:A9)\r\n2,=SUM(A100:A2),=SUM(A9:A1)\r\n', true);
    assert.equal(raw(snap, 0, 1), `=SUM(${ref(snap, 0, 0)}:#REF!)`);
    assert.equal(raw(snap, 0, 2), `=SUM(${ref(snap, 0, 0)}:#REF!)`);
    assert.equal(raw(snap, 1, 1), `=SUM(#REF!:${ref(snap, 0, 0)})`);
    assert.equal(raw(snap, 1, 2), `=SUM(#REF!:${ref(snap, 0, 0)})`);
    for (const row of [0, 1]) for (const col of [1, 2]) assert.equal(shown(snap, row, col), '#PARSE!');
  });

  it('shows an error, never 0, when a criteria function gets a range past the last row', () => {
    const csv = 'A,B,Sumif,Countif,Sumif sum range\r\n10,1,"=SUMIF(A2:A9,"">5"")","=COUNTIF(A2:A9,"">5"")","=SUMIF(A2:A3,"">5"",B2:B9)"\r\n20,2,,,\r\n';
    const snap = importCsv(csv, true);
    for (const col of [2, 3, 4]) assert.equal(shown(snap, 0, col), '#PARSE!');
  });

  it('still reports a real cycle in the file as #CYCLE!', () => {
    const self = importCsv('V\r\n=A2+1\r\n', true);
    assert.equal(raw(self, 0, 0), `=${ref(self, 0, 0)}+1`);
    assert.equal(shown(self, 0, 0), '#CYCLE!');

    const pair = importCsv('X,Y\r\n=B2,=A2\r\n', true);
    assert.equal(shown(pair, 0, 0), '#CYCLE!');
    assert.equal(shown(pair, 0, 1), '#CYCLE!');
  });
});

describe('CSV import with formulas and no header row', () => {
  it('maps A1 to the first sheet row, as before', () => {
    const snap = importCsv('1,=A1*10\r\n2,=A2*10\r\n3,=SUM(A1:A3)\r\n', false);
    assert.equal(raw(snap, 0, 1), `=${ref(snap, 0, 0)}*10`);
    assert.equal(raw(snap, 2, 1), `=SUM(${ref(snap, 0, 0)}:${ref(snap, 2, 0)})`);
    assert.equal(shown(snap, 0, 1), 10);
    assert.equal(shown(snap, 1, 1), 20);
    assert.equal(shown(snap, 2, 1), 6);
  });

  it('gives the same canonical text as typing the formula into the sheet', () => {
    const snap = importCsv('1,=$A$1+A2\r\n2,=SUM(A2:A1)+A9\r\n', false);
    assert.equal(raw(snap, 0, 1), a1ToCanonical('=$A$1+A2', snap.rows, snap.cols));
    assert.equal(raw(snap, 1, 1), a1ToCanonical('=SUM(A2:A1)+A9', snap.rows, snap.cols));
  });

  it('keeps a range end past the last row as #REF!, exactly as a typed formula does', () => {
    const snap = importCsv('1,=SUM(A1:A9),"=COUNTIF(A1:A9,"">0"")"\r\n2,=SUM(A9:A1),\r\n', false);
    assert.equal(raw(snap, 0, 1), a1ToCanonical('=SUM(A1:A9)', snap.rows, snap.cols));
    assert.equal(raw(snap, 1, 1), a1ToCanonical('=SUM(A9:A1)', snap.rows, snap.cols));
    assert.equal(shown(snap, 0, 1), '#PARSE!');
    assert.equal(shown(snap, 1, 1), '#PARSE!');
    assert.equal(shown(snap, 0, 2), '#PARSE!');
  });

  it('reports a self-reference as #CYCLE!', () => {
    const snap = importCsv('=A1+1\r\n', false);
    assert.equal(shown(snap, 0, 0), '#CYCLE!');
  });
});

describe('CSV import without importFormulas', () => {
  it('keeps formulas as literal text whatever the header setting', () => {
    const snap = csvToSheetSnapshot('V\r\n=A1\r\n', { hasHeader: true });
    assert.equal(raw(snap, 0, 0), "'=A1");
  });
});
