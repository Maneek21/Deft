// One job's manifest: a row per file it was meant to make, taken or not, and why not.
//   node sweep170/manifest.mjs --out <dir>   (env JOB, GITHUB_RUN_ID)
// Writes <dir>/manifest.json and <dir>/manifest-summary.txt. sweep170/collect.mjs joins the jobs.
import fs from 'node:fs';
import path from 'node:path';
import { rows as routes } from '../look170/pages.mjs';
import { PERSON, expected, groupsOf } from './expect.mjs';

export const COLUMNS = ['sweep', 'job', 'kind', 'name', 'view', 'group', 'groups', 'device', 'mode', 'person', 'person_name', 'commit', 'run_id', 'status', 'reason', 'notes', 'errors', 'file'];
export const artifactOf = (job) => `sweep170-${job.sweep}-${job.name}`;
const routeOf = new Map(routes.map((r) => [r.name, r]));

const row = (job, runId, v) => ({
  sweep: job.sweep, job: job.name, kind: job.kind === 'film' ? 'film' : 'still', group: job.kind === 'film' ? 'films' : job.page_group[v.name] ?? '',
  groups: job.kind === 'film' ? '' : groupsOf(v.name).join('|'), person_name: PERSON[v.person] ?? '', commit: job.commit, run_id: String(runId ?? ''),
  view: job.kind === 'film' ? 'film' : 'screen', reason: '', notes: '', errors: 0, file: '', ...v,
});

// The rows for the stills of a job that never wrote its results: every planned shot, not taken.
export function unfinished(job, runId, why) {
  if (job.kind === 'film') return job.devices.map((device) => row(job, runId, { name: job.journey, device, mode: job.modes[0], person: 'owner', status: 'not taken', reason: why }));
  return expected(job).map((e) => row(job, runId, { name: e.page, device: e.device, mode: e.mode, person: e.as, status: e.skip ? 'skipped' : 'not taken', reason: e.skip ?? why }));
}

export function build(job, out, runId) {
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')); } catch { return null; } };
  const art = artifactOf(job);
  const list = []; const errors = [];
  if (job.kind === 'film') {
    const played = read('journey.json');
    if (!played) return { rows: unfinished(job, runId, 'the film job ended before it wrote journey.json'), errors };
    for (const device of job.devices) {
      const r = played.find((p) => p.device === device);
      const file = `${job.journey}-${device}.webm`;
      const there = fs.existsSync(path.join(out, file));
      const stopped = `${job.journey}-${device}-stopped.png`;
      for (const e of r?.errors ?? []) errors.push({ id: `${job.journey}-${device}`, error: e });
      list.push(row(job, runId, {
        name: job.journey, device, mode: job.modes[0], person: 'owner', file: there ? `${art}/${file}` : '',
        status: !r || !there ? 'not taken' : r.failed ? 'stopped' : 'taken',
        reason: !r ? 'this size was not played' : !there ? 'no video file was written' : r.failed ? `stopped: ${r.failed}${fs.existsSync(path.join(out, stopped)) ? ` (last frame: ${art}/${stopped})` : ''}` : '',
        notes: JSON.stringify(r?.note ?? {}), errors: r?.errors?.length ?? 0,
      }));
      // U2: one row per approval button clicked under a burst of four notices (sweep170/films.mjs, journey u2).
      if (job.journey === 'u2') {
        const done = r?.note?.u2 ?? [];
        for (const t of done) list.push(row(job, runId, { kind: 'check', name: `U2 ${t.button}`, view: 'click test', group: 'U2', device, mode: job.modes[0], person: 'owner', status: t.result,
          reason: t.reason || (t.reached_before ? '' : `covered before the click by ${t.covered_by}`), notes: JSON.stringify({ card: t.card, label: t.label, notices: t.notices, burst_ms: t.burst_ms, reached_before: t.reached_before }), file: there ? `${art}/${file}` : '' }));
        for (const name of ['Details', 'Review', 'Dismiss'].filter((n) => !done.some((t) => t.button === n))) {
          list.push(row(job, runId, { kind: 'check', name: `U2 ${name}`, view: 'click test', group: 'U2', device, mode: job.modes[0], person: 'owner', status: 'not taken', reason: r?.failed ? `the film stopped first: ${r.failed}` : 'not tested' }));
        }
      }
    }
    return { rows: list, errors };
  }
  const shot = read('base.json');
  if (!shot) return { rows: unfinished(job, runId, 'the job ended before it wrote base.json'), errors };
  const byId = new Map(shot.map((r) => [r.id, r]));
  for (const e of expected(job)) {
    const base = { name: e.page, device: e.device, mode: e.mode, person: e.as };
    if (e.skip) { list.push(row(job, runId, { ...base, status: 'skipped', reason: e.skip })); continue; }
    const r = byId.get(e.id);
    if (!r) { list.push(row(job, runId, { ...base, status: 'not taken', reason: 'the job ended before this shot' })); continue; }
    for (const x of r.errors ?? []) errors.push({ id: e.id, error: x });
    const route = routeOf.get(e.page) ?? {};
    const common = { ...base, errors: r.errors?.length ?? 0 };
    if (r.failed) { list.push(row(job, runId, { ...common, status: 'not taken', reason: `not reached: ${r.failed}` })); continue; }
    if (r.missing) { list.push(row(job, runId, { ...common, status: 'not taken', reason: 'this page does not exist in this commit' })); continue; }
    if (route.redirects) { list.push(row(job, runId, { ...common, status: 'redirect', reason: `a redirect: landed on ${r.landed}${r.redirect_ok ? '' : ` (expected ${route.redirects})`}` })); continue; }
    const notes = [
      ...(r.loaded === false ? ['a loading placeholder was still on screen'] : []), ...(r.same_twice === false ? ['the page kept moving'] : []),
      ...(r.below > 4 ? [`opened ${r.below}px above the newest message`] : []), ...(r.sideways > 0 ? [`scrolls sideways by ${r.sideways}px`] : []),
      ...(r.browser_box ? [`the browser's own box asked: ${r.browser_box}`] : []),
    ].join('; ');
    if (!r.files?.length) { list.push(row(job, runId, { ...common, status: 'not taken', reason: 'no file was written', notes })); continue; }
    for (const f of r.files) list.push(row(job, runId, { ...common, status: 'taken', notes, file: `${art}/base/${f}`, view: f.endsWith('-full.png') ? 'whole page' : 'screen' }));
  }
  return { rows: list, errors };
}

export const counts = (list) => list.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});

// Run as a script (collect.mjs only borrows the functions above).
if (path.basename(process.argv[1] ?? '') === 'manifest.mjs') {
  const out = path.resolve(process.argv[process.argv.indexOf('--out') + 1]);
  const job = JSON.parse(process.env.JOB);
  const made = build(job, out, process.env.GITHUB_RUN_ID);
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ job, ...made }, null, 2));
  const c = counts(made.rows);
  const lines = [
    `${job.sweep} ${job.name} (${job.kind === 'film' ? `film ${job.journey}` : `${job.pages.length} pages`}) on ${job.commit.slice(0, 9)}, run ${process.env.GITHUB_RUN_ID ?? '?'}`,
    `files: ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ')}; errors in the browser: ${made.errors.length}`,
    ...made.rows.filter((r) => !['taken', 'skipped'].includes(r.status)).map((r) => `  ${r.status}: ${r.name} ${r.device} ${r.mode} ${r.person}: ${r.reason}`),
  ];
  fs.writeFileSync(path.join(out, 'manifest-summary.txt'), `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
