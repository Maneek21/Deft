/**
 * Syncing a calendar with repeating events: one stored row per date that keeps
 * its id, dates that move and go away with the calendar, and what reads them.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/ics-repeating-events-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, mock, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

let text = '';
const actualFetch = await import('../src/lib/public-http-fetch.js');
mock.module(new URL('../src/lib/public-http-fetch.ts', import.meta.url).href, { namedExports: { ...actualFetch, fetchCalendarFeedText: async () => text } });
const { icsRoutes, icsPublicRoutes } = await import('../src/routes/ics.js');
const { syncOne } = await import('../src/workers/handlers/ics-sync.js');
const { handleMeetingPrepCheck } = await import('../src/workers/handlers/meeting-prep-check.js');
const { humanSearch } = await import('../src/lib/mcp-tools/human/domains/search.js');
const { humanEventsQuery } = await import('../src/lib/mcp-tools/human/domains/calendar.js');
const { closeDb } = await import('../src/lib/db.js');

const DAY = 86_400_000;
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), person = randomUUID();
const ctx = { org_id: org, user_id: person, role: 'member', scopes: ['read:calendar'] } as never;

const stamp = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
const event = (uid: string, ...lines: string[]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, ...lines, 'END:VEVENT'];
const feed = (...events: string[][]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
type Sub = { id: string; org_id: string; user_id: string; ics_url: string; label: string | null };
type Row = { id: string; title: string; start: string; xmin: string; external_id: string };
const subscribe = async (): Promise<Sub> => {
  const sub = { id: randomUUID(), org_id: org, user_id: person, ics_url: 'https://calendar.example.test/team.ics', label: null };
  await c.query('INSERT INTO ics_subscriptions(id,org_id,user_id,ics_url) VALUES($1,$2,$3,$4)', [sub.id, org, person, sub.ics_url]);
  return sub;
};
const rows = async (sub: Sub): Promise<Row[]> => (await c.query(
  `SELECT id, title, metadata->>'start' AS start, xmin::text, external_id FROM events WHERE org_id=$1 AND metadata->>'ics_subscription_id'=$2 ORDER BY timestamp, id`, [org, sub.id])).rows;
const sync = async (sub: Sub, ...events: string[][]): Promise<Row[]> => {
  text = feed(...events);
  const { count } = await syncOne(sub);
  const stored = await rows(sub);
  assert.ok(count <= stored.length);
  return stored;
};
const lastError = async (sub: Sub) => (await c.query('SELECT last_error FROM ics_subscriptions WHERE id=$1', [sub.id])).rows[0]?.last_error;
/** The single row a calendar's event had before its dates were stored one by one. */
const singleRow = async (sub: Sub, uid: string, start: Date): Promise<string> => {
  const id = randomUUID();
  await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,external_id,title,body,timestamp,metadata)
    VALUES($1,$2,$3,'ics','calendar_event',$4,$5,'',$6,$7)`, [id, org, person, `${sub.id}:${uid}`, uid, start.toISOString(),
    { start: start.toISOString(), end: null, all_day: false, location: null, ics_uid: uid, ics_subscription_id: sub.id, ics_label: null }]);
  return id;
};
const brief = (eventId: string) => c.query('INSERT INTO meeting_briefs(id,org_id,user_id,event_id,brief_text) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, person, eventId, 'brief']);
const note = async (eventId: string) => {
  const app = new Hono();
  app.use('*', async (request, next) => { request.set('user' as never, { id: person, org_id: org, role: 'member' } as never); await next(); });
  app.route('/', (await import('../src/routes/calendar.js')).calendarRoutes);
  assert.equal((await app.request(`/events/${eventId}/document`, { method: 'POST' })).status, 201);
};
const cleared = async () => {
  for (const table of ['meeting_briefs', 'notifications', 'automation_runs', 'events', 'ics_subscriptions']) {
    await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  }
};

const now = new Date();
const base = new Date(Math.floor(now.getTime() / DAY) * DAY + 9 * 3_600_000);
const at = (days: number) => new Date(base.getTime() + days * DAY);
const weekly = (...lines: string[]) => event('weekly', `DTSTART:${stamp(at(-700))}`, 'RRULE:FREQ=WEEKLY', ...lines);
const change = (from: Date, ...lines: string[]) => ['BEGIN:VEVENT', 'UID:weekly', `RECURRENCE-ID:${stamp(from)}`, ...lines, 'END:VEVENT'];

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@ics-repeat.test',$1)`, [person]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, person]);
});
afterEach(async () => { mock.timers.reset(); await cleared(); });
after(async () => { await c.end(); await closeDb(); });

test('each date has its own row, and syncing again writes nothing', async () => {
  const sub = await subscribe();
  const first = await sync(sub, weekly());
  assert.ok(first.length >= 56 && first.length <= 58, String(first.length));
  assert.equal(first.filter((row) => row.start === at(0).toISOString()).length, 1);
  assert.deepEqual(await sync(sub, weekly()), first, 'same rows, untouched');
  assert.equal(await lastError(sub), null);
});

test('a moved date moves, a changed one changes, and removed or cancelled ones go away', async () => {
  const sub = await subscribe();
  const before = await sync(sub, weekly());
  const id = (start: Date) => before.find((row) => row.start === start.toISOString())!.id;
  await brief(id(at(14)));
  const after = await sync(sub, weekly(`EXDATE:${stamp(at(14))}`),
    change(at(7), `DTSTART:${stamp(at(9))}`, 'SUMMARY:Moved'), change(at(21), `DTSTART:${stamp(at(21))}`, 'STATUS:CANCELLED'));
  assert.equal(after.length, before.length - 2);
  assert.deepEqual(after.filter((row) => row.id === id(at(7))).map((row) => [row.title, row.start]), [['Moved', at(9).toISOString()]]);
  assert.ok(!after.some((row) => [id(at(14)), id(at(21))].includes(row.id)));
  assert.equal((await c.query('SELECT 1 FROM meeting_briefs WHERE org_id=$1', [org])).rowCount, 0);
  const restored = await sync(sub, weekly());
  assert.deepEqual(restored.filter((row) => row.id === id(at(7))).map((row) => [row.title, row.start]), [['weekly', at(7).toISOString()]], 'moved back');
  assert.equal(restored.length, before.length);
});

test('the period moves on with each sync; a passed date with meeting notes stays', async () => {
  const sub = await subscribe();
  const before = await sync(sub, weekly());
  await note(before[0]!.id);
  mock.timers.enable({ apis: ['Date'], now: now.getTime() + 21 * DAY });
  const after = await sync(sub, weekly());
  const ids = new Set(after.map((row) => row.id));
  assert.ok(ids.has(before[0]!.id), 'its notes keep it');
  assert.deepEqual([ids.has(before[1]!.id), ids.has(before[2]!.id), ids.has(before[3]!.id)], [false, false, true]);
  assert.equal(after.filter((row) => !before.some((old) => old.id === row.id)).length, 3, 'new dates at the far end');
});

test('meeting notes keep their meeting: a date that has begun, and one that a feed read in part may have left out', async () => {
  const sub = await subscribe();
  const other = event('other', `DTSTART:${stamp(at(1))}`);
  const before = await sync(sub, weekly());
  const id = (days: number) => before.find((row) => row.start === at(days).toISOString())!.id;
  for (const days of [-14, 14, 280]) await note(id(days));
  // Dates every minute are not all kept, so the feed is read in part and names no reason for what is missing.
  const partly = await sync(sub, other, event('dense', `DTSTART:${stamp(at(-2))}`, 'RRULE:FREQ=MINUTELY'));
  assert.match(await lastError(sub), /^Some repeating dates are left out/);
  assert.deepEqual(partly.filter((row) => row.title === 'weekly').map((row) => row.id), [id(-14), id(14), id(280)]);
  // Read in full, without the series: only what has begun keeps its row.
  assert.deepEqual((await sync(sub, other)).map((row) => row.id), [id(-14), partly.find((row) => row.title === 'other')!.id]);
  // The same for one date taken out of a series that goes on.
  const again = await sync(sub, weekly());
  const [past, next] = [-7, 7].map((days) => again.find((row) => row.start === at(days).toISOString())!.id);
  await note(past!);
  await note(next!);
  const left = new Set((await sync(sub, weekly(`EXDATE:${stamp(at(-7))},${stamp(at(7))}`))).map((row) => row.id));
  assert.deepEqual([left.has(past!), left.has(next!)], [true, false]);
});

test('a calendar that takes too long to read removes nothing', async () => {
  const sub = await subscribe();
  const before = await sync(sub, weekly());
  const clock = mock.method(performance, 'now', () => clock.mock.callCount() * 1_000);
  const after = await sync(sub, ...Array.from({ length: 9 }, (_, i) => event(`daily ${i}`, `DTSTART:${stamp(at(1))}`, 'RRULE:FREQ=DAILY;COUNT=2')));
  clock.mock.restore();
  assert.ok(before.every((row) => after.some((now) => now.id === row.id)));
  assert.match(await lastError(sub), /^Some repeating dates are left out/);
  assert.deepEqual((await sync(sub)).length, 0, 'read in time again');
});

test('the row an event had before it was stored date by date becomes its first date', async () => {
  const sub = await subscribe();
  const series = event('soon', `DTSTART:${stamp(at(2))}`, 'RRULE:FREQ=DAILY;COUNT=3');
  const [recent, longAgo] = [await singleRow(sub, 'soon', at(2)), await singleRow(sub, 'weekly', at(-700))];
  await brief(recent);
  const stored = await sync(sub, series, weekly());
  assert.deepEqual(stored.filter((row) => row.title === 'soon').map((row) => [row.id === recent, row.start]),
    [[true, at(2).toISOString()], [false, at(3).toISOString()], [false, at(4).toISOString()]]);
  assert.equal((await c.query('SELECT event_id FROM meeting_briefs WHERE org_id=$1', [org])).rows[0]?.event_id, recent);
  assert.ok(!stored.some((row) => row.id === longAgo), 'a first date years ago is outside the period');
  // It stops repeating, and starts again: still the same row.
  const single = await sync(sub, event('soon', `DTSTART:${stamp(at(2))}`));
  assert.deepEqual(single.map((row) => row.id), [recent]);
  const again = await sync(sub, series);
  assert.deepEqual([again.length, again[0]?.id], [3, recent]);
});

test('what left the calendar goes: every date of a series, and a single event that has not begun; a cut-off file removes nothing', async () => {
  const sub = await subscribe();
  const single = event('single', `DTSTART:${stamp(at(3))}`);
  const begun = event('begun', `DTSTART:${stamp(at(-3))}`);
  const all = await sync(sub, weekly(), single, begun);
  assert.ok(all.some((row) => row.title === 'single'));
  text = feed(single).replace(/END:VCALENDAR\s*$/, '');
  await syncOne(sub);
  assert.equal((await rows(sub)).length, all.length);
  text = '<html>Sign in</html>';
  await assert.rejects(syncOne(sub), /web page/);
  assert.equal((await rows(sub)).length, all.length);
  // Many feeds list only what is recent or to come, so one that has begun stays.
  assert.deepEqual((await sync(sub, single)).map((row) => row.title), ['begun', 'single']);
  // Still listed, with a start that cannot be read: it is not gone.
  assert.deepEqual((await sync(sub, event('single', 'DTSTART:soon'))).map((row) => row.title), ['begun', 'single']);
  const id = (await rows(sub)).find((row) => row.title === 'single')!.id;
  await brief(id);
  assert.deepEqual((await sync(sub)).map((row) => row.title), ['begun']);
  assert.equal((await c.query('SELECT 1 FROM meeting_briefs WHERE org_id=$1', [org])).rowCount, 0);
});

test('a calendar removes only its own events', async () => {
  const [sub, other] = [await subscribe(), await subscribe()];
  const single = event('single', `DTSTART:${stamp(at(3))}`);
  await sync(sub, single);
  await sync(other, single);
  await sync(sub);
  assert.deepEqual([(await rows(sub)).length, (await rows(other)).length], [0, 1]);
});

test('an event with a very long id, a NUL or a cut emoji does not stop the others', async () => {
  const sub = await subscribe();
  const long = Array.from({ length: 400 }, () => randomUUID()).join('');
  const odd = [event(long, `DTSTART:${stamp(at(1))}`, `LOCATION:${'x'.repeat(499)}😀`, 'DESCRIPTION:a\0b'), weekly(),
    event(`${long}2`, `DTSTART:${stamp(at(1))}`, 'RRULE:FREQ=DAILY', `ORGANIZER;CN=${long}:mailto:team@example.test`), event('語'.repeat(900), `DTSTART:${stamp(at(1))}`)];
  const stored = await sync(sub, ...odd);
  const [size] = (await c.query(`SELECT max(length(metadata->>'ics_uid'))::int AS uid, max(length(actor))::int AS actor, count(*) FILTER (WHERE length(actor)=500)::int AS daily
    FROM events WHERE org_id=$1`, [org])).rows;
  assert.deepEqual([size.uid, size.actor, size.daily > 300], [64, 500, true], 'no date carries the whole text');
  assert.ok(stored.length > 50);
  assert.deepEqual(await sync(sub, ...odd), stored);
});

test('two syncs at once and a removed calendar leave no extra row', async () => {
  const sub = await subscribe();
  text = feed(weekly());
  await Promise.all([syncOne(sub), syncOne(sub), syncOne(sub)]);
  const stored = await rows(sub);
  assert.equal(new Set(stored.map((row) => row.start)).size, stored.length);
  const app = new Hono();
  app.use('*', async (request, next) => { request.set('user' as never, { id: person, org_id: org } as never); await next(); });
  app.route('/', icsRoutes);
  const preview = await (await app.request('/preview', { method: 'POST', body: JSON.stringify({ ics_url: sub.ics_url }), headers: { 'content-type': 'application/json' } })).json() as { event_count: number; upcoming: Array<{ uid: string }> };
  assert.equal(preview.event_count, stored.length);
  assert.equal(new Set(preview.upcoming.map((row) => row.uid)).size, 5);
  assert.equal((await app.request(`/subscriptions/${sub.id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await rows(sub), []);
});

test('meeting preparation: one notice for the date about to start, none for past, later or all-day dates', async () => {
  const sub = await subscribe();
  const soon = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 10 * 60_000);
  await sync(sub, event('daily', `DTSTART:${stamp(new Date(soon.getTime() - 400 * DAY))}`, 'RRULE:FREQ=DAILY'));
  const notices = async () => Number((await c.query('SELECT count(*) FROM notifications WHERE org_id=$1', [org])).rows[0].count);
  assert.equal(await notices(), 0, 'a sync itself notifies nobody');
  await handleMeetingPrepCheck({} as never);
  await handleMeetingPrepCheck({} as never);
  assert.equal(await notices(), 1);
  await cleared();
  const holidays = await subscribe();
  const day = (offset: number) => stamp(at(offset)).slice(0, 8);
  await sync(holidays, event('holiday', `DTSTART;VALUE=DATE:${day(-400)}`, 'RRULE:FREQ=DAILY'));
  mock.timers.enable({ apis: ['Date'], now: Date.parse(at(1).toISOString().slice(0, 10)) - 5 * 60_000 });
  await handleMeetingPrepCheck({} as never);
  assert.equal(await notices(), 0);
});

test('search gives a series once, at its next date; the event list and the published feed keep what is near', async () => {
  const sub = await subscribe();
  const mine = randomUUID();
  await c.query(`INSERT INTO events(id,org_id,user_id,source,event_type,title,timestamp,metadata) VALUES($1,$2,$3,'native','calendar_event','mine',$4,'{}')`,
    [mine, org, person, at(300).toISOString()]);
  const stored = await sync(sub, weekly(), ...['a', 'b', 'c', 'd'].map((uid) => event(uid, `DTSTART:${stamp(at(-700))}`, 'RRULE:FREQ=DAILY')));
  const body = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0]!.text!) as Array<Record<string, string>>;
  const next = stored.find((row) => row.title === 'weekly' && Date.parse(row.start) >= Date.now())!;
  assert.deepEqual(body(await humanSearch({ query: 'weekly' }, ctx) as never).map((row) => row.id), [`event:${next.id}`]);
  const listed = body(await humanEventsQuery({ limit: 50 }, ctx) as never);
  assert.equal(listed.length, 50);
  assert.ok(listed.every((row) => Math.abs(Date.parse(`${row.timestamp!.replace(' ', 'T').replace(/Z?$/, 'Z')}`) - Date.now()) < 12 * DAY), listed[0]!.timestamp);

  const token = randomUUID();
  await c.query('INSERT INTO ics_publish_tokens(id,org_id,user_id,token) VALUES($1,$2,$3,$4)', [randomUUID(), org, person, token]);
  const published = await (await icsPublicRoutes.request(`/feed/${token}`)).text();
  assert.equal(published.match(/BEGIN:VEVENT/g)?.length, 1_000);
  assert.ok(published.includes(`UID:native-event-${mine}@deft`), 'the person\'s own event is never left out for them');
});

test('200 weekly series are stored in full; past the limit the nearest dates stay and the calendar says so', async () => {
  const sub = await subscribe();
  const series = Array.from({ length: 200 }, (_, i) => event(`w${i}`, `DTSTART;TZID=America/New_York:${stamp(at(-700)).slice(0, 15)}`, 'RRULE:FREQ=WEEKLY'));
  let began = performance.now();
  const stored = await sync(sub, ...series);
  const took = performance.now() - began;
  began = performance.now();
  await syncOne(sub);
  console.log(`200 weekly series: ${stored.length} rows, first sync ${Math.round(took)} ms, next ${Math.round(performance.now() - began)} ms`);
  assert.equal(stored.length % 200, 0);
  assert.ok(stored.length >= 56 * 200);
  assert.equal(await lastError(sub), null);

  const over = await sync(sub, ...Array.from({ length: 100 }, (_, i) => event(`d${i}`, `DTSTART:${stamp(at(-700))}`, 'RRULE:FREQ=DAILY')));
  assert.equal(over.length, 20_000);
  assert.ok(over.every((row) => Math.abs(Date.parse(row.start) - Date.now()) < 172 * DAY));
  assert.match(await lastError(sub), /^Some repeating dates are left out/);
  await sync(sub, weekly());
  assert.equal(await lastError(sub), null);
});
