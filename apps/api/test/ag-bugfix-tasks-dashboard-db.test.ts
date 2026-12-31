import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { taskRoutes } from '../src/routes/tasks.js';
import { projectRoutes } from '../src/routes/projects.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { calendarRoutes } from '../src/routes/calendar.js';
import { queryCompactTasks } from '../src/lib/task-compact-query.js';
import { createNativeTask } from '../src/lib/native-task-create.js';
import { addTaskLink, DependencyCycleError } from '../src/lib/task-dependency.js';
import { db, closeDb } from '../src/lib/db.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const DATABASE_URL = safeTestDatabaseUrl();
const skipDb = !DATABASE_URL ? 'safe test database unavailable' : false;
const ORG_ID = crypto.randomUUID();
const OWNER_ID = crypto.randomUUID();
const MEMBER_ID = crypto.randomUUID();
const GUEST_ID = crypto.randomUUID();

type Actor = { id: string; org_id: string; email: string; name: string; role: 'owner' | 'admin' | 'member' | 'guest' };
const OWNER: Actor = { id: OWNER_ID, org_id: ORG_ID, email: `owner-${OWNER_ID}@test.local`, name: 'Owner Alice', role: 'owner' };
const MEMBER: Actor = { id: MEMBER_ID, org_id: ORG_ID, email: `member-${MEMBER_ID}@test.local`, name: 'Member Bob', role: 'member' };
const GUEST: Actor = { id: GUEST_ID, org_id: ORG_ID, email: `guest-${GUEST_ID}@test.local`, name: 'Guest Eve', role: 'guest' };

function makeApp(actor: Actor) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', actor);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/projects', projectRoutes);
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/calendar', calendarRoutes);
  return app;
}

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function requestJson(app: Hono, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}

before(async () => {
  if (skipDb) return;
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO orgs (id, name, slug) VALUES ($1, 'AG Bugfix Tasks Org', $2)`,
      [ORG_ID, `ag-tasks-${ORG_ID}`],
    );
    for (const actor of [OWNER, MEMBER, GUEST]) {
      await c.query(
        `INSERT INTO users (id, email, name, password_hash, email_verified) VALUES ($1, $2, $3, 'hash', true)`,
        [actor.id, actor.email, actor.name],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
        [crypto.randomUUID(), ORG_ID, actor.id, actor.role],
      );
    }
  });
});

after(async () => {
  if (!skipDb) {
    await withClient(async (c) => {
      const users = [OWNER_ID, MEMBER_ID, GUEST_ID];
      await c.query(`UPDATE tasks SET parent_task_id = NULL WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM job_queue WHERE payload::text LIKE $1`, [`%${ORG_ID}%`]).catch(() => undefined);
      await c.query(`DELETE FROM notifications WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM wiki_citations WHERE org_id = $1 OR page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM wiki_ops_log WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1) OR target_task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM labels WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM task_activity WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM tasks WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM projects WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM events WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM spaces WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1)`, [users]).catch(() => undefined);
      await c.query(`DELETE FROM org_members WHERE org_id = $1`, [ORG_ID]).catch(() => undefined);
      await c.query(`DELETE FROM users WHERE id = ANY($1)`, [users]).catch(() => undefined);
      await c.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]).catch(() => undefined);
    });
  }
  await closeDb();
});

// ── H-12: Task wiki-links enforce guest org-memory write guard, visibility & org_id ──

test('H-12: guest cannot attach/delete org wiki citations or delete hidden private citations, and org_id is populated', { skip: skipDb }, async () => {
  const sharedSpaceId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const orgPageId = crypto.randomUUID();
  const privatePageId = crypto.randomUUID();
  const spacePageId = crypto.randomUUID();
  const orgSlug = `org-page-${orgPageId.slice(0, 8)}`;
  const privateSlug = `priv-page-${privatePageId.slice(0, 8)}`;
  const spaceSlug = `space-page-${spacePageId.slice(0, 8)}`;

  await withClient(async (c) => {
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'H12 Shared', 'private', $3)`,
      [sharedSpaceId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
      [crypto.randomUUID(), sharedSpaceId, OWNER_ID, crypto.randomUUID(), GUEST_ID],
    );
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'H12 Proj', 'H12', $3, 1)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by) VALUES ($1, $2, $3, 1, 'Guest task', 'todo', 'p2', $4, $5)`,
      [taskId, ORG_ID, projectId, GUEST_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO wiki_pages (id, org_id, slug, title, content, type, scope, origin_space_id, user_id) VALUES
       ($1, $2, $3, 'Org Shared Wiki', 'content', 'concept', 'org', $4, $5),
       ($6, $2, $7, 'Alice Private Wiki', 'secret', 'concept', 'user', NULL, $5),
       ($8, $2, $9, 'Space Shared Wiki', 'space content', 'concept', 'space', $4, $5)`,
      [orgPageId, ORG_ID, orgSlug, sharedSpaceId, OWNER_ID, privatePageId, privateSlug, spacePageId, spaceSlug],
    );
    await c.query(`UPDATE wiki_pages SET space_id = $1 WHERE id = $2`, [sharedSpaceId, spacePageId]);
  });

  const ownerApp = makeApp(OWNER);
  const guestApp = makeApp(GUEST);

  // Guest cannot attach citation to org-scoped wiki page even when readable via origin_space_id
  const guestOrgAttach = await requestJson(guestApp, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: orgSlug });
  assert.equal(guestOrgAttach.status, 403);
  assert.equal(guestOrgAttach.body.code, 'GUEST_ORG_MEMORY_WRITE');

  // Owner attaches org-scoped and private user-scoped pages; org_id must be non-null
  assert.equal((await requestJson(ownerApp, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: orgSlug })).status, 200);
  assert.equal((await requestJson(ownerApp, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: privateSlug })).status, 200);

  const citations = await withClient((c) => c.query(
    `SELECT id, page_id, org_id FROM wiki_citations WHERE source_type = 'task' AND source_id = $1`,
    [taskId],
  ));
  assert.equal(citations.rows.length, 2);
  for (const row of citations.rows) {
    assert.equal(row.org_id, ORG_ID, 'wiki_citations.org_id must be populated');
  }
  const orgCitationId = citations.rows.find((r) => r.page_id === orgPageId)!.id as string;
  const privateCitationId = citations.rows.find((r) => r.page_id === privatePageId)!.id as string;

  // Guest cannot delete org-scoped citation (403) or hidden private citation (404)
  const guestOrgDelete = await requestJson(guestApp, 'DELETE', `/api/tasks/${taskId}/wiki-links/${orgCitationId}`);
  assert.equal(guestOrgDelete.status, 403);
  assert.equal(guestOrgDelete.body.code, 'GUEST_ORG_MEMORY_WRITE');

  const guestPrivDelete = await requestJson(guestApp, 'DELETE', `/api/tasks/${taskId}/wiki-links/${privateCitationId}`);
  assert.equal(guestPrivDelete.status, 404);

  const stillThere = await withClient((c) => c.query(
    `SELECT count(*)::int AS n FROM wiki_citations WHERE id = ANY($1::text[])`,
    [[orgCitationId, privateCitationId]],
  ));
  assert.equal(stillThere.rows[0].n, 2);

  // Guest CAN attach and delete a space-scoped wiki page in a room they belong to
  assert.equal((await requestJson(guestApp, 'POST', `/api/tasks/${taskId}/wiki-links`, { slug: spaceSlug })).status, 200);
  const spaceCit = await withClient((c) => c.query(
    `SELECT id, org_id FROM wiki_citations WHERE page_id = $1 AND source_id = $2`,
    [spacePageId, taskId],
  ));
  assert.equal(spaceCit.rows.length, 1);
  assert.equal(spaceCit.rows[0].org_id, ORG_ID);
  assert.equal((await requestJson(guestApp, 'DELETE', `/api/tasks/${taskId}/wiki-links/${spaceCit.rows[0].id}`)).status, 200);
});

// ── H-15: Task table cursor pagination with non-numeric estimation ──

test('H-15: task table cursor pagination traverses non-numeric estimations without drops or repeats', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'H15 Est', 'H15', $3, 4)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    const values: Array<[number, string | null]> = [[1, '2h'], [2, '3h'], [3, '4h'], [4, null]];
    for (const [n, est] of values) {
      await c.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, estimation, created_by) VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6, $7)`,
        [crypto.randomUUID(), ORG_ID, projectId, n, `Est task ${n}`, est, OWNER_ID],
      );
    }
  });

  const ownerApp = makeApp(OWNER);
  for (const nulls of ['last', 'first'] as const) {
    const seen: Array<{ id: string; estimation: string | null }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = `/api/tasks/table?project_id=${projectId}&sort=estimation:asc:${nulls}&page_size=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await requestJson(ownerApp, 'GET', url);
      assert.equal(res.status, 200);
      assert.equal(res.body.total, 4);
      seen.push(...res.body.data.map((t: any) => ({ id: t.id, estimation: t.estimation })));
      cursor = res.body.next_cursor;
      if (!cursor) break;
    }
    assert.equal(seen.length, 4, `nulls=${nulls} should visit all 4 tasks`);
    assert.equal(new Set(seen.map((t) => t.id)).size, 4, `nulls=${nulls} must have no duplicate ids`);
    assert.deepEqual(
      seen.map((t) => t.estimation),
      nulls === 'last' ? ['2h', '3h', '4h', null] : [null, '2h', '3h', '4h'],
    );
  }
});

// ── H-16: Self-parenting, ancestor cycles (including concurrent), and subtree cycle guard ──

test('H-16: PATCH rejects self-parenting and cycles (sequential & concurrent), and /subtree never repeats cyclic rows', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  const [tA, tB, tC, tX, tY, tZ1, tZ2, tSelf] = Array.from({ length: 8 }, () => crypto.randomUUID());
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'H16 Tree', 'H16', $3, 8)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    const ids = [tA, tB, tC, tX, tY, tZ1, tZ2, tSelf];
    for (let i = 0; i < ids.length; i++) {
      await c.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by) VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6)`,
        [ids[i], ORG_ID, projectId, i + 1, `Tree task ${i + 1}`, OWNER_ID],
      );
    }
    // Seed corrupted legacy cycles directly in DB to verify /subtree cycle protection
    await c.query(`UPDATE tasks SET parent_task_id = $1 WHERE id = $2`, [tZ2, tZ1]);
    await c.query(`UPDATE tasks SET parent_task_id = $1 WHERE id = $2`, [tZ1, tZ2]);
    await c.query(`UPDATE tasks SET parent_task_id = $1 WHERE id = $1`, [tSelf]);
  });

  const ownerApp = makeApp(OWNER);

  // Self-parenting rejected
  const selfRes = await requestJson(ownerApp, 'PATCH', `/api/tasks/${tA}`, { parent_task_id: tA });
  assert.equal(selfRes.status, 400);
  assert.equal(selfRes.body.code, 'VALIDATION_ERROR');

  // Direct and transitive cycles rejected: C -> B -> A, then A -> C must fail
  assert.equal((await requestJson(ownerApp, 'PATCH', `/api/tasks/${tB}`, { parent_task_id: tA })).status, 200);
  assert.equal((await requestJson(ownerApp, 'PATCH', `/api/tasks/${tC}`, { parent_task_id: tB })).status, 200);
  const directCycle = await requestJson(ownerApp, 'PATCH', `/api/tasks/${tA}`, { parent_task_id: tB });
  assert.equal(directCycle.status, 400);
  assert.equal(directCycle.body.code, 'VALIDATION_ERROR');
  const transitiveCycle = await requestJson(ownerApp, 'PATCH', `/api/tasks/${tA}`, { parent_task_id: tC });
  assert.equal(transitiveCycle.status, 400);
  assert.equal(transitiveCycle.body.code, 'VALIDATION_ERROR');

  // Concurrent mutual parenting: exactly one succeeds, one rejected with 400
  const [r1, r2] = await Promise.all([
    requestJson(ownerApp, 'PATCH', `/api/tasks/${tX}`, { parent_task_id: tY }),
    requestJson(ownerApp, 'PATCH', `/api/tasks/${tY}`, { parent_task_id: tX }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 400]);

  // /subtree never emits duplicate IDs on legacy corrupted cycles
  const subZ1 = await requestJson(ownerApp, 'GET', `/api/tasks/${tZ1}/subtree`);
  assert.equal(subZ1.status, 200);
  assert.deepEqual(subZ1.body.subtasks.map((s: any) => s.id), [tZ2]);

  const subSelf = await requestJson(ownerApp, 'GET', `/api/tasks/${tSelf}/subtree`);
  assert.equal(subSelf.status, 200);
  assert.deepEqual(subSelf.body.subtasks, []);
});

// ── H-20: >512 historical email invitations don't crash /calendar and dashboard preserves hangoutLink redaction ──

test('H-20: >512 historical one-off email invitations do not crash /calendar or /dashboard and hangoutLink stays redacted', { skip: skipDb }, async () => {
  const closedSpaceId = crypto.randomUUID();
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayNoon = `${todayStr}T12:00:00.000Z`;
  const todayOnePm = `${todayStr}T13:00:00.000Z`;
  const compactDay = todayStr.replaceAll('-', '');
  const oneYearAgo = new Date(Date.now() - 364 * 86_400_000);
  const seriesStartIso = `${oneYearAgo.toISOString().slice(0, 10)}T15:00:00.000Z`;
  const seriesEndIso = `${oneYearAgo.toISOString().slice(0, 10)}T16:00:00.000Z`;
  const seriesDayCompact = oneYearAgo.toISOString().slice(0, 10).replaceAll('-', '');
  const nativeEventId = crypto.randomUUID();
  const todayInviteId = crypto.randomUUID();
  const seriesInviteId = crypto.randomUUID();

  await withClient(async (c) => {
    // Private space owned by Alice ONLY (Member Bob is not a member)
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'H20 Exec Only', 'private', $3)`,
      [closedSpaceId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
      [crypto.randomUUID(), closedSpaceId, OWNER_ID],
    );
    // 520 historical one-off accepted email invitations from May 2025
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id)
       SELECT gen_random_uuid()::text, $1, 'native', 'calendar_event', 'Old invite ' || n,
         TIMESTAMP '2025-05-01 10:00:00' + (n || ' minutes')::interval,
         jsonb_build_object(
           'status', 'confirmed',
           'start', to_char(TIMESTAMP '2025-05-01 10:00:00' + (n || ' minutes')::interval, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           'end', to_char(TIMESTAMP '2025-05-01 10:30:00' + (n || ' minutes')::interval, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           'email_invitation', jsonb_build_object(
             'schema_version', 'deft.email_calendar_event.v1',
             'account_id', 'acc-1',
             'invitation_id', repeat('a', 64),
             'uid', 'old-uid-' || n,
             'organizer', 'org@example.test',
             'start', jsonb_build_object('value', '20250501T100000Z', 'value_type', 'date_time', 'time_zone', NULL, 'instant', '2025-05-01T10:00:00.000Z'),
             'end', jsonb_build_object('value', '20250501T103000Z', 'value_type', 'date_time', 'time_zone', NULL, 'instant', '2025-05-01T10:30:00.000Z'),
             'rrule', NULL,
             'exdates', '[]'::jsonb,
             'recurrence_id', NULL,
             'sequence', 1,
             'dtstamp', '2025-05-01T09:00:00.000Z'
           )
         ),
         $2
       FROM generate_series(1, 520) n`,
      [ORG_ID, MEMBER_ID],
    );
    // 1 one-off email invitation today
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id) VALUES ($1, $2, 'native', 'calendar_event', 'Today Email Invite', $3, $4::jsonb, $5)`,
      [
        todayInviteId, ORG_ID, new Date(todayNoon),
        JSON.stringify({
          status: 'confirmed',
          start: todayNoon,
          end: todayOnePm,
          email_invitation: {
            schema_version: 'deft.email_calendar_event.v1',
            account_id: 'acc-1',
            invitation_id: 'b'.repeat(64),
            uid: 'today-uid',
            organizer: 'org@example.test',
            start: { value: `${compactDay}T120000Z`, value_type: 'date_time', time_zone: null, instant: todayNoon },
            end: { value: `${compactDay}T130000Z`, value_type: 'date_time', time_zone: null, instant: todayOnePm },
            rrule: null,
            exdates: [],
            recurrence_id: null,
            sequence: 1,
            dtstamp: todayNoon,
          },
        }),
        MEMBER_ID,
      ],
    );
    // 1 recurring weekly master from 52 weeks ago that lands on today
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id) VALUES ($1, $2, 'native', 'calendar_event', 'Weekly Recurring Invite', $3, $4::jsonb, $5)`,
      [
        seriesInviteId, ORG_ID, new Date(seriesStartIso),
        JSON.stringify({
          status: 'confirmed',
          start: seriesStartIso,
          end: seriesEndIso,
          email_invitation: {
            schema_version: 'deft.email_calendar_event.v1',
            account_id: 'acc-1',
            invitation_id: 'c'.repeat(64),
            uid: 'weekly-uid',
            organizer: 'org@example.test',
            start: { value: `${seriesDayCompact}T150000Z`, value_type: 'date_time', time_zone: null, instant: seriesStartIso },
            end: { value: `${seriesDayCompact}T160000Z`, value_type: 'date_time', time_zone: null, instant: seriesEndIso },
            rrule: 'FREQ=WEEKLY;COUNT=60',
            exdates: [],
            recurrence_id: null,
            sequence: 1,
            dtstamp: seriesStartIso,
          },
        }),
        MEMBER_ID,
      ],
    );
    // 1 native event today inviting Bob with closed private-space hangoutLink
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id) VALUES ($1, $2, 'native', 'calendar_event', 'Native Meeting', $3, $4::jsonb, $5)`,
      [
        nativeEventId, ORG_ID, new Date(`${todayStr}T14:00:00.000Z`),
        JSON.stringify({
          start: `${todayStr}T14:00:00.000Z`,
          end: `${todayStr}T15:00:00.000Z`,
          hangoutLink: `/chat?space=${closedSpaceId}`,
          attendees: [{ email: MEMBER.email, displayName: MEMBER.name }],
        }),
        OWNER_ID,
      ],
    );
  });

  const memberApp = makeApp(MEMBER);
  const calRes = await requestJson(memberApp, 'GET', `/api/calendar?from=${todayStr}&to=${todayStr}&tz=UTC`);
  assert.equal(calRes.status, 200);
  const calEventIds = calRes.body.events.map((e: any) => e.id);
  assert.ok(calEventIds.includes(todayInviteId), 'calendar should include today one-off email invite');
  assert.ok(calEventIds.includes(seriesInviteId), 'calendar should include recurring master from last year');

  const dashRes = await requestJson(memberApp, 'GET', `/api/dashboard?tz=UTC`);
  assert.equal(dashRes.status, 200);
  const dashEvents: any[] = dashRes.body.calendar_events;
  assert.ok(dashEvents.some((e) => e.id === todayInviteId), 'dashboard should include today one-off email invite');
  const nativeOnDash = dashEvents.find((e) => e.id === nativeEventId);
  assert.ok(nativeOnDash, 'dashboard should include today native event');
  assert.equal(nativeOnDash.meeting_channel ?? null, null);
  assert.equal(nativeOnDash.metadata?.hangoutLink, undefined, 'closed private space hangoutLink must be redacted');

  // Even if active-window invitations exceed MAX_ROWS and throw inside readEmailCalendarOccurrences,
  // dashboard must still redact nativeEvent's unauthorized hangoutLink instead of leaking raw rows.
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id)
       SELECT gen_random_uuid()::text, $1, 'native', 'calendar_event', 'Today overflow ' || n,
         $2::timestamp,
         jsonb_build_object(
           'status', 'confirmed',
           'start', $3::text,
           'end', $4::text,
           'email_invitation', jsonb_build_object(
             'schema_version', 'deft.email_calendar_event.v1',
             'account_id', 'acc-overflow',
             'invitation_id', repeat('d', 64),
             'uid', 'overflow-uid-' || n,
             'organizer', 'org@example.test',
             'start', jsonb_build_object('value', $5 || 'T120000Z', 'value_type', 'date_time', 'time_zone', NULL, 'instant', $3::text),
             'end', jsonb_build_object('value', $5 || 'T130000Z', 'value_type', 'date_time', 'time_zone', NULL, 'instant', $4::text),
             'rrule', NULL,
             'exdates', '[]'::jsonb,
             'recurrence_id', NULL,
             'sequence', 1,
             'dtstamp', $3::text
           )
         ),
         $6
       FROM generate_series(1, 515) n`,
      [ORG_ID, new Date(todayNoon), todayNoon, todayOnePm, compactDay, MEMBER_ID],
    );
  });

  try {
    const dashOverflow = await requestJson(memberApp, 'GET', `/api/dashboard?tz=UTC`);
    assert.equal(dashOverflow.status, 200);
    const nativeOverflow = dashOverflow.body.calendar_events.find((e: any) => e.id === nativeEventId);
    assert.ok(nativeOverflow, 'dashboard still shows native event when email projection overflows');
    assert.equal(nativeOverflow.meeting_channel ?? null, null);
    assert.equal(nativeOverflow.metadata?.hangoutLink, undefined, 'hangoutLink must stay redacted even when email projection fails');
  } finally {
    await withClient((c) => c.query(
      `DELETE FROM events WHERE org_id = $1 AND user_id = $2 AND metadata->'email_invitation'->>'account_id' = 'acc-overflow'`,
      [ORG_ID, MEMBER_ID],
    ));
  }
});

// ── H-21: Soft-deleted project sub-routes return 404 / empty, velocity excludes deleted tasks ──

test('H-21: soft-deleted project sub-routes return 404/empty and velocity excludes deleted tasks', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  const liveTaskId = crypto.randomUUID();
  const deletedTaskId = crypto.randomUUID();

  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'H21 Vel', 'H21', $3, 2)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, is_deleted) VALUES
       ($1, $2, $3, 1, 'Live Done', 'done', 'p2', $4, false),
       ($5, $2, $3, 2, 'Deleted Done', 'done', 'p2', $4, true)`,
      [liveTaskId, ORG_ID, projectId, OWNER_ID, deletedTaskId],
    );
    await c.query(
      `INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value) VALUES
       ($1, $2, $3, $4, 'status_changed', 'status', 'todo', 'done'),
       ($5, $2, $6, $4, 'status_changed', 'status', 'todo', 'done')`,
      [crypto.randomUUID(), ORG_ID, liveTaskId, OWNER_ID, crypto.randomUUID(), deletedTaskId],
    );
  });

  const ownerApp = makeApp(OWNER);
  const liveVel = await requestJson(ownerApp, 'GET', `/api/projects/${projectId}/velocity`);
  assert.equal(liveVel.status, 200);
  assert.equal(liveVel.body.velocity.reduce((sum: number, v: any) => sum + v.completed, 0), 1);

  // Soft-delete the project
  await withClient((c) => c.query(`UPDATE projects SET is_deleted = true, deleted_at = NOW() WHERE id = $1`, [projectId]));

  assert.equal((await requestJson(ownerApp, 'GET', `/api/projects/${projectId}/tasks`)).status, 404);
  assert.equal((await requestJson(ownerApp, 'GET', `/api/tasks/project/${projectId}`)).status, 404);
  assert.equal((await requestJson(ownerApp, 'GET', `/api/projects/${projectId}/resolved-config`)).status, 404);
  const goneVel = await requestJson(ownerApp, 'GET', `/api/projects/${projectId}/velocity`);
  assert.equal(goneVel.status, 200);
  assert.deepEqual(goneVel.body.velocity, []);
  assert.equal(goneVel.body.average, 0);
});

// ── H-22: Concurrent blocks cycle prevention, duplicates visibility, and symmetric relates_to dedupe ──

test('H-22: concurrent blocks cycles are prevented, duplicates are surfaced, and symmetric relates_to rejects reverse pairs', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  const [tA, tB, tC, tD, tE, tF, tG, tH, tI, tJ, tK, tL] = Array.from({ length: 12 }, () => crypto.randomUUID());
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'H22 Deps', 'H22', $3, 12)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    const ids = [tA, tB, tC, tD, tE, tF, tG, tH, tI, tJ, tK, tL];
    for (let i = 0; i < ids.length; i++) {
      await c.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by) VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6)`,
        [ids[i], ORG_ID, projectId, i + 1, `Dep task ${i + 1}`, OWNER_ID],
      );
    }
  });

  const ownerApp = makeApp(OWNER);

  // Concurrent A blocks B and B blocks A -> [201, 400 DEPENDENCY_CYCLE]
  const [b1, b2] = await Promise.all([
    requestJson(ownerApp, 'POST', `/api/tasks/${tA}/dependencies`, { target_task_id: tB, type: 'blocks' }),
    requestJson(ownerApp, 'POST', `/api/tasks/${tB}/dependencies`, { target_task_id: tA, type: 'blocks' }),
  ]);
  assert.deepEqual([b1.status, b2.status].sort((a, b) => a - b), [201, 400]);
  const failedBlock = b1.status === 400 ? b1 : b2;
  assert.equal(failedBlock.body.code, 'DEPENDENCY_CYCLE');

  // Direct addTaskLink without opts (as called by agent-actions.ts) must also enforce atomic blocks cycle detection
  const directFirst = await addTaskLink({ source_task_id: tI, target_task_id: tJ, type: 'blocks' });
  assert.ok(directFirst, 'first direct addTaskLink should succeed');
  await assert.rejects(
    () => addTaskLink({ source_task_id: tJ, target_task_id: tI, type: 'blocks' }),
    (err: unknown) => err instanceof DependencyCycleError && err.code === 'DEPENDENCY_CYCLE',
  );
  const directRace = await Promise.allSettled([
    addTaskLink({ source_task_id: tK, target_task_id: tL, type: 'blocks' }),
    addTaskLink({ source_task_id: tL, target_task_id: tK, type: 'blocks' }),
  ]);
  assert.equal(directRace.filter((r) => r.status === 'fulfilled' && r.value !== null).length, 1);
  assert.equal(
    directRace.filter((r) => r.status === 'rejected' && r.reason instanceof DependencyCycleError).length,
    1,
  );

  // duplicates surfaced on GET /dependencies
  assert.equal((await requestJson(ownerApp, 'POST', `/api/tasks/${tC}/dependencies`, { target_task_id: tD, type: 'duplicates' })).status, 201);
  const depsC = await requestJson(ownerApp, 'GET', `/api/tasks/${tC}/dependencies`);
  assert.equal(depsC.status, 200);
  assert.deepEqual(depsC.body.duplicates.map((d: any) => d.task_id), [tD]);
  assert.deepEqual(depsC.body.duplicated_by, []);
  const depsD = await requestJson(ownerApp, 'GET', `/api/tasks/${tD}/dependencies`);
  assert.equal(depsD.status, 200);
  assert.deepEqual(depsD.body.duplicated_by.map((d: any) => d.task_id), [tC]);

  // Reverse relates_to rejected with 409 CONFLICT
  assert.equal((await requestJson(ownerApp, 'POST', `/api/tasks/${tE}/dependencies`, { target_task_id: tF, type: 'relates_to' })).status, 201);
  const revRel = await requestJson(ownerApp, 'POST', `/api/tasks/${tF}/dependencies`, { target_task_id: tE, type: 'relates_to' });
  assert.equal(revRel.status, 409);
  assert.equal(revRel.body.code, 'CONFLICT');
  const depsE = await requestJson(ownerApp, 'GET', `/api/tasks/${tE}/dependencies`);
  assert.equal(depsE.body.relates_to.length, 1);

  // Concurrent reverse relates_to -> [201, 409]
  const [rel1, rel2] = await Promise.all([
    requestJson(ownerApp, 'POST', `/api/tasks/${tG}/dependencies`, { target_task_id: tH, type: 'relates_to' }),
    requestJson(ownerApp, 'POST', `/api/tasks/${tH}/dependencies`, { target_task_id: tG, type: 'relates_to' }),
  ]);
  assert.deepEqual([rel1.status, rel2.status].sort((a, b) => a - b), [201, 409]);
});

// ── M-7: POST /api/tasks/:id/duplicate returns copied labels, emits task:created, catches ProjectDeletedError ──

test('M-7: task duplicate returns copied labels and emits task:created', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  const labelId = crypto.randomUUID();
  const taskId = crypto.randomUUID();

  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'M7 Dup', 'M7D', $3, 1)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'urgent-m7', '#ef4444')`,
      [labelId, ORG_ID],
    );
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by) VALUES ($1, $2, $3, 1, 'Original M7', 'todo', 'p1', $4)`,
      [taskId, ORG_ID, projectId, OWNER_ID],
    );
    await c.query(
      `INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`,
      [taskId, labelId],
    );
  });

  const server = createServer();
  const sockets = setupSocket(server);
  const emitted: Array<{ room: string; event: string; payload: any }> = [];
  const origTo = sockets.to.bind(sockets);
  (sockets as any).to = (room: string) => {
    const target = origTo(room);
    const origEmit = target.emit.bind(target);
    (target as any).emit = (event: string, payload: any) => {
      emitted.push({ room, event, payload });
      return origEmit(event, payload);
    };
    return target;
  };

  try {
    const ownerApp = makeApp(OWNER);
    const dupRes = await requestJson(ownerApp, 'POST', `/api/tasks/${taskId}/duplicate`);
    assert.equal(dupRes.status, 201);
    assert.deepEqual(dupRes.body.labels, [{ id: labelId, name: 'urgent-m7', color: '#ef4444' }]);
    assert.ok(
      emitted.some((e) => e.room === `org:${ORG_ID}` && e.event === 'task:created' && e.payload?.id === dupRes.body.id),
      'duplicate should emit task:created to org room',
    );
  } finally {
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

// ── M-10: Dashboard my_tasks includes co-assignees; dashboard/projects/calendar exclude is_template=true ──

test('M-10: dashboard my_tasks counts co-assignees and dashboard/projects/calendar exclude template tasks', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  const coAssignedTaskId = crypto.randomUUID();
  const templateTaskId = crypto.randomUUID();
  const todayStr = new Date().toISOString().slice(0, 10);

  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'M10 Co', 'M10', $3, 2)`,
      [projectId, ORG_ID, OWNER_ID],
    );
    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, due_date, is_template) VALUES
       ($1, $2, $3, 1, 'Co-assigned Real Task', 'todo', 'p2', $4, $4, $5::date, false),
       ($6, $2, $3, 2, 'Template Task', 'backlog', 'p2', $7, $4, $5::date, true)`,
      [coAssignedTaskId, ORG_ID, projectId, OWNER_ID, todayStr, templateTaskId, MEMBER_ID],
    );
    await c.query(
      `INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)`,
      [crypto.randomUUID(), coAssignedTaskId, MEMBER_ID],
    );
  });

  const memberApp = makeApp(MEMBER);

  const dash = await requestJson(memberApp, 'GET', `/api/dashboard?tz=UTC`);
  assert.equal(dash.status, 200);
  const dashProj = dash.body.projects.find((p: any) => p.id === projectId);
  assert.ok(dashProj);
  assert.equal(dashProj.total_tasks, 1, 'dashboard total_tasks must exclude template task');
  assert.equal(dashProj.my_tasks, 1, 'dashboard my_tasks must include co-assigned task and exclude template task');

  const projList = await requestJson(memberApp, 'GET', `/api/projects`);
  assert.equal(projList.status, 200);
  const listed = projList.body.find((p: any) => p.id === projectId);
  assert.equal(listed.total_tasks, 1, 'GET /api/projects total_tasks must exclude template task');

  const projDetail = await requestJson(memberApp, 'GET', `/api/projects/${projectId}`);
  assert.equal(projDetail.status, 200);
  assert.equal(projDetail.body.task_counts.backlog, 0, 'GET /api/projects/:id task_counts must exclude template task');
  assert.equal(projDetail.body.task_counts.todo, 1);

  const cal = await requestJson(memberApp, 'GET', `/api/calendar?from=${todayStr}&to=${todayStr}&tz=UTC`);
  assert.equal(cal.status, 200);
  assert.ok(cal.body.tasks.some((t: any) => t.id === coAssignedTaskId));
  assert.ok(!cal.body.tasks.some((t: any) => t.id === templateTaskId), 'GET /api/calendar must exclude template task');
});

// ── L-1.1: Invalid due_date rejected with 400 across all task creation/update routes ──

test('L-1.1: invalid or rolled-over due_date returns 400 VALIDATION_ERROR on all task create/update routes', { skip: skipDb }, async () => {
  const projectId = crypto.randomUUID();
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'L11 Dates', 'L11', $3, 0)`,
      [projectId, ORG_ID, OWNER_ID],
    );
  });

  const ownerApp = makeApp(OWNER);
  for (const badDate of ['not-a-date', '2026-02-30', 'hello 2026']) {
    const rRoot = await requestJson(ownerApp, 'POST', '/api/tasks', { project_id: projectId, title: 'Bad', due_date: badDate });
    assert.equal(rRoot.status, 400, `POST /api/tasks with ${badDate}`);
    assert.equal(rRoot.body.code, 'VALIDATION_ERROR');

    const rLegacy = await requestJson(ownerApp, 'POST', `/api/tasks/project/${projectId}`, { title: 'Bad', due_date: badDate });
    assert.equal(rLegacy.status, 400, `POST /api/tasks/project/:id with ${badDate}`);
    assert.equal(rLegacy.body.code, 'VALIDATION_ERROR');

    const rProj = await requestJson(ownerApp, 'POST', `/api/projects/${projectId}/tasks`, { title: 'Bad', due_date: badDate });
    assert.equal(rProj.status, 400, `POST /api/projects/:id/tasks with ${badDate}`);
    assert.equal(rProj.body.code, 'VALIDATION_ERROR');
  }

  // Valid due_date succeeds
  const ok = await requestJson(ownerApp, 'POST', '/api/tasks', { project_id: projectId, title: 'Good Date', due_date: '2026-12-31' });
  assert.equal(ok.status, 201);

  // PATCH rejects rolled-over date
  const badPatch = await requestJson(ownerApp, 'PATCH', `/api/tasks/${ok.body.id}`, { due_date: '2026-02-30' });
  assert.equal(badPatch.status, 400);
  assert.equal(badPatch.body.code, 'VALIDATION_ERROR');

  // Direct createNativeTask rejects invalid due_date
  await assert.rejects(
    db.transaction((tx) => createNativeTask(tx, {
      org_id: ORG_ID, project_id: projectId, user_id: OWNER_ID, title: 'Bad Native', due_date: 'not-a-date',
    })),
    /INVALID_TASK_DUE_DATE/,
  );
});

// ── L-2.2: queryCompactTasks rejects rolled-over and loose date strings ──

test('L-2.2: queryCompactTasks rejects rolled-over calendar dates and loose strings', { skip: skipDb }, async () => {
  const actor = { orgId: ORG_ID, userId: OWNER_ID };
  await assert.rejects(() => queryCompactTasks({ date_to: '2026-02-30' }, actor), /Invalid task date filter/);
  await assert.rejects(() => queryCompactTasks({ date_from: '2026-02-30' }, actor), /Invalid task date filter/);
  await assert.rejects(() => queryCompactTasks({ date_to: 'hello 2026' }, actor), /Invalid task date filter/);
  await assert.rejects(() => queryCompactTasks({ date_from: '0000-01-01' }, actor), /Invalid task date filter/);

  const valid = await queryCompactTasks({ date_from: '2026-12-01', date_to: '2026-12-31' }, actor);
  assert.ok(Array.isArray(valid));
});
