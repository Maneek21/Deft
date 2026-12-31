/**
 * DB + HTTP regression tests for AG bugfixes:
 * - H-4: Guest calendar isolation bypass via attendee visibility.
 * - H-19: Global task search (int4 overflow, PREFIX-0, alphanumeric prefixes, archived/deleted shadowing).
 * - M-3: Outbound ICS feed (allDay, cancelled events, repeating series source/event_type/UID).
 * - L-2.3: document_event_links & repeat.skipped preservation on repeating series shift/truncation.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before } from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { calendarRoutes } from '../src/routes/calendar.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { eventRoutes } from '../src/routes/events.js';
import { icsPublicRoutes } from '../src/routes/ics.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

const publicApp = new Hono();
publicApp.route('/api/ics', icsPublicRoutes);

let fx: DrivesFixture;
const emails = new Map<string, string>();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('ag-cal-search', {
    routes: [
      { path: '/api/calendar', app: calendarRoutes },
      { path: '/api/dashboard', app: dashboardRoutes },
      { path: '/api/events', app: eventRoutes },
      { path: '/api/search', app: searchRoutes },
    ],
  });
  const { rows } = await q(
    'SELECT u.id, u.email FROM users u JOIN org_members m ON m.user_id = u.id WHERE m.org_id = $1',
    [fx.orgId],
  );
  for (const row of rows) emails.set(row.id, row.email);
});

afterEach(async () => {
  if (!fx) return;
  for (const table of [
    'attention_items',
    'notifications',
    'document_event_links',
    'ics_publish_tokens',
    'tasks',
    'projects',
    'events',
  ]) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
});

after(async () => {
  if (fx) {
    await fx.teardown();
  }
  await closeDb();
});

async function req(userId: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fx.request(userId, method, path, body);
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // plain text / ICS response
  }
  return { status: res.status, body: parsed };
}

test('H-4: guest organizer cannot inject events onto calendars of members sharing no space', opts, async () => {
  const { guest, member, admin } = fx.people;
  // Confirm fixture invariant: guest shares team space with member, and 0 spaces with admin.
  const sharedWithAdmin = await q(
    `SELECT 1 FROM space_members a JOIN space_members b ON a.space_id = b.space_id
     WHERE a.user_id = $1 AND b.user_id = $2`,
    [guest, admin],
  );
  assert.equal(sharedWithAdmin.rowCount, 0);

  const now = new Date();
  const start = new Date(now.getTime() + 60 * 60_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const day = start.toISOString().slice(0, 10);

  const created = await req(guest, 'POST', '/api/events', {
    title: 'Guest Injection Probe',
    start: start.toISOString(),
    end: end.toISOString(),
    metadata: {
      attendees: [
        { email: emails.get(admin), displayName: 'Unshared Admin' },
        { email: emails.get(member), displayName: 'Shared Member' },
      ],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const eventId = created.body.id as string;

  // Unshared admin must NOT see the event on /api/calendar, /api/calendar/events/:id, /api/dashboard, or outbound ICS.
  const adminCal = await req(admin, 'GET', `/api/calendar?from=${day}&to=${day}&tz=UTC`);
  assert.equal(adminCal.status, 200);
  assert.equal(adminCal.body.events.some((e: any) => e.id === eventId), false);

  const adminSingle = await req(admin, 'GET', `/api/calendar/events/${eventId}`);
  assert.equal(adminSingle.status, 404);

  const adminDash = await req(admin, 'GET', '/api/dashboard?tz=UTC');
  assert.equal(adminDash.status, 200);
  assert.equal(adminDash.body.calendar_events.some((e: any) => e.id === eventId), false);

  const adminFeedToken = `h4admin${randomUUID().replace(/-/g, '')}`;
  const memberFeedToken = `h4member${randomUUID().replace(/-/g, '')}`;
  await q(
    `INSERT INTO ics_publish_tokens (id, org_id, user_id, token) VALUES ($1, $2, $3, $4), ($5, $2, $6, $7)`,
    [randomUUID(), fx.orgId, admin, adminFeedToken, randomUUID(), member, memberFeedToken],
  );
  const adminFeedRes = await publicApp.request(`/api/ics/feed/${adminFeedToken}`);
  assert.equal(adminFeedRes.status, 200);
  assert.doesNotMatch(await adminFeedRes.text(), /Guest Injection Probe/);

  // Shared member DOES see the event and can reply to it.
  const memberCal = await req(member, 'GET', `/api/calendar?from=${day}&to=${day}&tz=UTC`);
  assert.equal(memberCal.status, 200);
  const seenByMember = memberCal.body.events.find((e: any) => e.id === eventId);
  assert.ok(seenByMember, 'shared member should see guest event');
  assert.equal(seenByMember.viewer_is_owner, false);
  assert.equal(seenByMember.viewer_can_reply, true);

  const memberSingle = await req(member, 'GET', `/api/calendar/events/${eventId}`);
  assert.equal(memberSingle.status, 200);

  const memberReply = await req(member, 'POST', `/api/events/${eventId}/reply`, { response: 'declined' });
  assert.equal(memberReply.status, 200);

  const memberFeedRes = await publicApp.request(`/api/ics/feed/${memberFeedToken}`);
  assert.equal(memberFeedRes.status, 200);
  assert.match(await memberFeedRes.text(), /Guest Injection Probe/);

  // Guest organizer still sees their own event.
  const guestCal = await req(guest, 'GET', `/api/calendar?from=${day}&to=${day}&tz=UTC`);
  assert.equal(guestCal.status, 200);
  assert.equal(guestCal.body.events.some((e: any) => e.id === eventId), true);
});

test('H-19: global task search handles int4 bounds, PREFIX-0, alphanumeric prefixes, and archived/deleted prefixes', opts, async () => {
  const { member } = fx.people;
  const tag = randomUUID().replace(/[^a-z]/gi, '').slice(0, 3).toUpperCase().padEnd(3, 'X');
  const srcPrefix = `SR${tag.slice(0, 3)}`;
  const digitPrefix = `V9${tag.slice(0, 2)}`;
  const archivedPrefix = `AR${tag.slice(0, 3)}`;
  const deletedPrefix = `DL${tag.slice(0, 3)}`;
  const livePrefix = `LV${tag.slice(0, 3)}`;

  const srcProjId = randomUUID();
  const digitProjId = randomUUID();
  const archivedProjId = randomUUID();
  const deletedProjId = randomUUID();
  const liveProjId = randomUUID();

  await q(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_archived, is_deleted)
     VALUES
       ($1, $6, 'Source Live', $7, $12, 2, false, false),
       ($2, $6, 'Digit Prefix', $8, $12, 1, false, false),
       ($3, $6, 'Archived Shadow', $9, $12, 1, true, false),
       ($4, $6, 'Deleted Shadow', $10, $12, 1, false, true),
       ($5, $6, 'Live Overlap', $11, $12, 1, false, false)`,
    [
      srcProjId, digitProjId, archivedProjId, deletedProjId, liveProjId,
      fx.orgId, srcPrefix, digitPrefix, archivedPrefix, deletedPrefix, livePrefix, member,
    ],
  );

  const srcTask1 = randomUUID();
  const srcTask2 = randomUUID();
  const digitTask1 = randomUUID();
  const liveTask1 = randomUUID();
  const archivedTask1 = randomUUID();
  const deletedTask1 = randomUUID();

  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, is_deleted, is_template, sort_order)
     VALUES
       ($1, $7, $8, 1, 'Routine backlog work', 'todo', 'p2', $13, false, false, 1),
       ($2, $7, $8, 2, $14, 'todo', 'p2', $13, false, false, 2),
       ($3, $7, $9, 1, 'Alphanumeric prefix target', 'todo', 'p2', $13, false, false, 1),
       ($4, $7, $10, 1, 'Inside live overlap project', 'todo', 'p2', $13, false, false, 1),
       ($5, $7, $11, 1, 'Archived task', 'todo', 'p2', $13, false, false, 1),
       ($6, $7, $12, 1, 'Deleted task', 'todo', 'p2', $13, false, false, 1)`,
    [
      srcTask1, srcTask2, digitTask1, liveTask1, archivedTask1, deletedTask1,
      fx.orgId, srcProjId, digitProjId, liveProjId, archivedProjId, deletedProjId,
      member, `Fix ${archivedPrefix} and ${deletedPrefix} and ${livePrefix} timeout`,
    ],
  );

  // 1. Out-of-range int4 must return 200 with empty tasks (never 500 SQLSTATE 22003).
  const overflow = await req(member, 'GET', `/api/search?q=${srcPrefix}-9999999999`);
  assert.equal(overflow.status, 200, JSON.stringify(overflow.body));
  assert.deepEqual(overflow.body.tasks, []);

  // 2. PREFIX-0 must return 200 with empty tasks (never dump all tasks in project).
  const zero = await req(member, 'GET', `/api/search?q=${srcPrefix}-0`);
  assert.equal(zero.status, 200, JSON.stringify(zero.body));
  assert.deepEqual(zero.body.tasks, []);

  // 3. Digit-containing prefix key (e.g. V9XX-1) must match the task.
  const digitKey = await req(member, 'GET', `/api/search?q=${digitPrefix}-1`);
  assert.equal(digitKey.status, 200);
  assert.deepEqual(digitKey.body.tasks.map((t: any) => t.id), [digitTask1]);

  // 4. Archived project prefix must not shadow matching live task titles.
  const archivedWord = await req(member, 'GET', `/api/search?q=${archivedPrefix.toLowerCase()}`);
  assert.equal(archivedWord.status, 200);
  assert.deepEqual(archivedWord.body.tasks.map((t: any) => t.id), [srcTask2]);

  // 5. Soft-deleted project prefix must not shadow matching live task titles.
  const deletedWord = await req(member, 'GET', `/api/search?q=${deletedPrefix.toLowerCase()}`);
  assert.equal(deletedWord.status, 200);
  assert.deepEqual(deletedWord.body.tasks.map((t: any) => t.id), [srcTask2]);

  // 6. Bare live project prefix returns both project tasks and matching titles in other live projects.
  const liveWord = await req(member, 'GET', `/api/search?q=${livePrefix.toLowerCase()}`);
  assert.equal(liveWord.status, 200);
  const liveIds = new Set(liveWord.body.tasks.map((t: any) => t.id));
  assert.ok(liveIds.has(liveTask1), 'should include task from matching live project');
  assert.ok(liveIds.has(srcTask2), 'should include live task matching prefix word in title');
});

test('M-3: outbound ICS feed honors allDay, excludes cancelled events, and scopes repeating series', opts, async () => {
  const { member } = fx.people;
  const feedToken = `m3feed${randomUUID().replace(/-/g, '')}`;
  await q(
    `INSERT INTO ics_publish_tokens (id, org_id, user_id, token) VALUES ($1, $2, $3, $4)`,
    [randomUUID(), fx.orgId, member, feedToken],
  );

  const tomorrow = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000);
  const dayAfter = new Date(tomorrow.getTime() + 86_400_000);
  const ymd = (d: Date) => d.toISOString().slice(0, 10).replaceAll('-', '');

  const allDayId = randomUUID();
  const canceledId = randomUUID();
  const canceledSeriesId = randomUUID();
  const badSeriesId = randomUUID();
  const goodNativeSeriesId = randomUUID();
  const goodIcsSeriesId = randomUUID();

  await q(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
     VALUES
       ($1, $7, $8, 'native', 'calendar_event', 'M3-ALLDAY', $9, $10::jsonb),
       ($2, $7, $8, 'native', 'calendar_event', 'M3-CANCELED', $9, $11::jsonb),
       ($3, $7, $8, 'native', 'calendar_event', 'M3-CANCELED-SERIES', $9, $12::jsonb),
       ($4, $7, $8, 'google_calendar', 'metric_ping', 'M3-BAD-SERIES', $9, $13::jsonb),
       ($5, $7, $8, 'native', 'calendar_event', 'M3-GOOD-NATIVE-SERIES', $9, $14::jsonb),
       ($6, $7, $8, 'ics', 'calendar_event', 'M3-GOOD-ICS-SERIES', $9, $15::jsonb)`,
    [
      allDayId, canceledId, canceledSeriesId, badSeriesId, goodNativeSeriesId, goodIcsSeriesId,
      fx.orgId, member, tomorrow,
      JSON.stringify({ start: tomorrow.toISOString(), end: dayAfter.toISOString(), allDay: true, status: 'confirmed' }),
      JSON.stringify({ start: tomorrow.toISOString(), end: dayAfter.toISOString(), status: 'canceled' }),
      JSON.stringify({
        start: tomorrow.toISOString(),
        end: new Date(tomorrow.getTime() + 3_600_000).toISOString(),
        status: 'cancelled',
        repeat: { frequency: 'weekly', timezone: 'UTC', count: 3, until: null, skipped: [] },
      }),
      JSON.stringify({
        start: tomorrow.toISOString(),
        end: new Date(tomorrow.getTime() + 3_600_000).toISOString(),
        repeat: { frequency: 'weekly', timezone: 'UTC', count: 3, until: null, skipped: [] },
      }),
      JSON.stringify({
        start: tomorrow.toISOString(),
        end: new Date(tomorrow.getTime() + 3_600_000).toISOString(),
        status: 'confirmed',
        repeat: { frequency: 'weekly', timezone: 'UTC', count: 3, until: null, skipped: [] },
      }),
      JSON.stringify({
        start: tomorrow.toISOString(),
        end: new Date(tomorrow.getTime() + 3_600_000).toISOString(),
        status: 'confirmed',
        repeat: { frequency: 'weekly', timezone: 'UTC', count: 3, until: null, skipped: [] },
      }),
    ],
  );

  const res = await publicApp.request(`/api/ics/feed/${feedToken}`);
  assert.equal(res.status, 200);
  const ics = await res.text();
  const blockOf = (title: string) => ics.split('BEGIN:VEVENT').find((b) => b.includes(`SUMMARY:${title}\r\n`));

  const allDayBlock = blockOf('M3-ALLDAY');
  assert.ok(allDayBlock, 'all-day event should be present');
  assert.ok(allDayBlock.includes(`DTSTART;VALUE=DATE:${ymd(tomorrow)}\r\n`), allDayBlock);
  assert.ok(allDayBlock.includes(`DTEND;VALUE=DATE:${ymd(dayAfter)}\r\n`), allDayBlock);
  assert.doesNotMatch(allDayBlock, /DTSTART:\d{8}T/);

  assert.equal(blockOf('M3-CANCELED'), undefined, 'canceled single event must be excluded');
  assert.equal(blockOf('M3-CANCELED-SERIES'), undefined, 'cancelled repeating series must be excluded');
  assert.equal(blockOf('M3-BAD-SERIES'), undefined, 'non-native/ics or non-calendar_event repeating row must be excluded');

  const nativeSeriesBlock = blockOf('M3-GOOD-NATIVE-SERIES');
  assert.ok(nativeSeriesBlock, 'live native repeating series should be included');
  assert.ok(nativeSeriesBlock.includes(`UID:native-event-${goodNativeSeriesId}@deft\r\n`));

  const icsSeriesBlock = blockOf('M3-GOOD-ICS-SERIES');
  assert.ok(icsSeriesBlock, 'live ics repeating series should be included');
  assert.ok(icsSeriesBlock.includes(`UID:ics-event-${goodIcsSeriesId}@deft\r\n`));
});

test('L-2.3: shifting or truncating a repeating series preserves out-of-bounds document_event_links and drops out-of-bounds skipped dates', opts, async () => {
  const { member } = fx.people;

  // 1. Shift start past an existing meeting note date.
  const created = await req(member, 'POST', '/api/events', {
    title: 'L23 Weekly Sync',
    start: '2026-12-07T09:00:00.000Z',
    end: '2026-12-07T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const eventId = created.body.id as string;

  const docRes = await req(member, 'POST', `/api/calendar/events/${eventId}/document`, { date: '2026-12-14' });
  assert.equal(docRes.status, 201, JSON.stringify(docRes.body));

  const shifted = await req(member, 'PATCH', `/api/events/${eventId}`, {
    start: '2026-12-29T09:00:00.000Z',
    end: '2026-12-29T10:00:00.000Z',
    all_dates: true,
  });
  assert.equal(shifted.status, 200, JSON.stringify(shifted.body));

  const linkAfterShift = await q(
    `SELECT event_date FROM document_event_links WHERE org_id = $1 AND event_id = $2`,
    [fx.orgId, eventId],
  );
  assert.deepEqual(linkAfterShift.rows, [{ event_date: '2026-12-14' }]);

  // 2. Truncate count while shifting weekday: in-bounds link moves, out-of-bounds skipped date is dropped.
  const created2 = await req(member, 'POST', '/api/events', {
    title: 'L23 Counted Sync',
    start: '2026-12-07T09:00:00.000Z',
    end: '2026-12-07T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC', count: 3 },
  });
  assert.equal(created2.status, 201, JSON.stringify(created2.body));
  const event2Id = created2.body.id as string;

  assert.equal((await req(member, 'DELETE', `/api/events/${event2Id}?date=2026-12-21`)).status, 200);
  const doc2Res = await req(member, 'POST', `/api/calendar/events/${event2Id}/document`, { date: '2026-12-14' });
  assert.equal(doc2Res.status, 201, JSON.stringify(doc2Res.body));

  const truncated = await req(member, 'PATCH', `/api/events/${event2Id}`, {
    start: '2026-12-08T09:00:00.000Z',
    end: '2026-12-08T10:00:00.000Z',
    repeat: { frequency: 'weekly', timezone: 'UTC', count: 2 },
    all_dates: true,
  });
  assert.equal(truncated.status, 200, JSON.stringify(truncated.body));

  const ev2Row = await q(`SELECT metadata FROM events WHERE id = $1`, [event2Id]);
  assert.deepEqual(ev2Row.rows[0].metadata.repeat.skipped, []);

  const link2After = await q(
    `SELECT event_date FROM document_event_links WHERE org_id = $1 AND event_id = $2`,
    [fx.orgId, event2Id],
  );
  assert.deepEqual(link2After.rows, [{ event_date: '2026-12-15' }]);
});
