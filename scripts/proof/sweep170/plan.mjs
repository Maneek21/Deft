// Reads sweep170.json, checks every value and prints the matrix of the sweep: the still jobs and the film jobs,
// all on one commit.
//   node sweep170/plan.mjs           in the workflow (writes GITHUB_OUTPUT)
//   node sweep170/plan.mjs --print   on a laptop: the jobs and their shot counts, nothing else
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { names } from '../look170/pages.mjs';
import { FILMS, GROUPS, filmJobs, notPossible, shard } from './expect.mjs';

const ask = JSON.parse(fs.readFileSync(new URL('../sweep170.json', import.meta.url), 'utf8'));
const stop = (why) => { console.error(`sweep170.json: ${why}`); process.exit(1); };
const print = process.argv.includes('--print');

if (!/^[a-z0-9-]{1,24}$/.test(ask.name ?? '')) stop('the name is 1 to 24 lower-case letters, digits and dashes');
if (!/^[0-9a-f]{40}$/.test(ask.commit ?? '')) stop('the commit is a full 40-character id');
const groups = ask.groups ?? GROUPS;
for (const g of groups) if (!GROUPS.includes(g)) stop(`unknown group ${String(g).slice(0, 40)}`);
const only = ask.only_pages ?? null;
if (only) for (const p of only) if (!names.has(p)) stop(`unknown page ${String(p).slice(0, 40)}`);
const films = ask.films ?? FILMS;
for (const f of films) if (!FILMS.includes(f)) stop(`unknown film ${String(f).slice(0, 40)}`);
const budget = ask.budget ?? 480;
if (!Number.isInteger(budget) || budget < 20 || budget > 900) stop('the budget is 20 to 900 shots a job');

if (!print) {
  const real = execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/commits/${ask.commit}`, '--jq', '.sha'], { encoding: 'utf8' }).trim();
  if (real !== ask.commit) stop('the commit is not on GitHub');
}
const jobs = [...shard({ name: ask.name, commit: ask.commit, groups, only, budget }), ...filmJobs({ name: ask.name, commit: ask.commit, films })];
if (jobs.length > 60) stop(`${jobs.length} jobs is too many; raise the budget`);
const skipped = only ? [] : notPossible(groups);
const total = jobs.filter((j) => j.kind === 'base').reduce((n, j) => n + j.planned_shots, 0);
const lines = [
  `${ask.name} on ${ask.commit.slice(0, 9)}: ${jobs.length} jobs, ${total} stills planned, ${films.length} films x 2 sizes`,
  ...jobs.map((j) => `  ${j.name.padEnd(12)} ${j.kind === 'film' ? `film ${j.journey}` : `${String(j.planned_shots).padStart(4)} stills, ${j.pages.length} pages, ${j.devices.join('+')}, as ${j.as.join('+')}`}`),
  `pages that cannot be shot here: ${skipped.length}`,
];
console.log(lines.join('\n'));
if (print) process.exit(0);
fs.appendFileSync(process.env.GITHUB_OUTPUT, `commit=${ask.commit}\nname=${ask.name}\njobs=${JSON.stringify(jobs)}\nskipped=${JSON.stringify(skipped)}\n`);
