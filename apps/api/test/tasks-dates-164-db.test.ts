/**
 * Release 164, package P9 (findings 013, 014, 021-API, 024, 025):
 *
 * - 013: My Tasks (/api/tasks/my and the Table's mine=true), task search and
 *   global search skip tasks in deleted and archived projects. GET
 *   /api/projects/:id is 404 for a deleted project; an archived one still
 *   opens. Deleting and restoring a project takes its tasks out and back.
 * - 014: a co-assignee (task_assignees) sees the task in My Tasks, the
 *   calendar and the ICS feed, once, like the primary assignee.
 * - 021-API: calendar reminders are the workspace's own and follow the
 *   reminder's source message, like the Reminders page. "Today" in the task
 *   table is the viewer's day in their timezone, not the database's.
 * - A task's due date is a calendar date: the date part of the stored value,
 *   in UTC (every writer sends YYYY-MM-DD). The table's due filters and
 *   grouping, and the calendar, compare that date with the viewer's local
 *   date, so a task due Dec 10 is due Dec 10 in New York and in India alike.
 *   The dashboard's Today / This week / Overdue lists and a team's overdue and
 *   due-soon counts follow the same rule.
 * - 024: a tag name made only of punctuation is refused.
 * - 025: malformed input is a 400, not a 500.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/tasks-dates-164-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const p = (name: string) => `w164p9-${name}-${stamp}`;
const TOKEN = `w164p9_${stamp}`;
const title = (name: string) => `${TOKEN} ${name}`;

const ORG = p('org');
const OTHER_ORG = p('other-org');
const OWNER = p('owner');
const MEMBER = p('member');
const IST_USER = p('ist');
const LA_USER = p('la');
const ROOM = p('room');
const LEFT_ROOM = p('left-room');

const LIVE_PROJECT = p('live');
const ARCHIVED_PROJECT = p('archived');
const DELETED_PROJECT = p('deleted');
const ROUND_TRIP_PROJECT = p('round-trip');
const TZ_PROJECT = p('tz');

const LIVE_TASK = p('live-task');
const ARCHIVED_TASK = p('archived-task');
const DELETED_TASK = p('deleted-task');
const ROUND_TRIP_TASK = p('round-trip-task');
const CO_TASK = p('co-task');       // primary OWNER, MEMBER is a co-assignee
const BOTH_TASK = p('both-task');   // MEMBER is primary and in task_assignees
const TZ_A = p('tz-a');             // due 10 Dec (stored 10:00Z)
const TZ_B = p('tz-b');             // due 11 Dec (stored 12:00Z)
const TZ_C = p('tz-c');             // due 11 Dec (stored 04:00Z)
const MX_PROJECT = p('mx');
const MX_PREV = p('mx-prev');         // due 9 Dec, as every writer stores it (midnight UTC)
const MX_MIDNIGHT = p('mx-midnight'); // due 10 Dec, as every writer stores it
const MX_TIMED = p('mx-timed');       // due 10 Dec, stored with a time (15:00Z)
const MX_NEXT = p('mx-next');         // due 11 Dec
const DASH_USER = p('dash');          // the dashboard and team viewer; their timezone is set per test
const DASH_PROJECT = p('dash-project');
const DASH_TEAM = p('dash-team');
const D_PREV = p('d-prev');           // due 9 Dec
const D_TODAY = p('d-today');         // due 10 Dec (midnight UTC, as every writer stores it)
const D_TODAY_TIMED = p('d-today-timed'); // due 10 Dec, stored with a time (15:00Z)
const D_NEXT = p('d-next');           // due 11 Dec
const D_DAY7 = p('d-day7');           // due 17 Dec: today + 7
const D_DAY8 = p('d-day8');           // due 18 Dec: today + 8

const READABLE_MESSAGE = p('readable-message');
const LEFT_MESSAGE = p('left-message');
const PLAIN_REMINDER = p('plain-reminder');
const SOURCE_REMINDER = p('source-reminder');
const SECOND_MESSAGE = p('second-message');
const SECOND_SOURCE_REMINDER = p('second-source-reminder');
const LEFT_SOURCE_REMINDER = p('left-source-reminder');
const OTHER_ORG_REMINDER = p('other-org-reminder');
const FEED_TOKEN = p('feed-token-0123456789');

const DAY = 24 * 60 * 60 * 1000;

async function q(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

before(async () => {
  for (const org of [ORG, OTHER_ORG]) await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [org]);
  const people: Array<[string, string, string]> = [
    [OWNER, 'owner', 'UTC'], [MEMBER, 'member', 'UTC'], [IST_USER, 'member', 'Asia/Kolkata'], [LA_USER, 'member', 'America/Los_Angeles'],
    [DASH_USER, 'member', 'UTC'],
  ];
  for (const [user, role, tz] of people) {
    await q(`INSERT INTO users (id, email, name, is_agent, timezone) VALUES ($1, $2, $1, false, $3)`, [user, `${user}@test.local`, tz]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [ORG, user, role]);
  }
  await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [OTHER_ORG, MEMBER]);

  for (const room of [ROOM, LEFT_ROOM]) {
    await q(
      `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, $1, 'private', false, false, true, $3, NOW(), NOW())`,
      [room, ORG, OWNER],
    );
    await q(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
      [room, OWNER],
    );
  }
  await q(
    `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
     VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
    [ROOM, MEMBER],
  );
  await q(
    `INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $3, $4, $5, $6), ($2, $3, $7, $5, $8)`,
    [READABLE_MESSAGE, LEFT_MESSAGE, ORG, ROOM, OWNER, `${TOKEN} readable source`, LEFT_ROOM, `${TOKEN} left source`],
  );
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)`, [SECOND_MESSAGE, ORG, ROOM, OWNER, `<p>${TOKEN} second source</p>`]);

  const suffix = String(stamp).slice(-5);
  const projects: Array<[string, string, boolean, boolean]> = [
    [LIVE_PROJECT, `L${suffix}`, false, false],
    [ARCHIVED_PROJECT, `A${suffix}`, true, false],
    [DELETED_PROJECT, `D${suffix}`, false, true],
    [ROUND_TRIP_PROJECT, `R${suffix}`, false, false],
    [TZ_PROJECT, `T${suffix}`, false, false],
    [MX_PROJECT, `M${suffix}`, false, false],
    [DASH_PROJECT, `B${suffix}`, false, false],
  ];
  for (const [id, prefix, archived, deleted] of projects) {
    await q(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, is_archived, is_deleted, deleted_at)
       VALUES ($1, $2, $1, $3, NULL, $4, $5, CASE WHEN $5 THEN NOW() ELSE NULL END)`,
      [id, ORG, prefix, archived, deleted],
    );
  }
  const now = Date.now();
  const tasks: Array<[string, string, number, string, string | null, Date]> = [
    [LIVE_TASK, LIVE_PROJECT, 1, title('live'), MEMBER, new Date(now + DAY)],
    [CO_TASK, LIVE_PROJECT, 2, title('co-assigned'), OWNER, new Date(now + 2 * DAY)],
    [BOTH_TASK, LIVE_PROJECT, 3, title('both'), MEMBER, new Date(now + 3 * DAY)],
    [ARCHIVED_TASK, ARCHIVED_PROJECT, 1, title('archived'), MEMBER, new Date(now + DAY)],
    [DELETED_TASK, DELETED_PROJECT, 1, title('deleted'), MEMBER, new Date(now + DAY)],
    [ROUND_TRIP_TASK, ROUND_TRIP_PROJECT, 1, title('round trip'), MEMBER, new Date(now + DAY)],
    [TZ_A, TZ_PROJECT, 1, 'tz a', null, new Date('2026-12-10T10:00:00Z')],
    [TZ_B, TZ_PROJECT, 2, 'tz b', null, new Date('2026-12-11T12:00:00Z')],
    [TZ_C, TZ_PROJECT, 3, 'tz c', null, new Date('2026-12-11T04:00:00Z')],
    [MX_PREV, MX_PROJECT, 1, 'mx prev', MEMBER, new Date('2026-12-09T00:00:00Z')],
    [MX_MIDNIGHT, MX_PROJECT, 2, 'mx midnight', MEMBER, new Date('2026-12-10T00:00:00Z')],
    [MX_TIMED, MX_PROJECT, 3, 'mx timed', MEMBER, new Date('2026-12-10T15:00:00Z')],
    [MX_NEXT, MX_PROJECT, 4, 'mx next', MEMBER, new Date('2026-12-11T00:00:00Z')],
    [D_PREV, DASH_PROJECT, 1, 'd prev', DASH_USER, new Date('2026-12-09T00:00:00Z')],
    [D_TODAY, DASH_PROJECT, 2, 'd today', DASH_USER, new Date('2026-12-10T00:00:00Z')],
    [D_TODAY_TIMED, DASH_PROJECT, 3, 'd today timed', DASH_USER, new Date('2026-12-10T15:00:00Z')],
    [D_NEXT, DASH_PROJECT, 4, 'd next', DASH_USER, new Date('2026-12-11T00:00:00Z')],
    [D_DAY7, DASH_PROJECT, 5, 'd day 7', DASH_USER, new Date('2026-12-17T00:00:00Z')],
    [D_DAY8, DASH_PROJECT, 6, 'd day 8', DASH_USER, new Date('2026-12-18T00:00:00Z')],
  ];
  for (const [id, project, number, name, assignee, due] of tasks) {
    await q(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id, due_date, metadata, is_deleted)
       VALUES ($1, $2, $3, $4, $5, 'todo', $6, $7, $8, '{}'::jsonb, false)`,
      [id, ORG, project, number, name, OWNER, assignee, due.toISOString()],
    );
  }
  for (const task of [CO_TASK, BOTH_TASK]) {
    await q(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [task, MEMBER]);
  }
  await q(`INSERT INTO teams (id, org_id, name, handle, visibility, created_by) VALUES ($1, $2, 'Due date team', $1, 'org', $3)`, [DASH_TEAM, ORG, OWNER]);
  await q(`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (gen_random_uuid()::text, $1, $2, $3)`, [ORG, DASH_TEAM, DASH_USER]);
  await q(
    `INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label) VALUES (gen_random_uuid()::text, $1, $2, 'project', $3, 'Due date project')`,
    [ORG, DASH_TEAM, DASH_PROJECT],
  );

  const remindAt = new Date(now + DAY).toISOString();
  await q(
    `INSERT INTO reminders (id, org_id, user_id, message, remind_at, is_sent, source_message_id)
     VALUES ($1, $5, $6, $7, $9, false, NULL),
            ($2, $5, $6, 'Message reminder', $9, false, $10),
            ($3, $5, $6, 'Message reminder', $9, false, $11),
            ($4, $8, $6, $12, $9, false, NULL)`,
    [PLAIN_REMINDER, SOURCE_REMINDER, LEFT_SOURCE_REMINDER, OTHER_ORG_REMINDER, ORG, MEMBER, `${TOKEN} plain reminder`, OTHER_ORG, remindAt, READABLE_MESSAGE, LEFT_MESSAGE, `${TOKEN} other workspace reminder`],
  );

  await q(
    `INSERT INTO reminders (id, org_id, user_id, message, remind_at, is_sent, source_message_id)
     VALUES ($1, $2, $3, 'Message reminder', $4, false, $5)`,
    [SECOND_SOURCE_REMINDER, ORG, MEMBER, remindAt, SECOND_MESSAGE],
  );

  if ((await q(`SELECT to_regclass('public.ics_publish_tokens') AS t`)).rows[0].t) {
    await q(`INSERT INTO ics_publish_tokens (id, org_id, user_id, token) VALUES (gen_random_uuid()::text, $1, $2, $3)`, [ORG, MEMBER, FEED_TOKEN]);
  }
});

after(async () => {
  await q(`DELETE FROM ics_publish_tokens WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM team_resources WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM team_members WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM teams WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM reminders WHERE org_id = ANY($1)`, [[ORG, OTHER_ORG]]);
  await q(`DELETE FROM tags WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM manager_settings WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [ORG]);
  await q(`DELETE FROM tasks WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM project_counters WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM audit_log WHERE org_id = $1`, [ORG]).catch(() => undefined);
  await q(`DELETE FROM projects WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM messages WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[ROOM, LEFT_ROOM]]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM org_members WHERE org_id = ANY($1)`, [[ORG, OTHER_ORG]]);
  await q(`DELETE FROM users WHERE id = ANY($1)`, [[OWNER, MEMBER, IST_USER, LA_USER, DASH_USER]]).catch(() => undefined);
  await q(`DELETE FROM orgs WHERE id = ANY($1)`, [[ORG, OTHER_ORG]]).catch(() => undefined);
});

const ROLE: Record<string, string> = { [OWNER]: 'owner', [MEMBER]: 'member', [IST_USER]: 'member', [LA_USER]: 'member', [DASH_USER]: 'member' };

async function call(userId: string, mount: string, routes: Promise<Hono>, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG, email: `${userId}@test.local`, role: ROLE[userId], sid: `w164p9-${stamp}` });
    await next();
  });
  app.route(mount, await routes);
  app.onError((await import('../src/lib/content-free-error-handler.js')).contentFreeErrorHandler);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await app.request(`${mount}${path}`, init);
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
}

const taskRoutes = async () => (await import('../src/routes/tasks.js')).taskRoutes;
const projectRoutes = async () => (await import('../src/routes/projects.js')).projectRoutes;
const searchRoutes = async () => (await import('../src/routes/search.js')).searchRoutes;
const calendarRoutes = async () => (await import('../src/routes/calendar.js')).calendarRoutes;
const tasksApi = (user: string, path: string) => call(user, '/api/tasks', taskRoutes(), 'GET', path);
const projectsApi = (user: string, method: string, path: string, body?: unknown) => call(user, '/api/projects', projectRoutes(), method, path, body);

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);
const count = (list: string[], id: string) => list.filter((item) => item === id).length;

async function myTaskIds(user: string) {
  const res = await tasksApi(user, '/my');
  assert.equal(res.status, 200, res.text);
  return ids(res.json());
}

async function mineTableIds(user: string) {
  const res = await tasksApi(user, '/table?mine=true&page_size=200');
  assert.equal(res.status, 200, res.text);
  return ids(res.json().data);
}

// ── 013 ──

test('013: My Tasks, task search and global search skip tasks in deleted and archived projects', async () => {
  for (const list of [await myTaskIds(MEMBER), await mineTableIds(MEMBER)]) {
    assert.ok(list.includes(LIVE_TASK), 'the live task is listed');
    assert.ok(!list.includes(ARCHIVED_TASK), 'a task in an archived project is not in My Tasks');
    assert.ok(!list.includes(DELETED_TASK), 'a task in a deleted project is not in My Tasks');
  }

  const search = await tasksApi(MEMBER, `/search?q=${encodeURIComponent(TOKEN)}`);
  assert.equal(search.status, 200, search.text);
  const searchIds = ids(search.json());
  assert.ok(searchIds.includes(LIVE_TASK), search.text);
  assert.ok(!searchIds.includes(ARCHIVED_TASK) && !searchIds.includes(DELETED_TASK), search.text);

  const global = await call(MEMBER, '/api/search', searchRoutes(), 'GET', `?q=${encodeURIComponent(TOKEN)}`);
  assert.equal(global.status, 200, global.text);
  const globalIds = ids(global.json().tasks);
  assert.ok(globalIds.includes(LIVE_TASK), global.text);
  assert.ok(!globalIds.includes(ARCHIVED_TASK) && !globalIds.includes(DELETED_TASK), global.text);
});

test('013: a deleted project is not found; an archived project still opens', async () => {
  const deleted = await projectsApi(MEMBER, 'GET', `/${DELETED_PROJECT}`);
  assert.equal(deleted.status, 404, deleted.text);
  const archived = await projectsApi(MEMBER, 'GET', `/${ARCHIVED_PROJECT}`);
  assert.equal(archived.status, 200, archived.text);
  assert.equal(archived.json().id, ARCHIVED_PROJECT);
});

test('013: deleting a project takes its tasks out of My Tasks and restoring it brings them back', async () => {
  assert.ok((await myTaskIds(MEMBER)).includes(ROUND_TRIP_TASK));
  const del = await projectsApi(OWNER, 'DELETE', `/${ROUND_TRIP_PROJECT}`);
  assert.ok([200, 204].includes(del.status), del.text);
  assert.ok(!(await myTaskIds(MEMBER)).includes(ROUND_TRIP_TASK), 'gone while the project is deleted');
  assert.equal((await projectsApi(MEMBER, 'GET', `/${ROUND_TRIP_PROJECT}`)).status, 404);
  const restore = await projectsApi(OWNER, 'POST', `/${ROUND_TRIP_PROJECT}/restore`, {});
  assert.equal(restore.status, 200, restore.text);
  assert.ok((await myTaskIds(MEMBER)).includes(ROUND_TRIP_TASK), 'back after the restore');
  assert.equal((await projectsApi(MEMBER, 'GET', `/${ROUND_TRIP_PROJECT}`)).status, 200);
});

// ── 014 ──

test('014: a co-assignee sees the task in My Tasks, once', async () => {
  for (const list of [await myTaskIds(MEMBER), await mineTableIds(MEMBER)]) {
    assert.equal(count(list, CO_TASK), 1, 'the co-assigned task is listed once');
    assert.equal(count(list, BOTH_TASK), 1, 'a task the user is primary and co-assignee on is listed once');
    assert.equal(count(list, LIVE_TASK), 1);
  }
  const ownerList = await myTaskIds(OWNER);
  assert.ok(ownerList.includes(CO_TASK), 'the primary assignee still sees it');
});

test('014: a co-assignee sees the task in the calendar and the ICS feed, once', async () => {
  const from = new Date().toISOString();
  const to = new Date(Date.now() + 10 * DAY).toISOString();
  const cal = await call(MEMBER, '/api/calendar', calendarRoutes(), 'GET', `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  assert.equal(cal.status, 200, cal.text);
  const calIds = ids(cal.json().tasks);
  assert.equal(count(calIds, CO_TASK), 1, cal.text);
  assert.equal(count(calIds, BOTH_TASK), 1, cal.text);
  assert.ok(!calIds.includes(ARCHIVED_TASK) && !calIds.includes(DELETED_TASK));

  const { icsPublicRoutes } = await import('../src/routes/ics.js');
  const app = new Hono();
  app.route('/api/ics', icsPublicRoutes);
  const feed = await app.request(`/api/ics/feed/${FEED_TOKEN}`);
  const body = await feed.text();
  assert.equal(feed.status, 200, body);
  const occurrences = (needle: string) => body.split(needle).length - 1;
  assert.equal(occurrences(title('co-assigned')), 1, 'the co-assigned task is in the feed once');
  assert.equal(occurrences(title('both')), 1, 'a task the user is primary and co-assignee on is in the feed once');
});

// ── 021-API ──

test('021: calendar reminders are this workspace\'s and follow their source message, like the Reminders page', async () => {
  const from = new Date().toISOString();
  const to = new Date(Date.now() + 10 * DAY).toISOString();
  const cal = await call(MEMBER, '/api/calendar', calendarRoutes(), 'GET', `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  assert.equal(cal.status, 200, cal.text);
  const reminders = cal.json().reminders as Array<{ id: string; message: string }>;
  const byId = new Map(reminders.map((reminder) => [reminder.id, reminder]));
  assert.ok(byId.has(PLAIN_REMINDER), 'a plain reminder is shown');
  assert.equal(byId.get(SOURCE_REMINDER)?.message, `${TOKEN} readable source`, 'a message reminder shows its source text');
  // Three message reminders, one unreadable: each readable one keeps its own source.
  assert.equal(byId.get(SECOND_SOURCE_REMINDER)?.message, `${TOKEN} second source`, 'the second message reminder shows its own source');
  assert.ok(!byId.has(LEFT_SOURCE_REMINDER), 'a reminder whose source the user can no longer read is hidden');
  assert.ok(!byId.has(OTHER_ORG_REMINDER), 'a reminder from another workspace is not shown');

  const page = await call(MEMBER, '/api/reminders', (async () => (await import('../src/routes/reminders.js')).reminderRoutes)(), 'GET', '');
  assert.equal(page.status, 200, page.text);
  const pageById = new Map((page.json() as Array<{ id: string; message: string }>).map((reminder) => [reminder.id, reminder.message]));
  assert.equal(pageById.get(SOURCE_REMINDER), `${TOKEN} readable source`);
  assert.equal(pageById.get(SECOND_SOURCE_REMINDER), `${TOKEN} second source`);
  assert.ok(!pageById.has(LEFT_SOURCE_REMINDER));
  assert.deepEqual(
    ids(page.json()).filter((id: string) => id.includes(String(stamp))).sort(),
    [...byId.keys()].filter((id) => id.includes(String(stamp))).sort(),
    'the calendar and the Reminders page agree',
  );
});

test('021: "today" in the task table is the viewer\'s day in their timezone', async (t) => {
  // 23:30 UTC on 10 Dec: 05:00 on 11 Dec in India, 15:30 on 10 Dec in Los Angeles.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T23:30:00Z') });
  const due = async (user: string, filter: string) => {
    const res = await tasksApi(user, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&due=${filter}`);
    assert.equal(res.status, 200, res.text);
    return (ids(res.json().data) as string[]).sort();
  };
  // India is on 11 Dec, Los Angeles still on 10 Dec. A is due 10 Dec, B and C 11 Dec.
  assert.deepEqual(await due(IST_USER, 'today'), [TZ_B, TZ_C].sort(), 'India: B and C, due 11 Dec, are today');
  assert.deepEqual(await due(IST_USER, 'overdue'), [TZ_A], 'India: A, due 10 Dec, is overdue');
  assert.deepEqual(await due(LA_USER, 'today'), [TZ_A], 'Los Angeles: A, due 10 Dec, is today');
  assert.deepEqual(await due(LA_USER, 'overdue'), [], 'Los Angeles: nothing is overdue');
  assert.deepEqual(await due(LA_USER, 'this_week'), [TZ_A, TZ_B, TZ_C].sort(), 'Los Angeles: all three fall in the next 8 days');
  // An explicit ?tz= wins over the saved one.
  const res = await tasksApi(LA_USER, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&due=today&tz=Asia/Kolkata`);
  assert.deepEqual((ids(res.json().data) as string[]).sort(), [TZ_B, TZ_C].sort());
});

test('021: grouping the task table by due date uses the viewer\'s day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T23:30:00Z') });
  // Groups stand from the most pressing on (Overdue, Today, Next 7 days, Later, none), then by number (A=1, B=2, C=3).
  const res = await tasksApi(IST_USER, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:asc&sort=number:desc:last`);
  assert.equal(res.status, 200, res.text);
  // India: Overdue (A), then Today (C, B).
  assert.deepEqual(ids(res.json().data), [TZ_A, TZ_C, TZ_B]);
  const la = await tasksApi(LA_USER, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:asc&sort=number:asc:last`);
  assert.equal(la.status, 200, la.text);
  // Los Angeles: Today (A: due 10 Dec), then Next 7 days (B, C: due 11 Dec).
  assert.deepEqual(ids(la.json().data), [TZ_A, TZ_B, TZ_C]);
  const down = await tasksApi(LA_USER, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:desc&sort=number:asc:last`);
  assert.deepEqual(ids(down.json().data), [TZ_B, TZ_C, TZ_A], 'and downwards the least pressing first');
  // Paging one row at a time walks the same order.
  const walked: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await tasksApi(IST_USER, `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:asc&sort=number:desc:last&page_size=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.equal(page.status, 200, page.text);
    walked.push(...ids(page.json().data));
    cursor = page.json().next_cursor;
  } while (cursor && walked.length < 5);
  assert.deepEqual(walked, [TZ_A, TZ_C, TZ_B]);
});

test('021: a day that changes the clock is still one whole calendar day', async () => {
  const { getDayBoundaries } = await import('../src/lib/task-dates.js');
  // Los Angeles falls back on 1 Nov 2026 (25 hours) and springs forward on 8 Mar 2026 (23 hours).
  const fallBack = getDayBoundaries('America/Los_Angeles', 0, new Date('2026-11-01T19:00:00Z'));
  assert.equal(fallBack.start.toISOString(), '2026-11-01T07:00:00.000Z');
  assert.equal(fallBack.end.toISOString(), '2026-11-02T08:00:00.000Z');
  const dayBefore = getDayBoundaries('America/Los_Angeles', 1, new Date('2026-10-31T19:00:00Z'));
  assert.equal(dayBefore.start.toISOString(), '2026-11-01T07:00:00.000Z', 'tomorrow, from the day before');
  assert.equal(dayBefore.end.toISOString(), '2026-11-02T08:00:00.000Z');
  const springForward = getDayBoundaries('America/Los_Angeles', 0, new Date('2026-03-08T19:00:00Z'));
  assert.equal(springForward.start.toISOString(), '2026-03-08T08:00:00.000Z');
  assert.equal(springForward.end.toISOString(), '2026-03-09T07:00:00.000Z');
  const week = getDayBoundaries('America/Los_Angeles', 7, new Date('2026-10-28T19:00:00Z'));
  assert.equal(week.start.toISOString(), '2026-11-04T08:00:00.000Z', 'a week crossing the change still lands on midnight');
  const yearEnd = getDayBoundaries('Asia/Kolkata', 1, new Date('2026-12-31T12:00:00Z'));
  assert.equal(yearEnd.start.toISOString(), '2026-12-31T18:30:00.000Z');
});

test('021: a due-date cursor from another timezone is refused', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T23:30:00Z') });
  const path = `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:asc&sort=number:desc:last&page_size=1`;
  const first = await tasksApi(IST_USER, path);
  assert.equal(first.status, 200, first.text);
  const cursor = first.json().next_cursor as string;
  assert.ok(cursor);
  const other = await tasksApi(IST_USER, `${path}&tz=America/Los_Angeles&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(other.status, 400, other.text);
  const same = await tasksApi(IST_USER, `${path}&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(same.status, 200, same.text);
});

test('021: a due-date cursor from another timezone is refused even when both are on the same date', async (t) => {
  // 12:00Z on 10 Dec: 17:30 in Kolkata and 04:00 in Los Angeles, both 10 Dec,
  // so only the zone in the cursor's signature tells them apart.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T12:00:00Z') });
  const path = `/table?project_id=${encodeURIComponent(TZ_PROJECT)}&group=due_date:asc&sort=number:desc:last&page_size=1`;
  const first = await tasksApi(IST_USER, path);
  assert.equal(first.status, 200, first.text);
  const cursor = first.json().next_cursor as string;
  assert.ok(cursor);
  const other = await tasksApi(IST_USER, `${path}&tz=America/Los_Angeles&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(other.status, 400, other.text);
  const same = await tasksApi(IST_USER, `${path}&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(same.status, 200, same.text);
});

// ── 024 ──

test('024: a tag name made only of punctuation is refused', async () => {
  const tags = (await import('../src/routes/tags.js')).tagRoutes;
  const res = await call(MEMBER, '/api/tags', Promise.resolve(tags), 'POST', '', { name: '!!!' });
  assert.equal(res.status, 400, res.text);
  const ok = await call(MEMBER, '/api/tags', Promise.resolve(tags), 'POST', '', { name: `${TOKEN} Ok!` });
  assert.ok([200, 201].includes(ok.status), ok.text);
  assert.equal(ok.json().name, `w164p9${stamp}-ok`);
});

// ── 025 ──

test('025: malformed input is a 400, not a 500', async () => {
  const status = (async () => (await import('../src/routes/user-status.js')).userStatusRoutes)();
  const bad: Array<[string, Promise<{ status: number; text: string }>]> = [
    ['status: bad expires_at', call(MEMBER, '/api/users', status, 'PATCH', '/status', { text: 'Away', expires_at: 'not a date' })],
    ['status: bad JSON', call(MEMBER, '/api/users', status, 'PATCH', '/status', '{not json')],
    ['status: expires_at object', call(MEMBER, '/api/users', status, 'PATCH', '/status', { text: 'Away', expires_at: { toString: null } })],
    ['status: text object', call(MEMBER, '/api/users', status, 'PATCH', '/status', { text: { a: 1 } })],
    ['velocity: bad weeks', projectsApi(MEMBER, 'GET', `/${LIVE_PROJECT}/velocity?weeks=lots`)],
    ['project task: bad due_date', projectsApi(MEMBER, 'POST', `/${LIVE_PROJECT}/tasks`, { title: title('bad due'), due_date: 'not a date' })],
    ['search: bad date_from', call(MEMBER, '/api/search', searchRoutes(), 'GET', `?q=${TOKEN}&date_from=not-a-date`)],
    ['search: bad date_to', call(MEMBER, '/api/search', searchRoutes(), 'GET', `?q=${TOKEN}&date_to=not-a-date`)],
    ['inbox: bad cursor', call(MEMBER, '/api/inbox', (async () => (await import('../src/routes/inbox.js')).inboxRoutes)(), 'GET', '?cursor=not-a-date')],
    ['manager: bad threshold', call(MEMBER, '/api/manager', (async () => (await import('../src/routes/manager.js')).managerRoutes)(), 'PATCH', '/settings', { overload_threshold: 'lots' })],
    ['manager: bad flag', call(MEMBER, '/api/manager', (async () => (await import('../src/routes/manager.js')).managerRoutes)(), 'PATCH', '/settings', { weekly_digest_enabled: 'yes' })],
    ['manager: bad JSON', call(MEMBER, '/api/manager', (async () => (await import('../src/routes/manager.js')).managerRoutes)(), 'PATCH', '/settings', '{not json')],
  ];
  for (const [label, pending] of bad) {
    const res = await pending;
    assert.equal(res.status, 400, `${label}: ${res.status} ${res.text}`);
  }
  assert.equal((await q(`SELECT count(*)::int AS n FROM tasks WHERE title = $1`, [title('bad due')])).rows[0].n, 0, 'no task was created');
});

test('025: well-formed input still works', async () => {
  const status = (async () => (await import('../src/routes/user-status.js')).userStatusRoutes)();
  const set = await call(MEMBER, '/api/users', status, 'PATCH', '/status', { text: 'Away', expires_at: new Date(Date.now() + DAY).toISOString() });
  assert.equal(set.status, 200, set.text);
  const clear = await call(MEMBER, '/api/users', status, 'PATCH', '/status', { text: null, expires_at: null });
  assert.equal(clear.status, 200, clear.text);
  const velocity = await projectsApi(MEMBER, 'GET', `/${LIVE_PROJECT}/velocity?weeks=4`);
  assert.equal(velocity.status, 200, velocity.text);
  const defaultVelocity = await projectsApi(MEMBER, 'GET', `/${LIVE_PROJECT}/velocity`);
  assert.equal(defaultVelocity.status, 200, defaultVelocity.text);
  assert.equal(defaultVelocity.json().weeks, 8);
  const created = await projectsApi(MEMBER, 'POST', `/${LIVE_PROJECT}/tasks`, { title: title('good due'), due_date: '2026-12-20' });
  assert.equal(created.status, 201, created.text);
  const search = await call(MEMBER, '/api/search', searchRoutes(), 'GET', `?q=${TOKEN}&date_from=2026-01-01&date_to=2027-01-01T00:00:00Z`);
  assert.equal(search.status, 200, search.text);
  const inbox = await call(MEMBER, '/api/inbox', (async () => (await import('../src/routes/inbox.js')).inboxRoutes)(), 'GET', `?cursor=${encodeURIComponent(new Date().toISOString())}`);
  assert.equal(inbox.status, 200, inbox.text);
  const manager = (async () => (await import('../src/routes/manager.js')).managerRoutes)();
  const settings = await call(MEMBER, '/api/manager', manager, 'PATCH', '/settings', { overload_threshold: 4, weekly_digest_enabled: false, team_pulse_frequency: 'weekly' });
  assert.equal(settings.status, 200, settings.text);
  assert.equal(settings.json().settings.overload_threshold, 4);
  const again = await call(MEMBER, '/api/manager', (async () => (await import('../src/routes/manager.js')).managerRoutes)(), 'PATCH', '/settings', { blocked_threshold_hours: 12 });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json().settings.blocked_threshold_hours, 12);
  assert.equal(again.json().settings.overload_threshold, 4, 'an update keeps the other settings');
});

// The viewer's noon on 10 Dec, as an instant, in each zone of the matrix.
const NOON_10_DEC: Array<[string, string]> = [
  ['America/New_York', '2026-12-10T17:00:00Z'],
  ['Asia/Kolkata', '2026-12-10T06:30:00Z'],
  ['Pacific/Auckland', '2026-12-09T23:00:00Z'], // UTC+13: already 10 Dec while UTC is on 9 Dec
  ['Pacific/Pago_Pago', '2026-12-10T23:00:00Z'], // UTC-11: still 10 Dec while UTC is almost on 11 Dec
];

test('a task due 10 Dec is due 10 Dec for a viewer in every timezone: Today, not Overdue, grouped under Today', async (t) => {
  for (const [zone, noon] of NOON_10_DEC) {
    await t.test(zone, async (st) => {
      st.mock.timers.enable({ apis: ['Date'], now: Date.parse(noon) });
      const table = async (query: string) => {
        const res = await tasksApi(OWNER, `/table?project_id=${encodeURIComponent(MX_PROJECT)}&tz=${encodeURIComponent(zone)}${query}`);
        assert.equal(res.status, 200, res.text);
        return ids(res.json().data) as string[];
      };
      assert.deepEqual((await table('&due=today')).sort(), [MX_MIDNIGHT, MX_TIMED].sort(), `${zone}: both tasks due 10 Dec are today`);
      assert.deepEqual(await table('&due=overdue'), [MX_PREV], `${zone}: only the one due 9 Dec is overdue`);
      assert.deepEqual((await table('&due=this_week')).sort(), [MX_MIDNIGHT, MX_TIMED, MX_NEXT].sort(), `${zone}: this week starts today`);
      // Overdue, then Today, then Next 7 days; in each by number.
      assert.deepEqual(await table('&group=due_date:asc&sort=number:asc:last'), [MX_PREV, MX_MIDNIGHT, MX_TIMED, MX_NEXT], `${zone}: grouping`);
    });
  }
});

test('the calendar shows a task on its due date for a New York workspace, and a Kolkata one as before', async () => {
  const calendar = async (from: string, to: string) => {
    const res = await call(MEMBER, '/api/calendar', calendarRoutes(), 'GET', `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.equal(res.status, 200, res.text);
    return (ids(res.json().tasks) as string[]).filter((id) => [MX_PREV, MX_MIDNIGHT, MX_TIMED, MX_NEXT].includes(id)).sort();
  };
  const [{ timezone: before }] = (await q(`SELECT timezone FROM orgs WHERE id = $1`, [ORG])).rows;
  try {
    // A New York browser asks for 10 Dec from its own midnight to the next.
    await q(`UPDATE orgs SET timezone = 'America/New_York' WHERE id = $1`, [ORG]);
    assert.deepEqual(await calendar('2026-12-10T05:00:00.000Z', '2026-12-11T04:59:59.999Z'), [MX_MIDNIGHT, MX_TIMED].sort(), 'New York: 10 Dec');
    assert.deepEqual(await calendar('2026-12-09T05:00:00.000Z', '2026-12-10T04:59:59.999Z'), [MX_PREV], 'New York: 9 Dec');
    // A Kolkata browser does the same: what it saw before, it still sees.
    await q(`UPDATE orgs SET timezone = 'Asia/Kolkata' WHERE id = $1`, [ORG]);
    assert.deepEqual(await calendar('2026-12-09T18:30:00.000Z', '2026-12-10T18:29:59.999Z'), [MX_MIDNIGHT, MX_TIMED].sort(), 'Kolkata: 10 Dec');
    assert.deepEqual(await calendar('2026-12-08T18:30:00.000Z', '2026-12-09T18:29:59.999Z'), [MX_PREV], 'Kolkata: 9 Dec');
  } finally {
    await q(`UPDATE orgs SET timezone = $2 WHERE id = $1`, [ORG, before]);
  }
});

// The dashboard and the team page read the viewer's timezone from their
// profile; each zone below sets it, at the viewer's noon on 10 Dec.
const DASH_ZONES: Array<[string, string]> = [
  ['America/New_York', '2026-12-10T17:00:00Z'],
  ['Asia/Kolkata', '2026-12-10T06:30:00Z'],
];

test('the dashboard lists a task due 10 Dec under Today for a New York and a Kolkata viewer; this week runs to day+7', async (t) => {
  const dashboardRoutes = async () => (await import('../src/routes/dashboard.js')).dashboardRoutes;
  const dashTasks = new Set([D_PREV, D_TODAY, D_TODAY_TIMED, D_NEXT, D_DAY7, D_DAY8]);
  const mine = (rows: Array<{ id: string }>) => ids(rows).filter((id) => dashTasks.has(id)).sort();
  for (const [zone, noon] of DASH_ZONES) {
    await t.test(zone, async (st) => {
      await q(`UPDATE users SET timezone = $2 WHERE id = $1`, [DASH_USER, zone]);
      st.mock.timers.enable({ apis: ['Date'], now: Date.parse(noon) });
      const res = await call(DASH_USER, '/api/dashboard', dashboardRoutes(), 'GET', '');
      assert.equal(res.status, 200, res.text);
      const body = res.json();
      assert.deepEqual(mine(body.due_today), [D_TODAY, D_TODAY_TIMED].sort(), `${zone}: both tasks due 10 Dec are due today`);
      assert.deepEqual(mine(body.overdue), [D_PREV], `${zone}: only the one due 9 Dec is overdue`);
      assert.deepEqual(mine(body.due_this_week), [D_NEXT, D_DAY7].sort(), `${zone}: this week is tomorrow through day+7 (today has its own list); day+8 is not in it`);
    });
  }
});

test('a team\'s overdue and due-soon counts use the viewer\'s calendar date in New York and Kolkata', async (t) => {
  const teamRoutes = async () => (await import('../src/routes/teams.js')).teamRoutes;
  for (const [zone, noon] of DASH_ZONES) {
    await t.test(zone, async (st) => {
      await q(`UPDATE users SET timezone = $2 WHERE id = $1`, [DASH_USER, zone]);
      st.mock.timers.enable({ apis: ['Date'], now: Date.parse(noon) });
      const res = await call(DASH_USER, '/api/teams', teamRoutes(), 'GET', `/${DASH_TEAM}/dashboard`);
      assert.equal(res.status, 200, res.text);
      const body = res.json();
      assert.equal(body.attention.overdue_tasks, 1, `${zone}: only the task due 9 Dec is overdue`);
      assert.equal(body.attention.due_soon_tasks, 4, `${zone}: due soon is today through day+7 (10, 10, 11 and 17 Dec), not day+8`);
    });
  }
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [DASH_USER]);
});

test("a team's counts follow the ?tz the web sends, like the dashboard, over a UTC profile", async (t) => {
  // The web sends the browser's zone when the profile says UTC (the default).
  // 01:00Z on 11 Dec is 20:00 on 10 Dec in New York.
  const teamRoutes = async () => (await import('../src/routes/teams.js')).teamRoutes;
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [DASH_USER]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T01:00:00Z') });
  const res = await call(DASH_USER, '/api/teams', teamRoutes(), 'GET', `/${DASH_TEAM}/dashboard?tz=America/New_York`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json().attention.overdue_tasks, 1, 'in New York it is still 10 Dec: only the task due 9 Dec is overdue');
  assert.equal(res.json().attention.due_soon_tasks, 4, 'due soon is 10 Dec through 17 Dec in New York');
  const bad = await call(DASH_USER, '/api/teams', teamRoutes(), 'GET', `/${DASH_TEAM}/dashboard?tz=Not/A_Zone`);
  assert.equal(bad.status, 200, bad.text);
  assert.equal(bad.json().attention.overdue_tasks, 3, 'an invalid ?tz falls back to the profile (UTC, already 11 Dec)');
});
