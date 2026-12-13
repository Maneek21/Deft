/**
 * Removing a subscribed calendar removes the events it brought in, and Defty's
 * meeting briefs for them, and nothing a person made: their own events, the
 * notes they wrote for a meeting, and another calendar's events all stay.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/ics-subscription-remove-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

const feed = (...uids: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...uids.flatMap((uid) => ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTART:20991201T100000Z', `SUMMARY:${uid}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
let duringFetch: () => Promise<void> = async () => undefined;

const actualFetch = await import('../src/lib/public-http-fetch.js');
mock.module(new URL('../src/lib/public-http-fetch.ts', import.meta.url).href, { namedExports: {
  ...actualFetch,
  fetchCalendarFeedText: async () => { await duringFetch(); return feed('planning', 'review'); },
} });
const { icsRoutes } = await import('../src/routes/ics.js');
const { syncOne } = await import('../src/workers/handlers/ics-sync.js');
const { closeDb } = await import('../src/lib/db.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), person = randomUUID(), other = randomUUID();

const remove = async (user: string, id: string) => {
  const app = new Hono();
  app.use('*', async (ctx, next) => { ctx.set('user' as never, { id: user, org_id: org } as never); await next(); });
  app.route('/', icsRoutes);
  return (await app.request(`/subscriptions/${id}`, { method: 'DELETE' })).status;
};
const subscribe = async (user: string) => {
  const sub = { id: randomUUID(), org_id: org, user_id: user, ics_url: 'https://calendar.example.test/team.ics', label: null };
  await c.query('INSERT INTO ics_subscriptions(id,org_id,user_id,ics_url) VALUES($1,$2,$3,$4)', [sub.id, org, user, sub.ics_url]);
  return sub;
};
const eventIds = async (where: string, value: string): Promise<string[]> =>
  (await c.query(`SELECT id FROM events WHERE org_id=$1 AND ${where} ORDER BY title`, [org, value])).rows.map((row) => row.id);
const importedBy = (id: string) => eventIds(`metadata->>'ics_subscription_id'=$2`, id);

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  for (const id of [person, other]) {
    await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@ics-remove.test',$1)`, [id]);
    await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, id]);
  }
});

after(async () => {
  for (const table of ['meeting_briefs', 'events', 'ics_subscriptions', 'org_members']) {
    await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
  }
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[person, other]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

test('removing a calendar removes its events and their briefs, and nothing else', async () => {
  const [removed, kept, theirs] = [await subscribe(person), await subscribe(person), await subscribe(other)];
  for (const sub of [removed, kept, theirs]) assert.deepEqual(await syncOne(sub), { count: 2 });
  const own = randomUUID();
  await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,timestamp,metadata)
    VALUES($1,$2,$3,'native','calendar_event',$4,'mine',NOW(),'{}'::jsonb)`, [own, org, person, `${removed.id}:copied`]);
  const [briefed] = await importedBy(removed.id);
  for (const event of [briefed, own]) {
    await c.query('INSERT INTO meeting_briefs(id,org_id,user_id,event_id,brief_text) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, person, event, 'brief']);
  }

  assert.equal(await remove(other, removed.id), 404, 'someone else cannot remove it');
  assert.equal((await importedBy(removed.id)).length, 2);

  assert.equal(await remove(person, removed.id), 200);
  assert.deepEqual(await importedBy(removed.id), [], 'its events are gone');
  assert.equal((await importedBy(kept.id)).length, 2, 'another calendar of the same person');
  assert.equal((await importedBy(theirs.id)).length, 2, 'someone else\'s calendar');
  assert.deepEqual(await eventIds('source=$2', 'native'), [own], 'the person\'s own event');
  const briefs = await c.query('SELECT event_id FROM meeting_briefs WHERE org_id=$1', [org]);
  assert.deepEqual(briefs.rows.map((row) => row.event_id), [own]);
  assert.equal(await remove(person, removed.id), 404, 'already removed');
});

test('a calendar removed while it is being read brings nothing back', async () => {
  const sub = await subscribe(person);
  await syncOne(sub);
  duringFetch = async () => { assert.equal(await remove(person, sub.id), 200); };
  try {
    assert.deepEqual(await syncOne(sub), { count: 0 });
  } finally {
    duringFetch = async () => undefined;
  }
  assert.deepEqual(await importedBy(sub.id), []);
});
