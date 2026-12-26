/**
 * Adding a calendar by its address: it is read first, and only a calendar is
 * kept. Anything else is said in plain words and leaves nothing behind.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/ics-add-calendar-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

const actual = await import('../src/lib/public-http-fetch.js');
let answer: string | Error = '';
let reads = 0;
mock.module(new URL('../src/lib/public-http-fetch.ts', import.meta.url).href, { namedExports: {
  ...actual,
  isAllowedCalendarFeedAddress: async () => true,
  fetchCalendarFeedText: async () => { reads += 1; if (answer instanceof Error) throw answer; return answer; },
} });
const { icsRoutes } = await import('../src/routes/ics.js');
const { closeDb } = await import('../src/lib/db.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), person = randomUUID();
const app = new Hono();
app.use('*', async (request, next) => { request.set('user' as never, { id: person, org_id: org, role: 'member' } as never); await next(); });
app.route('/', icsRoutes);

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@add-calendar.test',$1)`, [person]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, person]);
});
after(async () => {
  for (const table of ['events', 'ics_subscriptions', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=$1', [person]).catch(() => undefined);
  await c.end();
  await closeDb();
});

const post = async (path: string, ics_url: unknown = 'https://calendar.example.test/team.ics') => {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ics_url }) });
  return { status: res.status, body: await res.json() as any };
};
const saved = async () => (await c.query('SELECT id, last_error, last_event_count FROM ics_subscriptions WHERE org_id=$1', [org])).rows;
const CALENDAR = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:one', 'DTSTART:20991201T100000Z', 'SUMMARY:Planning', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

test('what is not a calendar is not kept, and the reason is said', async () => {
  for (const [given, sentence] of [
    ['<!doctype html><html><body>Example</body></html>', 'The URL returned a web page, not a calendar feed. Use the secret/public ICS URL.'],
    [`<div>${'x'.repeat(600)}</div><html></html>`, 'This address does not lead to a calendar. Use the secret/public ICS URL.'],
    [`Welcome to the team calendar\r\n${CALENDAR}`, 'This address does not lead to a calendar. Use the secret/public ICS URL.'],
    ['{"ok":true}', 'This address does not lead to a calendar. Use the secret/public ICS URL.'],
    ['', 'This address does not lead to a calendar. Use the secret/public ICS URL.'],
    [new actual.PublicFetchError('http_status', 404), 'Feed URL was not found.'],
    [new actual.PublicFetchError('unreachable'), 'Could not reach the feed URL.'],
  ] as const) {
    answer = given;
    const added = await post('/subscriptions');
    assert.deepEqual([added.status, added.body], [400, { error: sentence, code: 'ICS_FEED_UNREADABLE' }], sentence);
    const preview = await post('/preview');
    assert.deepEqual([preview.status, preview.body.detail], [502, sentence]);
  }
  assert.deepEqual(await saved(), []);
});

test('an address that is none is answered in words, in Preview and when adding', async () => {
  for (const path of ['/subscriptions', '/preview']) {
    for (const wrong of ['calendar', 'ftp://example.test/a.ics', '', null, 7]) {
      const { status, body } = await post(path, wrong);
      assert.deepEqual([status, body], [400, { error: 'Enter the whole address of the calendar. It starts with https://, http:// or webcal://.', code: 'VALIDATION_ERROR' }], `${path} ${wrong}`);
    }
  }
});

test('a calendar is read once and kept with its events, also one without events', async () => {
  for (const [given, count] of [[CALENDAR, 1], ['\uFEFFBEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', 0]] as const) {
    answer = given;
    reads = 0;
    const { status, body } = await post('/subscriptions');
    assert.deepEqual([status, body.last_event_count, body.last_error, reads], [201, count, null, 1]);
  }
  assert.equal((await saved()).length, 2);
});

test('a kept calendar that turns into a web page says so, and keeps its events', async () => {
  answer = CALENDAR;
  const { body } = await post('/subscriptions');
  answer = '<html>Sign in</html>';
  const synced = await app.request(`/subscriptions/${body.id}/sync`, { method: 'POST' });
  assert.equal(synced.status, 502);
  const [row] = (await saved()).filter((one) => one.id === body.id);
  assert.match(row.last_error, /web page/);
  assert.equal((await c.query(`SELECT 1 FROM events WHERE org_id=$1 AND external_id=$2`, [org, `${body.id}:one`])).rowCount, 1);
});

test('a calendar with HTML in its first event is added, seen in Preview and kept in step', async () => {
  const html = CALENDAR.replace('SUMMARY:Planning', 'X-ALT-DESC;FMTTYPE=text/html:<!DOCTYPE HTML><html><body>Planning</body></html>\r\nSUMMARY:Planning');
  for (const given of [html, `\uFEFF\r\n\r\n${html}`]) {
    answer = given;
    assert.equal((await post('/preview')).body.event_count, 1);
    const { status, body } = await post('/subscriptions');
    assert.deepEqual([status, body.last_event_count, body.last_error], [201, 1, null]);
    answer = given.replace('SUMMARY:Planning', 'SUMMARY:Planning again');
    const synced = await app.request(`/subscriptions/${body.id}/sync`, { method: 'POST' });
    assert.equal(synced.status, 200);
    assert.equal((await c.query('SELECT title FROM events WHERE org_id=$1 AND external_id=$2', [org, `${body.id}:one`])).rows[0].title, 'Planning again');
  }
});

test('a calendar with a rule that cannot be read is not kept', async () => {
  const before = await saved();
  answer = CALENDAR.replace('SUMMARY:Planning', 'RRULE:FREQ=NOPE');
  const { status, body } = await post('/subscriptions');
  assert.deepEqual([status, body], [400, { error: 'Feed could not be read as a calendar.', code: 'ICS_FEED_UNREADABLE' }]);
  assert.deepEqual(await saved(), before);
});
