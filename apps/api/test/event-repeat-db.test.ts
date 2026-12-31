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
import { and, sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { liveHumanCalendarEventCondition } from '../src/lib/calendar-event-visibility.js';
import { exportDocument } from '../src/lib/document-export.js';
import { repeatingSql } from '../src/lib/event-repeat.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { eventsQuery } from '../src/lib/mcp-tools/events.js';
import {
  humanAttentionDigest, humanCalendarAvailability, humanCalendarEventCancel, humanCalendarEventUpdate, humanCalendarGet, humanCalendarList,
  humanEventsQuery, humanFetch, humanSearch, type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';
import { calendarDayInZone, resolveViewerTimezone } from '../src/lib/task-dates.js';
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

test('deleting one date leaves the others; deleting all dates takes all; the last date takes the event', opts, async () => {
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
  assert.equal((await call(member, 'DELETE', `/api/events/${other.id}?all_dates=true`)).status, 200);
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
  assert.equal((await edit({ start: '2026-03-03T12:00:00Z', end: '2026-03-03T13:00:00Z', all_dates: true })).status, 200);
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-20')).map((row) => [row.event_date, row.timestamp]),
    [['2026-03-03', '2026-03-03T12:00:00.000Z'], ['2026-03-17', '2026-03-17T12:00:00.000Z']]);
  assert.equal((await edit({ repeat: { frequency: 'weekly', until: '2026-03-17', timezone: 'Asia/Tokyo' } })).status, 200);
  const stored = (await q('SELECT metadata FROM events WHERE id = $1', [event.id])).rows[0].metadata.repeat;
  assert.deepEqual(stored, { frequency: 'weekly', timezone: 'Europe/Berlin', until: '2026-03-17', count: null, skipped: ['2026-03-10'] });
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-04-10')), ['2026-03-03', '2026-03-17']);

  for (const [bad, code] of [
    [{ repeat: { frequency: 'weekly', until: '2026-03-01' } }, 'INVALID_REPEAT'], [{ repeat: { frequency: 'yearly' } }, 'VALIDATION_ERROR'],
    [{ repeat: { frequency: 'daily', count: 400 } }, 'VALIDATION_ERROR'], [{ start: '2026-03-20T12:00:00Z', end: '2026-03-20T13:00:00Z', all_dates: true }, 'INVALID_REPEAT'],
    [{ start: 'x', all_dates: true }, 'INVALID_DATE'],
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
  // On a whole minute, and at least one away: it must still be ahead when the last question is asked.
  // It lasts one minute, so that no date runs on past midnight into the next day.
  const soon = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 120_000);
  const start = new Date(soon.getTime() - 14 * DAY);
  const event = await create({ title: 'Stand-up repeat', start: start.toISOString(), end: new Date(start.getTime() + 60_000).toISOString(),
    repeat: { frequency: 'daily', timezone: 'UTC' }, metadata: { attendees: [{ email: emails.get(member2) }] } });
  const today = soon.toISOString().slice(0, 10);
  await call(member, 'DELETE', `/api/events/${event.id}?date=${new Date(soon.getTime() + DAY).toISOString().slice(0, 10)}`);
  for (const who of [member, member2]) {
    const home = (await call(who, 'GET', '/api/dashboard?tz=UTC')).body.calendar_events.filter((row: any) => row.id === event.id);
    assert.equal(home.length, 1);
    // Defty is asked for a day where the asker is: late in the evening it is already the next one in Berlin.
    const zone = await resolveViewerTimezone({ userId: who, orgId: fx.orgId });
    const theirDay = calendarDayInZone(zone, 0, soon);
    const defty = await executeToolCall('check_calendar', { date: theirDay }, fx.orgId, who);
    // An event that runs past their midnight is on both days; only the day it starts on counts here.
    const startsThen = (defty.result as any[]).filter((row) => calendarDayInZone(zone, 0, row.timestamp) === theirDay);
    assert.deepEqual(startsThen.map((row) => [row.title, row.timestamp.toISOString()]), [['Stand-up repeat', soon.toISOString()]]);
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
  await call(member, 'PATCH', `/api/events/${event.id}`, { start: '2026-03-04T09:00:00Z', end: '2026-03-04T10:00:00Z', all_dates: true });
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

test('the page from before events could repeat cannot move or delete a whole series', opts, async () => {
  const { member, member2 } = fx.people;
  const event = await create(weekly({ metadata: { attendees: [{ email: emails.get(member2) }] } }));
  // What that page sends when the date of 16 March is saved: the date's own time as the start and end, and every field of its form.
  const saved = { title: 'Team sync!', start: '2026-03-16T10:00:00.000Z', end: '2026-03-16T11:00:00.000Z', description: '', location: '' };
  const change = (who: string, body: unknown) => call(who, 'PATCH', `/api/events/${event.id}`, body);
  const refusal = { error: 'This event repeats. Reload the page to change it.', code: 'REPEATING_EVENT' };
  for (const body of [saved, { start: saved.start }, { end: saved.end }, { ...saved, all_dates: false }, { ...saved, repeat: null }]) {
    assert.deepEqual(await change(member, body), { status: 409, body: refusal }, JSON.stringify(body));
  }
  assert.deepEqual(await call(member, 'DELETE', `/api/events/${event.id}`), { status: 409, body: refusal });
  assert.equal((await call(member, 'DELETE', `/api/events/${event.id}?all_dates=yes`)).status, 400);
  assert.equal((await change(member2, saved)).status, 404, 'who cannot change it is not told that it repeats');
  assert.equal((await call(member2, 'DELETE', `/api/events/${event.id}`)).status, 404);
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-20')).map((row) => [row.event_date, row.title, row.timestamp.slice(11, 16)]),
    ['2026-03-02', '2026-03-09', '2026-03-16'].map((date) => [date, 'Team sync', '09:00']));
  assert.equal((await change(member, { title: 'Only the title' })).status, 200);
  assert.equal((await change(member, { ...saved, start: '2026-03-02T10:00:00Z', end: '2026-03-02T11:00:00Z', all_dates: true })).status, 200);
  assert.deepEqual((await listed(member, '2026-03-01', '2026-03-10')).map((row) => row.timestamp), ['2026-03-02T10:00:00.000Z', '2026-03-09T10:00:00.000Z']);
  // An event that does not repeat is changed and deleted as before.
  const single = await create({ ...weekly(), repeat: null });
  assert.equal((await call(member, 'PATCH', `/api/events/${single.id}`, saved)).status, 200);
  assert.equal((await call(member, 'DELETE', `/api/events/${single.id}`)).status, 200);
});

test('a series that begins later forgets the deleted dates before its first', opts, async () => {
  const { member } = fx.people;
  const event = await create();
  for (const date of ['2026-03-09', '2026-03-30']) await call(member, 'DELETE', `/api/events/${event.id}?date=${date}`);
  await call(member, 'PATCH', `/api/events/${event.id}`, { start: '2026-03-23T09:00:00Z', end: '2026-03-23T10:00:00Z', all_dates: true });
  assert.deepEqual((await q('SELECT metadata FROM events WHERE id = $1', [event.id])).rows[0].metadata.repeat.skipped, ['2026-03-30']);
  await call(member, 'PATCH', `/api/events/${event.id}`, { start: '2026-03-02T09:00:00Z', end: '2026-03-02T10:00:00Z', all_dates: true });
  assert.deepEqual(dates(await listed(member, '2026-03-01', '2026-04-07')), ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-04-06']);
});

test('exported meeting notes name their own date, also when that date was deleted or the event changed its rhythm', opts, async () => {
  const { member } = fx.people;
  const event = await create();
  const made = await call(member, 'POST', `/api/calendar/events/${event.id}/document`, { date: '2026-03-16' });
  const meeting = async () => String((await exportDocument({ orgId: fx.orgId, userId: member, documentId: made.body.document.id, format: 'markdown' })).body).match(/Meeting:.*Team sync \((.*?)\)/)?.[1];
  assert.equal(await meeting(), '16 Mar 2026, 09:00');
  await call(member, 'DELETE', `/api/events/${event.id}?date=2026-03-16`);
  assert.equal(await meeting(), '16 Mar 2026, 09:00');
  await call(member, 'PATCH', `/api/events/${event.id}`, { repeat: { frequency: 'monthly' } });
  assert.equal(await meeting(), '16 Mar 2026');
});

/** Many rows at once: `metadata` is an SQL expression with the number n, `start` too. */
const many = (count: number, title: string, start: string, metadata: string, owner = fx.people.member) => q(`INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
  SELECT gen_random_uuid()::text, $1, $2, 'native', 'calendar_event', $3, ${start}, ${metadata} FROM generate_series(1, ${count}) n`, [fx.orgId, owner, title]);
const ruleSql = (rest: string) => `jsonb_build_object('repeat', jsonb_build_object('frequency', 'daily', 'timezone', 'UTC', 'skipped', '[]'::jsonb, ${rest}))`;

test('six hundred series, ended or not, take no room from the single event of today', opts, async () => {
  const { member } = fx.people;
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [member]);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const noon = `${today}T12:00:00.000Z`;
  await create({ title: 'Lunch', start: noon, end: `${today}T13:00:00.000Z` });
  const seen = async () => {
    const home = (await call(member, 'GET', '/api/dashboard?tz=UTC')).body.calendar_events.map((row: any) => row.title);
    const defty = ((await executeToolCall('check_calendar', { date: today }, fx.orgId, member)).result as any[]).map((row) => row.title);
    return [home, defty, (await listed(member, today, today)).map((row) => row.title)];
  };
  await many(300, 'Ended by date', `'2020-01-01 09:00'`, ruleSql(`'until', '2020-02-01', 'count', null`));
  await many(300, 'Ended by number', `'2020-01-01 09:00'`, ruleSql(`'until', null, 'count', 5`));
  assert.deepEqual(await seen(), [['Lunch'], ['Lunch'], ['Lunch']]);
  await create({ title: 'Daily', start: '2026-01-01T11:00:00Z', end: '2026-01-01T11:30:00Z', repeat: { frequency: 'daily', timezone: 'UTC' } });
  await create({ title: 'Last time', start: `${new Date(now.getTime() - 2 * DAY).toISOString().slice(0, 10)}T11:30:00Z`, end: `${new Date(now.getTime() - 2 * DAY).toISOString().slice(0, 10)}T11:45:00Z`, repeat: { frequency: 'daily', timezone: 'UTC', count: 3 } });
  assert.deepEqual(await seen(), Array(3).fill(['Daily', 'Last time', 'Lunch']), 'and an ended one takes none from a series that goes on');
  await many(600, 'Not today', `now() - interval '3 days'`, `jsonb_set(${ruleSql(`'until', null, 'count', null`)}, '{repeat,frequency}', '"weekly"')`);
  assert.ok((await seen()).every((titles) => titles.includes('Lunch')));
  await q(`UPDATE users SET timezone = 'Europe/Berlin' WHERE id = $1`, [member]);
});

test('an event whose repeat is null does not repeat, for every reader', opts, async () => {
  const { member } = fx.people;
  const start = new Date(Date.now() + 3_600_000).toISOString();
  await many(1, 'Null repeat', `'${start}'`, `jsonb_build_object('repeat', null, 'start', '${start}')`);
  const day = start.slice(0, 10);
  assert.deepEqual((await listed(member, day, day)).map((row) => [row.title, row.event_date]), [['Null repeat', undefined]]);
  assert.deepEqual(read(await humanCalendarList({}, ctx(member))).map((row: any) => row.title), ['Null repeat']);
  assert.deepEqual(read(await humanSearch({ query: 'null repeat' }, ctx(member))).length, 1);
});

test('among 100,000 events the repeating ones are found by their index', opts, async () => {
  const { member } = fx.people;
  await many(100_000, 'Single', `timestamp '2026-01-01' + n * interval '5 minutes'`, `'{"status":"confirmed"}'::jsonb`);
  await many(40, 'Series', `timestamp '2026-01-01' + n * interval '1 day'`, ruleSql(`'until', null, 'count', null`));
  await q('ANALYZE events');
  const explain = async (query: ReturnType<typeof sql>) => JSON.stringify(((await db.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`)) as any).rows);
  const mine = await explain(sql`SELECT * FROM events WHERE ${and(liveHumanCalendarEventCondition(fx.orgId, member), repeatingSql)}`);
  assert.match(mine, /event_repeating_org_time_idx/);
  assert.doesNotMatch(mine, /Seq Scan","Parallel Aware":(?:true|false),"Async Capable":(?:true|false),"Relation Name":"events"/);
  const everyones = await explain(sql`SELECT events.id FROM events WHERE ${repeatingSql} AND events.timestamp < now() ORDER BY events.org_id, events.timestamp, events.id LIMIT 500`);
  assert.match(everyones, /event_repeating_org_time_idx/);
});

test('the meeting check reads the repeating events in portions, without all-day ones', opts, async () => {
  const { member } = fx.people;
  const soon = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 10 * 60_000);
  await many(7, 'Portion', `timestamp '${new Date(soon.getTime() - 7 * DAY).toISOString().slice(0, 19)}'`, ruleSql(`'until', null, 'count', null`));
  await many(1, 'Whole day', `timestamp '${new Date(soon.getTime() - 7 * DAY).toISOString().slice(0, 19)}'`, `${ruleSql(`'until', null, 'count', null`)} || '{"allDay":true}'`);
  await handleMeetingPrepCheck({} as never, 2);
  const { rows } = await q(`SELECT e.title, count(*)::int AS n FROM meeting_briefs b JOIN events e ON e.id = b.event_id WHERE b.org_id = $1 AND b.user_id = $2 GROUP BY 1`, [fx.orgId, member]);
  assert.deepEqual(rows, [{ title: 'Portion', n: 7 }]);
});

test('someone in another time zone sees the dates at the maker\'s clock time, across both changes to summer time', opts, async () => {
  const { member2 } = fx.people;
  // Every Sunday at 23:30 in New York, made by member2; New York changes its clocks on 8 March, Berlin on 29 March.
  const event = await create({ title: 'Late call', start: '2026-03-02T04:30:00Z', end: '2026-03-02T05:30:00Z', repeat: { frequency: 'weekly', timezone: 'America/New_York' },
    metadata: { attendees: [{ email: emails.get(fx.people.member) }] } }, member2);
  const seen = async (who: string, tz: string, from: string, to: string) => (await call(who, 'GET', `/api/calendar?from=${from}&to=${to}&tz=${tz}`)).body.events
    .map((row: any) => [row.event_date, row.timestamp.slice(0, 16)]);
  const all = [['2026-03-01', '2026-03-02T04:30'], ['2026-03-08', '2026-03-09T03:30'], ['2026-03-15', '2026-03-16T03:30'], ['2026-03-22', '2026-03-23T03:30'], ['2026-03-29', '2026-03-30T03:30'], ['2026-04-05', '2026-04-06T03:30']];
  assert.deepEqual(await seen(member2, 'America/New_York', '2026-03-01', '2026-04-05'), all);
  assert.deepEqual(await seen(fx.people.member, 'Europe/Berlin', '2026-03-02', '2026-04-06'), all, 'on Mondays there');
  assert.deepEqual(await seen(fx.people.member, 'Europe/Berlin', '2026-03-29', '2026-03-29'), []);
  assert.deepEqual(await seen(fx.people.member, 'Europe/Berlin', '2026-03-30', '2026-03-30'), [all[4]]);
  assert.equal((await call(member2, 'DELETE', `/api/events/${event.id}?date=2026-03-29`)).status, 200);
  assert.deepEqual(await seen(fx.people.member, 'Europe/Berlin', '2026-03-30', '2026-03-30'), []);
});

test('another agent than Defty reads its own calendar with the calendar tool, not that of the person who asks', opts, async () => {
  const { member, agentUser } = fx.people;
  const employee = (await q('SELECT id FROM agent_employees WHERE org_id = $1', [fx.orgId])).rows[0].id;
  await create(weekly({ title: 'With the agent', metadata: { attendees: [{ email: emails.get(agentUser) }] } }));
  await create(weekly({ title: 'Without the agent' }));
  const seen = async (date: string, agent?: string) => ((await executeToolCall('check_calendar', { date }, fx.orgId, member, undefined, agent)).result as any[]).map((row) => row.title).sort();
  assert.deepEqual(await seen('2026-03-16', employee), ['With the agent']);
  assert.deepEqual(await seen('2026-03-17', employee), []);
  assert.deepEqual(await seen('2026-03-16'), ['With the agent', 'Without the agent']);
  await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [employee]);
  assert.ok(!Array.isArray((await executeToolCall('check_calendar', { date: '2026-03-16' }, fx.orgId, member, undefined, employee)).result), 'one that is switched off reads nothing');
  await q('UPDATE agent_employees SET is_active = true WHERE id = $1', [employee]);
});

test('shortening a shifted series keeps a left-out date after its end left out and leaves unmappable meeting notes on their original date', opts, async () => {
  const { member } = fx.people;
  const event = await create({
    title: 'Planning', start: '2026-12-07T09:00:00.000Z', end: '2026-12-07T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC' },
  });
  const note14 = await call(member, 'POST', `/api/calendar/events/${event.id}/document`, { date: '2026-12-14' });
  const note21 = await call(member, 'POST', `/api/calendar/events/${event.id}/document`, { date: '2026-12-21' });
  assert.equal(note14.status, 201);
  assert.equal(note21.status, 201);
  assert.equal((await call(member, 'DELETE', `/api/events/${event.id}?date=2026-12-07`)).status, 200);
  assert.equal((await call(member, 'DELETE', `/api/events/${event.id}?date=2026-12-28`)).status, 200);

  const edited = await call(member, 'PATCH', `/api/events/${event.id}`, {
    start: '2026-12-08T09:00:00.000Z', end: '2026-12-08T10:00:00.000Z', all_dates: true,
    repeat: { frequency: 'weekly', count: 2 },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  const stored = (await q('SELECT metadata FROM events WHERE id = $1', [event.id])).rows[0].metadata.repeat;
  assert.deepEqual(stored.skipped, ['2026-12-08', '2026-12-29']);
  const links = (await q(
    'SELECT document_id, event_date FROM document_event_links WHERE org_id = $1 AND event_id = $2',
    [fx.orgId, event.id],
  )).rows;
  const byDoc = new Map(links.map((row: any) => [row.document_id, row.event_date]));
  assert.equal(byDoc.get(note14.body.document.id), '2026-12-15');
  assert.equal(byDoc.get(note21.body.document.id), '2026-12-21');

  // Made longer again, the date somebody deleted does not come back.
  const longer = await call(member, 'PATCH', `/api/events/${event.id}`, {
    start: '2026-12-08T09:00:00.000Z', end: '2026-12-08T10:00:00.000Z', all_dates: true,
    repeat: { frequency: 'weekly', count: 6 },
  });
  assert.equal(longer.status, 200, JSON.stringify(longer.body));
  const again = (await q('SELECT metadata FROM events WHERE id = $1', [event.id])).rows[0].metadata.repeat;
  assert.deepEqual(again.skipped, ['2026-12-08', '2026-12-29']);
});

test('a refused series edit changes neither the event nor its meeting-note links', opts, async () => {
  const { member } = fx.people;
  const snapshot = async (eventId: string) => {
    const ev = (await q('SELECT id, title, body, timestamp, metadata FROM events WHERE id = $1', [eventId])).rows[0];
    const links = (await q(
      'SELECT id, event_id, document_id, event_date FROM document_event_links WHERE org_id = $1 AND event_id = $2 ORDER BY id',
      [fx.orgId, eventId],
    )).rows;
    return { ev, links };
  };

  // Remapping the skipped date onto the sole remaining occurrence leaves no date.
  const onlySkipped = await create({
    title: 'Short sync', start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC', until: '2026-03-10' },
  });
  assert.equal((await call(member, 'POST', `/api/calendar/events/${onlySkipped.id}/document`, { date: '2026-03-02' })).status, 201);
  assert.equal((await call(member, 'DELETE', `/api/events/${onlySkipped.id}?date=2026-03-02`)).status, 200);
  const beforeSkipped = await snapshot(onlySkipped.id);
  const refusedSkipped = await call(member, 'PATCH', `/api/events/${onlySkipped.id}`, {
    start: '2026-03-04T09:00:00.000Z', end: '2026-03-04T10:00:00.000Z', all_dates: true,
  });
  assert.deepEqual([refusedSkipped.status, refusedSkipped.body.code], [400, 'INVALID_REPEAT']);
  assert.deepEqual(await snapshot(onlySkipped.id), beforeSkipped);

  // Shifting with an end before the new first date is also refused without moving links.
  const endBeforeStart = await create({
    title: 'Weekly sync', start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC' },
  });
  assert.equal((await call(member, 'POST', `/api/calendar/events/${endBeforeStart.id}/document`, { date: '2026-03-09' })).status, 201);
  const beforeEnd = await snapshot(endBeforeStart.id);
  const refusedEnd = await call(member, 'PATCH', `/api/events/${endBeforeStart.id}`, {
    start: '2026-03-03T09:00:00.000Z', end: '2026-03-03T10:00:00.000Z', all_dates: true,
    repeat: { frequency: 'weekly', until: '2026-03-01' },
  });
  assert.deepEqual([refusedEnd.status, refusedEnd.body.code], [400, 'INVALID_REPEAT']);
  assert.deepEqual(await snapshot(endBeforeStart.id), beforeEnd);
});
