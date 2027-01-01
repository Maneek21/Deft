// Fixed clock times for the base shots, so the light and dark stacks show the same times.
// Talks to the stack's own throwaway database on the runner (never anything else).
import { execFileSync } from 'node:child_process';

const DB = ['-h', 'localhost', '-U', 'postgres', '-d', 'deft_proof', '-v', 'ON_ERROR_STOP=1', '-qAt'];
export function sql(text) {
  return execFileSync('psql', [...DB, '-c', text], { env: { ...process.env, PGPASSWORD: 'postgres' }, encoding: 'utf8' }).trim();
}
const lit = (d) => `'${d.toISOString()}'::timestamptz`;

// Today's anchors (UTC). Runs normally start well after 15:00 UTC; earlier runs fall back to just after midnight.
export function anchors(now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const at = (h, m = 0) => new Date(day.getTime() + (h * 60 + m) * 60_000);
  const late = now.getTime() >= at(15).getTime();
  return { standup: late ? at(9) : at(0, 5), today: late ? at(13) : at(0, 10) };
}

const STANDUP_MESSAGES = "SELECT id FROM messages WHERE metadata->>'automation_run_id' IN (SELECT id FROM automation_runs WHERE kind = 'standup')";

/** Removes the day's scheduled standup (message, standup row and run) so it can be made again at a fixed point. */
export function clearStandup() {
  sql(['BEGIN;',
    `DELETE FROM reactions WHERE message_id IN (${STANDUP_MESSAGES});`,
    `DELETE FROM thread_reads WHERE parent_message_id IN (${STANDUP_MESSAGES});`,
    `DELETE FROM message_versions WHERE message_id IN (${STANDUP_MESSAGES});`,
    `DELETE FROM messages WHERE id IN (${STANDUP_MESSAGES});`,
    "DELETE FROM standups;",
    "DELETE FROM automation_runs WHERE kind = 'standup';",
    'COMMIT;'].join(' '));
}

/** Puts the standup message at today's fixed standup time. Returns how many messages moved. */
export function pinStandup(now = new Date()) {
  const at = lit(anchors(now).standup);
  return Number(sql(`WITH m AS (UPDATE messages SET created_at = ${at}, updated_at = ${at} WHERE id IN (${STANDUP_MESSAGES}) RETURNING 1) SELECT count(*) FROM m;`));
}

/**
 * Messages made after the seed (by earlier takes) move to fixed times today, one minute apart in the order
 * they were made, so later takes show the same clock in both themes. `done` counts messages already moved.
 */
export function pinNewMessages(sinceIso, done, now = new Date()) {
  const base = anchors(now).today.getTime();
  const rows = sql(`SELECT id FROM messages WHERE created_at > '${new Date(sinceIso).toISOString()}'::timestamptz ORDER BY created_at, id;`)
    .split('\n').filter(Boolean);
  if (!rows.length) return done;
  const sets = rows.map((id, i) => {
    const at = lit(new Date(base + (done + i) * 60_000));
    return `UPDATE messages SET created_at = ${at}, updated_at = ${at} WHERE id = '${id.replace(/'/g, "''")}';`;
  });
  sql(['BEGIN;', ...sets, 'COMMIT;'].join(' '));
  return done + rows.length;
}
