// Evidence for the CSV header-row formula fix: the same CSV files imported by the code before the fix
// (packages/sheet-schema/base-src, extracted from the master commit the fix branched from) and by the fix,
// with what each formula cell shows. CI only; see .github/workflows/csv-header-refs-evidence.yml.
// Writes before-after.json and before-after.md to DEFT_EVIDENCE_DIR and exits 1 if the fix is wrong anywhere.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as after from '../packages/sheet-schema/src/index.ts';
import * as before from '../packages/sheet-schema/base-src/index.ts';

type Lib = typeof after;
type Case = { name: string; csv: string; hasHeader: boolean; cells: Array<{ row: number; col: number; expect: number | string }> };

const output = process.env.DEFT_EVIDENCE_DIR;
if (!output) throw new Error('DEFT_EVIDENCE_DIR is required');

const CASES: Case[] = [
  {
    name: 'Order totals (header): Total is Qty x Price of its own row, then a SUM',
    csv: 'Item,Qty,Price,Total\r\nPens,2,3,=B2*C2\r\nPads,4,5,=B3*C3\r\nAll,,,=SUM(D2:D3)\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 3, expect: 6 }, { row: 1, col: 3, expect: 20 }, { row: 2, col: 3, expect: 26 }],
  },
  {
    name: 'Running total (header): each row adds one to the row above',
    csv: 'Step,Value\r\nStart,1\r\nNext,=B2+1\r\nNext,=B3+1\r\n',
    hasHeader: true,
    cells: [{ row: 1, col: 1, expect: 2 }, { row: 2, col: 1, expect: 3 }],
  },
  {
    name: 'Absolute and mixed refs (header): a fixed rate in A2',
    csv: 'Rate,Amount,With rate,Mixed\r\n1.5,10,=B2*$A$2,=$B2+B$2\r\n,20,=B3*$A$2,=$B3+B$2\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 2, expect: 15 }, { row: 1, col: 2, expect: 30 }, { row: 0, col: 3, expect: 20 }, { row: 1, col: 3, expect: 30 }],
  },
  {
    name: 'Reversed and $ ranges (header)',
    csv: 'V,Sum\r\n1,=SUM(A4:A2)\r\n2,=SUM($A$2:$A$4)\r\n3,\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 1, expect: 6 }, { row: 1, col: 1, expect: 6 }],
  },
  {
    name: 'Refs to the header row (header): a single ref (#REF!), a range starting there, a range wholly inside it (an error, kept as #REF! ends)',
    csv: 'Name,Score,Check\r\nA,5,=B1\r\nB,7,=SUM(B1:B3)\r\nC,,=SUM(A1:C1)\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 2, expect: '#REF!' }, { row: 1, col: 2, expect: 12 }, { row: 2, col: 2, expect: '#PARSE!' }],
  },
  {
    name: 'Past the last row (header): a single ref and a range (an error, as for typed formulas)',
    csv: 'V,Ref\r\n1,=A3\r\n2,=A4\r\n3,=SUM(A2:A99)\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 1, expect: 2 }, { row: 1, col: 1, expect: 3 }, { row: 2, col: 1, expect: '#PARSE!' }],
  },
  {
    name: 'A real cycle in the file (header) stays a cycle',
    csv: 'X,Y\r\n=B2,=A2\r\n',
    hasHeader: true,
    cells: [{ row: 0, col: 0, expect: '#CYCLE!' }, { row: 0, col: 1, expect: '#CYCLE!' }],
  },
  {
    name: 'No header: A1 is the first row, as before',
    csv: '1,=A1*10\r\n2,=A2*10\r\n3,=SUM(A1:A3)\r\n',
    hasHeader: false,
    cells: [{ row: 0, col: 1, expect: 10 }, { row: 1, col: 1, expect: 20 }, { row: 2, col: 1, expect: 6 }],
  },
  {
    name: 'No header: a range past the last row (unchanged)',
    csv: '1,=SUM(A1:A9)\r\n',
    hasHeader: false,
    cells: [{ row: 0, col: 1, expect: '#PARSE!' }],
  },
];

function run(lib: Lib, c: Case) {
  const snap = lib.csvToSheetSnapshot(c.csv, { hasHeader: c.hasHeader, importFormulas: true });
  const values = lib.evaluateSheet(snap).values;
  return c.cells.map(({ row, col }) => {
    const key = lib.cellKey(snap.rows[row]!, snap.cols[col]!);
    const value = values[key];
    const shown = !value ? '(empty)' : value.t === 'number' ? value.v : value.t === 'error' ? value.e : value.d;
    return { shown };
  });
}

const fileFormula = (c: Case, row: number, col: number) => {
  const lines = c.csv.split('\r\n');
  return lines[row + (c.hasHeader ? 1 : 0)]!.split(',')[col]!;
};
const a1 = (row: number, col: number) => `${'ABCDEFGHIJ'[col]}${row + 1}`;

const rows: Array<Record<string, unknown>> = [];
const failures: string[] = [];
for (const c of CASES) {
  const old = run(before, c);
  const now = run(after, c);
  c.cells.forEach((cell, i) => {
    const ok = now[i]!.shown === cell.expect;
    if (!ok) failures.push(`${c.name}: sheet ${a1(cell.row, cell.col)} expected ${cell.expect}, the fix shows ${now[i]!.shown}`);
    rows.push({
      case: c.name,
      header: c.hasHeader,
      fileCell: a1(cell.row + (c.hasHeader ? 1 : 0), cell.col),
      formulaInFile: fileFormula(c, cell.row, cell.col),
      expected: cell.expect,
      before: old[i]!.shown,
      after: now[i]!.shown,
      result: ok ? 'pass' : 'FAIL',
    });
  });
}

// The bug must show in the old code (otherwise this table proves nothing), and the no-header numbers must not move.
const headerWrongBefore = rows.filter((r) => r.header && r.before !== r.expected).length;
if (headerWrongBefore === 0) failures.push('The code before the fix got every header case right: the table does not show the bug');
for (const r of rows.filter((r) => !r.header && typeof r.expected === 'number')) {
  if (r.before !== r.after) failures.push(`No-header value moved: ${r.case} ${r.fileCell} before ${r.before}, after ${r.after}`);
}

const esc = (v: unknown) => String(v).replace(/\|/g, '\\|');
const md = [
  '## CSV import with formulas: before and after the fix',
  '',
  `${rows.filter((r) => r.result === 'pass').length} of ${rows.length} cells show the expected value after the fix; ${headerWrongBefore} header-row cells were wrong before it.`,
  '',
  '| Case | Header | File cell | Formula in the file | Expected | Before the fix | After the fix | Result |',
  '|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${esc(r.case)} | ${r.header ? 'yes' : 'no'} | ${r.fileCell} | \`${esc(r.formulaInFile)}\` | ${esc(r.expected)} | ${esc(r.before)} | ${esc(r.after)} | ${r.result} |`),
  '',
  ...(failures.length ? ['**Failures**', '', ...failures.map((f) => `- ${esc(f)}`)] : ['No failures.']),
  '',
].join('\n');

await mkdir(output, { recursive: true });
await writeFile(path.join(output, 'before-after.json'), JSON.stringify({ rows, headerWrongBefore, failures }, null, 2));
await writeFile(path.join(output, 'before-after.md'), md);
console.log(md);
if (failures.length) process.exit(1);
