import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { calendarRoutes } from '../src/routes/calendar.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const manyUser = randomUUID();
const smallUser = randomUUID();
const badInvUser = randomUUID();
const outsider = randomUUID();
const secretRoom = randomUUID();

const seriesId = randomUUID();
const movedId = randomUUID();
const octSingle1 = randomUUID();
const octSingle2 = randomUUID();
const todayMeetingMany = randomUUID();
const todayMeetingBad = randomUUID();
const invHash = 'a'.repeat(64);
const accountId = `acct-${run}`;

function icsStamp(iso: string) {
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function invitationMeta(params: {
  uid: string;
  start: string;
  end: string;
  rrule?: string | null;
  recurrenceId?: string | null;
}) {
  return {
    start: params.start,
    end: params.end,
    status: 'confirmed',
    allDay: false,
    email_invitation_response: 'accepted',
    email_invitation: {
      schema_version: 'deft.email_calendar_event.v1',
      account_id: accountId,
      invitation_id: invHash,
      uid: params.uid,
      organizer: 'organizer@example.test',
      start: { value: icsStamp(params.start), value_type: 'date_time', time_zone: null, instant: params.start },
      end: { value: icsStamp(params.end), value_type: 'date_time', time_zone: null, instant: params.end },
      rrule: params.rrule ?? null,
      exdates: [],
      recurrence_id: params.recurrenceId
        ? { value: icsStamp(params.recurrenceId), value_type: 'date_time', time_zone: null, instant: params.recurrenceId }
        : null,
      sequence: 1,
      dtstamp: '2023-12-01T00:00:00.000Z',
    },
  };
}

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Many Invitations', $2)`, [org, `cmi-${run}`]);
  for (const [id, tag] of [[manyUser, 'many'], [smallUser, 'small'], [badInvUser, 'bad'], [outsider, 'out']] as const) {
    await c.query(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
      [id, `cmi-${run}-${tag}@test.local`, `CMI ${tag}`],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`,
      [org, id],
    );
  }
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, 'cmi secret room', 'private', $3, false)`,
    [secretRoom, org, outsider],
  );
  await c.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`,
    [secretRoom, outsider],
  );

  // One statement inserts 520 historical accepted single invitations (2024-01-05 .. 2026-09-20).
  await c.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
     SELECT
       gen_random_uuid()::text,
       $1,
       $2,
       'native',
       'calendar_event',
       'Past single ' || g.n,
       'organizer@example.test',
       (TIMESTAMP '2024-01-05 10:00:00' + (g.n * INTERVAL '36 hours')),
       jsonb_build_object(
         'start', to_char(TIMESTAMP '2024-01-05 10:00:00' + (g.n * INTERVAL '36 hours'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),
         'end', to_char(TIMESTAMP '2024-01-05 11:00:00' + (g.n * INTERVAL '36 hours'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),
         'status', 'confirmed',
         'allDay', false,
         'email_invitation_response', 'accepted',
         'email_invitation', jsonb_build_object(
           'schema_version', 'deft.email_calendar_event.v1',
           'account_id', $3::text,
           'invitation_id', $4::text,
           'uid', 'single-' || g.n,
           'organizer', 'organizer@example.test',
           'start', jsonb_build_object(
             'value', to_char(TIMESTAMP '2024-01-05 10:00:00' + (g.n * INTERVAL '36 hours'), 'YYYYMMDD"T"HH24MISS"Z"'),
             'value_type', 'date_time',
             'time_zone', null,
             'instant', to_char(TIMESTAMP '2024-01-05 10:00:00' + (g.n * INTERVAL '36 hours'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')
           ),
           'end', jsonb_build_object(
             'value', to_char(TIMESTAMP '2024-01-05 11:00:00' + (g.n * INTERVAL '36 hours'), 'YYYYMMDD"T"HH24MISS"Z"'),
             'value_type', 'date_time',
             'time_zone', null,
             'instant', to_char(TIMESTAMP '2024-01-05 11:00:00' + (g.n * INTERVAL '36 hours'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')
           ),
           'rrule', null,
           'exdates', '[]'::jsonb,
           'recurrence_id', null,
           'sequence', 1,
           'dtstamp', '2023-12-01T00:00:00.000Z'
         )
       )
     FROM generate_series(0, 519) AS g(n)`,
    [org, manyUser, accountId, invHash],
  );

  // One weekly series starting before all 520, one changed date in Oct 2026, and two single ones in Oct 2026.
  const extras: Array<[string, string, string, Record<string, unknown>]> = [
    [seriesId, 'Weekly standup', '2023-12-04T12:00:00.000Z',
      invitationMeta({ uid: 'weekly-series', start: '2023-12-04T12:00:00.000Z', end: '2023-12-04T13:00:00.000Z', rrule: 'FREQ=WEEKLY' })],
    [movedId, 'Weekly standup (moved)', '2026-10-13T15:00:00.000Z',
      invitationMeta({ uid: 'weekly-series', start: '2026-10-13T15:00:00.000Z', end: '2026-10-13T16:00:00.000Z', recurrenceId: '2026-10-12T12:00:00.000Z' })],
    [octSingle1, 'Oct single one', '2026-10-08T10:00:00.000Z',
      invitationMeta({ uid: 'oct-single-1', start: '2026-10-08T10:00:00.000Z', end: '2026-10-08T11:00:00.000Z' })],
    [octSingle2, 'Oct single two', '2026-10-22T14:00:00.000Z',
      invitationMeta({ uid: 'oct-single-2', start: '2026-10-22T14:00:00.000Z', end: '2026-10-22T15:00:00.000Z' })],
  ];
  for (const [id, title, ts, meta] of extras) {
    await c.query(
      `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
       VALUES ($1, $2, $3, 'native', 'calendar_event', $4, 'organizer@example.test', $5, $6::jsonb)`,
      [id, org, manyUser, title, ts, JSON.stringify(meta)],
    );
  }

  // 5 normal invitations for smallUser.
  await c.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
     SELECT
       gen_random_uuid()::text, $1, $2, 'native', 'calendar_event', 'Small ' || g.n, 'organizer@example.test',
       (TIMESTAMP '2026-10-02 09:00:00' + (g.n * INTERVAL '1 day')),
       jsonb_build_object(
         'start', to_char(TIMESTAMP '2026-10-02 09:00:00' + (g.n * INTERVAL '1 day'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),
         'end', to_char(TIMESTAMP '2026-10-02 10:00:00' + (g.n * INTERVAL '1 day'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),
         'status', 'confirmed', 'allDay', false, 'email_invitation_response', 'accepted',
         'email_invitation', jsonb_build_object(
           'schema_version', 'deft.email_calendar_event.v1', 'account_id', $3::text, 'invitation_id', $4::text,
           'uid', 'small-' || g.n, 'organizer', 'organizer@example.test',
           'start', jsonb_build_object('value', to_char(TIMESTAMP '2026-10-02 09:00:00' + (g.n * INTERVAL '1 day'), 'YYYYMMDD"T"HH24MISS"Z"'),
             'value_type', 'date_time', 'time_zone', null,
             'instant', to_char(TIMESTAMP '2026-10-02 09:00:00' + (g.n * INTERVAL '1 day'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')),
           'end', jsonb_build_object('value', to_char(TIMESTAMP '2026-10-02 10:00:00' + (g.n * INTERVAL '1 day'), 'YYYYMMDD"T"HH24MISS"Z"'),
             'value_type', 'date_time', 'time_zone', null,
             'instant', to_char(TIMESTAMP '2026-10-02 10:00:00' + (g.n * INTERVAL '1 day'), 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')),
           'rrule', null, 'exdates', '[]'::jsonb, 'recurrence_id', null, 'sequence', 1, 'dtstamp', '2023-12-01T00:00:00.000Z'
         )
       )
     FROM generate_series(0, 4) AS g(n)`,
    [org, smallUser, accountId, invHash],
  );

  // Native meetings today linking secretRoom (neither manyUser nor badInvUser is in secretRoom).
  const todayDay = new Date().toISOString().slice(0, 10);
  const todayStart = `${todayDay}T10:00:00.000Z`;
  const todayEnd = `${todayDay}T11:00:00.000Z`;
  const roomMeta = JSON.stringify({ start: todayStart, end: todayEnd, hangoutLink: `/chat?space=${secretRoom}` });
  await c.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata) VALUES
      ($1, $3, $4, 'native', 'calendar_event', 'Today room meeting', $6, $7::jsonb),
      ($2, $3, $5, 'native', 'calendar_event', 'Today room meeting bad', $6, $7::jsonb)`,
    [todayMeetingMany, todayMeetingBad, org, manyUser, badInvUser, todayStart, roomMeta],
  );
  // One unsupported hourly invitation on badInvUser so readEmailCalendarOccurrences throws on Home.
  await c.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
     VALUES (gen_random_uuid()::text, $1, $2, 'native', 'calendar_event', 'Hourly', 'organizer@example.test', $3, $4::jsonb)`,
    [org, badInvUser, todayStart, JSON.stringify(invitationMeta({ uid: 'hourly', start: todayStart, end: todayEnd, rrule: 'FREQ=HOURLY;COUNT=2' }))],
  );
});

const day = (offset: number, time: string) => `${new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)}T${time}:00.000Z`;
const addEvent = (id: string, person: string, title: string, at: string, metadata: unknown) => c.query(
  `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
   VALUES ($1, $2, $3, 'native', 'calendar_event', $4, 'organizer@example.test', $5, $6::jsonb)`,
  [id, org, person, title, at, JSON.stringify(metadata)]);

after(async () => {
  await c.query(`DELETE FROM events WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [secretRoom]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[manyUser, smallUser, badInvUser, outsider]]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

function app(userId: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: userId, org_id: org, email: `cmi-${run}@test.local`, sid: 's', role: 'member' } as never);
    await next();
  });
  hono.route('/api/calendar', calendarRoutes);
  hono.route('/api/dashboard', dashboardRoutes);
  return hono;
}

async function get(userId: string, path: string) {
  const res = await app(userId).request(path);
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, text, body };
}

test('GET /api/calendar opens with 520+ invitations: this month keeps series, changed date, and both single ones; oldest month opens; 5 invitations unchanged', async () => {
  const oct = await get(manyUser, '/api/calendar?from=2026-10-01&to=2026-10-31&tz=UTC');
  assert.equal(oct.status, 200, oct.text);
  const octEvents = oct.body.events as Array<{ id: string; timestamp: string }>;
  assert.ok(octEvents.some((e) => e.id === octSingle1), 'has Oct single one');
  assert.ok(octEvents.some((e) => e.id === octSingle2), 'has Oct single two');
  const seriesTimes = octEvents.filter((e) => e.id === seriesId).map((e) => e.timestamp);
  assert.deepEqual(seriesTimes, ['2026-10-05T12:00:00.000Z', '2026-10-19T12:00:00.000Z', '2026-10-26T12:00:00.000Z']);
  const moved = octEvents.find((e) => e.id === movedId);
  assert.equal(moved?.timestamp, '2026-10-13T15:00:00.000Z');

  const jan2024 = await get(manyUser, '/api/calendar?from=2024-01-01&to=2024-01-31&tz=UTC');
  assert.equal(jan2024.status, 200, jan2024.text);
  assert.ok(jan2024.body.events.some((e: any) => e.title === 'Past single 0'), 'oldest single invitation appears in its month');

  const small = await get(smallUser, '/api/calendar?from=2026-10-01&to=2026-10-31&tz=UTC');
  assert.equal(small.status, 200, small.text);
  assert.equal(small.body.events.length, 5);
});

test('a date of a series that was moved from today to tomorrow stands on tomorrow only, on Home and in Calendar', async () => {
  const series = randomUUID(), moved = randomUUID();
  await addEvent(series, smallUser, 'Review', day(-14, '12:00'), invitationMeta({ uid: 'review', start: day(-14, '12:00'), end: day(-14, '13:00'), rrule: 'FREQ=WEEKLY' }));
  const ids = async (path: string, key: string) => ((await get(smallUser, path)).body[key] as Array<{ id: string }>).map((event) => event.id);
  const calendar = (offset: number) => ids(`/api/calendar?from=${day(offset, '00:00').slice(0, 10)}&to=${day(offset, '00:00').slice(0, 10)}&tz=UTC`, 'events');
  const home = () => ids('/api/dashboard?tz=UTC', 'calendar_events');
  try {
    assert.deepEqual([await home(), await calendar(0), await calendar(1)], [[series], [series], []]);
    await addEvent(moved, smallUser, 'Review', day(1, '15:00'), invitationMeta({ uid: 'review', start: day(1, '15:00'), end: day(1, '16:00'), recurrenceId: day(0, '12:00') }));
    assert.deepEqual([await home(), await calendar(0), await calendar(1)], [[], [], [moved]]);
    assert.deepEqual(await calendar(-7), [series], 'its other dates stay');
  } finally {
    await c.query('DELETE FROM events WHERE id = ANY($1::text[])', [[series, moved]]);
  }
});

test('a month keeps its meetings when more than 512 dates of later months were moved', async () => {
  const from = invitationMeta({ uid: 'later', start: '2030-01-02T10:00:00.000Z', end: '2030-01-02T11:00:00.000Z', recurrenceId: '2030-01-01T10:00:00.000Z' });
  await c.query(
    `INSERT INTO events (id, org_id, user_id, source, event_type, title, actor, timestamp, metadata)
     SELECT gen_random_uuid()::text, $1, $2, 'native', 'calendar_event', 'Later', 'organizer@example.test', TIMESTAMP '2030-01-02 10:00:00',
       jsonb_set($3::jsonb, '{email_invitation,uid}', to_jsonb('later-' || n)) FROM generate_series(1, 520) AS g(n)`, [org, smallUser, JSON.stringify(from)]);
  try {
    const month = await get(smallUser, '/api/calendar?from=2026-10-01&to=2026-10-31&tz=UTC');
    assert.equal(month.status, 200, month.text);
    assert.deepEqual(month.body.events.map((event: any) => event.title).sort(), ['Small 0', 'Small 1', 'Small 2', 'Small 3', 'Small 4']);
  } finally {
    await c.query(`DELETE FROM events WHERE org_id = $1 AND title = 'Later'`, [org]);
  }
});

test('Home shows the first ten meetings of the day, also when the invitations can’t be read', async () => {
  const more = Array.from({ length: 12 }, () => randomUUID());
  try {
    for (const [at, id] of more.entries()) {
      const start = day(0, `09:${String(59 - at).padStart(2, '0')}`);
      await addEvent(id, badInvUser, 'Early', start, { start, end: day(0, '10:30') });
    }
    const shown = (await get(badInvUser, '/api/dashboard?tz=UTC')).body.calendar_events as Array<{ id: string }>;
    assert.deepEqual(shown.map((event) => event.id), more.slice(2).reverse());
  } finally {
    await c.query('DELETE FROM events WHERE id = ANY($1::text[])', [more]);
  }
});

test('GET /api/dashboard applies withMeetingChannels to today meetings even with many or failing invitations', async () => {
  for (const [viewer, meetingId, label] of [
    [manyUser, todayMeetingMany, 'many invitations'],
    [badInvUser, todayMeetingBad, 'failing invitation read'],
  ] as const) {
    const dash = await get(viewer, '/api/dashboard?tz=UTC');
    assert.equal(dash.status, 200, `${label}: ${dash.text}`);
    const meeting = (dash.body.calendar_events as any[]).find((e) => e.id === meetingId);
    assert.ok(meeting, `${label}: today meeting is present`);
    assert.equal(meeting.meeting_channel, null, `${label}: hidden room sets meeting_channel to null`);
    assert.equal(meeting.metadata?.hangoutLink, undefined, `${label}: hidden room link is stripped`);
  }
});
