/**
 * Shows results side by side. Each side is one result file or several runs of one version, joined with commas.
 *
 *   pnpm exec tsx scripts/load-test/compare.mts a.json b.json
 *   pnpm exec tsx scripts/load-test/compare.mts a1.json,a2.json,a3.json b1.json,b2.json,b3.json
 *   pnpm exec tsx scripts/load-test/compare.mts a1.json,a2.json,a3.json          the spread of one version
 *
 * With several runs a side shows the median and, in brackets, the spread: highest less lowest, in percent of the
 * median. A star marks a difference larger than the spread: no run of one side is within the runs of the other.
 */
import { readFileSync } from 'node:fs';
import { changePercent, flattenNumbers, rangesApart, round, spread } from './stats.mjs';

const DETAILS = ['requestList', 'topStatements', 'errorList'];
type Result = { format: string; label: string; seed: number; secondsPerPhase: number; phases: Record<string, Record<string, unknown>> };

function read(file: string): Result {
  const result = JSON.parse(readFileSync(file, 'utf8')) as Result;
  if (result.format !== 'deft.load_test.v1') throw new Error(`${file} is not a result of this load test`);
  return result;
}
const sides = process.argv.slice(2).map((files) => files.split(',').map(read));
if (sides.length < 1 || sides.length > 2) throw new Error('Usage: compare.mts <result.json[,...]> [<result.json[,...]>]');
const settings = new Set(sides.flat().map(({ seed, secondsPerPhase }) => `${seed}/${secondsPerPhase}`));
if (settings.size > 1) throw new Error('The results were made with different --seed or --seconds');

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
const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
for (const row of rows) console.log(row.map((value, column) => (column < 2 ? value.padEnd(widths[column]!) : value.padStart(widths[column]!))).join('  ').trimEnd());
