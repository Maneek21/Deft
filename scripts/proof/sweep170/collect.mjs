// Joins the manifests of every job of a sweep into one:
//   manifest.json   every row, and the browser errors with the shot they came from
//   manifest.csv    the same rows, one per file
//   summary.txt     the counts, every row not taken, and every browser error
// A job that left no manifest still gets its rows, each "not taken" with the reason.
// Usage: node sweep170/collect.mjs --meta <dir with one folder per job> --out <dir>   (env JOBS, SKIPPED, GITHUB_RUN_ID)
import fs from 'node:fs';
import path from 'node:path';
import { COLUMNS, counts, unfinished } from './manifest.mjs';

const arg = (n) => path.resolve(process.argv[process.argv.indexOf(`--${n}`) + 1]);
const META = arg('meta'); const OUT = arg('out');
const jobs = JSON.parse(process.env.JOBS);
const skipped = JSON.parse(process.env.SKIPPED || '[]');
const runId = process.env.GITHUB_RUN_ID;
fs.mkdirSync(OUT, { recursive: true });

const found = new Map();
for (const dir of fs.existsSync(META) ? fs.readdirSync(META) : []) {
  const f = path.join(META, dir, 'manifest.json');
  if (fs.existsSync(f)) { const m = JSON.parse(fs.readFileSync(f, 'utf8')); found.set(m.job.name, m); }
}
const rows = []; const errors = []; const missingJobs = [];
for (const job of jobs) {
  const m = found.get(job.name);
  if (!m) { missingJobs.push(job.name); rows.push(...unfinished(job, runId, `the job ${job.name} left no manifest (it failed or was cancelled before the end)`)); continue; }
  rows.push(...m.rows);
  errors.push(...m.errors.map((e) => ({ job: job.name, ...e })));
}
// Pages a group lists that this setup cannot show at all.
for (const s of skipped) rows.push({ sweep: jobs[0]?.sweep ?? '', job: '', kind: 'still', name: s.page, view: 'screen', group: s.group, groups: '', device: '', mode: '', person: '', person_name: '', commit: jobs[0]?.commit ?? '', run_id: String(runId ?? ''), status: 'not taken', reason: `not possible here: ${s.reason}`, notes: '', errors: 0, file: '' });

fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ commit: jobs[0]?.commit, run_id: runId, jobs: jobs.map((j) => ({ name: j.name, kind: j.kind, journey: j.journey, pages: j.pages, devices: j.devices, as: j.as, planned_shots: j.planned_shots, finished: found.has(j.name) })), rows, errors }, null, 2));
const csv = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
fs.writeFileSync(path.join(OUT, 'manifest.csv'), `${[COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => csv(r[c])).join(','))].join('\n')}\n`);

const stills = rows.filter((r) => r.kind === 'still'); const films = rows.filter((r) => r.kind === 'film');
const fmt = (c) => Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const byGroup = {};
for (const r of stills) { const g = (byGroup[r.group || '?'] ??= {}); g[r.status] = (g[r.status] ?? 0) + 1; }
const byError = new Map();
for (const e of errors) { if (!byError.has(e.error)) byError.set(e.error, []); byError.get(e.error).push(e.id); }
const lines = [
  `sweep ${jobs[0]?.sweep} on ${jobs[0]?.commit}, run ${runId}`,
  `jobs: ${jobs.length}, finished ${jobs.length - missingJobs.length}${missingJobs.length ? `; NO MANIFEST: ${missingJobs.join(', ')}` : ''}`,
  `stills (files, a whole-page picture counts as a file): ${fmt(counts(stills))}`,
  `films: ${fmt(counts(films))}`,
  `browser errors: ${errors.length} in ${new Set(errors.map((e) => e.id)).size} shots, ${byError.size} different`,
  '', 'by group:',
  ...Object.entries(byGroup).map(([g, c]) => `  ${g}: ${fmt(c)}`),
  '', 'not taken, stopped and redirects:',
  ...rows.filter((r) => !['taken', 'skipped'].includes(r.status)).map((r) => `  ${r.status}: ${r.name}${r.view === 'whole page' ? ' (whole page)' : ''} ${[r.device, r.mode, r.person].filter(Boolean).join(' ')}: ${r.reason}`),
  '', 'browser errors (each different one, with every shot it came from):',
  ...[...byError.entries()].map(([text, ids]) => `  ${text}\n    ${ids.length}x: ${ids.join(', ')}`),
];
fs.writeFileSync(path.join(OUT, 'summary.txt'), `${lines.join('\n')}\n`);
console.log(lines.slice(0, 16).join('\n'));
