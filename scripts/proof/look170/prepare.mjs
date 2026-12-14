// With the app stopped: puts everything the seed just made at fixed clock
// times, holds back background jobs, then makes two exact copies of the
// database and of the uploaded files, one per side.
// Also signs the people in for the camera: the seed's own sessions, with an
// access token that lasts for the whole run (so no page renews it mid-picture).
// Usage: node look170/prepare.mjs --private <dir> --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { sql } from '../lib/clock.mjs';
import { storyTime } from './time.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const PRIVATE = path.resolve(arg('private'));
const OUT = path.resolve(arg('out'));
const state = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'state.json'), 'utf8'));
const story = storyTime();

// Anything stamped between the start of the seed and now moves, in order, to
// the half hour before the pictures' clock. Sign-in, job and migration tables keep real times, and so do receipts: their time is part of what was signed.
const from = new Date(Date.parse(state.startedAt) - 120_000).toISOString();
const notes = sql(`SET TIME ZONE 'UTC'; SET session_replication_role = replica; SET client_min_messages = notice;
CREATE TEMP TABLE look_skipped(t text, why text);
DO $$
DECLARE r record; c text; sets text; lo timestamptz := '${from}'; hi timestamptz := now() + interval '10 seconds';
  a timestamptz := '${story.toISOString()}'::timestamptz - interval '35 minutes'; span float8 := 30 * 60; w float8;
BEGIN
  w := extract(epoch FROM hi - lo);
  FOR r IN SELECT c.table_name t, array_agg(c.column_name::text) cols FROM information_schema.columns c
    JOIN information_schema.tables b ON b.table_schema = c.table_schema AND b.table_name = c.table_name AND b.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.data_type LIKE 'timestamp%' AND c.is_generated = 'NEVER'
      AND c.table_name !~ '(session|two_step|seat|job_queue|migration|token|invite|lease|consent|^action_receipts$)'
    GROUP BY c.table_name
  LOOP
    sets := '';
    FOREACH c IN ARRAY r.cols LOOP
      sets := sets || CASE WHEN sets = '' THEN '' ELSE ', ' END || format('%1$I = CASE WHEN %1$I BETWEEN %2$L AND %3$L THEN %4$L::timestamptz + make_interval(secs => extract(epoch FROM %1$I::timestamptz - %2$L::timestamptz) * %5$s) ELSE %1$I END', c, lo, hi, a, span / w);
    END LOOP;
    BEGIN EXECUTE format('UPDATE %I SET %s', r.t, sets);
    EXCEPTION WHEN OTHERS THEN INSERT INTO look_skipped VALUES (r.t, SQLERRM); END;
  END LOOP;
END $$;
UPDATE job_queue SET run_at = now() + interval '1 year' WHERE status = 'pending';
SELECT t || ': ' || why FROM look_skipped;`);
fs.writeFileSync(path.join(OUT, 'fixed-times.json'), JSON.stringify({ clock: story.toISOString(), tables_kept_at_real_times: notes.split('\n').filter(Boolean) }, null, 2));
console.log(`clock ${story.toISOString()}; tables not moved: ${notes || 'none'}`);

for (const side of ['before', 'after']) {
  execFileSync('psql', ['-h', 'localhost', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-c', `CREATE DATABASE look_${side} TEMPLATE deft_proof;`], { env: { ...process.env, PGPASSWORD: 'postgres' }, stdio: 'inherit' });
  execFileSync('sudo', ['cp', '-a', path.join(PRIVATE, 'uploads-seed'), path.join(PRIVATE, `uploads-${side}`)], { stdio: 'inherit' });
}

const env = Object.fromEntries(fs.readFileSync(path.join(PRIVATE, 'app.env'), 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const part = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const signed = (claims, secret) => { const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`; return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`; };
const iat = Math.floor(Date.now() / 1000);
const tokens = {};
for (const [key, s] of Object.entries(state.sessions)) {
  if (!s.access) continue;
  const claims = JSON.parse(Buffer.from(s.access.split('.')[1], 'base64url').toString('utf8'));
  tokens[key] = {
    access: signed({ ...claims, jti: randomUUID(), iat, exp: iat + 2 * 86400, purpose: 'web-access' }, env.JWT_SECRET),
    refresh: signed({ ...claims, jti: randomUUID(), iat, exp: iat + 20 * 86400, purpose: 'web-refresh' }, env.JWT_REFRESH_SECRET),
  };
}
fs.writeFileSync(path.join(PRIVATE, 'look-tokens.json'), JSON.stringify(tokens));
