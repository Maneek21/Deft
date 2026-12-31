import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, events, orgMembers, orgs, projects, tasks, users } from '@deft/db';
import { icsPublishTokens } from '@deft/db/ics-publish-tokens';
import { icsPublicRoutes } from '../src/routes/ics.js';
import { installRequestGate, isPublicApiRequest } from '../src/middleware/request-gate.js';

const s = crypto.randomUUID().replace(/-/g, '');
const orgA = crypto.randomUUID();
const foreignOrg = crypto.randomUUID();
const owner = crypto.randomUUID();
const other = crypto.randomUUID();
const ownerToken = `ownerfeed${s}`;
const due = new Date(Date.now() + 24 * 60 * 60 * 1000);
const projectIds = { live: crypto.randomUUID(), archived: crypto.randomUUID(), deleted: crypto.randomUUID(), foreign: crypto.randomUUID() };

const app = new Hono();
app.route('/api/ics', icsPublicRoutes);

async function fetchFeed(token: string) {
  const res = await app.request(`/api/ics/feed/${token}`);
  return { status: res.status, headers: [...res.headers.entries()], body: await res.text() };
}

function task(projectId: string, number: number, title: string, extra: Partial<typeof tasks.$inferInsert> = {}) {
  return { org_id: orgA, project_id: projectId, number, title, assignee_id: owner, created_by: owner, due_date: due, ...extra };
}

before(async () => {
  await db.insert(orgs).values([
    { id: orgA, name: `Feed A ${s}`, slug: `feed-a-${s}` },
    { id: foreignOrg, name: `Feed foreign ${s}`, slug: `feed-foreign-${s}` },
  ]);
  await db.insert(users).values([
    { id: owner, email: `feed-owner-${s}@test.local`, name: 'Feed Owner' },
    { id: other, email: `feed-other-${s}@test.local`, name: 'Feed Other' },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgA, user_id: owner },
    { org_id: orgA, user_id: other },
  ]);
  await db.insert(icsPublishTokens).values({ org_id: orgA, user_id: owner, token: ownerToken });
  await db.insert(projects).values([
    { id: projectIds.live, org_id: orgA, name: 'Live', prefix: `L${s.slice(0, 6)}` },
    { id: projectIds.archived, org_id: orgA, name: 'Archived', prefix: `R${s.slice(0, 6)}`, is_archived: true },
    { id: projectIds.deleted, org_id: orgA, name: 'Deleted', prefix: `D${s.slice(0, 6)}`, is_deleted: true, deleted_at: new Date() },
    { id: projectIds.foreign, org_id: foreignOrg, name: 'Foreign', prefix: `F${s.slice(0, 6)}` },
  ]);
  await db.insert(tasks).values([
    task(projectIds.live, 1, 'LIVE-A-TASK', { description: '<p>Array&lt;string&gt;<br>never null</p><p>Second &amp; last</p>' }),
    task(projectIds.live, 2, 'SOFTDELETED-A-TASK', { is_deleted: true }),
    task(projectIds.live, 3, 'TEMPLATE-A-TASK', { is_template: true }),
    task(projectIds.live, 4, 'RESTRICTED-OWNER-TASK', { metadata: { visibility: 'restricted' } }),
    task(projectIds.live, 5, 'RESTRICTED-HIDDEN-TASK', { assignee_id: other, created_by: other, metadata: { visibility: 'restricted' } }),
    task(projectIds.archived, 1, 'ARCHIVEDPROJ-A-TASK'),
    task(projectIds.deleted, 1, 'DELETEDPROJ-A-TASK'),
    task(projectIds.foreign, 1, 'MISMATCHED-PROJECT-TASK'),
    { ...task(projectIds.foreign, 2, 'FOREIGN-ORG-TASK'), org_id: foreignOrg },
    { ...task(projectIds.live, 6, 'FOREIGN-ORG-LOCAL-PROJECT-TASK'), org_id: foreignOrg },
  ]);
  await db.insert(events).values(
    { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'EVENT-A', timestamp: due, metadata: {}, user_id: owner },
  );
});

after(async () => {
  await db.delete(events).where(eq(events.org_id, orgA));
  await db.delete(tasks).where(inArray(tasks.org_id, [orgA, foreignOrg]));
  await db.delete(projects).where(inArray(projects.org_id, [orgA, foreignOrg]));
  await db.delete(icsPublishTokens).where(eq(icsPublishTokens.org_id, orgA));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgA));
  await db.delete(users).where(inArray(users.id, [owner, other]));
  await db.delete(orgs).where(inArray(orgs.id, [orgA, foreignOrg]));
});

test('unknown, malformed and rotated tokens get one answer', async () => {
  const unknown = await fetchFeed(`nosuchtoken${s}`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await fetchFeed('short'), unknown);
  const rotatedFrom = `rotated${s}`;
  await db.insert(icsPublishTokens).values({ org_id: orgA, user_id: other, token: rotatedFrom, revoked_at: new Date() });
  assert.deepEqual(await fetchFeed(rotatedFrom), unknown);
});

test('the feed lists only live tasks the owner may see', async () => {
  const res = await fetchFeed(ownerToken);
  assert.equal(res.status, 200);
  assert.match(res.body, /LIVE-A-TASK/);
  assert.ok(res.body.includes('DESCRIPTION:Array<string>\\nnever null\\nSecond & last'));
  assert.equal(new Map(res.headers).get('cache-control'), 'private, no-store', 'check 14.3: the feed is never kept by a browser or proxy');
  assert.match(res.body, /EVENT-A/);
  assert.match(res.body, /RESTRICTED-OWNER-TASK/, 'assignee may see a restricted task under the current rule');
  for (const absent of ['SOFTDELETED-A-TASK', 'TEMPLATE-A-TASK', 'RESTRICTED-HIDDEN-TASK', 'ARCHIVEDPROJ-A-TASK', 'DELETEDPROJ-A-TASK', 'MISMATCHED-PROJECT-TASK', 'FOREIGN-ORG-TASK', 'FOREIGN-ORG-LOCAL-PROJECT-TASK']) {
    assert.doesNotMatch(res.body, new RegExp(absent), absent);
  }
});

test('the feed gives the place of an event, once or repeating', async () => {
  const at = (title: string, metadata: Record<string, unknown>) => ({ org_id: orgA, source: 'native' as const, event_type: 'calendar_event', title, timestamp: due, user_id: owner,
    metadata: { start: due.toISOString(), end: new Date(due.getTime() + 3_600_000).toISOString(), ...metadata } });
  await db.insert(events).values([
    at('ONCE', { location: 'Hall 1, Floor 2' }),
    at('WEEKLY', { location: 'Studio 3', repeat: { frequency: 'weekly', timezone: 'UTC', until: null, count: null, skipped: [] } }),
    at('NOWHERE', { location: null }),
    at('ODD', { location: { lat: 1 } }),
  ]);
  const { body } = await fetchFeed(ownerToken);
  const of = (title: string) => body.split('BEGIN:VEVENT').find((part) => part.includes(`SUMMARY:${title}\r\n`))!;
  assert.ok(of('ONCE').includes('LOCATION:Hall 1\\, Floor 2\r\n'));
  assert.ok(of('WEEKLY').includes('LOCATION:Studio 3\r\n'));
  for (const title of ['NOWHERE', 'ODD']) assert.doesNotMatch(of(title), /LOCATION/);
});

test('an all-day event ends after its last day in the feed', async () => {
  const day = 86_400_000, first = Math.ceil(due.getTime() / day) * day;
  const allDay = (title: string, end: number | null, more: Record<string, unknown> = {}) => ({ org_id: orgA, source: 'native' as const, event_type: 'calendar_event', title, timestamp: new Date(first), user_id: owner,
    metadata: { all_day: true, end: end === null ? null : new Date(end).toISOString(), ...more } });
  await db.insert(events).values([
    allDay('TWODAYS', first + 2 * day), allDay('UNTILSIX', first + 18 * 3_600_000), allDay('SECONDDAYNOON', first + 1.5 * day), allDay('SAMETIME', first), allDay('NOEND', null),
    allDay('WEEKLYUNTILSIX', first + 18 * 3_600_000, { start: new Date(first).toISOString(), repeat: { frequency: 'weekly', timezone: 'UTC', until: null, count: null, skipped: [] } }),
  ]);
  const { body } = await fetchFeed(ownerToken);
  const of = (title: string) => body.split('BEGIN:VEVENT').find((part) => part.includes(`SUMMARY:${title}\r\n`))!;
  const date = (at: number) => new Date(at).toISOString().slice(0, 10).replaceAll('-', '');
  for (const [title, days] of [['TWODAYS', 2], ['UNTILSIX', 1], ['SECONDDAYNOON', 2], ['WEEKLYUNTILSIX', 1]] as const) {
    assert.ok(of(title).includes(`DTSTART;VALUE=DATE:${date(first)}\r\nDTEND;VALUE=DATE:${date(first + days * day)}\r\n`), title);
  }
  for (const title of ['SAMETIME', 'NOEND']) assert.doesNotMatch(of(title), /DTEND/, title);
});

test('request log lines for a feed fetch never contain the token', async () => {
  const { requestLogger } = await import('../src/lib/request-logger.js');
  const logged: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  try {
    const logApp = new Hono();
    logApp.use('*', requestLogger);
    logApp.route('/api/ics', icsPublicRoutes);
    logApp.get('/api/other/:id', (c) => c.text('ok'));
    logApp.get('/api/files/:id', (c) => c.text('ok'));
    installRequestGate(logApp, {
      isPublic: isPublicApiRequest,
      authenticate: async () => ({ ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED', status: 401 }) as never,
      edgeMiddleware: [requestLogger],
    });
    const encodedFirst = `%${ownerToken.charCodeAt(0).toString(16)}${ownerToken.slice(1)}`;
    const paths = [
      `/api/ics/feed/${ownerToken}`,
      `/api/ics/feed/${ownerToken}?x=1`,
      `/api/ics/feed/${encodedFirst}`,
      `/api/ics/%66eed/${ownerToken}`,
      `/api/ics/%66eed/${ownerToken}?x=%`,
      `/api/ics/feed/%zz${ownerToken}`,
      `/api/ics/feed//${ownerToken}`,
      `/API/ICS/FEED/${ownerToken}`,
      `/api/ics/feed/nosuchtoken${s}`,
    ];
    const statuses = new Set<number>();
    for (const p of paths) statuses.add((await logApp.request(p)).status);
    for (const p of [`/api/ics/feed/${ownerToken}`, `/api/ics/feed/%01${ownerToken}`]) {
      statuses.add((await logApp.request(p, { method: 'HEAD' })).status);
      statuses.add((await logApp.request(p, { method: 'POST' })).status);
    }
    assert.ok(statuses.has(200) && statuses.has(400) && statuses.has(401), `gate denials covered: ${[...statuses]}`);
    const feedLines = logged.join('\n');
    assert.equal(logged.length, (paths.length + 4) * 2, 'feed requests are still logged');
    assert.doesNotMatch(feedLines, new RegExp(ownerToken.slice(2)));
    assert.doesNotMatch(feedLines, new RegExp(`nosuchtoken${s}`));
    for (const line of logged) assert.match(line, /^(<--|-->) (GET|HEAD|POST) \/api\/ics\/feed\/<redacted>( |$)/, line);
    logged.length = 0;
    await logApp.request('/api/other/abc123?q=1');
    assert.equal(logged[0], '<-- GET <redacted>');
    assert.match(logged[1] ?? '', /^--> GET <redacted> /);
    logged.length = 0;
    await logApp.request('/api/files/%2Fics%2Ffeed%2Fexample');
    assert.equal(logged[0], '<-- GET <redacted>');
  } finally {
    console.log = orig;
  }
});

test('all-day single events export DATE start and exclusive end for both spellings, keeping timed events timed', async () => {
  const DAY = 86_400_000;
  const dayStart = new Date(Math.floor(Date.now() / DAY) * DAY + 3 * DAY);
  const nextDay = new Date(dayStart.getTime() + DAY);
  const twoDaysLater = new Date(dayStart.getTime() + 2 * DAY);
  const timedStart = new Date(dayStart.getTime() + 9 * 3_600_000);
  const timedEnd = new Date(timedStart.getTime() + 3_600_000);
  const ymd = (d: Date) => d.toISOString().slice(0, 10).replaceAll('-', '');
  const utc = (d: Date) => d.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const titles = ['NATIVE-ALLDAY', 'ICS-ALLDAY', 'TIMED-FLAGGED'];

  try {
    await db.insert(events).values([
      {
        org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'NATIVE-ALLDAY',
        timestamp: dayStart, user_id: owner,
        metadata: { allDay: true, start: dayStart.toISOString(), end: twoDaysLater.toISOString() },
      },
      {
        org_id: orgA, source: 'ics', event_type: 'calendar_event', title: 'ICS-ALLDAY',
        timestamp: dayStart, user_id: owner,
        metadata: { all_day: true, start: dayStart.toISOString(), end: nextDay.toISOString() },
      },
      {
        org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'TIMED-FLAGGED',
        timestamp: timedStart, user_id: owner,
        metadata: { allDay: true, start: timedStart.toISOString(), end: timedEnd.toISOString() },
      },
    ]);

    const { status, body } = await fetchFeed(ownerToken);
    assert.equal(status, 200);
    const block = (title: string) => body.split('BEGIN:VEVENT').find((part) => part.includes(`SUMMARY:${title}\r\n`))!;
    assert.ok(block('NATIVE-ALLDAY').includes(`DTSTART;VALUE=DATE:${ymd(dayStart)}\r\n`));
    assert.ok(block('NATIVE-ALLDAY').includes(`DTEND;VALUE=DATE:${ymd(twoDaysLater)}\r\n`));
    assert.ok(block('ICS-ALLDAY').includes(`DTSTART;VALUE=DATE:${ymd(dayStart)}\r\n`));
    assert.ok(block('ICS-ALLDAY').includes(`DTEND;VALUE=DATE:${ymd(nextDay)}\r\n`));
    assert.ok(block('TIMED-FLAGGED').includes(`DTSTART:${utc(timedStart)}\r\n`));
    assert.ok(block('TIMED-FLAGGED').includes(`DTEND:${utc(timedEnd)}\r\n`));
    assert.doesNotMatch(block('TIMED-FLAGGED'), /VALUE=DATE/);
  } finally {
    await db.delete(events).where(and(eq(events.org_id, orgA), inArray(events.title, titles)));
  }
});

test('cancelled single and repeating events are omitted before limits while status-less events stay', async () => {
  const DAY = 86_400_000;
  const near = new Date(Date.now() + 60 * 60 * 1000);
  const far = new Date(Date.now() + 10 * DAY);
  const repeat = { frequency: 'weekly', timezone: 'UTC', until: null, count: null, skipped: [] };
  const titles = [
    'CANCELLED-US', 'CANCELLED-UK', 'STATUS-MISSING', 'STATUS-NULL', 'STATUS-CONFIRMED',
    'SERIES-CANCELLED-US', 'SERIES-CANCELLED-UK', 'SERIES-NO-STATUS', 'SERIES-NULL-STATUS',
    'BULK-CANCELLED-SINGLE', 'LIVE-PAST-SINGLE-LIMIT', 'BULK-CANCELLED-SERIES', 'LIVE-PAST-SERIES-LIMIT',
  ];

  try {
    await db.insert(events).values([
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'CANCELLED-US', timestamp: near, user_id: owner, metadata: { status: 'canceled' } },
      { org_id: orgA, source: 'ics', event_type: 'calendar_event', title: 'CANCELLED-UK', timestamp: near, user_id: owner, metadata: { status: 'CANCELLED' } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'STATUS-MISSING', timestamp: near, user_id: owner, metadata: {} },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'STATUS-NULL', timestamp: near, user_id: owner, metadata: { status: null } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'STATUS-CONFIRMED', timestamp: near, user_id: owner, metadata: { status: 'confirmed' } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'SERIES-CANCELLED-US', timestamp: near, user_id: owner, metadata: { status: 'canceled', repeat } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'SERIES-CANCELLED-UK', timestamp: near, user_id: owner, metadata: { status: 'Cancelled', repeat } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'SERIES-NO-STATUS', timestamp: near, user_id: owner, metadata: { repeat } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'SERIES-NULL-STATUS', timestamp: near, user_id: owner, metadata: { status: null, repeat } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'LIVE-PAST-SINGLE-LIMIT', timestamp: far, user_id: owner, metadata: { status: 'confirmed' } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'LIVE-PAST-SERIES-LIMIT', timestamp: far, user_id: owner, metadata: { repeat } },
    ]);
    await db.execute(sql`
      INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
      SELECT gen_random_uuid()::text, ${orgA}, ${owner}, 'native', 'calendar_event', 'BULK-CANCELLED-SINGLE', ${near.toISOString()}::timestamp, '{"status":"canceled"}'::jsonb
      FROM generate_series(1, 1001)
    `);
    await db.execute(sql`
      INSERT INTO events (id, org_id, user_id, source, event_type, title, timestamp, metadata)
      SELECT gen_random_uuid()::text, ${orgA}, ${owner}, 'native', 'calendar_event', 'BULK-CANCELLED-SERIES', ${near.toISOString()}::timestamp,
        jsonb_build_object('status', 'cancelled', 'repeat', jsonb_build_object('frequency', 'weekly', 'timezone', 'UTC', 'until', null, 'count', null, 'skipped', '[]'::jsonb))
      FROM generate_series(1, 1001)
    `);

    const { status, body } = await fetchFeed(ownerToken);
    assert.equal(status, 200);
    for (const present of ['STATUS-MISSING', 'STATUS-NULL', 'STATUS-CONFIRMED', 'SERIES-NO-STATUS', 'SERIES-NULL-STATUS', 'LIVE-PAST-SINGLE-LIMIT', 'LIVE-PAST-SERIES-LIMIT']) {
      assert.ok(body.includes(`SUMMARY:${present}\r\n`), `expected present: ${present}`);
    }
    for (const absent of ['CANCELLED-US', 'CANCELLED-UK', 'SERIES-CANCELLED-US', 'SERIES-CANCELLED-UK', 'BULK-CANCELLED-SINGLE', 'BULK-CANCELLED-SERIES']) {
      assert.ok(!body.includes(`SUMMARY:${absent}\r\n`), `expected absent: ${absent}`);
    }
  } finally {
    await db.delete(events).where(and(eq(events.org_id, orgA), inArray(events.title, titles)));
  }
});

test('repeating feed rows are restricted to native and ics calendar events', async () => {
  const repeat = { frequency: 'weekly', timezone: 'UTC', until: null, count: null, skipped: [] };
  const titles = ['REPEAT-BAD-SOURCE', 'REPEAT-BAD-TYPE', 'REPEAT-NATIVE-OK', 'REPEAT-ICS-OK'];

  try {
    await db.insert(events).values([
      { org_id: orgA, source: 'github', event_type: 'calendar_event', title: 'REPEAT-BAD-SOURCE', timestamp: due, user_id: owner, metadata: { repeat } },
      { org_id: orgA, source: 'native', event_type: 'pr_opened', title: 'REPEAT-BAD-TYPE', timestamp: due, user_id: owner, metadata: { repeat } },
      { org_id: orgA, source: 'native', event_type: 'calendar_event', title: 'REPEAT-NATIVE-OK', timestamp: due, user_id: owner, metadata: { repeat } },
      { org_id: orgA, source: 'ics', event_type: 'calendar_event', title: 'REPEAT-ICS-OK', timestamp: due, user_id: owner, metadata: { repeat } },
    ]);

    const { status, body } = await fetchFeed(ownerToken);
    assert.equal(status, 200);
    assert.ok(body.includes('SUMMARY:REPEAT-NATIVE-OK\r\n'));
    assert.ok(body.includes('SUMMARY:REPEAT-ICS-OK\r\n'));
    assert.ok(!body.includes('SUMMARY:REPEAT-BAD-SOURCE\r\n'));
    assert.ok(!body.includes('SUMMARY:REPEAT-BAD-TYPE\r\n'));
  } finally {
    await db.delete(events).where(and(eq(events.org_id, orgA), inArray(events.title, titles)));
  }
});
