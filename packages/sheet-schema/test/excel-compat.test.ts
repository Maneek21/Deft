/**
 * Mandatory Excel-compatibility fixture suite (design review gate §2.1.1).
 *
 * Covers the 5 acceptance areas:
 * 1. Post-1900 UTC dates & serial numbers (leap years, month-end clamping,
 *    fractional days, DST invariance, #NUM! for pre-1900-03-01 / serial < 61).
 * 2. TEXT() documented masks & consistent #VALUE! refusal on unsupported exotic masks.
 * 3. Criteria strings in SUMIF / COUNTIF / AVERAGEIF / SUMIFS / COUNTIFS
 *    (blanks "" vs "<>", wildcards * ? ~* ~? ~~, operators, numeric-string coercion,
 *    and errors in unselected rows NOT poisoning results).
 * 4. Empty vs. zero across scalar arithmetic, concatenation, booleans,
 *    range aggregations (AVERAGE/MIN/MAX/COUNT/MEDIAN), ISBLANK, COUNTBLANK.
 * 5. Error propagation through ranges & lazy short-circuiting (IF/IFS/IFERROR/IFNA/SWITCH),
 *    plus reversible leading-apostrophe literal escaping.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  a1ToCanonical,
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  MIN_EXCEL_SERIAL,
  parseUserInputToRaw,
  ymdToExcelSerial,
  type CellRawValue,
  type ComputedCellValue,
} from '../src/index.js';

function evalFormula(
  cells: Record<string, CellRawValue>,
  formulaA1: string,
  now: Date = new Date('2026-12-07T15:30:00.000Z'),
): ComputedCellValue {
  const snap = createEmptySnapshot(20, 10);
  const colLetters = 'ABCDEFGHIJ';
  const put = (a1: string, raw: CellRawValue) => {
    const m = /^([A-J])(\d+)$/.exec(a1);
    assert.ok(m, `bad A1 ${a1}`);
    const col = colLetters.indexOf(m[1]!);
    const row = Number.parseInt(m[2]!, 10) - 1;
    const canonical = typeof raw === 'string' && raw.startsWith('=')
      ? a1ToCanonical(raw, snap.rows, snap.cols)
      : raw;
    snap.cells[cellKey(snap.rows[row]!, snap.cols[col]!)] = canonical;
  };
  for (const [coord, raw] of Object.entries(cells)) {
    put(coord, raw);
  }
  const targetKey = cellKey(snap.rows[19]!, snap.cols[9]!); // J20
  snap.cells[targetKey] = a1ToCanonical(formulaA1, snap.rows, snap.cols);
  const computed = evaluateSheet(snap, { now });
  return computed.values[targetKey]!;
}

describe('Excel compatibility suite (§2.1.1)', () => {
  describe('1. Post-1900 UTC dates & serial numbers', () => {
    it('computes known Excel serial numbers accurately in UTC', () => {
      assert.equal(MIN_EXCEL_SERIAL, 61);
      assert.equal(ymdToExcelSerial(1900, 3, 1), 61);
      assert.equal(ymdToExcelSerial(2000, 2, 29), 36585);
      assert.equal(ymdToExcelSerial(2024, 2, 29), 45351);

      const d2024Leap = evalFormula({}, '=DATE(2024, 2, 29)');
      assert.equal(d2024Leap.t, 'number');
      assert.equal((d2024Leap as { v: number }).v, 45351);

      // Non-leap year 2026 Feb 29 rolls over to Mar 1 (standard Excel DATE behavior)
      const rollover = evalFormula({}, '=TEXT(DATE(2026, 2, 29), "YYYY-MM-DD")');
      assert.deepEqual(rollover, { t: 'string', v: '2026-03-01', d: '2026-03-01' });

      // Non-leap century 2100 Feb 29 rolls over to Mar 1
      const nonLeap2100 = evalFormula({}, '=TEXT(DATE(2100, 2, 29), "YYYY-MM-DD")');
      assert.deepEqual(nonLeap2100, { t: 'string', v: '2100-03-01', d: '2100-03-01' });
    });

    it('truncates fractional day serials without midnight rollover and is DST-invariant', () => {
      // 45351.999999 is 2024-02-29 just before midnight UTC
      assert.deepEqual(evalFormula({ A1: 45351.999999 }, '=YEAR(A1)'), { t: 'number', v: 2024, d: '2024' });
      assert.deepEqual(evalFormula({ A1: 45351.999999 }, '=MONTH(A1)'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula({ A1: 45351.999999 }, '=DAY(A1)'), { t: 'number', v: 29, d: '29' });

      // US DST spring-forward (2026-03-08) and fall-back (2026-11-01) span exact integer UTC days
      assert.deepEqual(evalFormula({}, '=DAYS(DATE(2026, 3, 9), DATE(2026, 3, 7))'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula({}, '=DAYS(DATE(2026, 11, 2), DATE(2026, 10, 31))'), { t: 'number', v: 2, d: '2' });

      // NOW() preserves fractional UTC time while TODAY() is whole UTC day
      const noonUtc = new Date('2026-06-15T12:00:00.000Z');
      const diff = evalFormula({}, '=NOW()-TODAY()', noonUtc);
      assert.equal(diff.t, 'number');
      assert.ok(Math.abs((diff as { v: number }).v - 0.5) < 1e-9);
    });

    it('clamps month-ends in EDATE / EOMONTH across leap and non-leap years', () => {
      assert.deepEqual(evalFormula({}, '=TEXT(EDATE(DATE(2024, 1, 31), 1), "YYYY-MM-DD")'), {
        t: 'string', v: '2024-02-29', d: '2024-02-29',
      });
      assert.deepEqual(evalFormula({}, '=TEXT(EDATE(DATE(2026, 1, 31), 1), "YYYY-MM-DD")'), {
        t: 'string', v: '2026-02-28', d: '2026-02-28',
      });
      assert.deepEqual(evalFormula({}, '=TEXT(EOMONTH(DATE(2024, 2, 10), 0), "YYYY-MM-DD")'), {
        t: 'string', v: '2024-02-29', d: '2024-02-29',
      });
      assert.deepEqual(evalFormula({}, '=TEXT(EOMONTH(DATE(2026, 1, 15), 1), "YYYY-MM-DD")'), {
        t: 'string', v: '2026-02-28', d: '2026-02-28',
      });
    });

    it('returns #NUM! for pre-1900-03-01 dates (serial < 61)', () => {
      assert.equal((evalFormula({}, '=DATE(1900, 2, 28)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=DATE(1900, 1, 1)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=DATE(-1, 12, 31)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=YEAR("1899-12-31")') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=YEAR(60)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=MONTH(0)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=DAY(-5)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=EDATE(61, -1)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=EOMONTH(60, 0)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=DAYS(61, 60)') as { e: string }).e, '#NUM!');
      assert.equal((evalFormula({}, '=TEXT(60, "YYYY-MM-DD")') as { e: string }).e, '#NUM!');
      // Boundary 61 (1900-03-01) and Excel 2-digit year offset (0..1899 -> +1900) succeed
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(1900, 3, 1), "YYYY-MM-DD")'), {
        t: 'string', v: '1900-03-01', d: '1900-03-01',
      });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(99, 12, 31), "YYYY-MM-DD")'), {
        t: 'string', v: '1999-12-31', d: '1999-12-31',
      });
    });
  });

  describe('2. TEXT() documented masks & #VALUE! on unsupported masks', () => {
    it('formats documented number, currency, percent, and date masks', () => {
      assert.deepEqual(evalFormula({}, '=TEXT(1234.5, "#,##0.00")'), { t: 'string', v: '1,234.50', d: '1,234.50' });
      assert.deepEqual(evalFormula({}, '=TEXT(1234.5, "$#,##0.00")'), { t: 'string', v: '$1,234.50', d: '$1,234.50' });
      assert.deepEqual(evalFormula({}, '=TEXT(0.256, "0.0%")'), { t: 'string', v: '25.6%', d: '25.6%' });
      assert.deepEqual(evalFormula({}, '=TEXT(0.256, "0%")'), { t: 'string', v: '26%', d: '26%' });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(2026, 12, 7), "YYYY-MM-DD")'), { t: 'string', v: '2026-12-07', d: '2026-12-07' });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(2026, 12, 7), "MM/DD/YYYY")'), { t: 'string', v: '12/07/2026', d: '12/07/2026' });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(2026, 12, 7), "DD/MM/YYYY")'), { t: 'string', v: '07/12/2026', d: '07/12/2026' });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(2026, 12, 7), "MMM D, YYYY")'), { t: 'string', v: 'Dec 7, 2026', d: 'Dec 7, 2026' });
      assert.deepEqual(evalFormula({}, '=TEXT(DATE(2026, 12, 7), "MMM")'), { t: 'string', v: 'Dec', d: 'Dec' });
    });

    it('returns #VALUE! on unsupported exotic masks', () => {
      const unsupported = [
        '',
        '[Red]#,##0;(#,##0);"-"',
        '0.00E+00',
        '# ?/?',
        'dddd',
        'bogus-mask',
      ];
      for (const mask of unsupported) {
        const res = evalFormula({ A1: 1234.5, B1: mask }, '=TEXT(A1, B1)');
        assert.equal(res.t, 'error', `expected #VALUE! for mask "${mask}"`);
        assert.equal((res as { e: string }).e, '#VALUE!', `expected #VALUE! for mask "${mask}"`);
      }
    });
  });

  describe('3. Criteria strings in SUMIF / COUNTIF / AVERAGEIF / SUMIFS / COUNTIFS', () => {
    it('handles blanks ("" and "<>"), operators, numeric strings, and wildcards (* ? ~* ~? ~~)', () => {
      const data: Record<string, CellRawValue> = {
        A1: 'alpha',
        A2: 'beta*',
        A3: 'gamma?',
        A4: 'tilde~x',
        A5: '', // formula returning empty string below
        // A6 left genuinely empty
        B1: 10,
        B2: 20,
        B3: 30,
        B4: 40,
        B5: 50,
        B6: 60,
      };
      data.A5 = '=""';

      // Blanks: "" matches both genuinely empty A6 and empty-string A5
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "")'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "=")'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "<>")'), { t: 'number', v: 4, d: '4' });
      assert.deepEqual(evalFormula(data, '=SUMIF(A1:A6, "", B1:B6)'), { t: 'number', v: 110, d: '110' });

      // Wildcards and tilde escapes (~*, ~?, ~~)
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "*a*")'), { t: 'number', v: 3, d: '3' }); // alpha, beta*, gamma?
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "beta~*")'), { t: 'number', v: 1, d: '1' });
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "gamma~?")'), { t: 'number', v: 1, d: '1' });
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "tilde~~x")'), { t: 'number', v: 1, d: '1' });
      assert.deepEqual(evalFormula(data, '=COUNTIF(A1:A6, "?????")'), { t: 'number', v: 2, d: '2' }); // alpha, beta*

      // Numeric-string coercion in criteria
      assert.deepEqual(evalFormula({ A1: 10, A2: "'10", A3: 20 }, '=COUNTIF(A1:A3, 10)'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula({ A1: 10, A2: "'10", A3: 20 }, '=COUNTIF(A1:A3, "=10")'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula({ A1: 10, A2: 20, A3: 30 }, '=SUMIF(A1:A3, ">=20")'), { t: 'number', v: 50, d: '50' });
      assert.deepEqual(evalFormula({ A1: 'a', A2: 'b', A3: 'a', B1: 10, B2: 20, B3: 30 }, '=SUMIFS(B1:B3, A1:A3, "A", B1:B3, ">15")'), {
        t: 'number', v: 30, d: '30',
      });
    });

    it('does not let errors in unselected rows poison SUMIF/AVERAGEIF/SUMIFS/COUNTIF, but propagates selected errors', () => {
      const cells: Record<string, CellRawValue> = {
        A1: 'keep',
        A2: 'skip',
        A3: '=1/0', // error in unselected criteria cell
        A4: 'keep',
        B1: 10,
        B2: '=1/0', // error in unselected sum cell!
        B3: '=UNKNOWN()', // error in unselected sum cell!
        B4: 30,
      };
      assert.deepEqual(evalFormula(cells, '=COUNTIF(A1:A4, "keep")'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula(cells, '=SUMIF(A1:A4, "keep", B1:B4)'), { t: 'number', v: 40, d: '40' });
      assert.deepEqual(evalFormula(cells, '=AVERAGEIF(A1:A4, "keep", B1:B4)'), { t: 'number', v: 20, d: '20' });
      assert.deepEqual(evalFormula(cells, '=SUMIFS(B1:B4, A1:A4, "keep")'), { t: 'number', v: 40, d: '40' });

      // Selecting the row whose sum cell IS an error must propagate that error
      const selectedErr = evalFormula(cells, '=SUMIF(A1:A4, "skip", B1:B4)');
      assert.equal(selectedErr.t, 'error');
      assert.equal((selectedErr as { e: string }).e, '#DIV/0!');
    });
  });

  describe('4. Empty cells vs. zero', () => {
    it('keeps empty distinct from 0 in ranges and info functions while coercing in scalar contexts', () => {
      // A1 is empty, A2 is 0, A3 is 10
      const cells: Record<string, CellRawValue> = { A2: 0, A3: 10 };
      // Scalar coercions
      assert.deepEqual(evalFormula(cells, '=A1+5'), { t: 'number', v: 5, d: '5' });
      assert.deepEqual(evalFormula(cells, '=A1&"x"'), { t: 'string', v: 'x', d: 'x' });
      assert.deepEqual(evalFormula(cells, '=IF(A1, "yes", "no")'), { t: 'string', v: 'no', d: 'no' });
      assert.deepEqual(evalFormula(cells, '=A1=0'), { t: 'boolean', v: true, d: 'TRUE' });
      assert.deepEqual(evalFormula(cells, '=A1=""'), { t: 'boolean', v: true, d: 'TRUE' });

      // Range aggregations ignore empty cells (unlike 0!)
      assert.deepEqual(evalFormula(cells, '=AVERAGE(A1:A3)'), { t: 'number', v: 5, d: '5' }); // (0+10)/2, NOT /3
      assert.deepEqual(evalFormula({ A2: 10, A3: 20 }, '=MIN(A1:A3)'), { t: 'number', v: 10, d: '10' }); // ignores empty A1
      assert.deepEqual(evalFormula({ A2: -10, A3: -5 }, '=MAX(A1:A3)'), { t: 'number', v: -5, d: '-5' }); // ignores empty A1
      assert.deepEqual(evalFormula(cells, '=COUNT(A1:A3)'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula(cells, '=ISBLANK(A1)'), { t: 'boolean', v: true, d: 'TRUE' });
      assert.deepEqual(evalFormula(cells, '=ISBLANK(A2)'), { t: 'boolean', v: false, d: 'FALSE' });
      assert.deepEqual(evalFormula(cells, '=COUNTBLANK(A1:A3)'), { t: 'number', v: 1, d: '1' });
    });
  });

  describe('5. Error propagation, lazy short-circuiting, and apostrophe literal escaping', () => {
    it('propagates range errors in SUM/AVERAGE/MIN/MAX/MEDIAN while COUNT/COUNTA ignore them', () => {
      const cells: Record<string, CellRawValue> = { A1: 10, A2: '=1/0', A3: 20 };
      assert.equal((evalFormula(cells, '=SUM(A1:A3)') as { e: string }).e, '#DIV/0!');
      assert.equal((evalFormula(cells, '=AVERAGE(A1:A3)') as { e: string }).e, '#DIV/0!');
      assert.equal((evalFormula(cells, '=MIN(A1:A3)') as { e: string }).e, '#DIV/0!');
      assert.equal((evalFormula(cells, '=MAX(A1:A3)') as { e: string }).e, '#DIV/0!');
      assert.equal((evalFormula(cells, '=MEDIAN(A1:A3)') as { e: string }).e, '#DIV/0!');
      assert.deepEqual(evalFormula(cells, '=COUNT(A1:A3)'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula(cells, '=COUNTA(A1:A3)'), { t: 'number', v: 3, d: '3' });
    });

    it('short-circuits untaken branches in IF / IFS / IFERROR / IFNA / SWITCH', () => {
      assert.deepEqual(evalFormula({}, '=IF(TRUE, 42, 1/0)'), { t: 'number', v: 42, d: '42' });
      assert.deepEqual(evalFormula({}, '=IFS(TRUE, 7, 1/0, 99)'), { t: 'number', v: 7, d: '7' });
      assert.deepEqual(evalFormula({}, '=IFERROR(1/0, "safe")'), { t: 'string', v: 'safe', d: 'safe' });
      assert.deepEqual(evalFormula({}, '=IFNA(MATCH("z", A1:A2, 0), "missing")'), { t: 'string', v: 'missing', d: 'missing' });
      assert.deepEqual(evalFormula({}, '=SWITCH("a", "a", 10, "b", 1/0)'), { t: 'number', v: 10, d: '10' });
    });

    it('evaluates leading-apostrophe escaped literals as plain strings without parsing as formulas', () => {
      assert.equal(parseUserInputToRaw("'=SUM(A1:A5)"), "'=SUM(A1:A5)");
      assert.equal(parseUserInputToRaw("''quoted"), "''quoted");
      assert.equal(parseUserInputToRaw("'123"), "'123");
      assert.equal(parseUserInputToRaw('=SUM(A1)', { name: 'Notes', type: 'text', width: 120 }), "'=SUM(A1)");

      const snap = createEmptySnapshot(5, 3);
      const r0 = snap.rows[0]!;
      const c0 = snap.cols[0]!;
      const c1 = snap.cols[1]!;
      const c2 = snap.cols[2]!;
      snap.cells[cellKey(r0, c0)] = "'=SUM(A1:A5)";
      snap.cells[cellKey(r0, c1)] = "''quoted";
      snap.cells[cellKey(r0, c2)] = "'00123";
      const res = evaluateSheet(snap);
      assert.deepEqual(res.values[cellKey(r0, c0)], { t: 'string', v: '=SUM(A1:A5)', d: '=SUM(A1:A5)' });
      assert.deepEqual(res.values[cellKey(r0, c1)], { t: 'string', v: "'quoted", d: "'quoted" });
      assert.deepEqual(res.values[cellKey(r0, c2)], { t: 'string', v: '00123', d: '00123' });
    });

    it('enforces string length cap before allocation in CONCAT, CONCATENATE, TEXTJOIN, and SUBSTITUTE', () => {
      const bigChunk = 'x'.repeat(4000);
      // 1. Exponential CONCAT chain hits #LIMIT! without allocating gigabytes
      const snap = createEmptySnapshot(18, 1);
      const c0 = snap.cols[0]!;
      snap.cells[cellKey(snap.rows[0]!, c0)] = 'abcd1234';
      for (let r = 1; r < 18; r += 1) {
        const prev = `#{${snap.rows[r - 1]!}:${c0}}`;
        snap.cells[cellKey(snap.rows[r]!, c0)] = `=CONCAT(${prev}, ${prev})`;
      }
      const concatRes = evaluateSheet(snap);
      assert.deepEqual(concatRes.values[cellKey(snap.rows[17]!, c0)], { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });

      // 2. CONCATENATE over oversized args -> #LIMIT!
      assert.deepEqual(
        evalFormula({ A1: bigChunk }, '=CONCATENATE(A1, A1, A1, A1, A1)'),
        { t: 'error', e: '#LIMIT!', d: '#LIMIT!' },
      );

      // 3. TEXTJOIN with large cells/delimiter -> #LIMIT!
      assert.deepEqual(
        evalFormula({ A1: bigChunk, A2: bigChunk, A3: bigChunk, A4: bigChunk, A5: bigChunk }, '=TEXTJOIN("-", TRUE, A1:A5)'),
        { t: 'error', e: '#LIMIT!', d: '#LIMIT!' },
      );

      // 4. SUBSTITUTE expanding every char into a long replacement -> #LIMIT!
      assert.deepEqual(
        evalFormula({ A1: 'a'.repeat(3000), B1: 'bbbbbbbb' }, '=SUBSTITUTE(A1, "a", B1)'),
        { t: 'error', e: '#LIMIT!', d: '#LIMIT!' },
      );
      // Single-instance SUBSTITUTE that pushes output past cap -> #LIMIT!
      assert.deepEqual(
        evalFormula({ A1: bigChunk, B1: bigChunk }, '=SUBSTITUTE(CONCAT(A1,A1,A1,A1), "x", B1, 1)'),
        { t: 'error', e: '#LIMIT!', d: '#LIMIT!' },
      );
    });

    it('bounds wildcard SEARCH on 4,096-char non-matching strings without blocking', () => {
      const longNonMatching = 'a'.repeat(4096);
      const t0 = performance.now();
      const res = evalFormula({ A1: longNonMatching }, '=SEARCH("*z", A1)');
      const elapsed = performance.now() - t0;
      assert.deepEqual(res, { t: 'error', e: '#VALUE!', d: '#VALUE!' });
      assert.ok(elapsed < 50, `Wildcard SEARCH took ${elapsed.toFixed(1)} ms (expected < 50 ms)`);

      // Matching wildcard patterns return exact 1-based Excel positions
      assert.deepEqual(evalFormula({ A1: 'abcz' }, '=SEARCH("*z", A1)'), { t: 'number', v: 1, d: '1' });
      assert.deepEqual(evalFormula({ A1: 'abXd' }, '=SEARCH("b?d", A1)'), { t: 'number', v: 2, d: '2' });
      assert.deepEqual(evalFormula({ A1: 'xxa*byy' }, '=SEARCH("a~*b", A1)'), { t: 'number', v: 3, d: '3' });
      // Tight step cap interrupts pathological SEARCH cleanly with #LIMIT!
      const snap = createEmptySnapshot(2, 2);
      snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = longNonMatching;
      const target = cellKey(snap.rows[0]!, snap.cols[1]!);
      snap.cells[target] = a1ToCanonical('=SEARCH("*z", A1)', snap.rows, snap.cols);
      const capped = evaluateSheet(snap, { maxSteps: 20 });
      assert.deepEqual(capped.values[target], { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });
    });
  });
});
