// One daily standup per stack, made at the same point in both jobs (right after the seed), then put at a
// fixed clock time. Without this the scheduled scan posts it at its first tick after sign-up, part way
// through the seed, so the two themes got different standups.
// Usage: node standup.mjs --base <url> --state <state.json>
import fs from 'node:fs';
import path from 'node:path';
import { sharedSession } from './lib/api.mjs';
import { people, PASSWORD } from './people.mjs';
import { clearStandup, pinStandup, sql, anchors } from './lib/clock.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const standupCount = () => Number(sql("SELECT count(*) FROM messages WHERE content LIKE '**Daily standup**%' AND is_deleted = false;"));

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base', 'https://localhost:8443');
const state = JSON.parse(fs.readFileSync(path.resolve(arg('state')), 'utf8'));
state.password = PASSWORD;
const nadia = sharedSession(state, BASE, 'nadia', people.nadia);

// A morning's work at fixed times inside the 24 h window, so the standup lists real work in both themes.
const WORK = [
  ['Runbook: probe flapping', 'done', 55],
  ['Pricing page for 2.0', 'done', 40],
  ['Quiet hours setting is hard to find', 'in_progress', 25],
  ['Launch blog post', 'in_progress', 10],
];
const standupAt = anchors().standup.getTime();
for (const [title, status, minutesBefore] of WORK) {
  const t = state.ids.tasks[title];
  if (!t) { console.log(`no seeded task for one of the standup changes; stopping`); process.exit(1); }
  await nadia.patch(`/api/tasks/${t.id}`, { status });
  const at = `'${new Date(standupAt - minutesBefore * 60_000).toISOString()}'::timestamptz`;
  const id = `'${String(t.id).replace(/'/g, "''")}'`;
  sql(`BEGIN; UPDATE task_activity SET created_at = ${at} WHERE task_id = ${id} AND created_at > now() - interval '10 minutes'; UPDATE tasks SET updated_at = ${at} WHERE id = ${id}; COMMIT;`);
}
console.log(`${WORK.length} task changes set to fixed times before the standup`);

let made = null;
for (let attempt = 1; attempt <= 4 && !made; attempt += 1) {
  clearStandup();
  const r = await nadia.post('/api/dashboard/standup', {}).catch((e) => ({ failed: e.status ?? String(e.message).slice(0, 80) }));
  // A scan that started before the clear could still land a second copy: wait a moment and count.
  if (r?.standup && r.already_existed === false) { await wait(8000); if (standupCount() === 1) made = r; else console.log(`standup attempt ${attempt}: ${standupCount()} copies; trying again`); continue; }
  else console.log(`standup attempt ${attempt}: ${r?.failed ? `status ${r.failed}` : 'the scheduled scan got there first'}; trying again`);
}
if (!made) { console.log('could not make the standup at a fixed point'); process.exit(1); }
const moved = pinStandup();
console.log(`standup made by ${made.standup.generator}; ${moved} message(s) set to the fixed standup time`);
