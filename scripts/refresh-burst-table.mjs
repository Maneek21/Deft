// Builds the before/after table for the refresh-burst evidence from the
// results.json files the burst runs wrote. Usage:
//   node scripts/refresh-burst-table.mjs <before results.json> <after results.json> [<forced-429 results.json>]
import { readFile } from 'node:fs/promises';

const [beforePath, afterPath, forcedPath] = process.argv.slice(2);
if (!beforePath || !afterPath) throw new Error('before and after results are required');
const load = async (file) => (file ? JSON.parse(await readFile(file, 'utf8')) : null);
const runs = [
  ['Before (shared 10/min per address)', await load(beforePath)],
  ['After (10/min per session, 300/min per address)', await load(afterPath)],
  ['After, forced 429s (address ceiling lowered to 6/min)', await load(forcedPath)],
].filter(([, run]) => run);

const rows = [
  ['People opening Deft at once, one address', (t) => t.people],
  ['Refresh requests', (t) => t.refreshCalls],
  ['Refresh requests answered 429', (t) => t.refresh429],
  ['Most refresh requests from one screen', (t) => t.maxRefreshCallsOnePerson],
  ['Screens that reached the workspace', (t) => `${t.usable} of ${t.people}`],
  ['Slowest screen to reach the workspace (s)', (t) => t.slowestUsableSeconds],
  ['Screens that showed full-page "Reconnecting to Deft"', (t) => t.reconnectScreens],
  ['Longest full-page reconnect screen (s)', (t) => t.longestReconnectSeconds],
  ['People sent to sign-in', (t) => t.signedOut],
];

const lines = [];
lines.push('## Refresh burst: before and after', '');
lines.push(`| | ${runs.map(([label]) => label).join(' | ')} |`);
lines.push(`|---|${runs.map(() => '---').join('|')}|`);
for (const [label, value] of rows) lines.push(`| ${label} | ${runs.map(([, run]) => value(run.totals)).join(' | ')} |`);
lines.push('', `Observation window: ${runs.map(([label, run]) => `${label}: ${run.windowSeconds} s`).join('; ')}.`);
for (const [label, run] of runs) {
  lines.push('', `### ${label}`, '', '| Person | Refresh requests (429) | Full-page reconnect | Quiet status | Sent to sign-in | Usable after (s) |', '|---|---|---|---|---|---|');
  for (const p of run.people) {
    lines.push(`| ${p.name} | ${p.refreshCalls} (${p.refresh429}) | ${p.reconnectScreenSeen ? p.reconnectScreenSeconds + ' s' : 'never'} | ${p.quietStatusSeen ? 'shown' : '-'} | ${p.signedOut ? 'yes' : 'no'} | ${p.usableAfterSeconds ?? 'never'} |`);
  }
}
console.log(lines.join('\n'));
