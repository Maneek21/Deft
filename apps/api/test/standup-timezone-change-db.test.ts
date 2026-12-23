/**
 * The daily standup when the workspace's time zone changes: the next scan
 * uses the new zone, and every calendar day there has one standup, also on
 * the day of the change and on days when the clocks change.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/standup-timezone-change-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

process.env.ANTHROPIC_API_KEY = '';
const { generateDailyStandup } = await import('../src/lib/standup-automation.js');
const { postDueStandups } = await import('../src/workers/handlers/standup-generate.js');
const { localClockAt } = await import('../src/lib/automation-schedule.js');
const { closeDb } = await import('../src/lib/db.js');

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url });
const made: Array<{ org: string; owner: string }> = [];

async function workspace(timezone: string, createdAt = '2037-01-01T00:00:00') {
  const w = { org: randomUUID(), owner: randomUUID() };
  made.push(w);
  await c.query('INSERT INTO orgs(id,name,slug,timezone,created_at) VALUES($1,$1,$1,$2,$3)', [w.org, timezone, createdAt]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@zone.test',$1)`, [w.owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), w.org, w.owner]);
  await c.query(`INSERT INTO spaces(id,org_id,name,type,is_default,created_by) VALUES($1,$2,'general','public',true,$3)`, [randomUUID(), w.org, w.owner]);
  return w;
}
const HOUR = 3_600_000;
const zone = (org: string, timezone: string) => c.query('UPDATE orgs SET timezone=$2 WHERE id=$1', [org, timezone]);
/** Scans every half hour from `from` to before `to`, changing the zone where told to, and answers when each standup was posted. */
async function scan(org: string, from: string, to: string, changes: Record<string, string> = {}) {
  const posted: string[] = [];
  for (let at = Date.parse(from); at < Date.parse(to); at += HOUR / 2) {
    const now = new Date(at);
    const change = changes[now.toISOString().slice(0, 16)];
    if (change) await zone(org, change);
    const before = (await c.query('SELECT count(*)::int n FROM standups WHERE org_id=$1', [org])).rows[0].n;
    await postDueStandups(now, [org]);
    const after = (await c.query('SELECT count(*)::int n FROM standups WHERE org_id=$1', [org])).rows[0].n;
    assert.ok(after - before <= 1, `one at a time at ${now.toISOString()}`);
    if (after > before) posted.push(now.toISOString().slice(0, 16));
  }
  const messages = (await c.query(`SELECT count(*)::int n FROM messages WHERE org_id=$1 AND content LIKE '**Daily standup**%'`, [org])).rows[0].n;
  assert.equal(messages, (await c.query('SELECT count(*)::int n FROM standups WHERE org_id=$1', [org])).rows[0].n);
  return posted;
}
const daysIn = (timezone: string, posted: string[]) => posted.map((at) => localClockAt(new Date(`${at}:00Z`), timezone)!.dateKey);

before(async () => { if (!skip) await c.connect(); });
after(async () => {
  if (skip) return closeDb();
  for (const w of made) {
    for (const table of ['messages', 'standups', 'automation_runs']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]);
    await c.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [w.org]);
    for (const table of ['spaces', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]);
    await c.query('DELETE FROM orgs WHERE id=$1', [w.org]);
    await c.query('DELETE FROM users WHERE id=$1', [w.owner]);
  }
  await c.end();
  await closeDb();
});

// Around 10 March 2037. Each: the old zone, the new one, the moment of the change, and when standups are posted from the 9th to the 12th. (In Los Angeles the first scan, at 00:00 UTC, still catches up the 8th.)
const CASES: Array<[string, string, string, string, string[]]> = [
  ['east, before today’s standup, already past 09:00 there', 'UTC', 'Asia/Tokyo', '2037-03-10T05:00',
    ['2037-03-09T09:00', '2037-03-10T05:00', '2037-03-11T00:00', '2037-03-12T00:00']],
  ['east, after today’s standup', 'UTC', 'Asia/Kolkata', '2037-03-10T12:00',
    ['2037-03-09T09:00', '2037-03-10T09:00', '2037-03-11T03:30', '2037-03-12T03:30']],
  ['west, after today’s standup', 'UTC', 'America/Los_Angeles', '2037-03-10T10:00',
    ['2037-03-09T09:00', '2037-03-10T09:00', '2037-03-11T16:00', '2037-03-12T16:00']],
  ['west, before today’s standup', 'UTC', 'America/Los_Angeles', '2037-03-10T08:00',
    ['2037-03-09T09:00', '2037-03-10T16:00', '2037-03-11T16:00', '2037-03-12T16:00']],
  ['far west: the date there was still the day before', 'Asia/Tokyo', 'America/Los_Angeles', '2037-03-10T04:00',
    ['2037-03-09T00:00', '2037-03-10T00:00', '2037-03-10T16:00', '2037-03-11T16:00', '2037-03-12T16:00']],
  ['far east, just after today’s standup: that one was already tomorrow’s there', 'America/Los_Angeles', 'Asia/Tokyo', '2037-03-10T16:30',
    ['2037-03-09T00:00', '2037-03-09T16:00', '2037-03-10T16:00', '2037-03-12T00:00']],
  ['far east, just before today’s standup', 'America/Los_Angeles', 'Asia/Tokyo', '2037-03-10T15:00',
    ['2037-03-09T00:00', '2037-03-09T16:00', '2037-03-11T00:00', '2037-03-12T00:00']],
];
for (const [name, from, to, at, expected] of CASES) {
  test(`a change of zone: ${name}`, { skip }, async () => {
    const { org } = await workspace(from);
    const posted = await scan(org, '2037-03-09T00:00:00Z', '2037-03-12T20:00:00Z', { [at]: to });
    assert.deepEqual(posted, expected);
    const days = daysIn(to, posted.filter((time) => time >= at));
    assert.equal(new Set(days).size, days.length, 'no day there has two');
  });
}

test('changing back and forth posts one standup a day', { skip }, async () => {
  const { org } = await workspace('UTC');
  const posted = await scan(org, '2037-03-10T00:00:00Z', '2037-03-11T00:00:00Z',
    { '2037-03-10T10:00': 'America/Los_Angeles', '2037-03-10T17:00': 'UTC', '2037-03-10T18:00': 'Europe/Paris' });
  assert.deepEqual(posted, ['2037-03-10T09:00']);
});

test('one standup a day, at 09:00, across both clock changes', { skip }, async () => {
  // New York: 8 March and 1 November 2037. Cairo's spring change skips midnight itself.
  for (const [timezone, from, to, expected] of [
    ['America/New_York', '2037-03-07T05:00:00Z', '2037-03-10T04:00:00Z', ['2037-03-07T14:00', '2037-03-08T13:00', '2037-03-09T13:00']],
    ['America/New_York', '2037-10-31T04:00:00Z', '2037-11-03T05:00:00Z', ['2037-10-31T13:00', '2037-11-01T14:00', '2037-11-02T14:00']],
    ['Africa/Cairo', '2037-04-22T22:00:00Z', '2037-04-25T21:00:00Z', ['2037-04-23T07:00', '2037-04-24T06:00', '2037-04-25T06:00']],
  ] as const) {
    const { org } = await workspace(timezone);
    assert.deepEqual(await scan(org, from, to), expected, timezone);
  }
});

test('a change of zone on the day the clocks change', { skip }, async () => {
  const { org } = await workspace('UTC');
  assert.deepEqual(await scan(org, '2037-03-08T00:00:00Z', '2037-03-09T20:00:00Z', { '2037-03-08T08:00': 'America/New_York' }),
    ['2037-03-08T13:00', '2037-03-09T13:00']);
});

test('a scan that started before the change follows the new zone', { skip }, async () => {
  const { org } = await workspace('UTC');
  // The scan read UTC and found the standup due; the workspace is in Los Angeles by the time it is its turn.
  await zone(org, 'America/Los_Angeles');
  const early = await generateDailyStandup({ orgId: org, now: new Date('2037-03-10T09:05:00Z'), whenDue: true });
  assert.equal(early.standup, null);
  assert.ok((await generateDailyStandup({ orgId: org, now: new Date('2037-03-10T16:05:00Z'), whenDue: true })).standup);
});

test('scans at the same moment as a change post one standup', { skip }, async () => {
  for (let round = 0; round < 5; round += 1) {
    // Just past 09:00 in both: on the 10th in Honolulu, on the 11th on Kiritimati.
    const now = new Date('2037-03-10T19:05:00Z');
    const { org } = await workspace('Pacific/Honolulu');
    await Promise.all([postDueStandups(now, [org]), zone(org, 'Pacific/Kiritimati'), postDueStandups(now, [org]), generateDailyStandup({ orgId: org, now, whenDue: true })]);
    assert.equal((await c.query('SELECT count(*)::int n FROM standups WHERE org_id=$1', [org])).rows[0].n, 1);
  }
});

test('a failed run is tried again in the new zone, not doubled', { skip }, async () => {
  const { org } = await workspace('UTC');
  await postDueStandups(new Date('2037-03-10T09:00:00Z'), [org]);
  await c.query('DELETE FROM standups WHERE org_id=$1', [org]);
  await c.query('DELETE FROM messages WHERE org_id=$1', [org]);
  await c.query(`UPDATE automation_runs SET status='failed', result_entity_id=NULL WHERE org_id=$1`, [org]);
  assert.deepEqual(await scan(org, '2037-03-10T10:00:00Z', '2037-03-11T00:00:00Z', { '2037-03-10T10:00': 'America/New_York' }), ['2037-03-10T13:00']);
  assert.equal((await c.query('SELECT count(*)::int n FROM automation_runs WHERE org_id=$1', [org])).rows[0].n, 1);
});

test('a run tried again counts for the day it was tried on, also after another change of zone', { skip }, async () => {
  for (const status of ['failed', 'gathering_context']) {
    const { org } = await workspace('UTC');
    const run = async () => (await c.query(`SELECT scheduled_for, context->>'date_key' AS day FROM automation_runs WHERE org_id=$1`, [org])).rows;
    await postDueStandups(new Date('2037-03-10T09:00:00Z'), [org]);
    await c.query('DELETE FROM standups WHERE org_id=$1', [org]);
    await c.query('DELETE FROM messages WHERE org_id=$1', [org]);
    await c.query(`UPDATE automation_runs SET status=$2, result_entity_id=NULL, updated_at='2020-01-01' WHERE org_id=$1`, [org, status]);
    // 09:00 and 20:00 UTC are one day in Paris and two in Tokyo.
    await zone(org, 'Europe/Paris');
    const again = new Date('2037-03-10T20:00:00Z');
    await postDueStandups(again, [org]);
    const taken = await run();
    assert.deepEqual(taken.map((row) => [new Date(row.scheduled_for).getTime(), row.day]), [[again.getTime(), '2037-03-10']], status);
    assert.deepEqual(await scan(org, '2037-03-10T20:30:00Z', '2037-03-12T12:00:00Z', { '2037-03-10T20:30': 'Asia/Tokyo' }), ['2037-03-12T00:00'], status);
  }
});
