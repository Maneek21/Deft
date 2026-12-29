import { readFileSync } from 'node:fs';

// How long the API test files take, in seconds, on the machines CI runs them on:
// every file from 15 seconds up by name (the middle of five runs, December 2026),
// and what the other files take on average. The numbers only decide which part a
// file goes to. A file without one, or with an old one, still runs once.
const measured = JSON.parse(readFileSync(new URL('./api-test-seconds.json', import.meta.url), 'utf8'));

/** Divides the files so that the parts take about equally long: the longest file
 *  first, each to the part with the least to do so far. The same lists always give
 *  the same parts, and a part keeps the order its files have in the lists. */
export function apiTestParts({ isolated, ordinary }, count, { typical, seconds } = measured) {
  const parts = Array.from({ length: count }, () => ({ seconds: 0, isolated: [], ordinary: [] }));
  const files = Object.entries({ isolated, ordinary })
    .flatMap(([kind, names]) => names.map((name) => ({ kind, name, seconds: seconds[name] ?? typical[kind] })))
    .sort((a, b) => b.seconds - a.seconds);
  for (const file of files) {
    const part = parts.reduce((least, next) => (next.seconds < least.seconds ? next : least));
    part.seconds += file.seconds;
    part[file.kind].push(file.name);
  }
  return parts.map((part) => ({
    seconds: Math.round(part.seconds),
    isolated: isolated.filter((name) => part.isolated.includes(name)),
    ordinary: ordinary.filter((name) => part.ordinary.includes(name)),
  }));
}
