/** The table per minute of one or two mixed results. Pure, tested in mixed.test.mts. */
import type { AtCommand, MinuteFigures } from './mixed.mjs';
import { round } from './stats.mjs';

type Figure = number | null;
export type MinuteEntry = MinuteFigures & {
  minute: number; seconds: number;
  api: { cpuSeconds: number; peakMemoryMb: number; databaseConnections: { averageInUse: number; peakInUse: number; peakWaiting: number } } | null;
  database: { cpuSeconds: Figure; peakConnections: Figure };
  jobs: { peakWaiting: Figure; oldestWaitingSeconds: Figure };
};
export type MixedResult = {
  label: string; seed: number; people: number; minutes: number; complete: boolean; incompleteBecause?: string;
  commands: (AtCommand & { startSecond: number; endSecond: number | null; exitCode: number | null })[]; perMinute: MinuteEntry[];
};

const COLUMNS: [string, (entry: MinuteEntry) => Figure | undefined][] = [
  ['requests', ({ requests }) => requests], ['unanswered', ({ unanswered }) => unanswered], ['failed', ({ failed }) => failed],
  ['median ms', ({ milliseconds }) => milliseconds?.all?.p50], ['p95 ms', ({ milliseconds }) => milliseconds?.all?.p95], ['max ms', ({ milliseconds }) => milliseconds?.all?.max],
  ['API cpu s', ({ api }) => api?.cpuSeconds], ['db cpu s', ({ database }) => database.cpuSeconds], ['API MB', ({ api }) => api?.peakMemoryMb],
  ['conn. used', ({ api }) => api?.databaseConnections.averageInUse], ['conn. waiting', ({ api }) => api?.databaseConnections.peakWaiting],
  ['jobs', ({ jobs }) => jobs.peakWaiting], ['oldest job s', ({ jobs }) => jobs.oldestWaitingSeconds],
];

/** One row per minute; with two results a cell holds both, `A | B`. The notes name the results and their commands. */
export function minuteTable(results: readonly MixedResult[]): { notes: string[]; rows: string[][] } {
  if (new Set(results.map(({ seed, people }) => `${seed}/${people}`)).size > 1) throw new Error('The results were made with different --seed or --people');
  const notes = results.flatMap((result, index) => {
    const name = results.length > 1 ? `${'AB'[index]}: ` : '';
    return [
      `${name}${result.label}, ${result.people} people, ${result.perMinute.length} of ${result.minutes} minutes${result.complete ? '' : `, INCOMPLETE: ${result.incompleteBecause}`}`,
      ...result.commands.map(({ command, startSecond, endSecond, exitCode }) => `${name}  ${startSecond} s to ${endSecond === null ? '?' : `${endSecond} s, exit code ${exitCode}`}: ${command}`),
    ];
  });
  const cell = (value: Figure | undefined) => (value === null || value === undefined ? '-' : String(round(value, 2)));
  const length = Math.max(...results.map(({ perMinute }) => perMinute.length));
  const rows = Array.from({ length }, (_, minute) => [String(minute), ...COLUMNS.map(([, figure]) => results
    .map(({ perMinute }) => cell(perMinute[minute] && figure(perMinute[minute]))).join(' | '))]);
  return { notes, rows: [['minute', ...COLUMNS.map(([name]) => name)], ...rows] };
}
