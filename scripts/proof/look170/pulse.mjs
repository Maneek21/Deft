// The Team cards on Home come from a stored team pulse that the app makes once a day (its manager-pulse job).
// Pictures of the Team cards need each build to make its own pulse, from its own code. So before a side is shot:
// that side's copy of the company gets the app's own pending manager-pulse job made due now, and the side starts
// again, so the worker's first look at the queue runs it (the pictures keep every other job asleep).
// Nothing here writes a pulse: it only waits, at most 90 s, until the build has written one for the owner.
// Asked for by a page row with "pulse": true, or for every page with PULSE=always.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const STACK = fileURLToPath(new URL('./stack.sh', import.meta.url));
const OWNER_EMAIL = 'nadia@quillmoss.example';
const stack = (...args) => execFileSync('bash', [STACK, ...args], { stdio: 'inherit' });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The database, image and uploads a side runs on (the same as the workflow starts it with).
export function sideOf(side, job) {
  if (side === 'before') return { database: 'look_before', image: `look170:${job.before}`, uploads: 'before' };
  return { database: 'look_after', image: `look170:${job.after}`, uploads: 'after' };
}

export function pulse(side, job) {
  const { database, image, uploads } = sideOf(side, job);
  const q = (text) => execFileSync('psql', ['-h', 'localhost', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', text], { env: { ...process.env, PGPASSWORD: 'postgres' }, encoding: 'utf8' }).trim();
  const mine = `team_data->>'generated_for' = (SELECT id::text FROM users WHERE email = '${OWNER_EMAIL}')`;
  stack('stop');
  const had = Number(q(`SELECT count(*) FROM team_health_snapshots WHERE ${mine};`));
  const due = q("UPDATE job_queue SET run_at = now() - interval '1 minute' WHERE cron_key = 'cron:manager-pulse' AND status = 'pending' RETURNING id;").split('\n').filter(Boolean).length;
  stack('start', image, database, uploads);
  const out = { side, database, jobs_made_due: due, snapshots_before: had };
  if (!due) return { ...out, ran: false, note: 'the app had no pending manager-pulse job to make due' };
  for (let i = 0; i < 45; i += 1) {
    if (Number(q(`SELECT count(*) FROM team_health_snapshots WHERE ${mine};`)) > had) break;
    sleep(2000);
  }
  const latest = q(`SELECT team_data::text FROM team_health_snapshots WHERE ${mine} ORDER BY created_at DESC LIMIT 1;`);
  const data = latest ? JSON.parse(latest) : null;
  const made = Number(q(`SELECT count(*) FROM team_health_snapshots WHERE ${mine};`)) > had;
  return { ...out, ran: made, ...(made ? {} : { note: 'no new pulse for the owner within 90 s' }), cards: (data?.healthCards ?? []).map((c) => c.name), summary: data?.summary ?? null };
}
