import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  a1ToCanonical,
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  SUPPORTED_FUNCTION_NAMES,
  type ComputedCellValue,
} from '../src/index.js';

const FIXED_NOW = new Date('2026-12-07T15:30:00.000Z');

function evalFormula(formula: string, setup?: Record<string, string | number | boolean>): ComputedCellValue {
  const snap = createEmptySnapshot(10, 8);
  const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
  if (setup) {
    for (const [a1, val] of Object.entries(setup)) {
      const m = /^([A-Z]+)(\d+)$/.exec(a1);
      if (!m) throw new Error(`Bad A1: ${a1}`);
      let c = 0;
      for (const ch of m[1]!) c = c * 26 + (ch.charCodeAt(0) - 64);
      const r = Number.parseInt(m[2]!, 10) - 1;
      snap.cells[k(r, c - 1)] = typeof val === 'string' && val.startsWith('=')
        ? a1ToCanonical(val, snap.rows, snap.cols)
        : val;
    }
  }
  const targetKey = k(9, 7); // H10
  snap.cells[targetKey] = a1ToCanonical(formula, snap.rows, snap.cols);
  const computed = evaluateSheet(snap, { now: FIXED_NOW });
  return computed.values[targetKey] ?? { t: 'empty', d: '' };
}

function assertNum(v: ComputedCellValue, expected: number, eps = 1e-6): void {
  assert.equal(v.t, 'number', `Expected number ${expected}, got ${JSON.stringify(v)}`);
  assert.ok(Math.abs(v.v - expected) <= eps, `Expected ${expected} ± ${eps}, got ${v.v}`);
}

function assertStr(v: ComputedCellValue, expected: string): void {
  assert.equal(v.t, 'string', `Expected string "${expected}", got ${JSON.stringify(v)}`);
  assert.equal(v.v, expected);
}

function assertBool(v: ComputedCellValue, expected: boolean): void {
  assert.equal(v.t, 'boolean', `Expected boolean ${expected}, got ${JSON.stringify(v)}`);
  assert.equal(v.v, expected);
}

function assertErr(v: ComputedCellValue, expected: string): void {
  assert.equal(v.t, 'error', `Expected error ${expected}, got ${JSON.stringify(v)}`);
  assert.equal(v.e, expected);
}

describe('curated 66 spreadsheet functions', () => {
  it('exposes exactly 66 documented functions', () => {
    assert.equal(SUPPORTED_FUNCTION_NAMES.length, 66);
  });

  it('evaluates math & arithmetic functions (15)', () => {
    const data = { A1: 10, A2: 20, A3: 30, A4: 'hi', A5: true };
    assertNum(evalFormula('=SUM(A1:A3)', data), 60);
    assertNum(evalFormula('=AVERAGE(A1:A3)', data), 20);
    assertNum(evalFormula('=MIN(A1:A3)', data), 10);
    assertNum(evalFormula('=MAX(A1:A3)', data), 30);
    assertNum(evalFormula('=COUNT(A1:A5)', data), 3);
    assertNum(evalFormula('=COUNTA(A1:A5)', data), 5);
    assertNum(evalFormula('=COUNTBLANK(A1:A6)', data), 1);
    assertNum(evalFormula('=ROUND(3.456, 2)'), 3.46);
    assertNum(evalFormula('=ROUNDUP(3.411, 1)'), 3.5);
    assertNum(evalFormula('=ROUNDDOWN(3.499, 1)'), 3.4);
    assertNum(evalFormula('=ABS(-42.5)'), 42.5);
    assertNum(evalFormula('=INT(-3.2)'), -4);
    assertNum(evalFormula('=MOD(10, 3)'), 1);
    assertNum(evalFormula('=POWER(2, 10)'), 1024);
    assertNum(evalFormula('=SQRT(81)'), 9);
    assertErr(evalFormula('=1/0'), '#DIV/0!');
  });

  it('keeps deleted ranges as #REF! in conditional aggregation', () => {
    const data = { A1: 1, A2: 2, B1: '=#REF!' };
    for (const formula of [
      '=COUNTIF(#REF!, 1)',
      '=SUMIF(#REF!, 1)',
      '=SUMIF(A1:A2, 9, #REF!)',
      '=AVERAGEIF(#REF!, 1)',
      '=AVERAGEIF(A1:A2, 9, #REF!)',
      '=COUNTIFS(A1:A2, 1, #REF!, 2)',
      '=SUMIFS(#REF!, A1:A2, 9)',
      '=SUMIFS(A1:A2, #REF!, 1)',
    ]) assertErr(evalFormula(formula, data), '#REF!');
    // A real range can still contain an error in an unselected row.
    assertNum(evalFormula('=COUNTIF(B1:B2, 1)', data), 0);
    assertNum(evalFormula('=SUMIF(A1:A2, 2, B1:B2)', data), 0);
  });

  it('evaluates conditional aggregation & stats functions (6)', () => {
    const data = {
      A1: 'East', B1: 100, C1: 'Open',
      A2: 'West', B2: 200, C2: 'Closed',
      A3: 'East', B3: 300, C3: 'Closed',
      A4: 'North', B4: 50, C4: 'Open',
    };
    assertNum(evalFormula('=SUMIF(A1:A4, "East", B1:B4)', data), 400);
    assertNum(evalFormula('=SUMIFS(B1:B4, A1:A4, "East", C1:C4, "Closed")', data), 300);
    assertNum(evalFormula('=COUNTIF(A1:A4, "*st")', data), 3);
    assertNum(evalFormula('=COUNTIFS(B1:B4, ">=100", C1:C4, "Closed")', data), 2);
    assertNum(evalFormula('=AVERAGEIF(A1:A4, "East", B1:B4)', data), 200);
    assertNum(evalFormula('=MEDIAN(B1:B4)', data), 150);
  });

  it('evaluates logical functions (9) with lazy short-circuiting', () => {
    assertNum(evalFormula('=IF(TRUE, 42, 1/0)'), 42);
    assertNum(evalFormula('=IF(FALSE, 1/0, 99)'), 99);
    assertStr(evalFormula('=IFS(FALSE, "a", 1=1, "b", TRUE, 1/0)'), 'b');
    assertStr(evalFormula('=IFERROR(1/0, "safe")'), 'safe');
    assertNum(evalFormula('=IFERROR(7, 1/0)'), 7);
    assertStr(evalFormula('=IFNA(#N/A, "missing")'), 'missing');
    assertErr(evalFormula('=IFNA(1/0, "missing")'), '#DIV/0!');
    assertStr(evalFormula('=SWITCH(2, 1, "one", 2, "two", "other")'), 'two');
    assertBool(evalFormula('=AND(TRUE, 1=1, 5>2)'), true);
    assertBool(evalFormula('=OR(FALSE, 2=2)'), true);
    assertBool(evalFormula('=NOT(FALSE)'), true);
    assertBool(evalFormula('=XOR(TRUE, FALSE)'), true);
  });

  it('evaluates lookup & reference functions (7)', () => {
    const data = {
      A1: 'sku1', B1: 10, C1: 'Alpha',
      A2: 'sku2', B2: 20, C2: 'Beta',
      A3: 'sku3', B3: 30, C3: 'Gamma',
    };
    assertStr(evalFormula('=VLOOKUP("sku2", A1:C3, 3, FALSE)', data), 'Beta');
    assertErr(evalFormula('=VLOOKUP("sku9", A1:C3, 3, FALSE)', data), '#N/A');
    assertStr(evalFormula('=HLOOKUP("Alpha", A1:C3, 2, FALSE)', data), 'Beta');
    assertNum(evalFormula('=XLOOKUP("sku3", A1:A3, B1:B3, -1)', data), 30);
    assertNum(evalFormula('=XLOOKUP("none", A1:A3, B1:B3, -1)', data), -1);
    assertStr(evalFormula('=INDEX(A1:C3, 2, 3)', data), 'Beta');
    assertNum(evalFormula('=MATCH("sku2", A1:A3, 0)', data), 2);
    assertNum(evalFormula('=ROW()'), 10);
    assertNum(evalFormula('=ROW(A3)'), 3);
    assertNum(evalFormula('=COLUMN()'), 8);
    assertNum(evalFormula('=COLUMN(C1)'), 3);
  });

  it('evaluates text functions (15)', () => {
    assertStr(evalFormula('=CONCAT("Deft", " ", "Sheets")'), 'Deft Sheets');
    assertStr(evalFormula('=CONCATENATE("Deft", "-", "v1")'), 'Deft-v1');
    assertStr(evalFormula('=TEXTJOIN(", ", TRUE, "a", "", "b", "c")'), 'a, b, c');
    assertStr(evalFormula('=LEFT("abcdef", 3)'), 'abc');
    assertStr(evalFormula('=RIGHT("abcdef", 2)'), 'ef');
    assertStr(evalFormula('=MID("abcdef", 2, 3)'), 'bcd');
    assertNum(evalFormula('=LEN("hello")'), 5);
    assertStr(evalFormula('=TRIM("  hello   world  ")'), 'hello world');
    assertStr(evalFormula('=LOWER("AbC")'), 'abc');
    assertStr(evalFormula('=UPPER("AbC")'), 'ABC');
    assertStr(evalFormula('=SUBSTITUTE("foo-bar-foo", "foo", "baz")'), 'baz-bar-baz');
    assertNum(evalFormula('=FIND("b", "abc")'), 2);
    assertNum(evalFormula('=SEARCH("B", "abc")'), 2);
    assertNum(evalFormula('=VALUE("$1,234.50")'), 1234.5);
    assertStr(evalFormula('=TEXT(1234.5, "$#,##0.00")'), '$1,234.50');
  });

  it('evaluates date & time functions (9) deterministically and tracks volatility', () => {
    const snap = createEmptySnapshot(3, 3);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = '=TODAY()';
    snap.cells[k(0, 1)] = '=NOW()';
    const res = evaluateSheet(snap, { now: FIXED_NOW });
    assert.equal(res.hasVolatile, true);
    assertNum(res.values[k(0, 0)]!, 46363); // 2026-12-07 Excel serial
    assertNum(res.values[k(0, 1)]!, 46363 + (15.5 / 24), 1e-6);

    assertNum(evalFormula('=DATE(2026, 12, 7)'), 46363);
    assertNum(evalFormula('=YEAR(DATE(2026, 12, 7))'), 2026);
    assertNum(evalFormula('=MONTH(DATE(2026, 12, 7))'), 12);
    assertNum(evalFormula('=DAY(DATE(2026, 12, 7))'), 7);
    assertNum(evalFormula('=DAYS("2026-12-07", "2026-01-01")'), 340);
    assertNum(evalFormula('=EDATE("2026-01-31", 1)'), 46081); // 2026-02-28
    assertNum(evalFormula('=EOMONTH("2026-01-10", 1)'), 46081); // 2026-02-28
  });

  it('reads TODAY() and NOW() in the time zone it is given, also in what is built on them', () => {
    const snap = createEmptySnapshot(3, 3);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = '=TODAY()';
    snap.cells[k(0, 1)] = '=NOW()';
    snap.cells[k(0, 2)] = a1ToCanonical('=A1+1', snap.rows, snap.cols);
    const at = new Date('2026-12-06T20:30:00.000Z'); // 2:00 on 7 December in Kolkata
    const values = (timeZone?: string) => evaluateSheet(snap, { now: at, timeZone }).values;
    assertNum(values('Asia/Kolkata')[k(0, 0)]!, 46363);
    assertNum(values('Asia/Kolkata')[k(0, 1)]!, 46363 + 2 / 24, 1e-6);
    assertNum(values('Asia/Kolkata')[k(0, 2)]!, 46364);
    assertNum(values('America/New_York')[k(0, 0)]!, 46362);
    for (const zone of [undefined, 'UTC', 'Not/AZone']) assertNum(values(zone)[k(0, 0)]!, 46362);
  });

  it('evaluates information functions (5)', () => {
    const data = { A1: 42, A2: 'txt' };
    assertBool(evalFormula('=ISBLANK(A3)', data), true);
    assertBool(evalFormula('=ISBLANK(A1)', data), false);
    assertBool(evalFormula('=ISNUMBER(A1)', data), true);
    assertBool(evalFormula('=ISTEXT(A2)', data), true);
    assertBool(evalFormula('=ISERROR(1/0)'), true);
    assertBool(evalFormula('=ISNA(#N/A)'), true);
    assertBool(evalFormula('=ISNA(1/0)'), false);
  });

  it('preserves Excel semantics for empty vs zero and error propagation through ranges', () => {
    const data = { A1: 10, A3: 30, B1: '=1/0', B2: 5 };
    // Empty A2 is ignored by AVERAGE (so (10+30)/2 = 20, not 40/3), distinct from 0 in ISBLANK/COUNTBLANK
    assertNum(evalFormula('=AVERAGE(A1:A3)', data), 20);
    assertNum(evalFormula('=A2 + 5', data), 5);
    assertBool(evalFormula('=ISBLANK(A2)', data), true);
    assertNum(evalFormula('=COUNTBLANK(A1:A3)', data), 1);
    // Error inside range propagates through SUM/AVERAGE/MIN/MAX
    assertErr(evalFormula('=SUM(B1:B2)', data), '#DIV/0!');
    assertErr(evalFormula('=AVERAGE(B1:B2)', data), '#DIV/0!');
    // COUNT ignores error cells and counts only numeric B2
    assertNum(evalFormula('=COUNT(B1:B2)', data), 1);
  });
});
