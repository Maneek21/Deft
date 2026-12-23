/**
 * Events that repeat, over HTTP with the real session middleware: every reader
 * of the calendar gives the same dates, to the same people as for any event.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/event-repeat-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before } from 'node:test';
import { Hono } from 'hono';
import nodeIcal from 'node-ical';
import { closeDb } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { eventsQuery } from '../src/lib/mcp-tools/events.js';
import {
  humanAttentionDigest, humanCalendarAvailability, humanCalendarEventCancel, humanCalendarEventUpdate, humanCalendarGet, humanCalendarList,
  humanEventsQuery, humanFetch, humanSearch, type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { calendarRoutes } from '../src/routes/calendar.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { eventRoutes } from '../src/routes/events.js';
import { icsPublicRoutes } from '../src/routes/ics.js';
import { handleMeetingPrepCheck } from '../src/workers/handlers/meeting-prep-check.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const DAY = 86_400_000;
const app = new Hono();
app.route('/api/ics', icsPublicRoutes);
app.use('/api/*', authMiddleware);
app.route('/api/calendar', calendarRoutes);
app.route('/api/dashboard', dashboardRoutes);
app.route('/api/events', eventRoutes);

let fx: DrivesFixture;
let left: string;
const tokens = new Map<string, string>();
const emails = new Map<string, string>();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('repeat');
  left = await fx.addPerson();
  const { rows } = await q('SELECT u.id, u.email, m.org_id FROM users u JOIN org_members m ON m.user_id = u.id WHERE m.org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
  for (const row of rows) {
    emails.set(row.id, row.email);
    if (row.id !== fx.people.agentUser) tokens.set(row.id, (await createWebSession({ id: row.id, email: row.email, org_id: row.org_id })).accessToken);
  }
  await q(`UPDATE users SET timezone = 'Europe/Berlin' WHERE id = $1`, [fx.people.member]);
  await q('UPDATE org_members SET is_active = false WHERE user_id = $1', [left]);
});
afterEach(async () => {
  if (!fx) return;
  for (const table of ['meeting_briefs', 'automation_runs', 'notifications', 'document_event_links', 'events', 'ics_publish_tokens']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
});
after(async () => {
  if (fx) {
    await q('DELETE FROM web_sessions WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    await fx.teardown();
  }
  await closeDb();
});

async function call(userId: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = userId ? { Authorization: `Bearer ${tokens.get(userId) ?? userId}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* a calendar file */ }
  return { status: res.status, body: parsed };
}

/** 10:00 to 11:00 in Berlin on `day`, in winter. */
const weekly = (extra: Record<string, unknown> = {}) => ({
  title: 'Team sync', start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z', repeat: { frequency: 'weekly' }, ...extra,
});
const create = async (body: Record<string, unknown> = weekly(), userId = fx.people.member) => {
  const made = await call(userId, 'POST', '/api/events', body);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body as { id: string; metadata: any };
};
const listed = async (userId: string, from: string, to: string) => {
  const list = await call(userId, 'GET', `/api/calendar?from=${from}&to=${to}&tz=UTC`);
  assert.equal(list.status, 200);
  return list.body.events as Array<Record<string, any>>;
};
const dates = (rows: Array<Record<string, any>>) => rows.map((row) => row.event_date);
const ctx = (userId: string): HumanToolContext => ({ org_id: fx.orgId, user_id: userId, role: 'member', scopes: ['read:calendar', 'write:calendar', 'read:workspace'] });
const read = (result: any) => { assert.ok(!result.isError, result.content[0].text); return JSON.parse(result.content[0].text); };

test('a series is one row; the calendar shows its dates at the same clock time across the clock change', opts, async () => {
  const event = await create();
  assert.deepEqual(event.metadata.repeat, { frequency: 'weekly', timezone: 'Europe/Berlin', until: null, count: null, skipped: [] });
  assert.equal((await q('SELECT 1 FROM events WHERE org_id = $1', [fx.orgId])).rowCount, 1);
  const march = await listed(fx.people.member, '2026-03-16', '2026-04-10');
  assert.deepEqual(march.map((row) => [row.id, row.event_date, row.timestamp, row.metadata.start, row.metadata.end]), [
    [event.id, '2026-03-16', '2026-03-16T09:00:00.000Z', '2026-03-16T09:00:00.000Z', '2026-03-16T10:00:00.000Z'],
    [event.id, '2026-03-23', '2026-03-23T09:00:00.000Z', '2026-03-23T09:00:00.000Z', '2026-03-23T10:00:00.000Z'],
    [event.id, '2026-03-30', '2026-03-30T08:00:00.000Z', '2026-03-30T08:00:00.000Z', '2026-03-30T09:00:00.000Z'],
    [event.id, '2026-04-06', '2026-04-06T08:00:00.000Z', '2026-04-06T08:00:00.000Z', '2026-04-06T09:00:00.000Z']]);
  assert.deepEqual(march[0]!.series, { start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z' });
  assert.equal(march[0]!.viewer_is_owner, true);
  assert.deepEqual(await listed(fx.people.member, '2026-02-01', '2026-03-01'), []);
});

test('the people invited see every date, read only; nobody else sees or changes one', opts, async () => {
  const { owner, admin, member, member2, guest, agentUser, outsider } = fx.people;
  const invited = [admin, member2, guest, left, outsider, agentUser].map((id) => ({ email: emails.get(id) }));
  const event = await create(weekly({ metadata: { attendees: invited } }));
  for (const [who, sees] of [[member, true], [admin, true], [member2, true], [owner, false], [guest, false], [outsider, false]] as const) {
    assert.deepEqual(dates(await listed(who, '2026-03-01', '2026-03-15')), sees ? ['2026-03-02', '2026-03-09'] : [], who);
  }
  assert.equal((await listed(admin, '2026-03-01', '2026-03-15'))[0]!.viewer_is_owner, false);
  const gone = async (...request: [string, string, unknown?]) => assert.ok([401, 403].includes((await call(left, ...request)).status));
  await gone('GET', '/api/calendar?from=2026-03-01&to=2026-03-15');
  await gone('POST', '/api/events', weekly());
  await gone('DELETE', `/api/events/${event.id}?date=2026-03-09`);
  for (const who of [owner, admin, member2, guest, outsider]) {
    assert.equal((await call(who, 'PATCH', `/api/events/${event.id}`, { repeat: null })).status, 404, who);
    assert.equal((await call(who, 'DELETE', `/api/events/${event.id}?date=2026-03-09`)).status, 404, who);
    assert.equal((await call(who, 'DELETE', `/api/events/${event.id}`)).status, 404, who);
  }
  for (const key of [null, 'deft_agent_key', `sk-${randomUUID()}`]) {
    assert.equal((await call(key, 'POST', '/api/events', weekly())).status, 401);
    assert.equal((await call(key, 'DELETE', `/api/events/${event.id}?date=2026-03-09`)).status, 401);
  }
  // An agent that was invited reads the dates with its own tool, as it reads any event.
  const slug = { caller_employee_slug: 'x', since: '2026-03-01', until: '2026-03-15', limit: 10 };
  const employee = (await q('SELECT id FROM agent_employees WHERE org_id = $1', [fx.orgId])).rows[0].id;
  assert.deepEqual(dates(read(await eventsQuery(slug, { org_id: fx.orgId, employee_id: employee } as never))), ['2026-03-09', '2026-03-02']);
  await call(member, 'PATCH', `/api/events/${event.id}`, { metadata: { attendees: [] } });
  assert.deepEqual(read(await eventsQuery(slug, { org_id: fx.orgId, employee_id: employee } as never)), []);
  assert.deepEqual(await listed(admin, '2026-03-01', '2026-03-15'), []);
});

test('deleting one date leaves the others; deleting without a date takes all; the last date takes the event', opts, async () => {
  const { member } = fx.people;
  const event = await create(weekly({ repeat: { frequency: 'weekly', count: 3 } }));
  const remove = (date: string) => call(member, 'DELETE', `/api/events/${event.id}?date=${date}`);
  assert.equal((await remove('2026-03-09')).status, 200);
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-04-10')), ['2026-03-02', '2026-03-16']);
  for (const date of ['2026-03-09', '2026-03-10', '2026-03-23']) assert.equal((await remove(date)).status, 404, date);
  assert.equal((await remove('soon')).status, 400);
  assert.equal((await remove('2026-03-02')).status, 200);
  assert.equal((await remove('2026-03-16')).status, 200);
  assert.equal((await q('SELECT 1 FROM events WHERE id = $1', [event.id])).rowCount, 0);

  const other = await create();
  await Promise.all(['2026-03-09', '2026-03-16', '2026-03-23'].map((date) => call(member, 'DELETE', `/api/events/${other.id}?date=${date}`)));
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-04-10')), ['2026-03-02', '2026-03-30', '2026-04-06'], 'no deletion is lost when several arrive at once');
  assert.equal((await call(member, 'DELETE', `/api/events/${other.id}`)).status, 200);
  assert.deepEqual(await listed(member, '2026-03-01', '2026-04-10'), []);
  const single = await create({ ...weekly(), repeat: null });
  assert.equal((await call(member, 'DELETE', `/api/events/${single.id}?date=2026-03-02`)).status, 404, 'an event that does not repeat has no single dates');
});

test('an edit changes every date and keeps the deleted ones deleted', opts, async () => {
  const { member } = fx.people;
  const event = await create();
  await call(member, 'DELETE', `/api/events/${event.id}?date=2026-03-09`);
  const edit = (body: unknown) => call(member, 'PATCH', `/api/events/${event.id}`, body);
  assert.equal((await edit({ title: 'Renamed', location: 'Room 2' })).status, 200);
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-20')).map((row) => [row.event_date, row.title, row.metadata.location]),
    [['2026-03-02', 'Renamed', 'Room 2'], ['2026-03-16', 'Renamed', 'Room 2']]);
  assert.equal((await edit({ start: '2026-03-03T12:00:00Z', end: '2026-03-03T13:00:00Z' })).status, 200);
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-20')).map((row) => [row.event_date, row.timestamp]),
    [['2026-03-03', '2026-03-03T12:00:00.000Z'], ['2026-03-17', '2026-03-17T12:00:00.000Z']]);
  assert.equal((await edit({ repeat: { frequency: 'weekly', until: '2026-03-17', timezone: 'Asia/Tokyo' } })).status, 200);
  const stored = (await q('SELECT metadata FROM events WHERE id = $1', [event.id])).rows[0].metadata.repeat;
  assert.deepEqual(stored, { frequency: 'weekly', timezone: 'Europe/Berlin', until: '2026-03-17', count: null, skipped: ['2026-03-10'] });
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-04-10')), ['2026-03-03', '2026-03-17']);

  for (const [bad, code] of [
    [{ repeat: { frequency: 'weekly', until: '2026-03-01' } }, 'INVALID_REPEAT'], [{ repeat: { frequency: 'yearly' } }, 'VALIDATION_ERROR'],
    [{ repeat: { frequency: 'daily', count: 400 } }, 'VALIDATION_ERROR'], [{ start: '2026-03-20T12:00:00Z', end: '2026-03-20T13:00:00Z' }, 'INVALID_REPEAT'],
    [{ start: 'x' }, 'INVALID_DATE'],
  ] as const) {
    const refused = await edit(bad);
    assert.deepEqual([refused.status, refused.body.code], [400, code], JSON.stringify(bad));
  }
  assert.equal((await call(member, 'POST', '/api/events', weekly({ repeat: { frequency: 'daily', until: '2026-03-01' } }))).body.code, 'INVALID_REPEAT');
  assert.equal((await edit({ repeat: null })).status, 200);
  const [one, ...rest] = await listed(member, '2026-03-01', '2026-04-10');
  assert.deepEqual([one!.timestamp, one!.event_date, 'repeat' in one!.metadata, rest.length], ['2026-03-03T12:00:00.000Z', undefined, false, 0]);
});

test('an accepted invitation is not made to repeat', opts, async () => {
  const id = randomUUID();
  await q(`INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
    VALUES ($1, $2, $3, 'native', 'calendar_event', 'Invited', '2026-03-02T09:00:00Z', $4)`, [id, fx.orgId, fx.people.member,
    { start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z', email_invitation_response: 'accepted' }]);
  const refused = await call(fx.people.member, 'PATCH', `/api/events/${id}`, { repeat: { frequency: 'daily' } });
  assert.deepEqual([refused.status, refused.body.code], [400, 'INVALID_REPEAT']);
});

test('Home, Defty and the personal AI apps give the same dates', opts, async () => {
  const { member, member2, owner } = fx.people;
  const soon = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
  const start = new Date(soon.getTime() - 14 * DAY);
  const event = await create({ title: 'Stand-up repeat', start: start.toISOString(), end: new Date(start.getTime() + 1_800_000).toISOString(),
    repeat: { frequency: 'daily', timezone: 'UTC' }, metadata: { attendees: [{ email: emails.get(member2) }] } });
  const today = soon.toISOString().slice(0, 10);
  await call(member, 'DELETE', `/api/events/${event.id}?date=${new Date(soon.getTime() + DAY).toISOString().slice(0, 10)}`);
  for (const who of [member, member2]) {
    const home = (await call(who, 'GET', '/api/dashboard?tz=UTC')).body.calendar_events.filter((row: any) => row.id === event.id);
    assert.equal(home.length, 1);
    const defty = await executeToolCall('check_calendar', { date: today }, fx.orgId, who);
    assert.deepEqual((defty.result as any[]).map((row) => [row.title, row.timestamp.toISOString()]), [['Stand-up repeat', soon.toISOString()]]);
    const period = { from: new Date(soon.getTime() - 1000).toISOString(), until: new Date(soon.getTime() + 3 * DAY).toISOString() };
    const list = read(await humanCalendarList(period, ctx(who)));
    assert.deepEqual(list.map((row: any) => row.metadata.start), [0, 2, 3].map((days) => new Date(soon.getTime() + days * DAY).toISOString()));
    assert.equal(read(await humanCalendarList({ ...period, limit: 2 }, ctx(who))).length, 2);
    assert.equal(read(await humanCalendarAvailability(period, ctx(who))).busy.length, 3);
    const nearest = read(await humanEventsQuery({ limit: 5 }, ctx(who)));
    assert.equal(nearest.length, 5);
    assert.ok(nearest.every((row: any) => Math.abs(Date.parse(row.metadata.start) - Date.now()) < 4 * DAY));
    const [found, ...more] = read(await humanSearch({ query: 'stand-up repeat' }, ctx(who)));
    assert.deepEqual([found.id, found.updated_at.slice(0, 10), more.length], [`event:${event.id}`, today, 0], 'once, at its next date');
    assert.equal(read(await humanFetch({ id: `event:${event.id}` }, ctx(who))).next_date.date, today);
    assert.equal(read(await humanCalendarGet({ event_id: event.id }, ctx(who))).next_date.date, today);
    assert.equal(read(await humanAttentionDigest({ include_calendar: true, limit: 50 }, { ...ctx(who), scopes: ['read:calendar'] })).upcoming_events.length, 6);
  }
  assert.deepEqual(read(await humanCalendarList({}, ctx(owner))), []);
  assert.deepEqual(read(await humanEventsQuery({}, ctx(owner))), []);
  assert.deepEqual(read(await humanSearch({ query: 'stand-up repeat' }, ctx(owner))), []);
});

test('a personal AI app says which date it cancels, and that a change is for all dates', opts, async () => {
  const { member, member2 } = fx.people;
  const event = await create(weekly({ metadata: { attendees: [{ email: emails.get(member2) }] } }));
  const text = (result: any) => (result.isError ? String(result.content[0].text) : 'done');
  assert.match(text(await humanCalendarEventCancel({ event_id: event.id }, ctx(member))), /This event repeats/);
  assert.match(text(await humanCalendarEventCancel({ event_id: event.id, date: '2026-03-10' }, ctx(member))), /without that date/);
  assert.match(text(await humanCalendarEventCancel({ event_id: event.id, date: '2026-03-09' }, ctx(member2))), /not found/i);
  for (const date of ['2026-03-09', '2026-03-16']) assert.equal(text(await humanCalendarEventCancel({ event_id: event.id, date }, ctx(member))), 'done');
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-03-25')), ['2026-03-02', '2026-03-23']);
  assert.match(text(await humanCalendarEventUpdate({ event_id: event.id, title: 'New' }, ctx(member))), /applies to every date/);
  assert.equal(text(await humanCalendarEventUpdate({ event_id: event.id, title: 'New', all_dates: true }, ctx(member))), 'done');
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-25')).map((row) => [row.event_date, row.title]), [['2026-03-02', 'New'], ['2026-03-23', 'New']]);
  assert.equal(text(await humanCalendarEventCancel({ event_id: event.id, all_dates: true }, ctx(member))), 'done');
  assert.deepEqual(await listed(member, '2026-03-01', '2026-03-25'), []);
});

test('the published feed has the series as one event with its rule, its zone and its deleted dates', opts, async () => {
  const { member, member2, owner } = fx.people;
  const start = new Date(Math.floor(Date.now() / DAY) * DAY - 7 * DAY + 9 * 3_600_000);
  const event = await create({ title: 'Published', start: start.toISOString(), end: new Date(start.getTime() + 3_600_000).toISOString(),
    repeat: { frequency: 'weekly' }, metadata: { attendees: [{ email: emails.get(member2) }] } });
  const skipped = new Date(start.getTime() + 14 * DAY).toISOString().slice(0, 10);
  assert.equal((await call(member, 'DELETE', `/api/events/${event.id}?date=${skipped}`)).status, 200);
  await create({ ...weekly(), title: 'Long over', start: '2020-03-02T09:00:00Z', end: '2020-03-02T10:00:00Z', repeat: { frequency: 'daily', count: 2 } });
  const feed = async (who: string) => {
    const token = randomUUID() + randomUUID();
    await q('INSERT INTO ics_publish_tokens (id, org_id, user_id, token) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, who, token]);
    return (await call(null, 'GET', `/api/ics/feed/${token}`)).body as string;
  };
  for (const who of [member, member2]) {
    const text = await feed(who);
    assert.equal(text.match(/BEGIN:VEVENT/g)?.length, 1);
    assert.match(text, /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/);
    assert.match(text, /DTSTART;TZID=Europe\/Berlin:/);
    assert.match(text, /RRULE:FREQ=WEEKLY\r\n/);
    // Another calendar program reads the same dates out of it.
    const parsed = Object.values(nodeIcal.sync.parseICS(text)).find((item: any) => item?.type === 'VEVENT') as any;
    const [from, to] = [new Date(start.getTime() - 1000), new Date(start.getTime() + 60 * DAY)];
    const theirs = nodeIcal.expandRecurringEvent(parsed, { from, to, excludeExdates: true }).map((date: any) => date.start.toISOString());
    const ours = [...await listed(member, start.toISOString().slice(0, 10), new Date(start.getTime() + 40 * DAY).toISOString().slice(0, 10))].map((row) => row.timestamp);
    assert.deepEqual(theirs.slice(0, ours.length), ours);
  }
  assert.doesNotMatch(await feed(owner), /BEGIN:VEVENT|BEGIN:VTIMEZONE/);
});

test('meeting notes belong to one date, and move along when the series does', opts, async () => {
  const { member, member2 } = fx.people;
  const event = await create(weekly({ metadata: { attendees: [{ email: emails.get(member2) }] } }));
  const make = (who: string, body: unknown) => call(who, 'POST', `/api/calendar/events/${event.id}/document`, body);
  const made = await make(member, { date: '2026-03-16' });
  assert.equal(made.status, 201);
  assert.match(made.body.document.title, /^Team sync — 16 Mar 2026$/);
  assert.equal((await make(member, { date: '2026-03-17' })).status, 404);
  assert.equal((await make(fx.people.owner, { date: '2026-03-16' })).status, 404);
  const withNotes = async (who: string) => (await listed(who, '2026-03-01', '2026-03-30')).filter((row) => row.documents.length > 0).map((row) => row.event_date);
  assert.deepEqual(await withNotes(member), ['2026-03-16']);
  assert.deepEqual(await withNotes(member2), [], 'notes in a private drive stay private');
  await call(member, 'PATCH', `/api/events/${event.id}`, { start: '2026-03-04T09:00:00Z', end: '2026-03-04T10:00:00Z' });
  assert.deepEqual(await withNotes(member), ['2026-03-18']);
});

test('the meeting briefing is made once for each date, for the person whose event it is', opts, async () => {
  const { member, member2 } = fx.people;
  const soon = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 10 * 60_000);
  const start = new Date(soon.getTime() - 7 * DAY);
  const event = await create({ title: 'Briefed', start: start.toISOString(), end: new Date(start.getTime() + 600_000).toISOString(),
    repeat: { frequency: 'daily', timezone: 'UTC' }, metadata: { attendees: [{ email: emails.get(member2) }] } });
  const notices = async () => (await q(`SELECT user_id FROM notifications WHERE org_id = $1`, [fx.orgId])).rows.map((row) => row.user_id);
  await handleMeetingPrepCheck({} as never);
  await handleMeetingPrepCheck({} as never);
  assert.deepEqual(await notices(), [member]);
  const { briefs } = (await call(member, 'GET', `/api/calendar/briefs?event_ids=${event.id},${event.id}`)).body;
  assert.deepEqual(briefs.map((brief: any) => [brief.event_id, brief.event_date]), [[event.id, soon.toISOString().slice(0, 10)]]);
  assert.deepEqual((await call(member2, 'GET', `/api/calendar/briefs?event_ids=${event.id}`)).body.briefs, []);
  assert.equal((await call(member, 'DELETE', `/api/events/${event.id}?date=${soon.toISOString().slice(0, 10)}`)).status, 200);
  await q('DELETE FROM automation_runs WHERE org_id = $1', [fx.orgId]);
  await handleMeetingPrepCheck({} as never);
  assert.equal((await notices()).length, 1, 'a deleted date has none');
});
