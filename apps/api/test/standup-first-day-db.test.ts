/**
 * A workspace's first day: the scheduled standup is not posted when there is
 * nothing to report, and a workspace created after the standup time has its
 * first standup the next day. A person can still ask for one.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/standup-first-day-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';

process.env.ANTHROPIC_API_KEY = '';
const { generateDailyStandup } = await import('../src/lib/standup-automation.js');
const { handleStandupGenerate } = await import('../src/workers/handlers/standup-generate.js');
const { closeDb } = await import('../src/lib/db.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const made: Array<{ org: string; owner: string }> = [];

async function workspace(createdAt: Date, timezone = 'UTC') {
  const w = { org: randomUUID(), owner: randomUUID(), space: randomUUID() };
  made.push(w);
  await c.query('INSERT INTO orgs(id,name,slug,timezone,created_at) VALUES($1,$1,$1,$2,$3)', [w.org, timezone, createdAt.toISOString().replace('Z', '')]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@first-day.test',$1)`, [w.owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), w.org, w.owner]);
  await c.query(`INSERT INTO spaces(id,org_id,name,type,is_default,created_by) VALUES($1,$2,'general','public',true,$3)`, [w.space, w.org, w.owner]);
  return w;
}
const posted = async (org: string) => ({
  standups: (await c.query('SELECT summary FROM standups WHERE org_id=$1', [org])).rows.length,
  messages: (await c.query(`SELECT id FROM messages WHERE org_id=$1 AND content LIKE '**Daily standup**%'`, [org])).rows.length,
});

before(() => c.connect());
after(async () => {
  for (const w of made) {
    for (const table of ['messages', 'standups', 'automation_runs']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]).catch(() => undefined);
    await c.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [w.org]).catch(() => undefined);
    for (const table of ['spaces', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [w.org]).catch(() => undefined);
    await c.query('DELETE FROM orgs WHERE id=$1', [w.org]).catch(() => undefined);
    await c.query('DELETE FROM users WHERE id=$1', [w.owner]).catch(() => undefined);
  }
  await c.end();
  await closeDb();
});

const NOW = new Date('2037-03-10T09:05:00.000Z');

test('a quiet workspace gets no scheduled standup on its first day, and one on later days', async () => {
  const first = await workspace(new Date('2037-03-10T08:00:00.000Z'));
  const result = await generateDailyStandup({ orgId: first.org, now: NOW });
  assert.equal(result.standup, null);
  assert.deepEqual(await posted(first.org), { standups: 0, messages: 0 });

  const older = await workspace(new Date('2037-03-09T08:00:00.000Z'));
  assert.ok((await generateDailyStandup({ orgId: older.org, now: NOW })).standup);
  assert.deepEqual(await posted(older.org), { standups: 1, messages: 1 });
});

test('the first day is the workspace\'s own calendar day', async () => {
  // 18:31Z on the 9th is already the 10th in Kolkata.
  const w = await workspace(new Date('2037-03-09T18:31:00.000Z'), 'Asia/Kolkata');
  assert.equal((await generateDailyStandup({ orgId: w.org, now: new Date('2037-03-10T03:35:00.000Z') })).standup, null);
  assert.ok((await generateDailyStandup({ orgId: w.org, now: new Date('2037-03-11T03:35:00.000Z') })).standup);
});

test('a first day with something to report has its standup, and a person can ask for one at any time', async () => {
  const busy = await workspace(new Date('2037-03-10T08:00:00.000Z'));
  await c.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,'Hello',$5)`,
    [randomUUID(), busy.org, busy.space, busy.owner, '2037-03-10T08:30:00']);
  assert.ok((await generateDailyStandup({ orgId: busy.org, now: NOW })).standup);

  const asked = await workspace(new Date('2037-03-10T08:00:00.000Z'));
  assert.equal((await generateDailyStandup({ orgId: asked.org, now: NOW })).standup, null);
  assert.ok((await generateDailyStandup({ orgId: asked.org, now: NOW, requestedByUserId: asked.owner })).standup);
});

test('the scheduled scan posts nothing in a workspace created minutes ago', async () => {
  const w = await workspace(new Date());
  await handleStandupGenerate({ id: 'first-day', name: 'standup-generate', data: {} } as never);
  assert.deepEqual(await posted(w.org), { standups: 0, messages: 0 });
});
