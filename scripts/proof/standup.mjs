// One daily standup per stack, made at the same point in both jobs (right after the seed), then put at a
// fixed clock time. Without this the scheduled scan posts it at its first tick after sign-up, part way
// through the seed, so the two themes got different standups.
// Usage: node standup.mjs --base <url> --state <state.json>
import fs from 'node:fs';
import path from 'node:path';
import { sharedSession } from './lib/api.mjs';
import { people, PASSWORD } from './people.mjs';
import { clearStandup, pinStandup, sql } from './lib/clock.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const standupCount = () => Number(sql("SELECT count(*) FROM messages WHERE content LIKE '**Daily standup**%' AND is_deleted = false;"));

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base', 'https://localhost:8443');
const state = JSON.parse(fs.readFileSync(path.resolve(arg('state')), 'utf8'));
state.password = PASSWORD;
const nadia = sharedSession(state, BASE, 'nadia', people.nadia);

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
