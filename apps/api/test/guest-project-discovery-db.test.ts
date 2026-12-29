// A guest sees a project (its name, prefix, description, counts) only when it
// is connected to something they can already see: a live task of it they may
// see, a room of theirs it is linked to, or they lead it
// (lib/project-visibility.ts). Every other project is unknown to them on
// every path that names, counts or resolves projects, and a read by id
// answers exactly like a missing project. A guest cannot create a project,
// nor a task in a project they cannot see or see only through a task. Owners, admins, members and
// agents are unchanged.
//
// The guest's session and MCP token both claim role 'member': only the
// org_members row makes them a guest.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { projects } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { visibleProjectSql, projectAliasColumns, projectHiddenFromGuestSql } from '../src/lib/project-visibility.js';
import { projectVisibleToAudienceSql, type DeftyAudience } from '../src/lib/defty-audience.js';
import { DATASETS } from '../src/lib/workspace-export/export.js';
import { resolveProjectTarget } from '../src/lib/resolve-project-target.js';
import { visibleAttentionCondition } from '../src/lib/attention.js';
import { createNotificationIfAllowed } from '../src/lib/notification-policy.js';
import { attentionItems } from '@deft/db/schema';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { searchRoutes } from '../src/routes/search.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { memberRoutes } from '../src/routes/members.js';
import { teamRoutes } from '../src/routes/teams.js';
import { clipRoutes } from '../src/routes/clips.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import {
  humanListMyTasks,
  humanPlatformContext,
  humanProjectArchive,
  humanProjectCreate,
  humanProjectGet,
  humanProjectList,
  humanProjectProgress,
  humanProjectUpdate,
  humanResolveProject,
  humanResolveTargets,
  humanSearch,
  humanTaskCreate,
  humanTaskGet,
  humanTeamGet,
  type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID(), member = randomUUID(), guest = randomUUID();
const looseAgent = randomUUID();
const people: Array<[string, string, string | null, 'human' | 'agent']> = [
  [owner, 'Olive Owner', 'owner', 'human'],
  [member, 'Mo Member', 'member', 'human'],
  [guest, 'Gus Guest', 'guest', 'human'],
  [looseAgent, 'Lou Agent', null, 'agent'],
];
const guestRoom = randomUUID(), memberRoom = randomUUID();

// The marker every unconnected project carries in its name and description:
// no guest response on any path may contain it.
const SECRET = `zqsecret${run}`;
const SEEN = `zqseen${run}`;
const letters = run.replace(/[^a-f]/g, '').toUpperCase().padEnd(3, 'Q').slice(0, 3);
type ProjectRow = { id: string; key: string; prefix: string; lead?: string; linkedTo?: string; archived?: boolean; deleted?: boolean };
const P = {
  linked: { id: randomUUID(), key: 'linked', prefix: `L${letters}`, linkedTo: guestRoom },
  tasked: { id: randomUUID(), key: 'tasked', prefix: `T${letters}` },
  led: { id: randomUUID(), key: 'led', prefix: `D${letters}`, lead: guest },
  secret: { id: randomUUID(), key: 'secret', prefix: `S${letters}`, linkedTo: memberRoom },
  secretEmpty: { id: randomUUID(), key: 'secretEmpty', prefix: `E${letters}` },
  secretArchived: { id: randomUUID(), key: 'secretArchived', prefix: `A${letters}`, archived: true },
  secretDeleted: { id: randomUUID(), key: 'secretDeleted', prefix: `X${letters}`, deleted: true },
} satisfies Record<string, ProjectRow>;
const CONNECTED = [P.linked, P.tasked, P.led];
const UNCONNECTED = [P.secret, P.secretEmpty, P.secretArchived, P.secretDeleted];
const nameOf = (p: ProjectRow) => `${CONNECTED.includes(p as never) ? SEEN : SECRET} ${p.key}`;
const guestTask = randomUUID(), hiddenTaskInTasked = randomUUID(), secretTask = randomUUID();
const templateId = randomUUID(), builtInTemplateId = randomUUID(), chatMessage = randomUUID();
// The guest's only tie to secretEmpty: an assigned task, since deleted.
const deletedGuestTask = randomUUID();
const teamId = randomUUID(), clipId = randomUUID(), staleNotice = randomUUID(), liveNotice = randomUUID();
const projectNotice = randomUUID(), memberProjectNotice = randomUUID();

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Guest Projects', $2)`, [org, `guest-projects-${run}`]);
  for (const [id, name, role, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [id, `gpd-${run}-${id}@test.local`, `${name} ${run}`, kind, kind === 'agent']);
    if (role) await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, id, role]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'gpd guest room', 'private', $4), ($2, $3, 'gpd member room', 'public', $4)`,
    [guestRoom, memberRoom, org, owner]);
  for (const [room, user] of [[guestRoom, guest], [guestRoom, member], [memberRoom, member], [memberRoom, owner]]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
  for (const p of Object.values(P) as ProjectRow[]) {
    await c.query(`INSERT INTO projects (id, org_id, name, description, prefix, lead_id, is_archived, is_deleted, deleted_at, task_counter)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 100)`,
    [p.id, org, nameOf(p), `${nameOf(p)} description`, p.prefix, p.lead ?? null, p.archived ?? false, p.deleted ?? false, p.deleted ? new Date() : null]);
    if (p.linkedTo) await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [p.id, p.linkedTo]);
  }
  const insertTask = (id: string, project: string, number: number, title: string, assignee: string | null) => c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'todo')`,
    [id, org, project, number, title, member, assignee]);
  await insertTask(guestTask, P.tasked.id, 1, `gpd-${run} guest task`, guest);
  await insertTask(hiddenTaskInTasked, P.tasked.id, 2, `gpd-${run} hidden task`, member);
  await insertTask(secretTask, P.secret.id, 1, `gpd-${run} ${SECRET} task`, member);
  await insertTask(deletedGuestTask, P.secretEmpty.id, 5, `gpd-${run} deleted guest task`, guest);
  await c.query(`UPDATE tasks SET is_deleted = true, status = 'done' WHERE id = $1`, [deletedGuestTask]);
  await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value)
    VALUES (gen_random_uuid()::text, $1, $2, $3, 'status_changed', 'status', 'todo', 'done')`, [org, deletedGuestTask, member]);
  // Notices to the guest: one about the deleted task (its project is no
  // longer connected), one about their live task.
  for (const [id, taskId, key] of [[staleNotice, deletedGuestTask, `${P.secretEmpty.prefix}-5`], [liveNotice, guestTask, `${P.tasked.prefix}-1`]]) {
    await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, link, metadata)
      VALUES ($1, $2, $3, 'task_assigned', $4, $5, $6)`, [id, org, guest, `Mo assigned you ${key}`, `/tasks?task=${key}`, JSON.stringify({ task_id: taskId })]);
  }
  // Notices naming a project directly (metadata project_id and a project link).
  for (const [id, user] of [[projectNotice, guest], [memberProjectNotice, member]]) {
    await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, link, metadata)
      VALUES ($1, $2, $3, 'system', 'A project changed', $4, $5)`, [id, org, user, `/tasks?project=${P.secret.id}`, JSON.stringify({ project_id: P.secret.id })]);
  }
  // The team of the guest's room, linking a connected and an unconnected project.
  await c.query(`INSERT INTO teams (id, org_id, name, handle, visibility, created_by, default_space_id) VALUES ($1, $2, 'gpd team', $3, 'org', $4, $5)`, [teamId, org, `gpd-${run}`, owner, guestRoom]);
  for (const [p, label] of [[P.linked, nameOf(P.linked)], [P.secret, nameOf(P.secret)]] as const) {
    await c.query(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label) VALUES (gen_random_uuid()::text, $1, $2, 'project', $3, $4)`,
      [org, teamId, p.id, label]);
  }
  // A stored team snapshot naming project keys.
  await c.query(`INSERT INTO team_dashboard_snapshots (id, org_id, team_id, snapshot_type, payload_json) VALUES (gen_random_uuid()::text, $1, $2, 'weekly', $3)`,
    [org, teamId, JSON.stringify({ activeProjects: [P.secret.prefix, P.linked.prefix] })]);
  // A clip recorded with an unconnected project as its context, into the guest's room.
  await c.query(`INSERT INTO clips (id, org_id, space_id, context_type, context_id, created_by, file_key, status)
    VALUES ($1, $2, $3, 'project', $4, $5, $6, 'ready')`, [clipId, org, guestRoom, P.secret.id, member, `gpd/${clipId}.webm`]);
  await c.query(`INSERT INTO task_templates (id, org_id, name, slug, source, tasks, created_by)
    VALUES ($1, $2, 'gpd template', $3, 'org', $4, $5)`, [templateId, org, `gpd-${run}`, JSON.stringify([{ title: `gpd-${run} templated` }]), owner]);
  await c.query(`INSERT INTO task_templates (id, org_id, name, slug, source, tasks)
    VALUES ($1, NULL, 'gpd built-in', $2, 'bundled', $3)`, [builtInTemplateId, `gpd-${run}`, JSON.stringify([{ title: `gpd-${run} templated` }])]);
});

after(async () => {
  await c.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::text[])`, [people.map(([id]) => id)]).catch(() => {});
  await c.query(`DELETE FROM job_queue WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM notifications WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM task_activity WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM task_templates WHERE org_id = $1 OR id = $2`, [org, builtInTemplateId]).catch(() => {});
  await c.query(`DELETE FROM clips WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM team_dashboard_snapshots WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM team_resources WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM team_members WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM teams WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM attention_items WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]).catch(() => {});
  await c.query(`DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]).catch(() => {});
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [people.map(([id]) => id)]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

// Every response a guest receives is kept here for the final sweep.
const guestResponses: Array<[string, string]> = [];
// A response may echo the guest's own query back (a resolver's `query`, a
// "not found" naming what was asked): that text is the guest's, not the
// project's, so it is removed before the sweep looks for the marker.
const keep = (label: string, text: string, ...echoes: string[]) => {
  const longestFirst = [...echoes].sort((a, b) => b.length - a.length);
  guestResponses.push([label, longestFirst.reduce((body, echo) => body.split(echo).join('<echo>'), text)]);
  return text;
};
const hasSecret = (text: string) => text.includes(SECRET) || UNCONNECTED.some((p) => text.includes(p.id));

// ── The helper ────────────────────────────────────────────────────────────

async function visibleIds(userId: string): Promise<string[]> {
  const rows = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.org_id, org), visibleProjectSql(userId)));
  return rows.map((row) => row.id).sort();
}

test('helper: a guest sees exactly the connected projects; everyone else sees every project', async () => {
  assert.deepEqual(await visibleIds(guest), CONNECTED.map((p) => p.id).sort());
  const all = (Object.values(P) as ProjectRow[]).map((p) => p.id).sort();
  for (const viewer of [owner, member, looseAgent]) assert.deepEqual(await visibleIds(viewer), all, viewer);
  const aliased = await db.execute(sql`SELECT p.id FROM projects p WHERE p.org_id = ${org} AND ${visibleProjectSql(guest, projectAliasColumns('p'))}`);
  assert.deepEqual(((aliased as any).rows as Array<{ id: string }>).map((row) => row.id).sort(), CONNECTED.map((p) => p.id).sort());
  const hidden = await db.execute(sql`SELECT ${projectHiddenFromGuestSql(guest, sql`${P.secret.id}`, sql`${org}`)} AS secret,
    ${projectHiddenFromGuestSql(guest, sql`${P.tasked.id}`, sql`${org}`)} AS tasked,
    ${projectHiddenFromGuestSql(member, sql`${P.secret.id}`, sql`${org}`)} AS member_secret`);
  assert.deepEqual((hidden as any).rows[0], { secret: true, tasked: false, member_secret: false });
});

test('helper: a shared Defty conversation with a guest reader holds projects to the guest', async () => {
  const audience: DeftyAudience = {
    orgId: org, conversationId: guestRoom, askerId: member, shared: true,
    readerIds: [member, guest], narrowReaderIds: [guest], agentProjectScopes: [],
  } as DeftyAudience;
  const rows = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.org_id, org), projectVisibleToAudienceSql(audience)));
  assert.deepEqual(rows.map((row) => row.id).sort(), CONNECTED.map((p) => p.id).sort());
});

// ── REST ──────────────────────────────────────────────────────────────────

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    const role = viewer === guest ? 'member' : people.find(([id]) => id === viewer)![2] ?? 'member';
    ctx.set('user', { id: viewer, org_id: org, email: `gpd-${run}-${viewer}@test.local`, sid: 's', role } as never);
    await next();
  });
  hono.route('/api/projects', projectRoutes);
  hono.route('/api/projects', taskTemplateRoutes);
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/search', searchRoutes);
  hono.route('/api/dashboard', dashboardRoutes);
  hono.route('/api/members', memberRoutes);
  hono.route('/api/teams', teamRoutes);
  hono.route('/api/clips', clipRoutes);
  hono.route('/api/notifications', notificationRoutes);
  hono.route('/api/inbox', inboxRoutes);
  return hono;
}

async function call(viewer: string, path: string, init?: { method: string; body?: unknown }) {
  const res = await app(viewer).request(path, init ? {
    method: init.method,
    headers: { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  } : undefined);
  const text = await res.text();
  if (viewer === guest) keep(`${init?.method ?? 'GET'} ${path}`, text);
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, text, body };
}

test('REST GET /api/projects?space_id: says which projects the room is linked to, only to its members', async () => {
  const linkedIn = async (viewer: string, room: string) => {
    const { status, body } = await call(viewer, `/api/projects?space_id=${room}`);
    assert.equal(status, 200);
    return (body as Array<{ id: string; linked_to_space: boolean }>).filter((row) => row.linked_to_space).map((row) => row.id);
  };
  assert.deepEqual(await linkedIn(member, guestRoom), [P.linked.id]);
  assert.deepEqual(await linkedIn(member, memberRoom), [P.secret.id]);
  assert.deepEqual(await linkedIn(guest, guestRoom), [P.linked.id]);
  assert.deepEqual(await linkedIn(owner, guestRoom), [], 'the owner is not in that room');
  assert.equal('linked_to_space' in (await call(member, '/api/projects')).body[0], false);
});

test('REST GET /api/projects: a guest lists only connected projects; members list every project as before', async () => {
  for (const query of ['', '?include_archived=true']) {
    const forGuest = await call(guest, `/api/projects${query}`);
    assert.equal(forGuest.status, 200);
    const ids = (forGuest.body as Array<{ id: string }>).map((row) => row.id).sort();
    assert.deepEqual(ids, CONNECTED.map((p) => p.id).sort(), query);
    const tasked = (forGuest.body as Array<any>).find((row) => row.id === P.tasked.id);
    assert.equal(tasked.total_tasks, 1, 'counts only the tasks the guest may see');
    const forMember = await call(member, `/api/projects${query}`);
    const memberIds = new Set((forMember.body as Array<{ id: string }>).map((row) => row.id));
    for (const p of [P.secret, P.secretEmpty, ...(query ? [P.secretArchived] : [])]) assert.ok(memberIds.has(p.id), `member sees ${p.key}`);
  }
  const deleted = await call(guest, '/api/projects/recently-deleted');
  assert.equal(deleted.status, 200);
  assert.equal(hasSecret(deleted.text), false);
  const memberDeleted = await call(member, '/api/projects/recently-deleted');
  assert.ok(memberDeleted.text.includes(P.secretDeleted.id), 'a member still sees the recovery list');
});

test('REST project by id: an unconnected project answers like a missing one; a connected one reads', async () => {
  const subpaths = ['', '/tasks', '/resolved-config'];
  for (const sub of subpaths) {
    const unknown = await call(guest, `/api/projects/${randomUUID()}${sub}`);
    for (const p of UNCONNECTED) {
      const res = await call(guest, `/api/projects/${p.id}${sub}`);
      assert.equal(res.status, unknown.status, `${p.key}${sub}`);
      assert.equal(res.body?.code, unknown.body?.code, `${p.key}${sub}`);
    }
    for (const p of CONNECTED) assert.equal((await call(guest, `/api/projects/${p.id}${sub}`)).status, 200, `${p.key}${sub}`);
    assert.equal((await call(member, `/api/projects/${P.secret.id}${sub}`)).status, 200, `member ${sub}`);
  }
  const table = await call(guest, `/api/tasks/table?project_id=${P.secret.id}`);
  assert.equal(table.status, 404);
  assert.equal((await call(guest, `/api/tasks/project/${P.secret.id}`)).status, 404);
});

test('REST project writes: a guest cannot change, delete, restore or add to an unconnected project', async () => {
  const patch = await call(guest, `/api/projects/${P.secret.id}`, { method: 'PATCH', body: { name: 'guest renamed' } });
  assert.equal(patch.status, 404);
  assert.equal((await call(guest, `/api/projects/${P.secretEmpty.id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await call(guest, `/api/projects/${P.secretDeleted.id}/restore`, { method: 'POST' })).status, 404);
  const { rows } = await c.query(`SELECT id, name, is_deleted FROM projects WHERE id = ANY($1::text[])`, [[P.secret.id, P.secretEmpty.id, P.secretDeleted.id]]);
  for (const row of rows) {
    assert.ok(String(row.name).includes(SECRET), 'name unchanged');
    assert.equal(row.is_deleted, row.id === P.secretDeleted.id, 'deletion state unchanged');
  }
  const before = (await c.query(`SELECT count(*)::int AS n FROM tasks WHERE org_id = $1`, [org])).rows[0].n;
  const inProject = await call(guest, `/api/projects/${P.secret.id}/tasks`, { method: 'POST', body: { title: 'guest task in secret' } });
  assert.equal(inProject.status, 404);
  const root = await call(guest, '/api/tasks', { method: 'POST', body: { project_id: P.secret.id, title: 'guest task in secret' } });
  assert.equal(root.status, 404);
  const template = await call(guest, `/api/projects/${P.secret.id}/apply-template`, { method: 'POST', body: { template_id: templateId } });
  assert.equal(template.status, 404);
  const after = (await c.query(`SELECT count(*)::int AS n FROM tasks WHERE org_id = $1`, [org])).rows[0].n;
  assert.equal(after, before, 'no task was created');
  // A connected project still takes the guest's task.
  const ok = await call(guest, `/api/projects/${P.linked.id}/tasks`, { method: 'POST', body: { title: `gpd-${run} guest made` } });
  assert.equal(ok.status, 201, ok.text);
});

test('REST project creation: a guest gets a clear 403 and nothing is created; a member still creates', async () => {
  const prefix = `G${letters}`;
  const res = await call(guest, '/api/projects', { method: 'POST', body: { name: 'guest project', prefix } });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'FORBIDDEN');
  assert.match(res.body.error, /Guests can't create projects; ask a member/);
  // The prefix of a hidden project is not revealed by a conflict.
  const clash = await call(guest, '/api/projects', { method: 'POST', body: { name: 'guest project', prefix: P.secret.prefix } });
  assert.equal(clash.status, 403);
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM projects WHERE org_id = $1 AND prefix = $2`, [org, prefix])).rows[0].n, 0);
  const memberCreate = await call(member, '/api/projects', { method: 'POST', body: { name: `gpd member ${run}`, prefix: `M${letters}` } });
  assert.equal(memberCreate.status, 201);
});

test('REST dashboard, search and member profile: no unconnected project for a guest', async () => {
  const dashboard = await call(guest, '/api/dashboard');
  assert.equal(dashboard.status, 200, dashboard.text);
  const dashboardIds = (dashboard.body.projects as Array<{ id: string }>).map((row) => row.id).sort();
  assert.deepEqual(dashboardIds, CONNECTED.map((p) => p.id).sort());
  const memberDashboard = await call(member, '/api/dashboard');
  assert.ok((memberDashboard.body.projects as Array<{ id: string }>).some((row) => row.id === P.secret.id));
  await call(guest, `/api/search?q=${encodeURIComponent(SECRET)}`);
  await call(guest, `/api/search?q=${P.secret.prefix}`);
  await call(guest, `/api/members/${owner}`);
  await call(guest, `/api/members/${member}`);
});

test('REST velocity: an unconnected project counts nothing, like a missing one, even through a deleted task', async () => {
  const unknown = await call(guest, `/api/projects/${randomUUID()}/velocity`);
  const hidden = await call(guest, `/api/projects/${P.secretEmpty.id}/velocity`);
  assert.equal(hidden.status, unknown.status);
  assert.deepEqual(hidden.body, unknown.body);
});

test('REST teams: a linked project a guest may not see is neither listed nor counted; members unchanged', async () => {
  const detail = await call(guest, `/api/teams/${teamId}`);
  assert.equal(detail.status, 200, detail.text);
  assert.ok(detail.text.includes(P.linked.id), 'the connected project is listed');
  const projectCount = (summary: any) => summary?.resources_by_type?.project;
  assert.equal(projectCount(detail.body.summary), 1);
  const summary = await call(guest, `/api/teams/${teamId}/summary`);
  assert.equal(projectCount(summary.body), 1);
  await call(guest, `/api/teams/${teamId}/dashboard`);
  const list = await call(guest, '/api/teams');
  const row = (list.body?.teams ?? list.body ?? []).find?.((team: any) => team.id === teamId);
  if (row) assert.equal(row.resource_count, 1);
  assert.equal(detail.body.summary.latest_snapshot, null, 'a stored snapshot is not shown to a guest');
  assert.equal(summary.body.latest_snapshot, null);
  const forMember = await call(member, `/api/teams/${teamId}`);
  assert.ok(forMember.text.includes(P.secret.id), 'a member still sees both');
  assert.ok(forMember.body.summary.latest_snapshot, 'a member still sees the snapshot');
  assert.equal(projectCount(forMember.body.summary), 2);
});

test('notices: a guest no longer sees a notice naming a task of a project that is no longer connected', async () => {
  const listed = await call(guest, '/api/notifications');
  assert.equal(listed.status, 200, listed.text);
  assert.ok(!listed.text.includes(staleNotice), 'the stale notice is hidden');
  assert.ok(listed.text.includes(liveNotice), 'the live notice still shows');
  assert.ok(!listed.text.includes(projectNotice), 'a notice naming an unconnected project is hidden');
  const forMember = await call(member, '/api/notifications');
  assert.ok(forMember.text.includes(memberProjectNotice), 'a member still sees a notice naming the project');
  const inbox = await call(guest, '/api/inbox');
  assert.ok(!inbox.text.includes(P.secretEmpty.prefix), 'the inbox does not name the hidden prefix');
});

test('attention and new notices: nothing about a task of a no-longer-connected project reaches a guest', async () => {
  const item = async (userId: string, sourceType: 'task' | 'agent_channel_event', sourceId: string, metadata: unknown = null) => {
    const id = randomUUID();
    await c.query(`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title, metadata)
      VALUES ($1, $2, $3, 'task_update', 'needs_you', $1, $4, $5, $6, $7)`,
    [id, org, userId, sourceType, sourceId, `about ${P.secretEmpty.prefix}-5`, JSON.stringify(metadata ?? {})]);
    return id;
  };
  const stale = await item(guest, 'task', deletedGuestTask);
  const help = await item(guest, 'agent_channel_event', randomUUID(), { task_id: deletedGuestTask });
  const live = await item(guest, 'task', guestTask);
  const memberItem = await item(member, 'task', deletedGuestTask);
  const visible = async (userId: string) => (await db.select({ id: attentionItems.id }).from(attentionItems)
    .where(and(eq(attentionItems.org_id, org), eq(attentionItems.user_id, userId), visibleAttentionCondition(userId, 'all'))))
    .map((row) => row.id);
  const forGuest = await visible(guest);
  assert.equal(forGuest.includes(stale), false, 'a task item');
  assert.equal(forGuest.includes(help), false, 'an agent help request');
  assert.equal(forGuest.includes(live), true, 'the live task item still shows');
  assert.equal((await visible(member)).includes(memberItem), true, 'members unchanged');
  // A new notice naming an unconnected project only in metadata is not created for a guest.
  const notice = (userId: string) => ({ org_id: org, user_id: userId, type: 'system' as const, title: 'A project changed', link: null, metadata: { project_id: P.secret.id } });
  assert.equal(await createNotificationIfAllowed(notice(guest), { bypassUserPreferences: true }), null);
  assert.ok(await createNotificationIfAllowed(notice(member), { bypassUserPreferences: true }), 'a member still gets it');
});

test('clips: a clip in a room of the guest keeps playing but does not name an unconnected project', async () => {
  const res = await call(guest, `/api/clips/${clipId}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.context_id ?? null, null);
  const forMember = await call(member, `/api/clips/${clipId}`);
  assert.equal(forMember.body.context_id, P.secret.id);
});

// ── MCP ───────────────────────────────────────────────────────────────────

const mcp = (viewer: string, write = false): HumanToolContext => ({
  org_id: org,
  user_id: viewer,
  role: (viewer === guest ? 'member' : people.find(([id]) => id === viewer)![2] ?? 'member') as HumanToolContext['role'],
  scopes: ['read:workspace', 'read:tasks', 'read:messages', ...(write ? ['write:tasks', 'write:workspace'] : [])],
});
const text = (result: { content: Array<{ text: string }> }) => result.content.map((part) => part.text).join('\n');

test('MCP project_list / resolve_project / resolve_targets / platform_context: only connected projects for a guest', async () => {
  const list = keep('project_list', text(await humanProjectList({ include_archived: true, limit: 100 }, mcp(guest))));
  for (const p of CONNECTED) assert.ok(list.includes(p.id), `project_list shows ${p.key}`);
  assert.ok(text(await humanProjectList({ include_archived: true, limit: 100 }, mcp(member))).includes(P.secret.id), 'member list unchanged');
  for (const query of [SECRET, P.secret.prefix, `${P.secret.prefix}-1`, `${SECRET} secret`]) {
    keep(`resolve_project ${query}`, text(await humanResolveProject({ query }, mcp(guest))), query);
    keep(`resolve_targets ${query}`, text(await humanResolveTargets({ projects: [query] }, mcp(guest))), query);
  }
  const memberResolve = JSON.parse(text(await humanResolveProject({ query: `${SECRET} secret` }, mcp(member))));
  assert.equal(memberResolve.selected?.id, P.secret.id, 'member resolves it as before');
  keep('platform_context', text(await humanPlatformContext({} as never, mcp(guest))));
  keep('search', text(await humanSearch({ query: SECRET, limit: 50 }, mcp(guest))));
  keep('list_my_tasks', text(await humanListMyTasks({ include_completed: true, limit: 100 }, mcp(guest))));
});

test('MCP project_list / project_get / resolve_project / resolve_targets: a guest is given the name of a lead only of their own rooms', async () => {
  // `tasked`: the guest is named on one task. `linked`: the project of their own room.
  const lead = (id: string | null) => c.query('UPDATE projects SET lead_id = $1 WHERE id = ANY($2::text[])', [id, [P.tasked.id, P.linked.id]]);
  const told = async (viewer: string, p: ProjectRow) => {
    const names = (rows: Array<{ id?: string; lead_name?: string | null }>) => rows.filter((row) => row.id === p.id).map((row) => row.lead_name);
    const resolved = JSON.parse(text(await humanResolveProject({ query: nameOf(p) }, mcp(viewer))));
    const targets = text(await humanResolveTargets({ projects: [nameOf(p)] }, mcp(viewer)));
    return {
      project_list: names(JSON.parse(text(await humanProjectList({ limit: 100 }, mcp(viewer))))),
      project_get: names([JSON.parse(text(await humanProjectGet({ project_id: p.id }, mcp(viewer)))).project]),
      resolve_project: names([resolved.selected, resolved.candidates[0]]),
      resolve_targets: people.map(([, name]) => `${name} ${run}`).filter((name) => targets.includes(name)),
    };
  };
  const all = (name: string | null) => ({ project_list: [name], project_get: [name], resolve_project: [name, name], resolve_targets: name ? [name] : [] });
  const olive = `Olive Owner ${run}`, mo = `Mo Member ${run}`;
  try {
    await lead(owner);
    for (const p of [P.tasked, P.linked]) {
      assert.deepEqual(await told(guest, p), all(null), `${p.key}: a lead of none of the guest's rooms`);
      for (const viewer of [member, owner]) assert.deepEqual(await told(viewer, p), all(olive), p.key);
    }
    await lead(member);
    for (const p of [P.tasked, P.linked]) assert.deepEqual(await told(guest, p), all(mo), `${p.key}: a lead of the guest's room`);
    assert.deepEqual(await told(guest, P.led), all(`Gus Guest ${run}`), 'the guest leads it');
  } finally { await lead(null); }
});

test('a project says who leads it only to those who may know them, and never a hidden id', async () => {
  const answers = async (viewer: string, p: ProjectRow) => {
    const listed = (await call(viewer, '/api/projects')).body as Array<{ id: string; lead_id: string | null }>;
    const rows = [listed.find((row) => row.id === p.id), (await call(viewer, `/api/projects/${p.id}`)).body, (await call(viewer, `/api/projects/${p.id}`, { method: 'PATCH', body: {} })).body];
    const tools = [await humanProjectList({ limit: 100 }, mcp(viewer)), await humanProjectGet({ project_id: p.id }, mcp(viewer)),
      await humanResolveProject({ query: nameOf(p) }, mcp(viewer)), await humanResolveTargets({ projects: [nameOf(p)] }, mcp(viewer))].map(text);
    return { web: rows.map((row) => row!.lead_id), counters: rows.map((row) => row!.task_counter === null), tools };
  };
  try {
    for (const [lead, guestKnows] of [[owner, false], [member, true]] as const) {
      await c.query('UPDATE projects SET lead_id = $1 WHERE id = $2', [lead, P.linked.id]);
      const [guests, members] = [await answers(guest, P.linked), await answers(member, P.linked)];
      assert.deepEqual(guests.web, Array(3).fill(guestKnows ? lead : null));
      assert.deepEqual([guests.counters, members.counters], [[true, true, true], [false, false, false]]);
      assert.deepEqual(members.web, [lead, lead, lead]);
      assert.deepEqual([guests.tools.map((answer) => answer.includes(lead)), members.tools.map((answer) => answer.includes(lead))], [Array(4).fill(guestKnows), Array(4).fill(true)]);
    }
  } finally { await c.query('UPDATE projects SET lead_id = NULL WHERE id = $1', [P.linked.id]); }
});

test('MCP project_get / project_progress: unconnected is "not found" like a missing id; connected reads', async () => {
  const missingGet = await humanProjectGet({ project_id: randomUUID() }, mcp(guest));
  for (const p of UNCONNECTED) {
    const got = await humanProjectGet({ project_id: p.id }, mcp(guest));
    keep(`project_get ${p.key}`, text(got));
    assert.equal(got.isError, missingGet.isError, p.key);
    const progress = await humanProjectProgress({ project_id: p.id }, mcp(guest));
    keep(`project_progress ${p.key}`, text(progress));
    assert.equal(progress.isError, true, p.key);
  }
  for (const args of [{ project_identifier: P.secret.prefix }, { project_name: `${SECRET} secret` }, {}]) {
    keep(`project_progress ${JSON.stringify(args)}`, text(await humanProjectProgress(args as never, mcp(guest))));
  }
  for (const p of CONNECTED) {
    assert.notEqual((await humanProjectGet({ project_id: p.id }, mcp(guest))).isError, true, p.key);
    assert.notEqual((await humanProjectProgress({ project_id: p.id }, mcp(guest))).isError, true, p.key);
  }
  assert.notEqual((await humanProjectGet({ project_id: P.secret.id }, mcp(member))).isError, true, 'member get unchanged');
  const memberAll = text(await humanProjectProgress({} as never, mcp(member)));
  assert.ok(memberAll.includes(P.secret.id), 'member progress unchanged');
});

test('MCP writes: a guest cannot create a project, update or archive an unconnected one, or create a task in it', async () => {
  const create = await humanProjectCreate({ name: 'guest mcp project', prefix: P.secret.prefix }, mcp(guest, true));
  keep('project_create', text(create));
  assert.equal(create.isError, true);
  assert.match(text(create), /Guests can't create projects; ask a member/);
  const update = await humanProjectUpdate({ project_id: P.secret.id, name: 'guest renamed' }, mcp(guest, true));
  keep('project_update', text(update));
  assert.equal(update.isError, true);
  const archive = await humanProjectArchive({ project_id: P.secret.id, archived: true }, mcp(guest, true));
  keep('project_archive', text(archive));
  assert.equal(archive.isError, true);
  const { rows } = await c.query(`SELECT name, is_archived FROM projects WHERE id = $1`, [P.secret.id]);
  assert.ok(String(rows[0].name).includes(SECRET));
  assert.equal(rows[0].is_archived, false);
  for (const args of [{ project_id: P.secret.id }, { project_name: `${SECRET} secret` }, { project_identifier: P.secret.prefix }]) {
    const created = await humanTaskCreate({ title: `gpd-${run} mcp guest task`, ...args } as never, mcp(guest, true));
    keep(`task_create ${JSON.stringify(args)}`, text(created));
    assert.equal(created.isError, true, JSON.stringify(args));
  }
  const count = (await c.query(`SELECT count(*)::int AS n FROM tasks WHERE org_id = $1 AND title = $2`, [org, `gpd-${run} mcp guest task`])).rows[0].n;
  assert.equal(count, 0);
});

// ── Defty ─────────────────────────────────────────────────────────────────

test('Defty project tools: a guest asker sees only connected projects; a member is unchanged', async () => {
  const list = JSON.stringify((await executeToolCall('list_projects', { include_archived: true }, org, guest)).result);
  keep('defty list_projects', list);
  for (const p of CONNECTED) assert.ok(list.includes(p.id), p.key);
  assert.ok(JSON.stringify((await executeToolCall('list_projects', { include_archived: true }, org, member)).result).includes(P.secret.id));
  for (const args of [{ project_id: P.secret.id }, { project_identifier: P.secret.prefix }, { project_name: SECRET }]) {
    keep(`defty get_project_progress ${JSON.stringify(args)}`, JSON.stringify((await executeToolCall('get_project_progress', args, org, guest)).result),
      ...Object.values(args).map((value) => `\\"${value}\\"`));
  }
  keep('defty search_tasks', JSON.stringify((await executeToolCall('search_tasks', { project_name: SECRET }, org, guest)).result));
  const resolution = await resolveProjectTarget(org, { projectName: `${SECRET} secret`, requesterId: guest });
  keep('resolveProjectTarget', JSON.stringify(resolution));
  assert.notEqual(resolution.status, 'resolved');
  assert.equal((await resolveProjectTarget(org, { projectName: `${SECRET} secret`, requesterId: member })).status, 'resolved');
});

// ── Adding tasks ──────────────────────────────────────────────────────────

test('a guest adds tasks only in a project shared with one of their rooms or one they lead, never through a task alone', async () => {
  const title = `gpd-${run} added`;
  const added = async () => (await c.query(`SELECT project_id, count(*)::int AS n FROM tasks WHERE org_id = $1 AND (title LIKE $2 OR title LIKE $3 OR title LIKE $4)
    GROUP BY project_id`, [org, `${title}%`, `gpd-${run} templated%`, `gpd-${run} guest task (copy)%`])).rows as Array<{ project_id: string; n: number }>;
  const counter = async () => (await c.query(`SELECT task_counter FROM projects WHERE id = $1`, [P.tasked.id])).rows[0].task_counter as number;
  await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'please do this')`, [chatMessage, org, guestRoom, member]);
  const post = (path: string, body: object, user = guest) => call(user, path, { method: 'POST', body });
  const ways = (project: string): Array<[string, () => Promise<{ status: number; text: string }>]> => [
    ['a task', () => post(`/api/projects/${project}/tasks`, { title })],
    ['a task by the other route', () => post('/api/tasks', { project_id: project, title })],
    ['the older route', () => post(`/api/tasks/project/${project}`, { title })],
    ['a task from a message', () => post('/api/tasks', { project_id: project, title, source_message_id: chatMessage })],
    ['a template', () => post(`/api/projects/${project}/apply-template`, { template_id: builtInTemplateId })],
  ];
  try {
    const before = await counter();
    const closed = [...ways(P.tasked.id),
      ['a subtask', () => post(`/api/projects/${P.tasked.id}/tasks`, { title, parent_task_id: guestTask })],
      ['a copy', () => post(`/api/tasks/${guestTask}/duplicate`, {})]] as ReturnType<typeof ways>;
    for (const [way, run] of closed) {
      const refused = await run();
      assert.equal(refused.status, 403, `${way}: ${refused.text}`);
      assert.match(JSON.parse(refused.text).error, /^Guests can add tasks only in a project shared with one of their rooms\./, way);
    }
    const viaMcp = await humanTaskCreate({ title, project_id: P.tasked.id } as never, mcp(guest, true));
    assert.equal(viaMcp.isError, true);
    assert.match(text(viaMcp), /Guests can add tasks only in a project shared with one of their rooms/);
    const viaDefty = await executeActionDirect('create_task', { title, resolved_project_id: P.tasked.id }, org, guest, null, 'full');
    assert.equal(viaDefty.success, false);
    assert.match(String(viaDefty.error), /Guests can add tasks only/);
    assert.notEqual((await resolveProjectTarget(org, { projectName: nameOf(P.tasked), requesterId: guest })).status, 'resolved', 'Defty does not offer it');
    // A project no task could go to answers like one that is not there.
    for (const [way, run] of ways(P.secret.id)) assert.equal((await run()).status, 404, way);
    assert.deepEqual(await added(), []);
    assert.equal(await counter(), before, 'no task number was taken');

    // Naming no project lists those they may add to, never the one they only see.
    const asked = await humanTaskCreate({ title } as never, mcp(guest, true));
    assert.equal(asked.isError, true, text(asked));
    for (const project of [P.linked, P.led]) assert.ok(text(asked).includes(project.id), text(asked));
    assert.ok(!text(asked).includes(P.tasked.id) && !text(asked).includes(P.secret.id), text(asked));
    assert.deepEqual(await added(), []);
    for (const project of [P.linked.id, P.led.id]) {
      for (const [way, run] of ways(project)) assert.equal((await run()).status, 201, `${way} where the guest may`);
      assert.notEqual((await humanTaskCreate({ title, project_id: project } as never, mcp(guest, true))).isError, true);
      assert.equal((await executeActionDirect('create_task', { title, resolved_project_id: project }, org, guest, null, 'full')).success, true);
    }
    // A workspace's own template is unknown to a guest, also where they may add tasks.
    const workspaceTemplate = await post(`/api/projects/${P.linked.id}/apply-template`, { template_id: templateId });
    assert.equal(workspaceTemplate.status, 404);
    assert.equal(JSON.parse(workspaceTemplate.text).error, 'Template not found');
    // Members are unchanged.
    assert.equal((await post(`/api/projects/${P.linked.id}/apply-template`, { template_id: templateId }, member)).status, 201);
    assert.equal((await post(`/api/projects/${P.tasked.id}/tasks`, { title }, member)).status, 201);
    assert.equal((await call(member, `/api/tasks/${guestTask}/duplicate`, { method: 'POST', body: {} })).status, 201);

    // The app hides its add buttons by this.
    const listed = async (user: string) => new Map((JSON.parse((await call(user, '/api/projects')).text) as Array<{ id: string; can_add_tasks: boolean }>)
      .map((row) => [row.id, row.can_add_tasks]));
    const forGuest = await listed(guest), forMember = await listed(member);
    assert.deepEqual([P.linked, P.led, P.tasked].map((p) => forGuest.get(p.id)), [true, true, false]);
    assert.ok([...forMember.values()].every((value) => value === true));
  } finally {
    await c.query(`DELETE FROM task_activity WHERE org_id = $1 AND task_id IN (SELECT id FROM tasks WHERE org_id = $1 AND (title LIKE $2 OR title LIKE $3 OR title LIKE $4))`,
      [org, `${title}%`, `gpd-${run} templated%`, `gpd-${run} guest task (copy)%`]);
    await c.query(`DELETE FROM tasks WHERE org_id = $1 AND (title LIKE $2 OR title LIKE $3 OR title LIKE $4)`, [org, `${title}%`, `gpd-${run} templated%`, `gpd-${run} guest task (copy)%`]);
    await c.query(`DELETE FROM action_receipts WHERE org_id = $1`, [org]);
    await c.query(`DELETE FROM agent_actions WHERE org_id = $1`, [org]);
    await c.query(`DELETE FROM messages WHERE id = $1`, [chatMessage]);
  }
});

// ── Export ────────────────────────────────────────────────────────────────

test('member-scope export: a guest exports only connected projects; a member exports every live project', async () => {
  const dataset = DATASETS.find((entry) => entry.path === 'data/projects.jsonl')!;
  const exportRows = async (userId: string, role: 'member' | 'guest') => {
    const result = await db.execute(dataset.query({ orgId: org, scope: { kind: 'member', user_id: userId, role } }));
    return (result as any).rows as Array<{ id: string; name: string }>;
  };
  const forGuest = await exportRows(guest, 'guest');
  keep('export projects', JSON.stringify(forGuest));
  assert.deepEqual(forGuest.map((row) => row.id).sort(), CONNECTED.map((p) => p.id).sort());
  const forMember = (await exportRows(member, 'member')).map((row) => row.id);
  for (const p of [P.secret, P.secretEmpty, P.secretArchived]) assert.ok(forMember.includes(p.id), p.key);
});

/** The description each of these places gives a person of a project, `undefined` where the project is not there. */
async function descriptions(person: string, role: 'member' | 'guest', p: ProjectRow) {
  const list = (await call(person, '/api/projects')).body as Array<{ id: string; description: string | null }>;
  const exported = await db.execute(DATASETS.find((entry) => entry.path === 'data/projects.jsonl')!
    .query({ orgId: org, scope: { kind: 'member', user_id: person, role } }));
  return {
    list: list.find((row) => row.id === p.id)?.description,
    one: (await call(person, `/api/projects/${p.id}`)).body.description,
    'nothing changed': (await call(person, `/api/projects/${p.id}`, { method: 'PATCH', body: {} })).body.description,
    'the same lead': (await call(person, `/api/projects/${p.id}`, { method: 'PATCH', body: { lead_id: p.lead ?? null } })).body.description,
    'a connected AI app': JSON.parse(text(await humanProjectGet({ project_id: p.id }, mcp(person)))).project.description,
    export: ((exported as any).rows as Array<{ id: string; description: string | null }>).find((row) => row.id === p.id)?.description,
  };
}

test('the description of a project goes with its updates: a guest who only has a task there does not read it', async () => {
  const every = (value: string | null) => ({ list: value, one: value, 'nothing changed': value, 'the same lead': value, 'a connected AI app': value, export: value });
  const words = (p: ProjectRow) => `${nameOf(p)} description`;
  for (const p of [P.linked, P.led]) assert.deepEqual(await descriptions(guest, 'guest', p), every(words(p)), `${p.key}, the guest`);
  assert.deepEqual(await descriptions(guest, 'guest', P.tasked), every(null), 'only a task, the guest');
  for (const p of CONNECTED) assert.deepEqual(await descriptions(member, 'member', p), every(words(p)), `${p.key}, a member`);
  // A team that lists the project names it to the guest, also in a connected AI app.
  await c.query(`INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label) VALUES (gen_random_uuid()::text, $1, $2, 'project', $3, 'tasked')`, [org, teamId, P.tasked.id]);
  const [team, teamOfMember] = [text(await humanTeamGet({ team_id: teamId }, mcp(guest))), text(await humanTeamGet({ team_id: teamId }, mcp(member)))];
  await c.query('DELETE FROM team_resources WHERE team_id = $1 AND resource_id = $2', [teamId, P.tasked.id]);
  assert.deepEqual([team.includes(nameOf(P.tasked)), team.includes(words(P.tasked)), team.includes(words(P.linked))], [true, false, true], 'the team, the guest');
  assert.ok(teamOfMember.includes(words(P.tasked)), 'the team, a member');
  // The project is linked to a room of the guest, and then no longer.
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [P.tasked.id, guestRoom]);
  assert.deepEqual(await descriptions(guest, 'guest', P.tasked), every(words(P.tasked)), 'in a linked room');
  await c.query('DELETE FROM project_spaces WHERE project_id = $1', [P.tasked.id]);
  assert.deepEqual(await descriptions(guest, 'guest', P.tasked), every(null), 'no longer linked, still on the task');
  // Made a member, the same person reads it. These answers are a member's, so the sweep of a guest's leaves them out.
  const asGuest = guestResponses.length;
  await c.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, guest]);
  try {
    assert.deepEqual(await descriptions(guest, 'member', P.tasked), every(words(P.tasked)), 'made a member');
  } finally {
    guestResponses.length = asGuest;
    await c.query(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [org, guest]);
  }
});

// ── Controls and the sweep ────────────────────────────────────────────────

test('control: a guest still sees the project of their own visible task', async () => {
  const res = await call(guest, `/api/tasks/${guestTask}`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes(SEEN) || res.text.includes(P.tasked.prefix), 'the task shows its own project');
  const viaMcp = text(await humanTaskGet({ task_id: guestTask }, mcp(guest)));
  assert.ok(viaMcp.includes(`${SEEN} tasked`), 'MCP task_get names the project of the task');
  assert.ok(viaMcp.includes(P.tasked.prefix));
});

test('S1 sweep: no unconnected project name, description or id appears in any guest response', () => {
  assert.ok(guestResponses.length > 40, `the sweep covers many responses (${guestResponses.length})`);
  const leaks = guestResponses.filter(([, body]) => hasSecret(body)).map(([label, body]) => `${label}: ${body.slice(0, 200)}`);
  assert.deepEqual(leaks, []);
});
