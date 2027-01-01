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
const { closeDb, db } = await import('../src/lib/db.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');
const { authMiddleware } = await import('../src/middleware/auth.js');
const { authRoutes } = await import('../src/routes/auth.js');
const { workspaceRoutes } = await import('../src/routes/workspace.js');
const { reschedulePersonZone, rescheduleWorkspaceZone } = await import('../src/lib/event-reminders.js');
const { createNativeCalendarInvitationEvent } = await import('../src/lib/native-calendar-invitation-create.js');
const { cancelNativeCalendarEventInTransaction } = await import('../src/lib/native-calendar.js');
const { eventRoutes } = await import('../src/routes/events.js');
const { calendarRoutes } = await import('../src/routes/calendar.js');
const { reminderRoutes } = await import('../src/routes/reminders.js');
const { syncOne } = await import('../src/workers/handlers/ics-sync.js');
const { reminderFireHandler } = await import('../src/workers/handlers/reminder-fire.js');
const { eventReminderFireHandler, eventReminderZoneHandler, rehydrateEventReminders } = await import('../src/workers/handlers/event-reminder-fire.js');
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
app.route('/api/auth', authRoutes);
app.use('/api/*', authMiddleware);
app.route('/api/workspace', workspaceRoutes);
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
  await q(`UPDATE users SET timezone = 'UTC' WHERE id IN (SELECT user_id FROM org_members WHERE org_id = $1)`, [fx.orgId]);
  await q(`UPDATE orgs SET timezone = 'UTC' WHERE id = $1`, [fx.orgId]);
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
async function fire(job?: Job, now?: number): Promise<void> {
  const next = job ?? (await waiting())[0]!;
  mock.timers.enable({ apis: ['Date'], now: now ?? Date.parse(next.data.remindAt) + 1_000 });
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

test('it arrives with calendar notices off too: the person asked for this one', opts, async () => {
  const { member } = fx.people;
  await q(`UPDATE users SET notification_preferences = '{"keywords":[],"channels":{"calendar":false}}'::jsonb WHERE id = $1`, [member]);
  try {
    await remind(member, await create(), 10);
    await fire();
    assert.deepEqual((await notices()).map((row) => [row.user_id, row.title]), [[member, 'Planning']]);
  } finally {
    await q('UPDATE users SET notification_preferences = DEFAULT WHERE id = $1', [member]);
  }
});

test('a late reminder skips an ended occurrence and the series continues', opts, async () => {
  const { member } = fx.people;
  await remind(member, await create(daily()), 0);
  await fire(undefined, at(5).getTime() + HOUR);
  assert.deepEqual(await notices(), []);
  assert.deepEqual(await due(), [at(6).toISOString()]);
  await fire(undefined, at(6).getTime() + HOUR - 1);
  assert.equal((await notices()).length, 1);
});

test('an event without an end is still reminded of when it starts, for an hour', opts, async () => {
  const { member } = fx.people;
  for (const [late, count] of [[1_000, 1], [HOUR, 1]] as const) {
    const event = await create();
    await q(`UPDATE events SET metadata = metadata - 'end' WHERE id = $1`, [event]);
    await remind(member, event, 0);
    await fire(undefined, base.getTime() + late);
    assert.equal((await notices()).length, count);
  }
});

test('an all-day reminder expires at the next midnight where the person is', opts, async () => {
  const { member } = fx.people;
  await zoneOf(member, 'Asia/Tokyo');
  const day = wholeDay();
  const midnightAfter = day.getTime() + DAY - 9 * HOUR;
  await remind(member, await allDay(day), 0);
  await fire(undefined, midnightAfter);
  assert.deepEqual([await notices(), await due()], [[], []]);
  await remind(member, await allDay(day), 0);
  await fire(undefined, midnightAfter - 1);
  assert.equal((await notices()).length, 1);
});

test('after missed occurrences, a daily event reminds once for a running date and waits for the next', opts, async () => {
  const { member } = fx.people;
  await remind(member, await create(daily()), 10);
  const [job] = await waiting();
  const now = at(2).getTime() + 15 * MINUTE;
  await fire(job, now);
  const day2 = at(2).toISOString().slice(0, 10);
  assert.deepEqual((await notices()).map((row) => row.link), [`/calendar?view=day&date=${day2}`]);
  assert.deepEqual(await due(), [new Date(at(3).getTime() - 10 * MINUTE).toISOString()]);
  // Running the same job data again sends nothing more.
  mock.timers.enable({ apis: ['Date'], now });
  await eventReminderFireHandler({ data: job!.data } as never);
  mock.timers.reset();
  assert.equal((await notices()).length, 1);
  assert.deepEqual(await due(), [new Date(at(3).getTime() - 10 * MINUTE).toISOString()]);
});

test('after missed occurrences, a daily event starting within the lead window reminds once for it', opts, async () => {
  const { member } = fx.people;
  await remind(member, await create(daily()), 10);
  await fire(undefined, at(2).getTime() - 5 * MINUTE);
  const day2 = at(2).toISOString().slice(0, 10);
  assert.deepEqual((await notices()).map((row) => row.link), [`/calendar?view=day&date=${day2}`]);
  assert.deepEqual(await due(), [new Date(at(3).getTime() - 10 * MINUTE).toISOString()]);
});

test('after missed occurrences, a daily event whose next reminder time has not arrived waits for it', opts, async () => {
  const { member } = fx.people;
  await remind(member, await create(daily()), 10);
  await fire(undefined, at(2).getTime() - 30 * MINUTE);
  assert.deepEqual(await notices(), []);
  assert.deepEqual(await due(), [new Date(at(2).getTime() - 10 * MINUTE).toISOString()]);
});

test('after missed occurrences, an all-day series catches the running day east, west and across clock changes', opts, async () => {
  const { member } = fx.people;
  const day = wholeDay();
  const day2 = new Date(day.getTime() + 2 * DAY);
  const day3 = new Date(day.getTime() + 3 * DAY);

  await zoneOf(member, 'Asia/Tokyo');
  const east = await allDay(day, everyDay);
  await remind(member, east, 0);
  // 07:00 on day+2 in Tokyo, still day+1 in UTC.
  await fire(undefined, day2.getTime() - 2 * HOUR);
  assert.deepEqual((await notices()).map((row) => row.link), [`/calendar?view=day&date=${day2.toISOString().slice(0, 10)}`]);
  assert.equal(clock((await own(member, east)).next_at, 'Asia/Tokyo'), midnight(day3));

  const links = async () => (await notices()).map((row) => row.link);
  const dayLink = (date: Date) => `/calendar?view=day&date=${date.toISOString().slice(0, 10)}`;
  /** Fires the job of `event` at `now`: exactly one more notice, for `expected`, and the next waits for the day after it. */
  const caughtUp = async (event: string, zone: string, now: number, expected: Date) => {
    const sentBefore = await links();
    const { next_at } = await own(member, event);
    await fire((await waiting()).find((job) => job.data.remindAt === next_at), now);
    assert.deepEqual(await links(), [...sentBefore, dayLink(expected)]);
    assert.equal(clock((await own(member, event)).next_at, zone), midnight(new Date(expected.getTime() + DAY)));
  };

  await zoneOf(member, 'America/Los_Angeles');
  const west = await allDay(day, everyDay);
  await remind(member, west, 0);
  // Early UTC on day+3, still evening on day+2 in Los Angeles.
  await caughtUp(west, 'America/Los_Angeles', day3.getTime() + 3 * HOUR, day2);

  // Across the 23-hour day in spring and the 25-hour day in autumn, in New York.
  await zoneOf(member, 'America/New_York');
  const year = new Date().getUTCFullYear() + 1;
  const firstSunday = (month: number) => new Date(Date.UTC(year, month, 1 + ((7 - new Date(Date.UTC(year, month, 1)).getUTCDay()) % 7)));
  const spring = new Date(firstSunday(2).getTime() + 7 * DAY);
  const fall = firstSunday(10);
  const missed = async (changes: Date) => {
    const event = await allDay(new Date(changes.getTime() - 2 * DAY), everyDay);
    await remind(member, event, 0);
    return event;
  };
  // 00:30 on the day after: the short day ended half an hour ago.
  await caughtUp(await missed(spring), 'America/New_York', spring.getTime() + DAY + 4.5 * HOUR, new Date(spring.getTime() + DAY));
  // 23:30 on the long day, 24 and a half hours after it began.
  await caughtUp(await missed(fall), 'America/New_York', fall.getTime() + DAY + 4.5 * HOUR, fall);
  // 00:30 on the day after the long one.
  await caughtUp(await missed(fall), 'America/New_York', fall.getTime() + DAY + 5.5 * HOUR, new Date(fall.getTime() + DAY));
});

test('after missed occurrences, a subscribed calendar series catches the running row', opts, async () => {
  const { member } = fx.people;
  const calendar = await subscribe();
  const end = new Date(at(0).getTime() + HOUR);
  await calendar.read(['BEGIN:VEVENT', 'UID:feed-daily', 'SUMMARY:Feed standup', `DTSTART:${stamp(at(0))}`, `DTEND:${stamp(end)}`, 'RRULE:FREQ=DAILY;COUNT=4', 'END:VEVENT']);
  await remind(member, await calendar.idOf('feed-daily'), 10);
  await fire(undefined, at(2).getTime() + 15 * MINUTE);
  const day2 = at(2).toISOString().slice(0, 10);
  assert.deepEqual((await notices()).map((row) => [row.title, row.link]), [['Feed standup', `/calendar?view=day&date=${day2}`]]);
  assert.deepEqual(await due(), [new Date(at(3).getTime() - 10 * MINUTE).toISOString()]);
});

test('after missed occurrences, a subscribed event with many short dates in the last hour is reminded of the one that is on', opts, async () => {
  const { member } = fx.people;
  const calendar = await subscribe();
  const every = 10 * MINUTE;
  await calendar.read(['BEGIN:VEVENT', 'UID:often', 'SUMMARY:Check', `DTSTART:${stamp(base)}`, `DTEND:${stamp(new Date(base.getTime() + 5 * MINUTE))}`,
    'RRULE:FREQ=MINUTELY;INTERVAL=10;COUNT=12', 'END:VEVENT']);
  await remind(member, await calendar.idOf('often'), 0);
  assert.deepEqual(await due(), [base.toISOString()]);
  await fire(undefined, base.getTime() + 6 * every + 2 * MINUTE);
  const sent = (await q(`SELECT metadata->>'reminder_id' AS id FROM notifications WHERE org_id = $1 AND type = 'reminder'`, [fx.orgId])).rows;
  assert.deepEqual(sent.map((row) => row.id.includes(new Date(base.getTime() + 6 * every).toISOString())), [true]);
  assert.deepEqual(await due(), [new Date(base.getTime() + 7 * every).toISOString()]);
});

test('after missed occurrences, a subscribed event whose dates overlap goes past the longer ones that began before', opts, async () => {
  const { member } = fx.people;
  const calendar = await subscribe();
  const date = (index: number) => new Date(base.getTime() + index * 10 * MINUTE);
  // Each date lasts two hours, but the one after an hour only five minutes.
  await calendar.read(['BEGIN:VEVENT', 'UID:overlap', 'SUMMARY:Shift', `DTSTART:${stamp(base)}`, `DTEND:${stamp(new Date(base.getTime() + 2 * HOUR))}`,
    'RRULE:FREQ=MINUTELY;INTERVAL=10;COUNT=12', 'END:VEVENT'],
  ['BEGIN:VEVENT', 'UID:overlap', 'SUMMARY:Shift', `RECURRENCE-ID:${stamp(date(6))}`, `DTSTART:${stamp(date(6))}`,
    `DTEND:${stamp(new Date(date(6).getTime() + 5 * MINUTE))}`, 'END:VEVENT']);
  await remind(member, await calendar.idOf('overlap'), 0);
  for (let index = 0; index < 6; index += 1) await fire(undefined, date(index).getTime());
  assert.deepEqual([(await notices()).length, await due()], [6, [date(6).toISOString()]]);
  await fire(undefined, date(7).getTime() + 2 * MINUTE);
  assert.deepEqual([(await notices()).length, await due()], [7, [date(8).toISOString()]]);
});

test('after missed occurrences, a subscribed all-day series with one date at a time of day keeps the order of its starts', opts, async () => {
  const { member } = fx.people;
  await zoneOf(member, 'America/Los_Angeles');
  const calendar = await subscribe();
  const day = wholeDay();
  const next = new Date(day.getTime() + DAY);
  const plain = (date: Date) => date.toISOString().slice(0, 10).replaceAll('-', '');
  // The first date was moved to the evening, which is the next day already in UTC.
  await calendar.read(['BEGIN:VEVENT', 'UID:mixed', 'SUMMARY:Fair', `DTSTART;VALUE=DATE:${plain(day)}`, 'RRULE:FREQ=DAILY;COUNT=4', 'END:VEVENT'],
    ['BEGIN:VEVENT', 'UID:mixed', 'SUMMARY:Fair', `RECURRENCE-ID;VALUE=DATE:${plain(day)}`, `DTSTART:${stamp(new Date(next.getTime() + 4 * HOUR))}`,
      `DTEND:${stamp(new Date(next.getTime() + 5 * HOUR))}`, 'END:VEVENT']);
  await remind(member, await calendar.idOf('mixed'), 0);
  assert.deepEqual(await due(), [new Date(next.getTime() + 4 * HOUR).toISOString()]);
  await fire(undefined, next.getTime() + 10 * HOUR);
  assert.deepEqual((await notices()).map((row) => row.link), [`/calendar?view=day&date=${next.toISOString().slice(0, 10)}`]);
  assert.equal(clock((await due())[0]!, 'America/Los_Angeles'), midnight(new Date(next.getTime() + DAY)));
});

test('after the last occurrence of a series has ended, nothing is sent and nothing waits', opts, async () => {
  const { member } = fx.people;
  const event = await create(daily({ count: 2 }));
  await remind(member, event, 10);
  await fire(undefined, at(2).getTime() + 15 * MINUTE);
  assert.deepEqual([await notices(), await due(), (await own(member, event)).next_at], [[], [], null]);
});

test('catching up handles events without an end, overlapping lengths and skipped dates', opts, async () => {
  const { member } = fx.people;
  // Without an end: counts as an hour.
  const noEnd = await create(daily());
  await q(`UPDATE events SET metadata = metadata - 'end' WHERE id = $1`, [noEnd]);
  await remind(member, noEnd, 10);
  await fire(undefined, at(2).getTime() + 30 * MINUTE);
  assert.equal((await notices()).at(-1).link, `/calendar?view=day&date=${at(2).toISOString().slice(0, 10)}`);
  assert.equal((await own(member, noEnd)).next_at, new Date(at(3).getTime() - 10 * MINUTE).toISOString());

  // Longer than its repeat: daily event lasting three days.
  const longEvent = await create({ ...daily(), end: at(3).toISOString() });
  await remind(member, longEvent, 10);
  const longAt = (await own(member, longEvent)).next_at;
  const longJob = (await waiting()).find((job) => job.data.remindAt === longAt)!;
  await fire(longJob, at(3).getTime() + 15 * MINUTE);
  assert.equal((await notices()).at(-1).link, `/calendar?view=day&date=${at(1).toISOString().slice(0, 10)}`);

  // A skipped running date is passed over for the next one.
  const skipped = await create(daily());
  await remind(member, skipped, 10);
  await deleteOwnEventDate(fx.orgId, member, skipped, at(2).toISOString().slice(0, 10));
  const skipAt = (await own(member, skipped)).next_at;
  const skipJob = (await waiting()).find((job) => job.data.remindAt === skipAt)!;
  const countBeforeSkip = (await notices()).length;
  await fire(skipJob, at(2).getTime() + 15 * MINUTE);
  assert.equal((await notices()).length, countBeforeSkip);
  assert.equal((await own(member, skipped)).next_at, new Date(at(3).getTime() - 10 * MINUTE).toISOString());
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

test('after a restart the reminder queues once and skips the occurrence that ended', opts, async () => {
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
  assert.equal((await notices()).length, 0);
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

// ─── All-day events and time zones ───────────────────────────────────────────

/** A day at midnight UTC, some days from now. */
const wholeDay = (days = 3) => new Date(Math.ceil(Date.now() / DAY) * DAY + days * DAY);
const allDay = async (day: Date, extra: Record<string, unknown> = {}, owner = fx.people.member): Promise<string> => {
  const id = randomUUID();
  await q(`INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata) VALUES ($1, $2, $3, 'native', 'calendar_event', 'Holiday', $4, $5)`,
    [id, fx.orgId, owner, day.toISOString(), { start: day.toISOString(), end: new Date(day.getTime() + DAY).toISOString(), allDay: true, ...extra }]);
  return id;
};
const everyDay = { repeat: { frequency: 'daily', timezone: 'UTC', until: null, count: null, skipped: [] } };
/** "2026-03-16 00:00" of an instant in a zone. */
const clock = (instant: string, timeZone: string) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(instant));
const midnight = (day: Date) => `${day.toISOString().slice(0, 10)} 00:00`;
const zoneOf = (userId: string, zone: string) => q('UPDATE users SET timezone = $2 WHERE id = $1', [userId, zone]);
const written = async () => (await q('SELECT id, xmin::text FROM event_reminders WHERE org_id = $1 ORDER BY id', [fx.orgId])).rows;

test('a person who changes their time zone is reminded of an all-day event at their new midnight, east and west', opts, async () => {
  const { member, member2 } = fx.people;
  const day = wholeDay();
  const [single, series, timed] = [await allDay(day), await allDay(day, everyDay), await create({}, [member2])];
  for (const event of [single, series, timed]) await remind(member, event, 0);
  await remind(member2, timed, 0);
  for (const zone of ['Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Auckland']) {
    assert.equal((await call(member, 'PATCH', '/api/auth/me', { timezone: zone })).status, 200);
    for (const event of [single, series]) assert.equal(clock((await own(member, event)).next_at, zone), midnight(day), `${zone}: the same day`);
    assert.equal((await own(member, timed)).next_at, base.toISOString());
    assert.deepEqual((await due()).sort(), [(await own(member, single)).next_at, (await own(member, single)).next_at, base.toISOString(), base.toISOString()].sort(), 'one job each, none left behind');
  }
  const before = await written();
  await call(member, 'PATCH', '/api/auth/me', { timezone: 'Pacific/Auckland', name: 'Same Zone' });
  assert.deepEqual(await written(), before, 'the same plan writes nothing');
  await fire();
  assert.equal((await notices())[0].title, 'Planning');
});

test('moving east past the midnight of the day, the reminder comes at once, and the day is not reminded of again', opts, async () => {
  const { member } = fx.people;
  await zoneOf(member, 'America/New_York');
  const day = wholeDay();
  const event = await allDay(day, everyDay);
  await remind(member, event, 0);
  // Two hours before midnight in UTC the day has begun in Tokyo and not in New York.
  mock.timers.enable({ apis: ['Date'], now: day.getTime() - 2 * HOUR });
  await db.transaction(async (tx) => {
    await zoneOf(member, 'Asia/Tokyo');
    await reschedulePersonZone(member, tx);
  });
  const [job, ...more] = await waiting();
  assert.deepEqual([job!.data.remindAt, more.length], [new Date(day.getTime() - 2 * HOUR).toISOString(), 0]);
  mock.timers.reset();
  await fire(job);
  assert.deepEqual((await notices()).map((row) => row.link), [`/calendar?view=day&date=${day.toISOString().slice(0, 10)}`]);
  assert.equal(clock((await due())[0]!, 'Asia/Tokyo'), midnight(new Date(day.getTime() + DAY)));
});

test('when the workspace changes its time zone, those without one of their own move, in portions, after the change', opts, async () => {
  const { owner, admin, member, member2 } = fx.people;
  await zoneOf(member2, 'Europe/Berlin');
  const day = wholeDay();
  const event = await allDay(day, { attendees: [admin, member2].map((id) => ({ email: emails.get(id) })) });
  for (const who of [member, admin, member2]) await remind(who, event, 1440);
  const other = (await own(member2, event)).next_at;
  for (const [zone, run] of [['Asia/Kolkata', () => eventReminderZoneHandler({ data: { orgId: fx.orgId } } as never)], ['America/Los_Angeles', () => rescheduleWorkspaceZone(fx.orgId, 1)]] as const) {
    const before = (await own(member, event)).next_at;
    assert.equal((await call(owner, 'PATCH', '/api/workspace', { timezone: zone })).status, 200);
    assert.equal((await own(member, event)).next_at, before, 'not inside the change');
    const queued = await q(`SELECT data FROM job_queue WHERE org_id = $1 AND name = 'event-reminder-zone'`, [fx.orgId]);
    assert.deepEqual(queued.rows.map((row) => row.data), [{ orgId: fx.orgId }]);
    await q(`DELETE FROM job_queue WHERE org_id = $1 AND name = 'event-reminder-zone'`, [fx.orgId]);
    await run();
    for (const who of [member, admin]) assert.equal(clock((await own(who, event)).next_at, zone), midnight(new Date(day.getTime() - DAY)), zone);
    assert.equal((await own(member2, event)).next_at, other);
    assert.equal((await due()).length, 3);
  }
  await call(owner, 'PATCH', '/api/workspace', { name: 'Renamed' });
  assert.equal((await q(`SELECT 1 FROM job_queue WHERE org_id = $1 AND name = 'event-reminder-zone'`, [fx.orgId])).rowCount, 0);
});

test('a reminder that is due for another moment than its event starts at is planned again, not dropped', opts, async () => {
  const { member } = fx.people;
  const day = wholeDay();
  const event = await allDay(day);
  await zoneOf(member, 'Asia/Tokyo');
  await remind(member, event, 0);
  await zoneOf(member, 'America/Los_Angeles');
  await fire();
  assert.deepEqual(await notices(), [], 'the day has not begun there');
  assert.equal(clock((await due())[0]!, 'America/Los_Angeles'), midnight(day));
  await zoneOf(member, 'Asia/Tokyo');
  await fire();
  assert.deepEqual([(await notices()).length, await due()], [1, []], 'the day has begun: it comes, once');

  const timed = await create();
  await remind(member, timed, 10);
  await q('UPDATE events SET timestamp = $2 WHERE id = $1', [timed, at(1).toISOString()]);
  await fire();
  assert.deepEqual(await due(), [new Date(at(1).getTime() - 10 * MINUTE).toISOString()]);
  await q('UPDATE events SET timestamp = $2 WHERE id = $1', [timed, new Date(at(1).getTime() - 5 * MINUTE).toISOString()]);
  await fire();
  assert.deepEqual([(await notices()).length, await due()], [2, []], 'it now starts in five minutes: it comes at once');
});

// ─── A subscribed calendar ───────────────────────────────────────────────────

const stamp = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
const feedEvent = (uid: string, start: Date, title = uid) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${stamp(start)}`, 'END:VEVENT'];
const subscribe = async () => {
  const sub = { id: randomUUID(), org_id: fx.orgId, user_id: fx.people.member, ics_url: 'https://calendar.example.test/b.ics', label: null };
  await q('INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url) VALUES ($1, $2, $3, $4)', [sub.id, sub.org_id, sub.user_id, sub.ics_url]);
  const setText = (...events: string[][]) => { feedText = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n'); };
  const idOf = async (uid: string) => (await q(`SELECT id FROM events WHERE org_id = $1 AND metadata->>'ics_uid' = $2`, [fx.orgId, uid])).rows[0]?.id as string;
  return { read: async (...events: string[][]) => { setText(...events); await syncOne(sub); }, setText, idOf, sub };
};

test('a changed event of a subscribed calendar works out only its own reminders again', opts, async () => {
  const { member } = fx.people;
  const calendar = await subscribe();
  await calendar.read(feedEvent('one', at(0)), feedEvent('two', at(1)), feedEvent('three', at(2)));
  for (const uid of ['one', 'two', 'three']) await remind(member, await calendar.idOf(uid), 10);
  const state = async () => new Map((await q(`SELECT r.ics_uid, r.xmin::text AS row, r.remind_at::text AS at FROM event_reminders r WHERE r.org_id = $1`, [fx.orgId])).rows.map((row) => [row.ics_uid, [row.row, row.at].join()]));
  const before = await state();
  // A reminder of another event of the calendar is held by somebody else: this reading does not wait for it.
  await q('BEGIN');
  await q(`SELECT 1 FROM event_reminders WHERE org_id = $1 AND ics_uid = 'two' FOR UPDATE`, [fx.orgId]);
  const reading = calendar.read(feedEvent('one', new Date(at(0).getTime() + HOUR)), feedEvent('two', at(1)), feedEvent('three', at(2), 'New title'));
  const done = await Promise.race([reading.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 3_000))]);
  await q('COMMIT');
  await reading;
  assert.equal(done, true);
  const now = await state();
  assert.notEqual(now.get('one'), before.get('one'));
  assert.deepEqual([now.get('two'), now.get('three')], [before.get('two'), before.get('three')], 'the same plan writes nothing');
  await calendar.read(feedEvent('one', at(0)), feedEvent('two', at(1)));
  assert.deepEqual([...(await state()).keys()].sort(), ['one', 'two'], 'the one that went took its reminder along');
  assert.equal((await due()).length, 2);
});

test('a reminder set while the calendar is being read is for the time the reading brings', opts, async () => {
  const { member } = fx.people;
  const calendar = await subscribe();
  await calendar.read(feedEvent('one', at(0)));
  const event = await calendar.idOf('one');
  const moved = new Date(at(0).getTime() + 3 * HOUR);
  const minus10 = (date: Date) => new Date(date.getTime() - 10 * MINUTE).toISOString();
  // The reading holds the calendar and has not written this event yet.
  await q('BEGIN');
  await q('SELECT 1 FROM ics_subscriptions WHERE id = $1 FOR NO KEY UPDATE', [calendar.sub.id]);
  const setting = remind(member, event, 10);
  assert.equal(await Promise.race([setting.then(() => 'set'), new Promise((resolve) => setTimeout(() => resolve('waits'), 700))]), 'waits');
  await q(`UPDATE events SET timestamp = $2, metadata = metadata || jsonb_build_object('start', $3::text) WHERE id = $1`, [event, moved.toISOString(), moved.toISOString()]);
  await q('COMMIT');
  assert.equal((await setting).body.next_at, minus10(moved));
  // And both for real, whichever comes first.
  for (let round = 0; round < 6; round += 1) {
    await remind(member, event, null);
    const start = new Date(at(1).getTime() + round * HOUR);
    calendar.setText(feedEvent('one', start));
    const [answer] = await Promise.all([remind(member, event, 10), syncOne(calendar.sub)]);
    assert.equal(answer.status, 200);
    assert.deepEqual([(await own(member, event)).next_at, await due()], [minus10(start), [minus10(start)]], `round ${round}`);
  }
});

// ─── Invitations and cancelled events ────────────────────────────────────────

test('an updated invitation moves its reminder; one that starts to repeat loses it, and nobody is told', opts, async () => {
  const { member } = fx.people;
  const invitation = (start: Date) => {
    const time = (date: Date) => ({ value: stamp(date), value_type: 'date_time' as const, time_zone: null, instant: date.toISOString() });
    return { method: 'REQUEST', uid: 'u', organizer: { address: 'ines@example.test', name: 'Ines' }, sequence: 0, dtstamp: '', recurrence_id: null, start: time(start), end: time(new Date(start.getTime() + HOUR)),
      attendees: [{ address: emails.get(member)!, name: 'M', partstat: 'NEEDS-ACTION', role: 'REQ-PARTICIPANT', kind: 'INDIVIDUAL', rsvp: true, delegated: false }],
      rrule: null, exdates: [], summary: 'Invited', description: '', location: '', source_digest: '', content_digest: '', limitations: [] } as never;
  };
  type Event = Awaited<ReturnType<typeof createNativeCalendarInvitationEvent>>;
  const accept = (start: Date, prior: Event | null = null, rrule: string | null = null, cancel = false) => db.transaction((tx) => createNativeCalendarInvitationEvent(tx as never, {
    owner: { org_id: fx.orgId, user_id: member }, invitation: invitation(start), response: 'accepted', cancel, receiving_address: emails.get(member)!, prior_event: prior ?? null,
    calendar_metadata: { email_invitation: { event: { rrule } } }, at: new Date() }));
  const event = await accept(at(0));
  await remind(member, event!.id, 10);
  const updated = await accept(at(1), event);
  assert.deepEqual(await due(), [new Date(at(1).getTime() - 10 * MINUTE).toISOString()]);
  const [job] = await waiting();
  const repeating = await accept(at(1), updated, 'FREQ=WEEKLY');
  assert.deepEqual([(await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, await due()], [0, []]);
  await fire(job);
  assert.deepEqual(await notices(), []);
  const single = await accept(at(1), repeating);
  await remind(member, single!.id, 10);
  await accept(at(1), single, null, true);
  assert.deepEqual([(await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, await due()], [0, []]);
});

test('a cancelled event has no reminder: reading, setting and removing answer the same', opts, async () => {
  const { member, member2 } = fx.people;
  const event = await create();
  for (const who of [member, member2]) await remind(who, event, 10);
  await db.transaction((tx) => cancelNativeCalendarEventInTransaction(tx, { orgId: fx.orgId, userId: member, eventId: event }));
  assert.deepEqual(await due(), []);
  for (const who of [member, member2]) {
    const answers = [await call(who, 'GET', `/api/events/${event}/reminder`), await remind(who, event, 10), await remind(who, event, null)];
    assert.deepEqual(answers.map(({ status, body }) => [status, body.code]), Array(3).fill([404, 'NOT_FOUND']));
  }
  assert.equal((await q('SELECT 1 FROM event_reminders WHERE org_id = $1', [fx.orgId])).rowCount, 0);
});

test('a reminder that comes late says when it was due, on the clock of the person; one on time does not', opts, async () => {
  const { member } = fx.people;
  await q(`UPDATE users SET timezone = 'Asia/Kolkata' WHERE id = $1`, [member]);
  const remindAt = async (content: string, minutesAgo: number) => {
    const { body } = await call(member, 'POST', '/api/reminders', { content, remind_at: at(0).toISOString() });
    const due = new Date(Date.now() - minutesAgo * MINUTE);
    await q('UPDATE reminders SET remind_at = $2 WHERE id = $1', [body.id, due]);
    await reminderFireHandler({ id: 'x', name: 'reminder-fire', data: { reminderId: body.id }, attempts: 1 } as never);
    return due;
  };
  await remindAt('on time', 1);
  const due = await remindAt('held up', 3 * 60);
  const shown = new Date(due.getTime() + 5.5 * HOUR).toISOString();
  const { rows } = await q(`SELECT title, body FROM notifications WHERE org_id = $1 AND type = 'reminder' ORDER BY created_at`, [fx.orgId]);
  assert.deepEqual(rows.map((row) => row.title), ['on time', 'held up']);
  assert.equal(rows[0].body, null);
  const hour = Number(shown.slice(11, 13));
  assert.match(rows[1].body, new RegExp(`^Was due \\w{3}, \\w{3} ${Number(shown.slice(8, 10))}, ${hour % 12 || 12}:${shown.slice(14, 16)}\\s${hour < 12 ? 'AM' : 'PM'}$`));
});

test('after a three-day pause, a one-day-before reminder of an all-day daily event speaks of tomorrow and never twice for the same day', opts, async () => {
  const { member } = fx.people;
  const day = wholeDay();
  const dayOf = (offset: number) => new Date(day.getTime() + offset * DAY);
  const dayLink = (offset: number) => `/calendar?view=day&date=${dayOf(offset).toISOString().slice(0, 10)}`;

  // 1. Native all-day daily event in UTC: server off for three days past the first occurrence.
  const event = await allDay(day, everyDay);
  await remind(member, event, 1440);
  const [firstJob] = await waiting();
  assert.equal(firstJob!.data.remindAt, dayOf(-1).toISOString());

  const threeDaysOn = dayOf(3).getTime() + 10 * HOUR;
  await fire(firstJob, threeDaysOn);
  assert.deepEqual((await notices()).map((row) => row.link), [dayLink(4)], 'first reminder after pause speaks of tomorrow, not today');
  assert.deepEqual(await due(), [dayOf(4).toISOString()], 'next reminder waits for tomorrow midnight (for day+5)');

  // Re-running the same job sends nothing more.
  mock.timers.enable({ apis: ['Date'], now: threeDaysOn });
  await eventReminderFireHandler({ data: firstJob!.data } as never);
  mock.timers.reset();
  assert.equal((await notices()).length, 1);

  // The following day's reminder speaks of day+5, never day+4 again.
  await fire(undefined, dayOf(4).getTime() + 1_000);
  assert.deepEqual((await notices()).map((row) => row.link), [dayLink(4), dayLink(5)]);
  assert.deepEqual(await due(), [dayOf(5).toISOString()]);

  // 2. Non-UTC timezone (Asia/Tokyo): 07:00 JST on day+3 (still day+2 in UTC) reminds of day+4 in Tokyo.
  await zoneOf(member, 'Asia/Tokyo');
  const east = await allDay(day, everyDay);
  await remind(member, east, 1440);
  const eastAt = (await own(member, east)).next_at;
  const eastJob = (await waiting()).find((job) => job.data.remindAt === eastAt)!;
  await fire(eastJob, dayOf(3).getTime() - 2 * HOUR);
  assert.deepEqual((await notices()).map((row) => row.link), [dayLink(4), dayLink(5), dayLink(4)]);
  assert.equal(clock((await own(member, east)).next_at, 'Asia/Tokyo'), midnight(dayOf(4)));

  // 3. Subscribed ICS all-day daily event in UTC: clock three days on reminds of tomorrow (day+4).
  await zoneOf(member, 'UTC');
  const calendar = await subscribe();
  const plain = (d: Date) => d.toISOString().slice(0, 10).replaceAll('-', '');
  await calendar.read([
    'BEGIN:VEVENT', 'UID:daily-allday-1d', 'SUMMARY:Daily all-day',
    `DTSTART;VALUE=DATE:${plain(day)}`, 'RRULE:FREQ=DAILY;COUNT=7', 'END:VEVENT',
  ]);
  const feedId = await calendar.idOf('daily-allday-1d');
  await remind(member, feedId, 1440);
  const feedAt = (await own(member, feedId)).next_at;
  const feedJob = (await waiting()).find((job) => job.data.remindAt === feedAt)!;
  await fire(feedJob, threeDaysOn);
  assert.deepEqual((await notices()).at(-1), {
    user_id: member,
    title: 'Daily all-day',
    body: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(dayOf(4)),
    link: dayLink(4),
  });
  assert.equal((await own(member, feedId)).next_at, dayOf(4).toISOString());
});

test('after a short pause, a one-day-before reminder whose day has begun speaks of tomorrow, not of the day that is on', opts, async () => {
  const { member } = fx.people;
  const dayOf = (offset: number) => new Date(wholeDay().getTime() + offset * DAY);
  const dayLink = (date: Date) => `/calendar?view=day&date=${date.toISOString().slice(0, 10)}`;
  /** Fires the job of `event` at `now`: exactly one more notice, for `expected`, and the next reminder waits for `next`. */
  const caughtUp = async (event: string, now: number, expected: Date, next: Date) => {
    const before = (await notices()).map((row) => row.link);
    const { next_at } = await own(member, event);
    await fire((await waiting()).find((job) => job.data.remindAt === next_at), now);
    assert.deepEqual((await notices()).map((row) => row.link), [...before, dayLink(expected)]);
    assert.equal((await own(member, event)).next_at, next.toISOString());
  };

  // A whole day, every day: at ten in the morning of the first day tomorrow's reminder is due as well.
  const whole = await allDay(dayOf(0), everyDay);
  await remind(member, whole, 1440);
  await caughtUp(whole, dayOf(0).getTime() + 10 * HOUR, dayOf(1), dayOf(1));

  // The same with a time of day, while today's is on.
  const timed = await create(daily());
  await remind(member, timed, 1440);
  await caughtUp(timed, at(0).getTime() + 15 * MINUTE, at(1), at(1));

  // Every week, or a short time before: nothing later is due yet, so it speaks of the one that is on.
  const weekly = await allDay(dayOf(0), { repeat: { ...everyDay.repeat, frequency: 'weekly' } });
  await remind(member, weekly, 1440);
  await caughtUp(weekly, dayOf(0).getTime() + 10 * HOUR, dayOf(0), dayOf(6));
  const short = await create(daily());
  await remind(member, short, 10);
  await caughtUp(short, at(0).getTime() + 15 * MINUTE, at(0), new Date(at(1).getTime() - 10 * MINUTE));
});

test('after a short pause on the day of 25 hours, a one-day-before reminder speaks of the day after it once', opts, async () => {
  const { member } = fx.people;
  await zoneOf(member, 'America/New_York');
  const year = new Date().getUTCFullYear() + 1;
  const fall = new Date(Date.UTC(year, 10, 1 + ((7 - new Date(Date.UTC(year, 10, 1)).getUTCDay()) % 7)));
  const dayLink = (offset: number) => `/calendar?view=day&date=${new Date(fall.getTime() + offset * DAY).toISOString().slice(0, 10)}`;
  const midnightAt = fall.getTime() + 4 * HOUR;
  // At half past midnight the time for tomorrow is still half an hour away: it waits for that. At ten in the morning it has come.
  for (const now of [midnightAt + 30 * MINUTE, midnightAt + 11 * HOUR]) {
    await q('DELETE FROM notifications WHERE org_id = $1', [fx.orgId]);
    const event = await allDay(fall, everyDay);
    await remind(member, event, 1440);
    const planned = (await own(member, event)).next_at;
    await fire((await waiting()).find((job) => job.data.remindAt === planned), now);
    if (now < midnightAt + HOUR) {
      assert.deepEqual(await notices(), []);
      const waits = (await own(member, event)).next_at;
      assert.equal(waits, new Date(midnightAt + HOUR).toISOString());
      await fire((await waiting()).find((job) => job.data.remindAt === waits));
    }
    assert.deepEqual((await notices()).map((row) => row.link), [dayLink(1)]);
    const following = (await own(member, event)).next_at;
    await fire((await waiting()).find((job) => job.data.remindAt === following));
    assert.deepEqual((await notices()).map((row) => row.link), [dayLink(1), dayLink(2)]);
    await remind(member, event, null);
  }
});
