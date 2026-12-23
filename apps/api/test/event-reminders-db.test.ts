/**
 * Each person's own reminder on an event, over HTTP with the real session
 * middleware, the real queue rows and the real handler.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/event-reminders-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before, mock } from 'node:test';
import { Hono } from 'hono';

let feedText = '';
const actualFetch = await import('../src/lib/public-http-fetch.js');
mock.module(new URL('../src/lib/public-http-fetch.ts', import.meta.url).href, { namedExports: { ...actualFetch, fetchCalendarFeedText: async () => feedText } });
const { closeDb } = await import('../src/lib/db.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');
const { authMiddleware } = await import('../src/middleware/auth.js');
const { eventRoutes } = await import('../src/routes/events.js');
const { calendarRoutes } = await import('../src/routes/calendar.js');
const { reminderRoutes } = await import('../src/routes/reminders.js');
const { syncOne } = await import('../src/workers/handlers/ics-sync.js');
const { eventReminderFireHandler, rehydrateEventReminders } = await import('../src/workers/handlers/event-reminder-fire.js');
const { humanCalendarEventCancel, humanCalendarEventUpdate } = await import('../src/lib/mcp-tools/human.js');
const { _setWorkspaceLimitsForTest, DEFAULT_WORKSPACE_LIMITS } = await import('../src/lib/workspace-limits.js');
const { changeOwnNativeEvent } = await import('../src/lib/native-event-update.js');
const { deleteOwnEventDate } = await import('../src/lib/native-event-delete.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000;
const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/events', eventRoutes);
app.route('/api/calendar', calendarRoutes);
app.route('/api/reminders', reminderRoutes);

let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
let leaving: string;
const tokens = new Map<string, string>();
const emails = new Map<string, string>();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('event-reminders');
  leaving = await fx.addPerson();
  const { rows } = await q('SELECT u.id, u.email, m.org_id FROM users u JOIN org_members m ON m.user_id = u.id WHERE m.org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
  for (const row of rows) {
    emails.set(row.id, row.email);
    if (row.id !== fx.people.agentUser) tokens.set(row.id, (await createWebSession({ id: row.id, email: row.email, org_id: row.org_id })).accessToken);
  }
});
afterEach(async () => {
  if (!fx) return;
  _setWorkspaceLimitsForTest(undefined);
  mock.timers.reset();
  for (const table of ['event_reminders', 'reminders', 'job_queue', 'notifications', 'events', 'ics_subscriptions']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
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
  return { status: res.status, body: await res.json().catch(() => null) };
}
const remind = (userId: string | null, eventId: string, minutes: unknown) => call(userId, 'PUT', `/api/events/${eventId}/reminder`, { minutes_before: minutes });
const own = async (userId: string, eventId: string) => (await call(userId, 'GET', `/api/events/${eventId}/reminder`)).body;

/** On the hour, two days from now. */
const base = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 2 * DAY);
const at = (days: number) => new Date(base.getTime() + days * DAY);
const create = async (extra: Record<string, unknown> = {}, invited: string[] = [fx.people.member2], start = base) => (await call(fx.people.member, 'POST', '/api/events', {
  title: 'Planning', start: start.toISOString(), end: new Date(start.getTime() + HOUR).toISOString(),
  metadata: { attendees: invited.map((id) => ({ email: emails.get(id) })) }, ...extra,
})).body.id as string;
const daily = (extra = {}) => ({ repeat: { frequency: 'daily', timezone: 'UTC', ...extra } });

type Job = { data: { eventReminderId: string; remindAt: string }; at: string };
const waiting = async (): Promise<Job[]> => (await q(`SELECT data, to_char(run_at AT TIME ZONE current_setting('TimeZone') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS at
  FROM job_queue WHERE org_id = $1 AND name = 'event-reminder-fire' AND status = 'pending' ORDER BY run_at`, [fx.orgId])).rows;
const due = async () => (await waiting()).map((job) => job.data.remindAt);
const notices = async () => (await q(`SELECT user_id, title, body, link FROM notifications WHERE org_id = $1 AND type = 'reminder' ORDER BY created_at, id`, [fx.orgId])).rows;
/** Runs the job that waits, at the time it waits for, as the worker does. */
async function fire(job?: Job): Promise<void> {
  const next = job ?? (await waiting())[0]!;
  mock.timers.enable({ apis: ['Date'], now: Date.parse(next.data.remindAt) + 1_000 });
  await q(`UPDATE job_queue SET status = 'running' WHERE org_id = $1 AND data->>'remindAt' = $2 AND status = 'pending'`, [fx.orgId, next.data.remindAt]);
  await eventReminderFireHandler({ data: next.data } as never);
  await q(`UPDATE job_queue SET status = 'completed' WHERE org_id = $1 AND status = 'running'`, [fx.orgId]);
  mock.timers.reset();
}

test('everyone who sees the event sets their own; nobody else can, and nobody sees another\'s', opts, async () => {
  const { owner, member, member2, guest, outsider, agentUser } = fx.people;
  const event = await create({}, [member2, guest, agentUser, outsider]);
  assert.deepEqual(await own(member, event), { minutes_before: null, next_at: null });
  const set = await remind(member2, event, 10);
  assert.deepEqual([set.status, set.body], [200, { minutes_before: 10, next_at: new Date(base.getTime() - 10 * MINUTE).toISOString() }]);
  assert.deepEqual(await own(member2, event), set.body);
  assert.deepEqual(await own(member, event), { minutes_before: null, next_at: null }, 'the creator is not told');
  for (const who of [owner, guest, outsider]) {
    assert.equal((await remind(who, event, 5)).status, 404, who);
    assert.equal((await call(who, 'GET', `/api/events/${event}/reminder`)).status, 404, who);
  }
  for (const key of [null, 'deft_agent_key', `sk-${randomUUID()}`]) assert.equal((await remind(key, event, 5)).status, 401);
  for (const bad of [7, -5, '10', undefined, 2880]) assert.equal((await remind(member, event, bad)).status, 400, String(bad));
  const shown = JSON.stringify((await call(member, 'GET', `/api/calendar?from=${base.toISOString().slice(0, 10)}&to=${at(1).toISOString().slice(0, 10)}`)).body);
  assert.doesNotMatch(shown, /minutes_before|event_reminder/);
  assert.deepEqual((await call(member2, 'GET', '/api/reminders')).body, [], 'it is set on the event, not in the list of reminders');
  assert.equal((await remind(member2, event, null)).status, 200);
  assert.deepEqual([(await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, await due()], [0, []]);
});

test('it arrives once, as a reminder, with the day and time where the person is', opts, async () => {
  const { member, member2 } = fx.people;
  await q(`UPDATE users SET timezone = 'Asia/Tokyo' WHERE id = $1`, [member2]);
  const event = await create();
  await remind(member, event, 0);
  await remind(member2, event, 60);
  const [first, second] = await waiting();
  assert.ok(Math.abs(Date.parse(`${first!.at}Z`) - (base.getTime() - HOUR)) < 2_000, first!.at);
  await fire(first);
  await fire(first);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(base);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(base);
  assert.deepEqual(await notices(), [{ user_id: member2, title: 'Planning', body: time, link: `/calendar?view=day&date=${day}` }]);
  assert.deepEqual(await own(member2, event), { minutes_before: 60, next_at: null });
  await fire(second);
  assert.deepEqual((await notices()).map((row) => row.user_id), [member2, member]);
  assert.deepEqual(await due(), []);
});

test('a series reminds before every date, one waiting at a time, and not of a deleted date', opts, async () => {
  const { member } = fx.people;
  const event = await create(daily({ count: 4 }));
  await remind(member, event, 30);
  const before = (days: number) => new Date(at(days).getTime() - 30 * MINUTE).toISOString();
  assert.deepEqual(await due(), [before(0)]);
  await fire();
  assert.deepEqual(await due(), [before(1)]);
  mock.timers.enable({ apis: ['Date'], now: at(0).getTime() });
  await deleteOwnEventDate(fx.orgId, member, event, at(1).toISOString().slice(0, 10));
  mock.timers.reset();
  assert.deepEqual(await due(), [before(2)]);
  await fire();
  await fire();
  assert.deepEqual([await due(), (await notices()).length, (await own(member, event)).next_at], [[], 3, null]);
});

test('it follows the event when it is moved, and ends with it', opts, async () => {
  const { member, member2 } = fx.people;
  const event = await create();
  await remind(member, event, 5);
  await remind(member2, event, 5);
  const [old] = await waiting();
  const move = (start: Date) => call(member, 'PATCH', `/api/events/${event}`, { start: start.toISOString(), end: new Date(start.getTime() + HOUR).toISOString() });
  await move(at(-1));
  assert.deepEqual(await due(), Array(2).fill(new Date(at(-1).getTime() - 5 * MINUTE).toISOString()), 'only the new time waits');
  await fire(old);
  assert.deepEqual(await notices(), [], 'the job of the old time does nothing');
  await move(at(0));
  assert.deepEqual(await due(), Array(2).fill(old!.data.remindAt), 'moved back');
  const ctx = { org_id: fx.orgId, user_id: member, role: 'member', scopes: ['write:calendar'] } as never;
  await humanCalendarEventUpdate({ event_id: event, start: at(1).toISOString(), end: at(1.5).toISOString() }, ctx);
  assert.equal((await due())[0], new Date(at(1).getTime() - 5 * MINUTE).toISOString(), 'also when a personal AI app moves it');
  // The day-before reminder came; the event moves to a later day: that day has its own.
  await remind(member2, event, 1440);
  const [dayBefore] = await waiting();
  await fire(dayBefore);
  await move(at(4));
  assert.ok((await due()).includes(at(3).toISOString()));
  await humanCalendarEventCancel({ event_id: event }, ctx);
  assert.deepEqual([(await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, await due()], [0, []]);
});

test('it ends when the person can no longer see the event', opts, async () => {
  const { member, member2, admin } = fx.people;
  const event = await create({}, [member2, admin, leaving]);
  for (const who of [member2, admin, leaving]) await remind(who, event, 0);
  await call(member, 'PATCH', `/api/events/${event}`, { metadata: { attendees: [admin, leaving].map((id) => ({ email: emails.get(id) })) } });
  assert.deepEqual((await q('SELECT user_id FROM event_reminders WHERE org_id = $1 ORDER BY user_id', [fx.orgId])).rows.map((row) => row.user_id), [admin, leaving].sort());
  await q(`UPDATE org_members SET is_active = false WHERE user_id = $1`, [leaving]);
  await q(`UPDATE org_members SET role = 'guest' WHERE user_id = $1`, [admin]);
  for (const job of await waiting()) await fire(job);
  assert.deepEqual(await notices(), []);
  assert.equal((await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, 0);
  await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [admin]);
});

test('after a restart the one that waits is queued again, once, and a late one still comes', opts, async () => {
  const { member } = fx.people;
  const event = await create(daily());
  await remind(member, event, 0);
  const [job] = await waiting();
  await rehydrateEventReminders();
  assert.deepEqual(await due(), [job!.data.remindAt]);
  await q('DELETE FROM job_queue WHERE org_id = $1', [fx.orgId]);
  // The server was down for three days.
  mock.timers.enable({ apis: ['Date'], now: at(3).getTime() - HOUR });
  await rehydrateEventReminders();
  await rehydrateEventReminders();
  const [late, ...more] = await waiting();
  assert.equal(more.length, 0);
  await eventReminderFireHandler({ data: late!.data } as never);
  await eventReminderFireHandler({ data: late!.data } as never);
  assert.equal((await notices()).length, 1);
  assert.equal((await due()).at(-1), at(3).toISOString(), 'then the next date still to come');
});

test('a reminder that is due but not sent yet is not lost when the event is changed', opts, async () => {
  const { member } = fx.people;
  const event = await create(daily());
  await remind(member, event, 0);
  const [job] = await waiting();
  const change = (set: { title?: string; timestamp?: Date }) => changeOwnNativeEvent({ orgId: fx.orgId, userId: member }, event, (existing) => {
    const { repeat: _repeat, ...metadata } = existing.metadata as Record<string, unknown>;
    return { set, metadata };
  });
  mock.timers.enable({ apis: ['Date'], now: at(0).getTime() + 5 * MINUTE });
  await change({ title: 'Renamed' });
  assert.deepEqual(await due(), [job!.data.remindAt], 'it still waits');
  await change({ timestamp: new Date(at(0).getTime() + HOUR) });
  assert.deepEqual(await due(), [new Date(at(0).getTime() + HOUR).toISOString()], 'its date moved: the reminder follows');
  mock.timers.reset();
});

test('the workspace limit on waiting reminders counts these too, one for a whole series', opts, async () => {
  const { member, member2 } = fx.people;
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, reminders: 2 });
  const event = await create(daily());
  assert.equal((await remind(member, event, 0)).status, 200);
  assert.equal((await call(member, 'POST', '/api/reminders', { content: 'x', remind_at: at(0).toISOString() })).status, 201);
  const full = await remind(member2, event, 0);
  assert.deepEqual([full.status, full.body.code], [409, 'WORKSPACE_SCHEDULE_LIMIT']);
  assert.equal((await call(member, 'POST', '/api/reminders', { content: 'y', remind_at: at(0).toISOString() })).status, 409);
  assert.equal((await remind(member, event, 60)).status, 200, 'changing one that waits takes no more room');
  await fire();
  assert.equal((await due()).length, 1, 'a series goes on at the limit');
});

test('an imported event with a repeat rule of its own takes no reminder', opts, async () => {
  const { member } = fx.people;
  for (const [rrule, status] of [['FREQ=DAILY', 404], [null, 200]] as const) {
    const event = randomUUID();
    await q(`INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata) VALUES ($1, $2, $3, 'native', 'calendar_event', 'Invited', $4, $5)`,
      [event, fx.orgId, member, base.toISOString(), { start: base.toISOString(), end: at(1).toISOString(), imported_source: { event: { rrule } } }]);
    assert.equal((await remind(member, event, 5)).status, status);
    assert.equal((await call(member, 'GET', `/api/events/${event}/reminder`)).status, status);
  }
});

test('an all-day event starts at the person\'s own midnight', opts, async () => {
  const { member } = fx.people;
  await q(`UPDATE users SET timezone = 'America/New_York' WHERE id = $1`, [member]);
  const day = new Date(Math.ceil(Date.now() / DAY) * DAY + 3 * DAY);
  const event = randomUUID();
  await q(`INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata) VALUES ($1, $2, $3, 'native', 'calendar_event', 'Holiday', $4, $5)`,
    [event, fx.orgId, member, day.toISOString(), { start: day.toISOString(), end: new Date(day.getTime() + DAY).toISOString(), allDay: true }]);
  const { body } = await remind(member, event, 0);
  assert.equal(new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'short' }).format(new Date(body.next_at)), `${day.toISOString().slice(0, 10)} 00:00`);
  await fire();
  assert.match((await notices())[0].body, /^\w{3}, \w{3} \d+$/);
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [member]);
});

test('an event of a subscribed calendar: every date of a series, following each reading of the calendar', opts, async () => {
  const { member, member2 } = fx.people;
  const sub = { id: randomUUID(), org_id: fx.orgId, user_id: member, ics_url: 'https://calendar.example.test/a.ics', label: null };
  await q('INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url) VALUES ($1, $2, $3, $4)', [sub.id, sub.org_id, member, sub.ics_url]);
  const stamp = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const read = async (...lines: string[]) => {
    feedText = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR', ''].join('\r\n');
    await syncOne(sub);
  };
  const series = (start: Date) => ['BEGIN:VEVENT', 'UID:s', 'SUMMARY:Their sync', `DTSTART:${stamp(start)}`, 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT'];
  await read(...series(at(0)));
  const rows = (await q(`SELECT id FROM events WHERE org_id = $1 ORDER BY timestamp`, [fx.orgId])).rows.map((row) => row.id);
  assert.equal(rows.length, 3);
  assert.equal((await remind(member2, rows[0], 10)).status, 404, 'a connected calendar is its owner\'s');
  await remind(member, rows[2], 10);
  assert.equal((await own(member, rows[0])).minutes_before, 10, 'one choice for the whole series');
  const minus10 = (date: Date) => new Date(date.getTime() - 10 * MINUTE).toISOString();
  assert.deepEqual(await due(), [minus10(at(0))]);
  await fire();
  assert.deepEqual([await due(), (await notices()).map((row) => row.title)], [[minus10(at(1))], ['Their sync']]);
  const later = new Date(at(0).getTime() + HOUR);
  await read(...series(later));
  assert.equal((await due()).length, 1);
  assert.equal((await due())[0], minus10(later), 'it follows the calendar');
  await read();
  assert.deepEqual([(await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, await due()], [0, []]);
  // The calendar itself is removed: its reminders go with it, and the job left behind does nothing.
  await read(...series(at(0)));
  await remind(member, (await q('SELECT id FROM events WHERE org_id = $1 LIMIT 1', [fx.orgId])).rows[0].id, 10);
  const [job] = await waiting();
  await q('DELETE FROM ics_subscriptions WHERE id = $1', [sub.id]);
  await fire(job);
  assert.equal((await notices()).length, 1);
});
