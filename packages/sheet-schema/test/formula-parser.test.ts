import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  a1ToCanonical,
  canonicalToA1,
  FormulaSyntaxError,
  matchExcelWildcard,
  parseFormula,
  rewriteDeletedRangeEndpoints,
  SHEET_LIMITS,
  shiftFormulaRefs,
} from '../src/index.js';

describe('formula lexer & parser', () => {
  it('parses operator precedence correctly', () => {
    const ast = parseFormula('=1 + 2 * 3 ^ 2 - 4 / 2');
    assert.equal(ast.type, 'binary');
    assert.equal(ast.op, '-');
    assert.equal(ast.left.type, 'binary');
    assert.equal(ast.left.op, '+');
    assert.equal(ast.left.right.type, 'binary');
    assert.equal(ast.left.right.op, '*');
    assert.equal(ast.left.right.right.type, 'binary');
    assert.equal(ast.left.right.right.op, '^');
  });

  it('decodes doubled quotes in string literals', () => {
    const ast = parseFormula('="say ""hello"""');
    assert.deepEqual(ast, { type: 'string', value: 'say "hello"' });
  });

  it('parses postfix percent and unary minus', () => {
    const ast = parseFormula('=-50%');
    assert.equal(ast.type, 'unary');
    assert.equal(ast.op, '-');
    assert.equal(ast.operand.type, 'unary');
    assert.equal(ast.operand.op, '%');
  });

  it('rejects nesting deeper than maxFormulaDepth with #LIMIT! (parens, operator chains, postfix %)', () => {
    const open = '('.repeat(SHEET_LIMITS.maxFormulaDepth + 2);
    const close = ')'.repeat(SHEET_LIMITS.maxFormulaDepth + 2);
    assert.throws(
      () => parseFormula(`=${open}1${close}`),
      (err: unknown) => err instanceof FormulaSyntaxError && err.code === '#LIMIT!',
    );

    // Left-associative binary operator chain deeper than maxFormulaDepth (40 additions)
    const addChain = `=${Array.from({ length: 41 }, () => '1').join('+')}`;
    assert.throws(
      () => parseFormula(addChain),
      (err: unknown) => err instanceof FormulaSyntaxError && err.code === '#LIMIT!',
    );

    // Repeated postfix % chain deeper than maxFormulaDepth (40 percents)
    const pctChain = `=1${'%'.repeat(40)}`;
    assert.throws(
      () => parseFormula(pctChain),
      (err: unknown) => err instanceof FormulaSyntaxError && err.code === '#LIMIT!',
    );

    // Operator chain within limit succeeds (10 additions)
    const okChain = `=${Array.from({ length: 11 }, () => '1').join('+')}`;
    assert.equal(parseFormula(okChain).type, 'binary');
  });

  it('rejects formulas longer than maxFormulaChars with #LIMIT!', () => {
    const huge = `="${'a'.repeat(SHEET_LIMITS.maxFormulaChars + 10)}"`;
    assert.throws(
      () => parseFormula(huge),
      (err: unknown) => err instanceof FormulaSyntaxError && err.code === '#LIMIT!',
    );
  });

  it('parses bare unknown identifiers as #NAME?', () => {
    const ast = parseFormula('=FOOBAR');
    assert.deepEqual(ast, { type: 'error', code: '#NAME?' });
  });
});

describe('stable-ID formula translation & shifting', () => {
  const rows = ['r01', 'r02', 'r03', 'r04'];
  const cols = ['c01', 'c02', 'c03'];

  it('roundtrips A1 <-> canonical stable-ID references including $ anchors', () => {
    const a1 = '=SUM(A1:$B$3) + $C2';
    const canonical = a1ToCanonical(a1, rows, cols);
    assert.equal(canonical, '=SUM(#{r01:c01}:#{!r03:!c02}) + #{r02:!c03}');

    const rowIdx = new Map(rows.map((r, i) => [r, i]));
    const colIdx = new Map(cols.map((c, i) => [c, i]));
    assert.equal(canonicalToA1(canonical, rowIdx, colIdx), a1);
  });

  it('tracks row insertion automatically without rewriting formulas', () => {
    const canonical = a1ToCanonical('=SUM(A2:A4)', rows, cols);
    const afterInsert = ['r01', 'rNEW', 'r02', 'r03', 'r04'];
    const rowIdx = new Map(afterInsert.map((r, i) => [r, i]));
    const colIdx = new Map(cols.map((c, i) => [c, i]));
    assert.equal(canonicalToA1(canonical, rowIdx, colIdx), '=SUM(A3:A5)');
  });

  it('renders deleted references as #REF!', () => {
    const canonical = a1ToCanonical('=B2 + 1', rows, cols);
    const remainingRows = ['r01', 'r03', 'r04'];
    const rowIdx = new Map(remainingRows.map((r, i) => [r, i]));
    const colIdx = new Map(cols.map((c, i) => [c, i]));
    assert.equal(canonicalToA1(canonical, rowIdx, colIdx), '=#REF! + 1');
  });

  it('shifts relative refs on copy/paste while preserving absolute axes', () => {
    assert.equal(shiftFormulaRefs('=A1 + $B1 + C$2 + $D$3', 2, 1, 100, 50), '=B3 + $B3 + D$2 + $D$3');
    assert.equal(shiftFormulaRefs('=A1', -1, 0, 100, 50), '=#REF!');
  });

  it('shrinks range endpoints cleanly on row deletion and emits #REF! when entire range is deleted', () => {
    const cells = {
      'r04:c02': '=SUM(#{r01:c01}:#{r03:c01})',
      'r04:c03': '=SUM(#{r02:c01}:#{r02:c01})',
    };
    const updates = rewriteDeletedRangeEndpoints(cells, rows, new Set(['r01', 'r02']), cols, new Set());
    assert.equal(updates['r04:c02'], '=SUM(#{r03:c01}:#{r03:c01})');
    assert.equal(updates['r04:c03'], '=SUM(#REF!)');
  });
});

describe('Excel wildcard matcher', () => {
  it('supports *, ?, and ~ escapes without regex catastrophic backtracking', () => {
    assert.equal(matchExcelWildcard('hel*ld', 'hello world'), true);
    assert.equal(matchExcelWildcard('c?t', 'cat'), true);
    assert.equal(matchExcelWildcard('c?t', 'cart'), false);
    assert.equal(matchExcelWildcard('a~*b', 'a*b'), true);
    assert.equal(matchExcelWildcard('a~*b', 'axxb'), false);
    assert.equal(matchExcelWildcard('a~~b', 'a~b'), true);
    // ReDoS adversarial pattern must finish instantly
    const t0 = Date.now();
    assert.equal(matchExcelWildcard('*a*a*a*a*a*a*a*c', 'a'.repeat(500) + 'b'), false);
    assert.ok(Date.now() - t0 < 50);
  });
});
