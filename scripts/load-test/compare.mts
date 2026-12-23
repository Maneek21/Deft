/**
 * Shows results side by side. Each side is one result file or several runs of one version, joined with commas.
 *
 *   pnpm exec tsx scripts/load-test/compare.mts a.json b.json
 *   pnpm exec tsx scripts/load-test/compare.mts a1.json,a2.json,a3.json b1.json,b2.json,b3.json
 *   pnpm exec tsx scripts/load-test/compare.mts a1.json,a2.json,a3.json          the spread of one version
 *   pnpm exec tsx scripts/load-test/compare.mts long-a.json [long-b.json]                 a table per minute of --mixed runs
 *
 * With several runs a side shows the median and, in brackets, the spread: highest less lowest, in percent of the
 * median. A star marks a difference larger than the spread: no run of one side is within the runs of the other.
 */
import { readFileSync } from 'node:fs';
import { MIXED_FORMAT } from './mixed.mjs';
import { minuteTable, type MixedResult } from './minute-table.mjs';
import { changePercent, flattenNumbers, rangesApart, round, spread } from './stats.mjs';

const DETAILS = ['requestList', 'topStatements', 'errorList'];
type Result = { format: string; label: string; seed: number; people: number; secondsPerPhase: number; phases: Record<string, Record<string, unknown>> };

const files = process.argv.slice(2).map((side) => side.split(','));
if (files.length < 1 || files.length > 2) throw new Error('Usage: compare.mts <result.json[,...]> [<result.json[,...]>]');
const all = files.map((side) => side.map((file) => ({ file, ...JSON.parse(readFileSync(file, 'utf8')) as Result })));

const print = (rows: readonly string[][], left: number) => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  for (const row of rows) console.log(row.map((value, column) => (column < left ? value.padEnd(widths[column]!) : value.padStart(widths[column]!))).join('  ').trimEnd());
};

if (all.flat().some(({ format }) => format === MIXED_FORMAT)) {
  if (all.some((side) => side.length > 1) || all.flat().some(({ format }) => format !== MIXED_FORMAT)) throw new Error('Compare a --mixed result with one other --mixed result');
  const { notes, rows } = minuteTable(all.map(([result]) => result as unknown as MixedResult));
  for (const note of notes) console.log(note);
  print(rows, 1);
  process.exit();
}

for (const { file, format } of all.flat()) if (format !== 'deft.load_test.v1') throw new Error(`${file} is not a result of this load test`);
const sides: Result[][] = all;
const settings = new Set(sides.flat().map(({ seed, secondsPerPhase, people }) => `${seed}/${secondsPerPhase}/${people}`));
if (settings.size > 1) throw new Error('The results were made with different --seed, --seconds or --people');

const figures = (results: Result[], phase: string) => results.map((result) => flattenNumbers(Object.fromEntries(
  Object.entries(result.phases[phase] ?? {}).filter(([key]) => !DETAILS.includes(key)))));
const cell = (values: ReturnType<typeof spread>, runs: number) => {
  if (!values) return '-';
  const middle = String(round(values.median, 2));
  return runs > 1 ? `${middle} (${values.percent === null ? '-' : `${round(values.percent, 0)}%`})` : middle;
};

const rows: string[][] = [['phase', 'figure', ...sides.map((side, index) => `${'AB'[index]}: ${side[0]!.label}`), ...(sides.length > 1 ? ['change', ''] : [])]];
for (const phase of new Set(sides.flat().flatMap(({ phases }) => Object.keys(phases)))) {
  const maps = sides.map((side) => figures(side, phase));
  for (const name of new Set(maps.flat().flatMap((map) => [...map.keys()]))) {
    const spreads = maps.map((runs) => spread(runs.flatMap((map) => map.get(name) ?? [])));
    const [a, b] = spreads;
    const change = a && b ? changePercent(a.median, b.median) : null;
    const several = sides.length === 2 && sides.every((side) => side.length > 1);
    rows.push([phase, name, ...spreads.map((values, index) => cell(values, sides[index]!.length)), ...(sides.length > 1
      ? [change === null ? '-' : `${change > 0 ? '+' : ''}${round(change, 0)}%`, several && a && b && rangesApart(a, b) ? '*' : ''] : [])]);
  }
}
print(rows, 2);
