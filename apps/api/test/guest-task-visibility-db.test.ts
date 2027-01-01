// A guest sees only the tasks of the projects they belong to (a project
// linked to a space they are a member of, archived or not, or one they lead)
// and the tasks that name them (assignee, co-assignee, creator, named
// viewer). Watching is a subscription for every role. The matrix checks
// each way a restricted task names someone, and the project lead.
//
// The guest's session and MCP token both claim role 'member': only the
// org_members row makes them a guest.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { emitOrgTaskEvent, getIO, setupSocket } from '../src/socket.js';
import { and, eq, sql } from 'drizzle-orm';
import { attentionItems, projects, tasks } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { taskAliasColumns, visibleTaskCondition, visibleTaskSql } from '../src/lib/task-visibility.js';
import { nativeTaskAccessSql } from '../src/lib/native-mention-visibility.js';
import { visibleAttentionCondition } from '../src/lib/attention.js';
import { getVisibleAttachment } from '../src/lib/attachment-access.js';
import { createNotificationIfAllowed, createNotificationsIfAllowed } from '../src/lib/notification-policy.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { workflowRoutes } from '../src/routes/workflows.js';
import { projectRoutes } from '../src/routes/projects.js';
import { searchRoutes } from '../src/routes/search.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { executeAction } from '../src/lib/agent-actions.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { handleAgentEmployeeTask, showFailedTaskHandOver } from '../src/workers/handlers/agent-employee-task.js';
import {
  humanFetch,
  humanInboxList,
  humanListMyTasks,
  humanProjectProgress,
  humanSearch,
  humanTaskGet,
  humanTaskQuery,
  humanTaskUpdate,
  humanCommentOnTask,
  humanTeamWorkload,
  humanProjectUpdate,
  type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID();
// An agent user with no membership row keeps the full view (people-visibility.ts).
const looseAgent = randomUUID();
// [id, name, org role (null: no membership), kind]
const people: Array<[string, string, string | null, 'human' | 'agent']> = [
  [owner, 'Olive Owner', 'owner', 'human'],
  [admin, 'Ada Admin', 'admin', 'human'],
  [member, 'Mo Member', 'member', 'human'],
  [guest, 'Gus Guest', 'guest', 'human'],
  [looseAgent, 'Lou Agent', null, 'agent'],
];
const NON_GUESTS = [owner, admin, member, looseAgent];
const guestRoom = randomUUID(), archivedRoom = randomUUID(), memberRoom = randomUUID();
const pIn = randomUUID(), pArchived = randomUUID(), pLed = randomUUID(), pOut = randomUUID(), pLoose = randomUUID();
const prefix = (n: number) => `T${run.slice(0, 4).toUpperCase()}${n}`;
const projectRows: Array<[string, string, string | null]> = [
  [pIn, prefix(1), null], [pArchived, prefix(2), null], [pLed, prefix(3), guest], [pOut, prefix(4), null], [pLoose, prefix(5), owner],
];
const prefixOf = (projectId: string) => projectRows.find(([id]) => id === projectId)![1];

type Shape = { project: string; assignee?: string; createdBy?: string; restricted?: boolean; named?: string[]; watcher?: string; coAssignee?: string };
const shapes = {
  inOrg: { project: pIn },
  archivedOrg: { project: pArchived },
  ledOrg: { project: pLed },
  outOrg: { project: pOut, assignee: member },
  outAssigned: { project: pOut, assignee: guest },
  outCoAssigned: { project: pOut, coAssignee: guest },
  outWatched: { project: pOut, watcher: guest },
  outCreated: { project: pOut, createdBy: guest },
  outNamed: { project: pOut, named: [guest] },
  restrictedIn: { project: pIn, restricted: true, named: [member], assignee: member },
  restrictedNamed: { project: pOut, restricted: true, named: [guest] },
  // Restricted, in the guest's project, watched by the guest: watching never counts for a guest.
  restrictedInWatched: { project: pIn, restricted: true, watcher: guest },
  looseOrg: { project: pLoose },
} satisfies Record<string, Shape>;
type TaskKey = keyof typeof shapes;
const taskIds = Object.fromEntries(Object.keys(shapes).map((key) => [key, randomUUID()])) as Record<TaskKey, string>;
const numberOf: Record<string, number> = {};
const titleOf = (key: string) => `gtv-${run}-${key}`;
const GUEST_SEES: TaskKey[] = ['inOrg', 'archivedOrg', 'ledOrg', 'outAssigned', 'outCoAssigned', 'outCreated', 'outNamed', 'restrictedNamed'];
// outWatched: a guest's watch on a task outside their projects (one made before this rule) grants nothing.
const GUEST_HIDDEN: TaskKey[] = ['outOrg', 'restrictedIn', 'looseOrg', 'outWatched', 'restrictedInWatched'];
const fileIn = randomUUID(), fileOut = randomUUID();
const commentText = `gtv-${run}-secret-comment`;
// Extra tasks with every combination of relations, for the equivalence tests.
const matrixIds: string[] = [];

async function insertTask(id: string, key: string, shape: Shape, number: number) {
  const metadata = shape.restricted || shape.named
    ? { ...(shape.restricted ? { visibility: 'restricted' } : {}), ...(shape.named ? { visible_user_ids: shape.named } : {}) }
    : null;
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, created_by, assignee_id, metadata, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'todo')`,
  [id, org, shape.project, number, titleOf(key), `${titleOf(key)} description`, shape.createdBy ?? member, shape.assignee ?? null,
    metadata === null ? null : JSON.stringify(metadata)]);
  if (shape.watcher) await c.query(`INSERT INTO task_watchers (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [id, shape.watcher]);
  if (shape.coAssignee) await c.query(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [id, shape.coAssignee]);
}

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Guest Tasks', $2)`, [org, `guest-tasks-${run}`]);
  for (const [id, name, role, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [id, `gtv-${run}-${id}@test.local`, `${name} ${run}`, kind, kind === 'agent']);
    if (role) {
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, id, role]);
    }
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES
      ($1, $4, 'gtv guest room', 'private', $5, false), ($2, $4, 'gtv archived room', 'private', $5, true),
      ($3, $4, 'gtv member room', 'public', $5, false)`, [guestRoom, archivedRoom, memberRoom, org, owner]);
  for (const [room, user] of [
    [guestRoom, guest], [guestRoom, member], [guestRoom, owner],
    [archivedRoom, guest], [archivedRoom, member],
    [memberRoom, member], [memberRoom, owner], [memberRoom, admin],
  ]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
  for (const [id, pre, lead] of projectRows) {
    await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, $5, 1000)`,
      [id, org, `gtv ${pre}`, pre, lead]);
  }
  for (const [project, room] of [[pIn, guestRoom], [pArchived, archivedRoom], [pOut, memberRoom]]) {
    await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
  }
  let number = 1;
  for (const [key, shape] of Object.entries(shapes) as Array<[TaskKey, Shape]>) {
    numberOf[key] = number;
    await insertTask(taskIds[key], key, shape, number++);
  }
  // Every combination of project, restriction and relation, for each person.
  const relations: Array<keyof Shape | 'none'> = ['none', 'assignee', 'createdBy', 'named', 'watcher', 'coAssignee'];
  for (const [project] of projectRows) {
    for (const restricted of [false, true]) {
      for (const relation of relations) {
        for (const [person] of people) {
          if (relation === 'none' && person !== owner) continue;
          const shape: Shape = { project, restricted };
          if (relation === 'assignee') shape.assignee = person;
          if (relation === 'createdBy') shape.createdBy = person;
          if (relation === 'named') shape.named = [person];
          if (relation === 'watcher') shape.watcher = person;
          if (relation === 'coAssignee') shape.coAssignee = person;
          const id = randomUUID();
          matrixIds.push(id);
          await insertTask(id, `matrix-${matrixIds.length}`, shape, number++);
        }
      }
    }
  }
  await c.query(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`,
    [org, taskIds.outOrg, member, commentText]);
  await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value)
    VALUES (gen_random_uuid()::text, $1, $2, $3, 'status_changed', 'status', 'backlog', 'todo')`, [org, taskIds.outOrg, member]);
  for (const [file, key] of [[fileIn, 'inOrg'], [fileOut, 'outOrg']] as const) {
    await c.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, processing_status, task_id)
      VALUES ($1, $2, $3, $4, 'text/plain', 5, $5, 'ready', $6)`, [file, org, member, `${titleOf(key)}.txt`, `gtv/${file}`, taskIds[key]]);
    await c.query(`INSERT INTO task_attachments (org_id, task_id, file_id, position) VALUES ($1, $2, $3, 0)`, [org, taskIds[key], file]);
  }
});

after(async () => {
  const all = people.map(([id]) => id);
  await c.query(`DELETE FROM attention_events WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM attention_items WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM notifications WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM job_queue WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM idempotency_keys WHERE user_id = ANY($1::text[])`, [people.map(([id]) => id)]).catch(() => {});
  await c.query(`DELETE FROM workflow_rules WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM task_attachments WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM files WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM task_comments WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM task_activity WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]).catch(() => {});
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [org]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [all]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

const sorted = (list: Iterable<string>) => [...list].sort();
const idsOf = (keys: TaskKey[]) => sorted(keys.map((key) => taskIds[key]));
const ALL_NAMED = Object.keys(shapes) as TaskKey[];

/** The restricted rule for tasks and mentions, independent of the application SQL. */
async function restrictedRule(userId: string): Promise<string[]> {
  const { rows } = await c.query(`SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.org_id = $1 AND t.is_deleted = false AND (
      coalesce(t.metadata->>'visibility', 'org') <> 'restricted'
      OR t.created_by = $2 OR t.assignee_id = $2 OR p.lead_id = $2
      OR coalesce(t.metadata->'visible_user_ids', '[]'::jsonb) ? $2
      OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = $2))`, [org, userId]);
  return sorted(rows.map((row) => row.id as string));
}

async function visibleNow(userId: string): Promise<string[]> {
  const rows = await db.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(eq(tasks.org_id, org), eq(tasks.is_deleted, false), visibleTaskCondition(userId)));
  return sorted(rows.map((row) => row.id));
}

async function visibleNowAliased(userId: string): Promise<string[]> {
  const result = await db.execute(sql`SELECT t.id FROM tasks t
    WHERE t.org_id = ${org} AND t.is_deleted = false AND ${visibleTaskSql(userId, taskAliasColumns('t'))}`);
  return sorted(((result as any).rows as Array<{ id: string }>).map((row) => row.id));
}

async function mentionAccessNow(userId: string): Promise<string[]> {
  const result = await db.execute(sql`SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.org_id = ${org} AND t.is_deleted = false AND ${nativeTaskAccessSql(userId)}`);
  return sorted(((result as any).rows as Array<{ id: string }>).map((row) => row.id));
}

test('owners, admins, members and agents without membership see restricted tasks naming them or in projects they lead', async () => {
  for (const viewer of NON_GUESTS) {
    const expected = await restrictedRule(viewer);
    assert.ok(expected.length > matrixIds.length / 2, 'the matrix exercises many tasks');
    assert.deepEqual(await visibleNow(viewer), expected, `visibleTaskCondition, ${viewer}`);
    assert.deepEqual(await visibleNowAliased(viewer), expected, `visibleTaskSql, ${viewer}`);
    assert.deepEqual(await mentionAccessNow(viewer), expected, `nativeTaskAccessSql, ${viewer}`);
  }
});

test('a guest sees tasks of their projects or naming them within the restricted rule', async () => {
  const allowedByRestriction = new Set(await restrictedRule(guest));
  const now = await visibleNow(guest);
  for (const id of now) assert.ok(allowedByRestriction.has(id), 'nothing new becomes visible');
  assert.deepEqual(await visibleNowAliased(guest), now, 'both forms agree');
  const named = new Set(now);
  for (const key of GUEST_SEES) assert.ok(named.has(taskIds[key]), `guest sees ${key}`);
  for (const key of GUEST_HIDDEN) assert.ok(!named.has(taskIds[key]), `guest does not see ${key}`);
  // In the matrix: every task the guest sees is in one of their projects or names them.
  const { rows } = await c.query(`SELECT t.id FROM tasks t WHERE t.id = ANY($1::text[]) AND (
      (t.project_id IN ($2, $3) AND coalesce(t.metadata->>'visibility', 'org') != 'restricted')
      OR t.project_id = $4 OR t.assignee_id = $5 OR t.created_by = $5
      OR coalesce(t.metadata->'visible_user_ids', '[]'::jsonb) ? $5
      OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = $5))`,
  [matrixIds, pIn, pArchived, pLed, guest]);
  const allowed = new Set(rows.map((row) => row.id as string));
  const matrixSeen = now.filter((id) => matrixIds.includes(id));
  assert.deepEqual(sorted(matrixSeen), sorted([...allowed].filter((id) => allowedByRestriction.has(id))));
  // A guest of the mention surfaces also loses org tasks outside their projects.
  const mention = new Set(await mentionAccessNow(guest));
  assert.equal(mention.has(taskIds.outOrg), false);
  assert.equal(mention.has(taskIds.looseOrg), false, 'an unassigned task');
  assert.equal(mention.has(taskIds.inOrg), true);
});

// ── REST ──────────────────────────────────────────────────────────────────

const sessionRole = (viewer: string) => (viewer === guest ? 'member' : people.find(([id]) => id === viewer)![2] ?? 'member');

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: `gtv-${run}-${viewer}@test.local`, sid: 's', role: sessionRole(viewer) } as never);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/dashboard', dashboardRoutes);
  hono.route('/api/projects', projectRoutes);
  hono.route('/api/search', searchRoutes);
  hono.route('/api/notifications', notificationRoutes);
  hono.route('/api/inbox', inboxRoutes);
  hono.route('/api/workflows', workflowRoutes);
  return hono;
}

async function call(viewer: string, path: string, init?: { method: string; body?: unknown }) {
  const res = await app(viewer).request(path, init ? {
    method: init.method,
    headers: { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  } : undefined);
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, text, body };
}
const get = (viewer: string, path: string) => call(viewer, path);
const mentions = (text: string, key: TaskKey) => text.includes(taskIds[key]) || text.includes(titleOf(key));

test('GET /api/tasks/:id: a guest reads the tasks of their projects and those naming them; any other answers like an unknown id', async () => {
  for (const key of GUEST_SEES) {
    const res = await get(guest, `/api/tasks/${taskIds[key]}`);
    assert.equal(res.status, 200, key);
  }
  const unknown = await get(guest, `/api/tasks/${randomUUID()}`);
  for (const key of GUEST_HIDDEN) {
    const res = await get(guest, `/api/tasks/${taskIds[key]}`);
    assert.equal(res.status, unknown.status, key);
    assert.equal(res.body.code, unknown.body.code, key);
    assert.equal(mentions(res.text, key), false, `${key}: nothing of the task in the refusal`);
  }
});

test('GET /api/tasks/:id applies the restricted rule to owners, admins and members', async () => {
  for (const viewer of [owner, admin, member]) {
    const allowedByRestriction = new Set(await restrictedRule(viewer));
    for (const key of ALL_NAMED) {
      const res = await get(viewer, `/api/tasks/${taskIds[key]}`);
      assert.equal(res.status, allowedByRestriction.has(taskIds[key]) ? 200 : 404, `${viewer} ${key}`);
    }
  }
});

test('task comments, activity, attachments, watchers, dependencies and subtree of a hidden task answer like an unknown task', async () => {
  for (const suffix of ['comments', 'activity', 'attachments', 'watchers', 'assignees', 'dependencies', 'subtree', 'reactions', 'wiki-links']) {
    const hidden = await get(guest, `/api/tasks/${taskIds.outOrg}/${suffix}`);
    const unknown = await get(guest, `/api/tasks/${randomUUID()}/${suffix}`);
    assert.equal(hidden.status, unknown.status, suffix);
    assert.equal(hidden.text.includes(commentText), false, suffix);
    assert.equal(mentions(hidden.text, 'outOrg'), false, suffix);
    const visible = await get(member, `/api/tasks/${taskIds.outOrg}/${suffix}`);
    assert.equal(visible.status, 200, `member ${suffix}`);
  }
  const comments = await get(member, `/api/tasks/${taskIds.outOrg}/comments`);
  assert.ok(comments.text.includes(commentText), 'the member still reads the comment');
  const attachments = await get(guest, `/api/tasks/${taskIds.inOrg}/attachments`);
  assert.equal(attachments.status, 200);
  assert.ok(attachments.text.includes(fileIn), 'the guest lists the files of a task in their project');
});

test('a deleted task and its parts are not found, also for the guest it names; deleting it again is no error', async () => {
  const at = `/api/tasks/${taskIds.outAssigned}`;
  const parts = ['', '/comments', '/activity', '/attachments', '/watchers', '/assignees', '/dependencies', '/subtree', '/reactions', '/wiki-links'];
  const statuses = (who: string) => Promise.all(parts.map(async (part) => (await get(who, at + part)).status));
  assert.deepEqual(await statuses(guest), parts.map(() => 200));
  await c.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [taskIds.outAssigned]);
  try {
    for (const who of [guest, member]) {
      assert.deepEqual(await statuses(who), parts.map(() => 404));
      assert.equal((await call(who, `${at}/comments`, { method: 'POST', body: { content: 'late' } })).status, 404);
    }
    assert.equal((await call(owner, at, { method: 'DELETE' })).status, 200);
  } finally {
    await c.query('UPDATE tasks SET is_deleted = false WHERE id = $1', [taskIds.outAssigned]);
  }
});

test('writes to a hidden task by a guest are refused like an unknown task', async () => {
  const attempts: Array<[string, string, unknown]> = [
    ['PATCH', '', { title: 'guest edit' }],
    ['POST', '/comments', { content: 'guest comment' }],
    ['POST', '/watch', undefined],
    ['POST', '/reactions', { emoji: '👍' }],
    ['POST', '/dependencies', { target_task_id: taskIds.inOrg, type: 'relates_to' }],
    ['POST', '/duplicate', undefined],
    ['DELETE', '', undefined],
  ];
  for (const [method, suffix, body] of attempts) {
    const hidden = await call(guest, `/api/tasks/${taskIds.outOrg}${suffix}`, { method, body });
    const unknown = await call(guest, `/api/tasks/${randomUUID()}${suffix}`, { method, body });
    assert.equal(hidden.status, unknown.status, `${method} ${suffix}`);
    assert.equal(mentions(hidden.text, 'outOrg'), false, `${method} ${suffix}`);
  }
  // A dependency from a visible task to a hidden one is refused too.
  const dependency = await call(guest, `/api/tasks/${taskIds.inOrg}/dependencies`, {
    method: 'POST', body: { target_task_id: taskIds.outOrg, type: 'relates_to' },
  });
  assert.notEqual(dependency.status, 201);
  assert.notEqual(dependency.status, 200);
  const { rows } = await c.query(`SELECT title FROM tasks WHERE id = $1`, [taskIds.outOrg]);
  assert.equal(rows[0].title, titleOf('outOrg'), 'the hidden task is unchanged');
  const { rows: commentRows } = await c.query(`SELECT count(*)::int AS n FROM task_comments WHERE task_id = $1`, [taskIds.outOrg]);
  assert.equal(commentRows[0].n, 1, 'no comment was added');
});

test('task lists, search, table, boards and project counts leave out hidden tasks for a guest only', async () => {
  const paths = [
    '/api/tasks/my',
    `/api/tasks/search?q=${encodeURIComponent(`gtv-${run}`)}`,
    `/api/tasks/table?project_id=${pOut}`,
    `/api/tasks/project/${pOut}`,
    `/api/projects/${pOut}/tasks`,
    `/api/search?q=${encodeURIComponent(`gtv-${run}`)}`,
  ];
  for (const path of paths) {
    const res = await get(guest, path);
    assert.equal(res.status, 200, path);
    for (const key of GUEST_HIDDEN) assert.equal(mentions(res.text, key), false, `${path}: ${key}`);
  }
  const board = await get(guest, `/api/tasks/project/${pOut}`);
  assert.ok(mentions(board.text, 'outAssigned'), 'a task naming the guest stays on the board');
  for (const path of [`/api/tasks/project/${pOut}`, `/api/projects/${pOut}/tasks`, `/api/tasks/table?project_id=${pOut}`]) {
    const res = await get(member, path);
    assert.ok(mentions(res.text, 'outOrg'), `member ${path}`);
  }
  const projectsForGuest = await get(guest, '/api/projects');
  const outCount = projectsForGuest.body.find((row: any) => row.id === pOut);
  const ownerCount = (await get(owner, '/api/projects')).body.find((row: any) => row.id === pOut);
  const allowedByRestriction = new Set(await restrictedRule(owner));
  const { rows } = await c.query(`SELECT id FROM tasks WHERE project_id = $1`, [pOut]);
  assert.equal(ownerCount.total_tasks, rows.filter((row) => allowedByRestriction.has(row.id)).length, 'owner count matches visible tasks');
  const guestNow = new Set(await visibleNow(guest));
  assert.equal(outCount.total_tasks, rows.filter((row) => guestNow.has(row.id)).length, 'guest count only of tasks they see');
  assert.ok(outCount.total_tasks < ownerCount.total_tasks);
});

test('a guest cannot make themselves a project lead to read its tasks; an admin still changes leads', async () => {
  const refused = await call(guest, `/api/projects/${pOut}`, { method: 'PATCH', body: { lead_id: guest } });
  assert.equal(refused.status, 403);
  assert.equal(mentions(refused.text, 'outOrg'), false);
  const viaMcp = await humanProjectUpdate({ project_id: pOut, lead_id: guest },
    { ...mcp(guest), scopes: ['read:workspace', 'write:workspace'] });
  assert.equal(viaMcp.isError, true);
  const { rows } = await c.query(`SELECT lead_id FROM projects WHERE id = $1`, [pOut]);
  assert.equal(rows[0].lead_id, null, 'the lead is unchanged');
  assert.equal((await get(guest, `/api/tasks/${taskIds.outOrg}`)).status, 404, 'the task stays hidden');
  // Nor any other detail (project-lifecycle-roles-db.test.ts).
  const recoloured = await call(guest, `/api/projects/${pOut}`, { method: 'PATCH', body: { color: '#123456' } });
  assert.equal(recoloured.status, 403);
  // Since release 153 only an owner, an admin or the current lead changes a
  // lead (lib/project-lead.ts, project-lead-change-db.test.ts).
  const byMember = await call(member, `/api/projects/${pOut}`, { method: 'PATCH', body: { lead_id: member } });
  assert.equal(byMember.status, 403, 'a member who does not lead the project does not change its lead');
  const byAdmin = await call(admin, `/api/projects/${pOut}`, { method: 'PATCH', body: { lead_id: member } });
  assert.equal(byAdmin.status, 200, 'an admin still changes the lead');
  await c.query(`UPDATE projects SET lead_id = NULL, color = NULL WHERE id = $1`, [pOut]);
});

test('on the board of a project they belong to, a guest sees no restricted task that does not name them', async () => {
  const board = await get(guest, `/api/tasks/project/${pIn}`);
  assert.equal(board.status, 200);
  assert.ok(mentions(board.text, 'inOrg'));
  assert.equal(mentions(board.text, 'restrictedIn'), false);
  for (const path of ['/api/tasks/templates', `/api/projects/${pIn}/tasks`, `/api/tasks/table?project_id=${pIn}`]) {
    assert.equal(mentions((await get(guest, path)).text, 'restrictedIn'), false, path);
  }
});

// Lane SECFIX: rule writes are for owners and admins (test/security-rank0-http-db.test.ts
// covers members); a guest stays refused on each of them.
test('a guest cannot write workflow rules (a rule could assign them a hidden task); an admin can', async () => {
  const rule = {
    name: 'gtv rule', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' },
    action_type: 'assign_to', action_config: { user_id: guest },
  };
  assert.equal((await call(guest, '/api/workflows', { method: 'POST', body: rule })).status, 403);
  const created = await call(admin, '/api/workflows', { method: 'POST', body: rule });
  assert.equal(created.status, 201);
  assert.equal((await call(guest, `/api/workflows/${created.body.id}`, { method: 'PATCH', body: { name: 'x' } })).status, 403);
  assert.equal((await call(guest, `/api/workflows/${created.body.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await call(admin, `/api/workflows/${created.body.id}`, { method: 'DELETE' })).status, 200);
});

test('a subtask parent must be a task the caller may see: hidden, missing and foreign parents answer alike', async () => {
  const subtask = (parent: string) => call(guest, `/api/tasks/project/${pIn}`, {
    method: 'POST', body: { title: `gtv-${run}-sub`, parent_task_id: parent },
  });
  const hidden = await subtask(taskIds.outOrg);
  const missing = await subtask(randomUUID());
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, missing.body);
  assert.equal(mentions(hidden.text, 'outOrg'), false);
  const visible = await subtask(taskIds.inOrg);
  assert.equal(visible.status, 201, visible.text);
  await c.query(`DELETE FROM task_activity WHERE task_id = $1`, [visible.body.id]);
  await c.query(`DELETE FROM tasks WHERE id = $1`, [visible.body.id]);

  // A task the guest sees whose parent is hidden from them names no parent, not even by id.
  const child = randomUUID();
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, parent_task_id, assignee_id)
    VALUES ($1, $2, $3, 9000, $4, $5, $6, $7)`, [child, org, pIn, `gtv-${run}-child`, member, taskIds.outOrg, guest]);
  try {
    const forGuest = await get(guest, `/api/tasks/${child}`);
    assert.equal(forGuest.status, 200);
    assert.equal(forGuest.body.parent_task_id, null);
    assert.equal(forGuest.body.parent_task, null);
    assert.equal(mentions(forGuest.text, 'outOrg'), false);
    const forMember = await get(member, `/api/tasks/${child}`);
    assert.equal(forMember.body.parent_task_id, taskIds.outOrg, 'members unchanged');
    const viaMcp = JSON.parse(text(await humanTaskGet({ task_id: child }, mcp(guest))));
    assert.equal(viaMcp.task.parent_task_id, null, 'MCP task_get');
    assert.equal(JSON.parse(text(await humanTaskGet({ task_id: child }, mcp(member)))).task.parent_task_id, taskIds.outOrg);
    const mine = JSON.parse(text(await humanListMyTasks({ include_completed: true, limit: 50 }, mcp(guest)))) as Array<{ id: string; parent_task_id: string | null }>;
    assert.equal(mine.find((row) => row.id === child)?.parent_task_id, null, 'MCP list_my_tasks');
    // Subtree of a visible task through a hidden middle task: the visible grandchild names no hidden parent.
    await c.query(`UPDATE tasks SET parent_task_id = $1 WHERE id = $2`, [taskIds.inOrg, taskIds.outOrg]);
    await c.query(`UPDATE tasks SET parent_task_id = $1 WHERE id = $2`, [taskIds.outOrg, child]);
    const tree = await get(guest, `/api/tasks/${taskIds.inOrg}/subtree`);
    assert.equal(tree.status, 200);
    assert.equal(mentions(tree.text, 'outOrg'), false, 'the hidden middle task is not named');
    const placed = tree.body.subtasks.find((row: any) => row.id === child);
    assert.equal(placed.parent_task_id, taskIds.inOrg, 'hangs from the root');
    assert.equal(placed.depth, 0, 'no hidden level is counted');
    const memberTree = await get(member, `/api/tasks/${taskIds.inOrg}/subtree`);
    assert.ok(mentions(memberTree.text, 'outOrg'), 'members unchanged');
  } finally {
    await c.query(`UPDATE tasks SET parent_task_id = NULL WHERE id = $1`, [taskIds.outOrg]);
    await c.query(`DELETE FROM tasks WHERE id = $1`, [child]);
  }
});

test('task files: a guest downloads a file of a task in their project, never one of a hidden task', async () => {
  assert.ok(await getVisibleAttachment(fileIn, org, guest), 'guest, task in their project');
  assert.equal(await getVisibleAttachment(fileOut, org, guest), null, 'guest, org task outside their projects');
  for (const viewer of [owner, admin, member]) {
    assert.ok(await getVisibleAttachment(fileIn, org, viewer), viewer);
    assert.ok(await getVisibleAttachment(fileOut, org, viewer), viewer);
  }
});

// ── MCP and Defty ─────────────────────────────────────────────────────────

const mcp = (viewer: string, write = false): HumanToolContext => ({
  org_id: org,
  user_id: viewer,
  role: sessionRole(viewer) as HumanToolContext['role'],
  scopes: ['read:workspace', 'read:tasks', 'read:messages', ...(write ? ['write:tasks'] : [])],
});
const text = (result: { content: Array<{ text: string }> }) => result.content.map((part) => part.text).join('\n');

test('MCP task tools: hidden tasks are unknown to a guest; members unchanged', async () => {
  for (const key of GUEST_HIDDEN) {
    const hidden = await humanTaskGet({ task_id: taskIds[key] }, mcp(guest));
    const unknown = await humanTaskGet({ task_id: randomUUID() }, mcp(guest));
    assert.equal(hidden.isError, unknown.isError, key);
    assert.equal(mentions(text(hidden), key), false, key);
  }
  for (const key of GUEST_SEES) {
    assert.notEqual((await humanTaskGet({ task_id: taskIds[key] }, mcp(guest))).isError, true, key);
  }
  assert.notEqual((await humanTaskGet({ task_id: taskIds.outOrg }, mcp(member))).isError, true);

  const lists = [
    (viewer: string) => humanListMyTasks({ include_completed: true, limit: 100 }, mcp(viewer)),
    (viewer: string) => humanTaskQuery({ query: `gtv-${run}`, limit: 100 } as never, mcp(viewer)),
    (viewer: string) => humanTaskQuery({ filter: { project_id: pOut }, limit: 100 } as never, mcp(viewer)),
    (viewer: string) => humanSearch({ query: `gtv-${run}`, limit: 50 }, mcp(viewer)),
    (viewer: string) => humanFetch({ id: `task:${taskIds.outOrg}` }, mcp(viewer)),
  ];
  for (const [index, list] of lists.entries()) {
    const forGuest = text(await list(guest));
    for (const key of GUEST_HIDDEN) assert.equal(mentions(forGuest, key), false, `list ${index}: ${key}`);
  }
  assert.ok(mentions(text(await lists[2]!(member)), 'outOrg'), 'member task_query still sees the project task');

  const progress = JSON.parse(text(await humanProjectProgress({ project_id: pOut } as never, mcp(guest))));
  const memberProgress = JSON.parse(text(await humanProjectProgress({ project_id: pOut } as never, mcp(member))));
  assert.ok(JSON.stringify(progress) !== JSON.stringify(memberProgress), 'project progress counts only what the guest sees');
  const workload = text(await humanTeamWorkload({}, mcp(guest)));
  assert.ok(!workload.includes(titleOf('outOrg')));

  const update = await humanTaskUpdate({ task_id: taskIds.outOrg, patch: { priority: 'p0' } }, mcp(guest, true));
  assert.equal(update.isError, true);
  assert.equal(mentions(text(update), 'outOrg'), false);
  const comment = await humanCommentOnTask({ task_id: taskIds.outOrg, content: 'guest via mcp' }, mcp(guest, true));
  assert.equal(comment.isError, true);
  const { rows } = await c.query(`SELECT priority FROM tasks WHERE id = $1`, [taskIds.outOrg]);
  assert.notEqual(rows[0].priority, 'p0');
});

test("Defty's task tools leave out tasks hidden from a guest", async () => {
  const search = JSON.stringify(await executeToolCall('search_tasks', { query: `gtv-${run}` }, org, guest));
  for (const key of GUEST_HIDDEN) assert.equal(search.includes(titleOf(key)), false, `search_tasks ${key}`);
  const ref = `${prefixOf(pOut)}-${numberOf.outOrg}`;
  const detail = JSON.stringify(await executeToolCall('get_task_detail', { task_identifier: ref }, org, guest));
  assert.equal(detail.includes(titleOf('outOrg')), false, 'get_task_detail by reference');
  const byId = JSON.stringify(await executeToolCall('get_task_detail', { task_identifier: taskIds.outOrg }, org, guest));
  assert.equal(byId.includes(titleOf('outOrg')), false, 'get_task_detail by id');
  const memberDetail = JSON.stringify(await executeToolCall('get_task_detail', { task_identifier: ref }, org, member));
  assert.ok(memberDetail.includes(titleOf('outOrg')), 'a member still gets the detail');
  const mine = JSON.stringify(await executeToolCall('list_my_tasks', {}, org, guest));
  assert.equal(mine.includes(titleOf('outOrg')), false);
});

// ── Notifications, Inbox and attention ────────────────────────────────────

test('a notification naming a hidden task is not created for a guest, and an old one is not shown', async () => {
  const notice = (userId: string, key: TaskKey, how: 'metadata' | 'link') => ({
    org_id: org,
    user_id: userId,
    type: 'mention' as const,
    title: `about ${titleOf(key)}`,
    link: how === 'link' ? `/tasks?task=${prefixOf(shapes[key].project)}-${numberOf[key]}` : null,
    metadata: how === 'metadata' ? { task_id: taskIds[key] } : {},
  });
  for (const how of ['metadata', 'link'] as const) {
    assert.equal(await createNotificationIfAllowed(notice(guest, 'outOrg', how), { bypassUserPreferences: true }), null, `hidden, ${how}`);
    // An unassigned task: the rule must not treat a NULL assignee as "unknown".
    assert.equal(await createNotificationIfAllowed(notice(guest, 'looseOrg', how), { bypassUserPreferences: true }), null, `hidden unassigned, ${how}`);
    assert.ok(await createNotificationIfAllowed(notice(guest, 'inOrg', how), { bypassUserPreferences: true }), `visible, ${how}`);
    assert.ok(await createNotificationIfAllowed(notice(member, 'outOrg', how), { bypassUserPreferences: true }), `member, ${how}`);
  }
  const batch = await createNotificationsIfAllowed([notice(guest, 'outOrg', 'metadata'), notice(guest, 'outAssigned', 'metadata'), notice(admin, 'outOrg', 'metadata')], { bypassUserPreferences: true });
  assert.deepEqual(sorted(batch.map((row) => `${row.user_id}:${(row.metadata as any).task_id}`)),
    sorted([`${guest}:${taskIds.outAssigned}`, `${admin}:${taskIds.outOrg}`]));

  // Rows written before this rule (or by a direct insert) are filtered when read.
  const oldNotice = randomUUID(), oldLinkNotice = randomUUID();
  await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, metadata, link) VALUES
      ($1, $3, $4, 'task_updated', $5, $6, NULL), ($2, $3, $4, 'task_assigned', $5, '{}', $7)`,
  [oldNotice, oldLinkNotice, org, guest, `old ${titleOf('outOrg')}`, JSON.stringify({ task_id: taskIds.outOrg }),
    `/tasks?task=${prefixOf(pOut)}-${numberOf.outOrg}`]);
  for (const path of ['/api/notifications', '/api/inbox', '/api/inbox?count_only=1']) {
    const res = await get(guest, path);
    assert.equal(res.status, 200, path);
    assert.equal(res.text.includes(titleOf('outOrg')), false, path);
  }
  const inbox = await get(guest, '/api/inbox');
  assert.ok(inbox.text.includes(`about ${titleOf('inOrg')}`), 'a notice of a visible task is still listed');
  assert.equal(text(await humanInboxList({ limit: 100 }, mcp(guest))).includes(titleOf('outOrg')), false, 'MCP inbox_list');
  const memberInbox = await get(member, '/api/notifications');
  assert.ok(memberInbox.text.includes(`about ${titleOf('outOrg')}`), 'members still get theirs');
  // An old blocked alert about a task the guest sees, listing a blocking task hidden from them.
  await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, metadata) VALUES ($1, $2, $3, 'agent_suggestion', $4, $5)`,
    [randomUUID(), org, guest, `gtv-${run}-old-blocked-alert`, JSON.stringify({ task_id: taskIds.inOrg, nudge_type: 'blocked', blocking_deps: [taskIds.outOrg] })]);
  assert.equal((await get(guest, '/api/notifications')).text.includes(`gtv-${run}-old-blocked-alert`), false, 'blocking_deps');
});

test('an attention item about a hidden task is not shown to a guest; members unchanged', async () => {
  const item = async (userId: string, key: TaskKey) => {
    const id = randomUUID();
    await c.query(`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title)
      VALUES ($1, $2, $3, 'task_update', 'needs_you', $1, 'task', $4, $5)`, [id, org, userId, taskIds[key], `item ${titleOf(key)}`]);
    return id;
  };
  const visible = async (userId: string) => sorted((await db.select({ id: attentionItems.id }).from(attentionItems)
    .where(and(eq(attentionItems.org_id, org), eq(attentionItems.user_id, userId), visibleAttentionCondition(userId, 'all'))))
    .map((row) => row.id));
  // Among them a notice of a mention in a task the member sees, from an earlier test.
  const before = await visible(member);
  const hidden = await item(guest, 'outOrg');
  const hiddenUnassigned = await item(guest, 'looseOrg');
  const shown = await item(guest, 'inOrg');
  const memberItem = await item(member, 'outOrg');
  // An agent's request for help names its task in metadata (mcp-tools/cooperative.ts).
  const helpItem = randomUUID();
  await c.query(`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title, metadata)
    VALUES ($1, $2, $3, 'agent_assistance', 'needs_you', $1, 'agent_channel_event', $4, 'needs help', $5)`,
  [helpItem, org, guest, randomUUID(), JSON.stringify({ task_id: taskIds.looseOrg })]);
  const forGuest = await visible(guest);
  assert.equal(forGuest.includes(hidden), false);
  assert.equal(forGuest.includes(hiddenUnassigned), false, 'an unassigned hidden task');
  assert.equal(forGuest.includes(helpItem), false, 'a help request about a hidden task');
  assert.equal(forGuest.includes(shown), true);
  assert.deepEqual(await visible(member), sorted([...before, memberItem]));
  const narrowed = sorted((await db.select({ id: attentionItems.id }).from(attentionItems)
    .where(and(eq(attentionItems.org_id, org), eq(attentionItems.user_id, guest), visibleAttentionCondition(guest, ['task']))))
    .map((row) => row.id));
  assert.equal(narrowed.includes(hidden), false, 'narrowed to its type');
});

// ── Live task events ──────────────────────────────────────────────────────

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

/** Real sockets of these people, with the role each has in the workspace. */
async function liveSockets() {
  const roleOf = (id: string) => people.find(([pid]) => pid === id)![2] ?? 'member';
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => ({ id: token, org_id: org, email: `${token}@test.local`, sid: `gtv-${token}`, exp: Math.floor(Date.now() / 1000) + 600 }) as any,
    requireMembership: async (_orgId: string, userId: string) => ({ role: roleOf(userId) }) as any,
    getSpaceAccess: async () => undefined,
    recordLastSeen: () => {},
  } as any);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: any[] = [];
  const open = async (userId: string) => {
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: userId }, transports: ['websocket'], reconnection: false });
    clients.push(client);
    const events: Array<{ event: string; data: any }> = [];
    client.onAny((event: string, data: unknown) => events.push({ event, data }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timed out for ${userId}`)), 5_000);
      client.once('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    return events;
  };
  const close = async () => {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  };
  return { open, close };
}

test('live task events: a guest gets them only for tasks they see; members get every one, as before', async () => {
  const { open, close } = await liveSockets();
  try {
    const guestEvents = await open(guest);
    const memberEvents = await open(member);
    for (const key of ['inOrg', 'outOrg', 'outAssigned'] as const) {
      emitOrgTaskEvent(org, 'task:updated', { id: taskIds[key], project_id: shapes[key].project, changed_fields: ['status'] });
      getIO()!.to(`org:${org}`).emit('task:agent_progress', { task_id: taskIds[key], step_description: `step ${titleOf(key)}`, status: 'started' });
    }
    emitOrgTaskEvent(org, 'task:bulk_updated', { task_ids: [taskIds.inOrg, taskIds.outOrg] });
    const seen = (events: typeof guestEvents, event: string, key: TaskKey) =>
      events.some((e) => e.event === event && (e.data?.id === taskIds[key] || e.data?.task_id === taskIds[key]));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !(memberEvents.length >= 7 && seen(guestEvents, 'task:agent_progress', 'outAssigned'))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const event of ['task:updated', 'task:agent_progress']) {
      for (const key of ['inOrg', 'outOrg', 'outAssigned'] as const) assert.ok(seen(memberEvents, event, key), `member ${event} ${key}`);
      assert.ok(seen(guestEvents, event, 'inOrg'), `guest ${event} inOrg`);
      assert.ok(seen(guestEvents, event, 'outAssigned'), `guest ${event} outAssigned`);
      assert.equal(seen(guestEvents, event, 'outOrg'), false, `guest ${event} outOrg`);
    }
    assert.equal(JSON.stringify(guestEvents).includes(taskIds.outOrg), false, 'no event carries the hidden task id to the guest');
    assert.equal(JSON.stringify(guestEvents).includes(titleOf('outOrg')), false);
    const memberBulk = memberEvents.find((e) => e.event === 'task:bulk_updated');
    assert.deepEqual(sorted(memberBulk!.data.task_ids), idsOf(['inOrg', 'outOrg']), 'members get the whole bulk event');
    const guestBulk = guestEvents.find((e) => e.event === 'task:bulk_updated');
    assert.deepEqual(guestBulk!.data.task_ids, [taskIds.inOrg], 'a guest gets only the ids they see');
    const progress = memberEvents.find((e) => e.event === 'task:agent_progress' && e.data?.task_id === taskIds.outOrg);
    assert.equal(progress!.data.step_description, `step ${titleOf('outOrg')}`, 'member progress payload unchanged');
  } finally {
    await close();
  }
});

test('live task events: a guest hears of a link only when they see both of its tasks; members hear of every one', async () => {
  const { open, close } = await liveSockets();
  const act = async (action: 'add_dependency' | 'remove_dependency', source: TaskKey, target: TaskKey, type: string) => {
    const id = randomUUID();
    const params = { source_task_identifier: taskIds[source], target_task_identifier: taskIds[target], type };
    await c.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, approved_at)
      VALUES ($1, $2, $3, $4, $5, 'full', 'approved', now())`, [id, org, member, action, JSON.stringify(params)]);
    const done = await executeAction(id, action, params, org, member);
    assert.equal(done.success, true, done.error);
  };
  const event = (key: TaskKey, field: string) => ({ id: taskIds[key], project_id: shapes[key].project, changed_fields: [field] });
  try {
    const guestEvents = await open(guest);
    const memberEvents = await open(member);
    const links = (events: typeof guestEvents) => events.filter((e) => e.event === 'task:updated').map((e) => e.data);
    const expected: Array<ReturnType<typeof event>> = [];
    // The one the guest does not see blocks, waits, and is only related; the last pair they see both of.
    for (const [source, target] of [['outOrg', 'inOrg'], ['inOrg', 'outOrg'], ['inOrg', 'outAssigned']] as const) {
      const made = await call(member, `/api/tasks/${taskIds[source]}/dependencies`, { method: 'POST', body: { target_task_id: taskIds[target], type: 'blocks' } });
      assert.equal(made.status, 201, made.text);
      assert.equal((await call(member, `/api/tasks/${taskIds[source]}/dependencies/${made.body.id}`, { method: 'DELETE' })).status, 200);
      await act('add_dependency', source, target, 'blocks');
      await act('remove_dependency', source, target, 'blocks');
      await act('add_dependency', source, target, 'relates_to');
      await act('remove_dependency', source, target, 'relates_to');
      expected.push(event(target, 'blockers'), event(target, 'blockers'),
        event(source, 'dependency_added'), event(target, 'blockers'), event(source, 'dependency_removed'), event(target, 'blockers'),
        event(source, 'dependency_added'), event(source, 'dependency_removed'));
    }
    const forGuest = expected.slice(-8);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (links(memberEvents).length < expected.length || links(guestEvents).length < forGuest.length)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(links(memberEvents), expected, 'members: every event, with the one task it is about');
    const lines = (list: unknown[]) => list.map((data) => JSON.stringify(data)).sort();
    assert.deepEqual(lines(links(guestEvents)), lines(forGuest), 'the guest: those of the link they see whole');
    assert.equal(JSON.stringify(guestEvents).includes(taskIds.outOrg), false);
  } finally {
    await close();
    await c.query(`DELETE FROM agent_actions WHERE org_id = $1`, [org]);
  }
});

test('a finished task tells a guest who waited for it only when they see it; a member is told without its name', async () => {
  const blocker = randomUUID(), forGuest = randomUUID(), forMember = randomUUID(), rule = randomUUID();
  await insertTask(blocker, 'hidden-blocker', { project: pIn, restricted: true, createdBy: owner }, 9001);
  await c.query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [blocker]);
  await insertTask(forGuest, 'guest-waits', { project: pIn, assignee: guest }, 9002);
  await insertTask(forMember, 'member-waits', { project: pIn, assignee: member }, 9003);
  for (const waiting of [forGuest, forMember]) {
    await c.query(`INSERT INTO task_relationships (id, source_task_id, target_task_id, type) VALUES (gen_random_uuid()::text, $1, $2, 'blocks')`, [blocker, waiting]);
  }
  await c.query(`INSERT INTO workflow_rules (id, org_id, name, trigger_type, trigger_config, action_type, action_config, is_active, created_by)
    VALUES ($1, $2, 'gtv unblock', 'task.status_changed', '{"to_status":"done"}', 'unblock_dependents', '{"actions":[{"kind":"unblock_dependents"}]}', true, $3)`, [rule, org, owner]);
  const told = async () => {
    await handleWorkflowExecute({ id: randomUUID(), name: 'workflow-execute', data: { workflow_id: rule, task_id: blocker, actor_user_id: owner, org_id: org } } as any);
    const { rows } = await c.query(`DELETE FROM notifications WHERE org_id = $1 AND metadata->>'subtype' = 'unblocked' RETURNING user_id, body, metadata`, [org]);
    return new Map(rows.map((row) => [row.user_id as string, row]));
  };
  try {
    const hidden = await told();
    assert.deepEqual([...hidden.keys()], [member]);
    assert.equal(JSON.stringify([...hidden.values()]).includes(blocker), false);
    await c.query(`UPDATE tasks SET metadata = NULL WHERE id = $1`, [blocker]);
    const seen = await told();
    assert.deepEqual(sorted(seen.keys()), sorted([guest, member]));
    assert.equal(seen.get(guest)!.metadata.unblocker_task_id, blocker);
  } finally {
    await c.query(`DELETE FROM workflow_runs WHERE rule_id = $1`, [rule]);
    await c.query(`DELETE FROM task_relationships WHERE source_task_id = $1`, [blocker]);
  }
});

test('a guest sees their own subscription and those of people they share a space with who see the task', async () => {
  const path = '/api/tasks/' + taskIds.inOrg;
  try {
    for (const viewer of [guest, member, admin]) assert.equal((await call(viewer, path + '/watch', { method: 'POST' })).status, 200);
    const watchers = async (viewer: string) => {
      const res = await get(viewer, path + '/watchers');
      assert.equal(res.status, 200);
      return sorted(res.body.watchers.map((row: { user_id: string }) => row.user_id));
    };
    assert.deepEqual(await watchers(guest), sorted([guest, member]));
    assert.deepEqual(await watchers(member), sorted([guest, member, admin]));
    assert.deepEqual((await get(member, '/api/tasks/' + taskIds.outWatched + '/watchers')).body.watchers, []);
  } finally {
    await c.query('DELETE FROM task_watchers WHERE task_id = $1', [taskIds.inOrg]);
  }
});

test('a subscriber receives the refresh and sees files and live progress while the task is open', async () => {
  const { open, close } = await liveSockets();
  const path = '/api/tasks/' + taskIds.outOrg;
  try {
    const events = await open(admin);
    assert.equal((await call(admin, path + '/watch', { method: 'POST' })).status, 200);
    for (const visibility of ['restricted', 'org']) {
      events.length = 0;
      assert.equal((await call(member, path, { method: 'PATCH', body: { metadata: { visibility } } })).status, 200);
      const readable = visibility === 'org';
      assert.equal(Boolean(await getVisibleAttachment(fileOut, org, admin)), readable);
      const read = await humanTaskGet({ task_id: taskIds.outOrg }, mcp(admin));
      assert.equal(text(read).includes(commentText), readable);
      assert.equal(text(read).includes('status_changed'), readable);
      const detail = 'Live step ' + visibility;
      getIO()!.to(`org:${org}`).emit('task:agent_progress', { task_id: taskIds.outOrg, step_description: detail, status: 'started' });
      const deadline = Date.now() + 5000;
      const progress = () => events.find(e => e.event === 'task:agent_progress' && e.data.task_id === taskIds.outOrg);
      const refresh = () => events.find(e => e.event === 'task:updated' && e.data.id === taskIds.outOrg);
      while (Date.now() < deadline && (!progress() || !refresh())) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(refresh());
      assert.ok(progress());
      assert.equal(progress()!.data.step_description, readable ? detail : undefined);
    }
  } finally {
    await close();
    await c.query('UPDATE tasks SET metadata = NULL WHERE id = $1', [taskIds.outOrg]);
    await c.query('DELETE FROM task_watchers WHERE task_id = $1', [taskIds.outOrg]);
  }
});

/** What a history line says, as it was answered: a value that is missing is not one that is null. */
const historyValues = (rows: Array<Record<string, any>>) => rows.map(({ action, field, old_value, new_value }) => ({ action, field, old_value, new_value }));

test('task history names only people a guest shares a room with across task, dashboard, MCP and Defty reads', async () => {
  const adminName = `Ada Admin ${run}`;
  const memberName = `Mo Member ${run}`;
  const missingName = `Former Person ${run}`;
  type ActivityCase = {
    action: string;
    field: string | null;
    old_value: string | null;
    new_value: string | null;
    guest_old: string | null;
    guest_new: string | null;
  };
  // Each batch has at most 5 rows so Defty tools with limit 5 return every row in it.
  const batches: ActivityCase[][] = [
    [
      { action: 'assigned', field: 'assignee_id', old_value: admin, new_value: member, guest_old: 'someone else', guest_new: member },
      { action: 'assigned', field: 'assignee_id', old_value: member, new_value: admin, guest_old: member, guest_new: 'someone else' },
      { action: 'agent_handoff_queued', field: 'assignee_id', old_value: null, new_value: looseAgent, guest_old: null, guest_new: 'someone else' },
      { action: 'agent_handoff_queued', field: 'assignee_id', old_value: null, new_value: member, guest_old: null, guest_new: member },
      { action: 'assigned', field: 'assignee_id', old_value: null, new_value: guest, guest_old: null, guest_new: guest },
    ],
    [
      { action: 'field_changed', field: 'assignee', old_value: adminName, new_value: memberName, guest_old: 'someone else', guest_new: memberName },
      { action: 'field_changed', field: 'assignee', old_value: memberName, new_value: adminName, guest_old: memberName, guest_new: 'someone else' },
      { action: 'field_changed', field: 'assignee', old_value: admin, new_value: member, guest_old: 'someone else', guest_new: member },
      { action: 'field_changed', field: 'assignee', old_value: member, new_value: admin, guest_old: member, guest_new: 'someone else' },
      { action: 'field_changed', field: 'assignee', old_value: missingName, new_value: null, guest_old: 'someone else', guest_new: null },
    ],
    [
      { action: 'added_an_assignee', field: null, old_value: null, new_value: admin, guest_old: null, guest_new: 'someone else' },
      { action: 'added_an_assignee', field: null, old_value: null, new_value: member, guest_old: null, guest_new: member },
      { action: 'added_an_assignee', field: null, old_value: null, new_value: guest, guest_old: null, guest_new: guest },
      { action: 'removed_an_assignee', field: null, old_value: admin, new_value: null, guest_old: 'someone else', guest_new: null },
      { action: 'removed_an_assignee', field: null, old_value: member, new_value: null, guest_old: member, guest_new: null },
    ],
    [
      { action: 'removed_an_assignee', field: null, old_value: guest, new_value: null, guest_old: guest, guest_new: null },
      { action: 'assigned', field: 'assignee_id', old_value: guest, new_value: null, guest_old: guest, guest_new: null },
      { action: 'field_changed', field: 'assignee', old_value: null, new_value: `Gus Guest ${run}`, guest_old: null, guest_new: `Gus Guest ${run}` },
      { action: 'status_changed', field: 'status', old_value: 'backlog', new_value: 'in_progress', guest_old: 'backlog', guest_new: 'in_progress' },
      { action: 'created', field: null, old_value: null, new_value: null, guest_old: null, guest_new: null },
    ],
  ];

  const pick = historyValues;

  const projectName = `gtv ${prefixOf(pIn)}`;
  for (const [batchIndex, batch] of batches.entries()) {
    const ids = batch.map(() => randomUUID());
    const storedExpected = [...batch].reverse().map(({ action, field, old_value, new_value }) => ({ action, field, old_value, new_value }));
    const guestExpected = [...batch].reverse().map(({ action, field, guest_old, guest_new }) => ({
      action, field, old_value: guest_old, new_value: guest_new,
    }));

    try {
      for (const [i, entry] of batch.entries()) {
        await c.query(
          `INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + ($9::int * interval '1 second'))`,
          [ids[i], org, taskIds.inOrg, admin, entry.action, entry.field, entry.old_value, entry.new_value, i + 1],
        );
      }

      const readAll = async (viewer: string, label: string, expected: typeof storedExpected) => {
        const actRes = await get(viewer, `/api/tasks/${taskIds.inOrg}/activity`);
        assert.equal(actRes.status, 200, `${label} GET activity status`);
        assert.deepEqual(pick(actRes.body), expected, `batch ${batchIndex} ${label} GET activity`);
        for (const row of actRes.body) assert.equal(row.user_name, adminName, `batch ${batchIndex} ${label} GET activity actor`);

        const dashRes = await get(viewer, '/api/dashboard');
        assert.equal(dashRes.status, 200, `${label} GET dashboard status`);
        const dashRows = (dashRes.body.recent_activity as Array<Record<string, any>>).filter((row) => row.task_id === taskIds.inOrg);
        assert.deepEqual(pick(dashRows), expected, `batch ${batchIndex} ${label} GET dashboard`);
        for (const row of dashRows) assert.equal(row.user_name, adminName, `batch ${batchIndex} ${label} GET dashboard actor`);

        const mcpRes = JSON.parse(text(await humanTaskGet({ task_id: taskIds.inOrg }, mcp(viewer))));
        const mcpRows = [...mcpRes.recent_activity].reverse();
        assert.deepEqual(pick(mcpRows), expected, `batch ${batchIndex} ${label} MCP task_get`);
        for (const row of mcpRows) assert.equal(row.user_name, adminName, `batch ${batchIndex} ${label} MCP actor`);

        const detail = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, viewer);
        assert.deepEqual(pick(detail.result.activity), expected, `batch ${batchIndex} ${label} Defty get_task_detail`);

        const progress = await executeToolCall('get_project_progress', { project_name: projectName }, org, viewer);
        assert.deepEqual(pick(progress.result.recent_activity), expected, `batch ${batchIndex} ${label} Defty get_project_progress`);
      };

      await readAll(guest, 'guest', guestExpected);
      for (const [viewer, label] of [[owner, 'owner'], [member, 'member'], [looseAgent, 'agent without membership']] as const) {
        await readAll(viewer, label, storedExpected);
      }

      // Defty asked by a member in a shared conversation with a guest vs without a guest.
      const withGuestDetail = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, member, guestRoom);
      assert.deepEqual(pick(withGuestDetail.result.activity), guestExpected, `batch ${batchIndex} shared with guest get_task_detail`);
      const withGuestProgress = await executeToolCall('get_project_progress', { project_name: projectName }, org, member, guestRoom);
      assert.deepEqual(pick(withGuestProgress.result.recent_activity), guestExpected, `batch ${batchIndex} shared with guest get_project_progress`);

      const noGuestDetail = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, member, memberRoom);
      assert.deepEqual(pick(noGuestDetail.result.activity), storedExpected, `batch ${batchIndex} shared without guest get_task_detail`);
      const noGuestProgress = await executeToolCall('get_project_progress', { project_name: projectName }, org, member, memberRoom);
      assert.deepEqual(pick(noGuestProgress.result.recent_activity), storedExpected, `batch ${batchIndex} shared without guest get_project_progress`);

      // Member calling get_user_activity still reads the stored values.
      const userAct = await executeToolCall('get_user_activity', { user_name: adminName }, org, member);
      const userRows = (userAct.result.recent_task_changes as Array<Record<string, any>>).filter((row) => String(row.task).includes(titleOf('inOrg')));
      assert.deepEqual(pick(userRows), storedExpected, `batch ${batchIndex} member get_user_activity`);
    } finally {
      await c.query('DELETE FROM task_activity WHERE id = ANY($1::text[])', [ids]);
    }
  }
});

test('the line about work handed to an agent names the agent to whoever sees it, and always who handed it over', async () => {
  const employee = randomUUID(), line = randomUUID();
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, trust_level)
    VALUES ($1, $2, $3, 'Lou Agent', $4, 'custom', 'test', true, true, $5, 'conservative')`, [employee, org, looseAgent, `lou-${run}`, owner]);
  try {
    // As the worker writes it (workers/handlers/agent-employee-task.ts).
    await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, new_value, acting_agent_employee_id)
      VALUES ($1, $2, $3, $4, 'agent_handoff_queued', 'assignee_id', $5, $6)`, [line, org, taskIds.inOrg, member, looseAgent, employee]);
    const read = async (viewer: string) => {
      const row = (await get(viewer, `/api/tasks/${taskIds.inOrg}/activity`)).body.find((one: { id: string }) => one.id === line);
      return [row.user_name, row.new_value, row.acting_agent_employee_id, row.agent_employee_name];
    };
    assert.deepEqual(await read(member), [`Mo Member ${run}`, looseAgent, employee, 'Lou Agent']);
    assert.deepEqual(await read(guest), [`Mo Member ${run}`, 'someone else', null, null]);
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestRoom, looseAgent]);
    assert.deepEqual(await read(guest), [`Mo Member ${run}`, looseAgent, employee, 'Lou Agent']);
    // What an agent did itself keeps its name for everyone who sees the task.
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestRoom, looseAgent]);
    await c.query(`UPDATE task_activity SET action = 'agent_progress', field = NULL, new_value = 'Half way' WHERE id = $1`, [line]);
    assert.deepEqual(await read(guest), [`Mo Member ${run}`, 'Half way', employee, 'Lou Agent']);
  } finally {
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestRoom, looseAgent]);
    await c.query('DELETE FROM task_activity WHERE id = $1', [line]);
    await c.query('DELETE FROM agent_employees WHERE id = $1', [employee]);
  }
});

test('Defty names in a shared conversation only the people everyone in it sees', async () => {
  const second = randomUUID(), sideRoom = randomUUID();
  const lines = [admin, looseAgent, member, second].map((person) => ({ id: randomUUID(), person }));
  await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
    [second, `gtv-${run}-${second}@test.local`, `Gia Guest ${run}`]);
  try {
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'guest', true)`, [org, second]);
    await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'gtv side room', 'private', $3)`, [sideRoom, org, owner]);
    // Both guests are in the conversation. Only the second one shares a room with the admin, only the first one with the agent.
    for (const [room, user] of [[guestRoom, second], [sideRoom, second], [sideRoom, admin], [archivedRoom, looseAgent]]) {
      await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
    }
    for (const [i, line] of lines.entries()) {
      await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, new_value, created_at)
        VALUES ($1, $2, $3, $4, 'added_an_assignee', $5, now() + ($6::int * interval '1 second'))`, [line.id, org, taskIds.inOrg, owner, line.person, i + 1]);
    }
    const told = async (viewer: string, room?: string) => {
      const detail = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, viewer, room);
      const progress = await executeToolCall('get_project_progress', { project_name: `gtv ${prefixOf(pIn)}` }, org, viewer, room);
      const values = [detail.result.activity, progress.result.recent_activity]
        .map((rows: Array<Record<string, any>>) => rows.filter((row) => row.action === 'added_an_assignee').map((row) => row.new_value).reverse());
      assert.deepEqual(values[0], values[1], 'both tools say the same');
      return values[0];
    };
    assert.deepEqual(await told(guest), ['someone else', looseAgent, member, second], 'the first guest alone');
    assert.deepEqual(await told(second), [admin, 'someone else', member, second], 'the second guest alone');
    for (const viewer of [member, guest, second]) {
      assert.deepEqual(await told(viewer, guestRoom), ['someone else', 'someone else', member, second], 'everyone in the conversation');
    }
  } finally {
    await c.query('DELETE FROM task_activity WHERE id = ANY($1::text[])', [lines.map((line) => line.id)]);
    await c.query('DELETE FROM space_members WHERE user_id = $1 OR space_id = $2 OR (space_id = $3 AND user_id = $4)', [second, sideRoom, archivedRoom, looseAgent]);
    await c.query('DELETE FROM spaces WHERE id = $1', [sideRoom]);
    await c.query('DELETE FROM org_members WHERE user_id = $1', [second]);
    await c.query('DELETE FROM users WHERE id = $1', [second]);
  }
});

test('a failed task hand-over line names the agent only to readers who see it, while self-written failed progress keeps its text', async () => {
  const employee = randomUUID(), selfLine = randomUUID();
  const namedText = 'Lou Agent could not be told about this task. Try again.';
  const unnamedText = 'An agent could not be told about this task. Try again.';
  const selfText = 'Tests failed on step 2';
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, trust_level)
    VALUES ($1, $2, $3, 'Lou Agent', $4, 'custom', 'test', true, true, $5, 'conservative')`, [employee, org, looseAgent, `lou-fail-${run}`, owner]);
  await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [looseAgent, taskIds.inOrg]);
  try {
    await showFailedTaskHandOver({ taskId: taskIds.inOrg, orgId: org, employeeId: employee, assignedBy: member, assignmentRevisionId: `rev-hist-${run}` });
    await c.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value, acting_agent_employee_id, created_at)
      VALUES ($1, $2, $3, NULL, 'agent_progress', 'progress', 'failed', $4, $5, now() + interval '1 second')`,
    [selfLine, org, taskIds.inOrg, selfText, employee]);

    const readSurfaces = async (viewer: string, label: string, expectedText: string, expectedAgent: [string | null, string | null], selfAgent: [string | null, string | null]) => {
      const actRes = await get(viewer, `/api/tasks/${taskIds.inOrg}/activity`);
      assert.equal(actRes.status, 200, `${label} GET activity status`);
      const handoverRow = actRes.body.find((row: any) => row.action === 'agent_progress' && row.id !== selfLine);
      const selfRow = actRes.body.find((row: any) => row.id === selfLine);
      assert.ok(handoverRow, `${label} GET activity has failed hand-over row`);
      assert.equal(handoverRow.old_value, 'failed', `${label} GET activity old_value`);
      assert.equal(handoverRow.new_value, expectedText, `${label} GET activity new_value`);
      assert.deepEqual([handoverRow.acting_agent_employee_id, handoverRow.agent_employee_name], expectedAgent, `${label} GET activity agent fields`);
      assert.equal(selfRow.old_value, 'failed', `${label} GET activity self old_value`);
      assert.equal(selfRow.new_value, selfText, `${label} GET activity self new_value`);
      assert.deepEqual([selfRow.acting_agent_employee_id, selfRow.agent_employee_name], selfAgent, `${label} GET activity self agent fields`);

      const dashRes = await get(viewer, '/api/dashboard');
      assert.equal(dashRes.status, 200, `${label} GET dashboard status`);
      const dashRows = (dashRes.body.recent_activity as Array<Record<string, any>>)
        .filter((row) => row.task_id === taskIds.inOrg && row.action === 'agent_progress');
      assert.equal(dashRows.find((row) => row.id !== selfLine)?.new_value, expectedText, `${label} GET dashboard new_value`);
      assert.equal(dashRows.find((row) => row.id === selfLine)?.new_value, selfText, `${label} GET dashboard self new_value`);

      const mcpRes = JSON.parse(text(await humanTaskGet({ task_id: taskIds.inOrg }, mcp(viewer))));
      const mcpRows = (mcpRes.recent_activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress');
      assert.equal(mcpRows.find((row) => row.id !== selfLine)?.new_value, expectedText, `${label} MCP task_get new_value`);
      assert.equal(mcpRows.find((row) => row.id === selfLine)?.new_value, selfText, `${label} MCP task_get self new_value`);

      const detail = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, viewer);
      const detailRows = (detail.result.activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress');
      assert.deepEqual(detailRows.map((row) => row.new_value), [selfText, expectedText], `${label} Defty get_task_detail`);

      const progress = await executeToolCall('get_project_progress', { project_name: `gtv ${prefixOf(pIn)}` }, org, viewer);
      const progressRows = (progress.result.recent_activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress');
      assert.deepEqual(progressRows.map((row) => row.new_value), [selfText, expectedText], `${label} Defty get_project_progress`);
    };

    // Agent in none of the guest's rooms.
    await readSurfaces(guest, 'guest hidden agent', unnamedText, [null, null], [employee, 'Lou Agent']);
    await readSurfaces(owner, 'owner', namedText, [employee, 'Lou Agent'], [employee, 'Lou Agent']);
    await readSurfaces(member, 'member', namedText, [employee, 'Lou Agent'], [employee, 'Lou Agent']);

    // Defty asked by a member in a conversation shared with the guest vs without the guest.
    const sharedWithGuest = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, member, guestRoom);
    assert.deepEqual(
      (sharedWithGuest.result.activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress').map((row) => row.new_value),
      [selfText, unnamedText],
      'Defty in room shared with guest',
    );
    const sharedWithoutGuest = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, member, memberRoom);
    assert.deepEqual(
      (sharedWithoutGuest.result.activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress').map((row) => row.new_value),
      [selfText, namedText],
      'Defty in room without guest',
    );

    // Agent joins a room of the guest: guest and shared Defty now read the stored name.
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestRoom, looseAgent]);
    await readSurfaces(guest, 'guest visible agent', namedText, [employee, 'Lou Agent'], [employee, 'Lou Agent']);
    const sharedVisible = await executeToolCall('get_task_detail', { task_identifier: taskIds.inOrg }, org, member, guestRoom);
    assert.deepEqual(
      (sharedVisible.result.activity as Array<Record<string, any>>).filter((row) => row.action === 'agent_progress').map((row) => row.new_value),
      [selfText, namedText],
      'Defty in room with guest after agent joined',
    );

    // Out of the guest's rooms again, its line reads like the one without a name, and it has another name since.
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestRoom, looseAgent]);
    await c.query(`UPDATE task_activity SET new_value = $2 WHERE task_id = $1 AND action = 'agent_progress' AND id <> $3`, [taskIds.inOrg, unnamedText, selfLine]);
    await c.query(`UPDATE agent_employees SET name = 'Lou Later' WHERE id = $1`, [employee]);
    await readSurfaces(guest, 'guest, agent called "An agent"', unnamedText, [null, null], [employee, 'Lou Later']);
    await readSurfaces(member, 'member, agent called "An agent"', unnamedText, [employee, 'Lou Later'], [employee, 'Lou Later']);
    await c.query(`UPDATE task_activity SET new_value = $2 WHERE task_id = $1 AND action = 'agent_progress' AND id <> $3`, [taskIds.inOrg, namedText, selfLine]);

    // Agent row deleted afterwards: guest gets text without a name, member keeps the stored line.
    await c.query('DELETE FROM agent_employees WHERE id = $1', [employee]);
    const { rows: [left] } = await c.query('SELECT acting_agent_employee_id AS id FROM task_activity WHERE id = $1', [selfLine]);
    await readSurfaces(guest, 'guest after agent deleted', unnamedText, [null, null], [left.id, null]);
    await readSurfaces(member, 'member after agent deleted', namedText, [left.id, null], [left.id, null]);
  } finally {
    await c.query('UPDATE tasks SET assignee_id = NULL WHERE id = $1', [taskIds.inOrg]);
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestRoom, looseAgent]);
    await c.query(`DELETE FROM task_activity WHERE task_id = $1 AND action = 'agent_progress'`, [taskIds.inOrg]);
    await c.query('DELETE FROM agent_employees WHERE id = $1', [employee]);
  }
});

test('live task hand-over events name the agent only to readers who see it', async () => {
  const employee = randomUUID();
  const namedFailed = 'Lou Agent could not be told about this task. Try again.';
  const unnamedFailed = 'An agent could not be told about this task. Try again.';
  const namedQueued = 'Task queued for Lou Agent';
  const unnamedQueued = 'Task queued for an agent';
  await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, trust_level)
    VALUES ($1, $2, $3, 'Lou Agent', $4, 'custom', 'test', true, true, $5, 'conservative')`, [employee, org, looseAgent, `lou-live-${run}`, owner]);
  await c.query(`UPDATE tasks SET assignee_id = $1 WHERE id = $2`, [looseAgent, taskIds.inOrg]);
  const { open, close } = await liveSockets();
  try {
    const guestEvents = await open(guest);
    const memberEvents = await open(member);
    const waitFor = async (status: string) => {
      const find = (events: typeof guestEvents) => events.find((e) => e.event === 'task:agent_progress' && e.data?.task_id === taskIds.inOrg && e.data?.status === status);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (!find(guestEvents) || !find(memberEvents))) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { guestEvent: find(guestEvents), memberEvent: find(memberEvents) };
    };

    // Agent in none of the guest's rooms.
    await showFailedTaskHandOver({ taskId: taskIds.inOrg, orgId: org, employeeId: employee, assignedBy: member, assignmentRevisionId: `live-1-${run}` });
    const failedHidden = await waitFor('failed');
    assert.ok(failedHidden.guestEvent && failedHidden.memberEvent, 'both receive failed hand-over event');
    assert.equal(failedHidden.memberEvent!.data.step_description, namedFailed);
    assert.equal(failedHidden.memberEvent!.data.agent_employee_id, employee);
    assert.equal(failedHidden.guestEvent!.data.step_description, unnamedFailed);
    assert.equal(failedHidden.guestEvent!.data.agent_employee_id, null);

    guestEvents.length = 0;
    memberEvents.length = 0;
    await handleAgentEmployeeTask({
      id: randomUUID(),
      name: 'agent-employee-task',
      data: { taskId: taskIds.inOrg, orgId: org, employeeId: employee, assignedBy: member, assignmentRevisionId: `live-1-${run}` },
    } as any);
    const queuedHidden = await waitFor('queued');
    assert.ok(queuedHidden.guestEvent && queuedHidden.memberEvent, 'both receive queued hand-over event');
    assert.equal(queuedHidden.memberEvent!.data.step_description, namedQueued);
    assert.equal(queuedHidden.memberEvent!.data.agent_employee_id, employee);
    assert.equal(queuedHidden.guestEvent!.data.step_description, unnamedQueued);
    assert.equal(queuedHidden.guestEvent!.data.agent_employee_id, null);

    // Agent joins a room of the guest: both receive the agent's name and id.
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestRoom, looseAgent]);
    guestEvents.length = 0;
    memberEvents.length = 0;
    await showFailedTaskHandOver({ taskId: taskIds.inOrg, orgId: org, employeeId: employee, assignedBy: member, assignmentRevisionId: `live-2-${run}` });
    const failedVisible = await waitFor('failed');
    assert.ok(failedVisible.guestEvent && failedVisible.memberEvent, 'both receive failed hand-over event when agent is visible');
    assert.equal(failedVisible.memberEvent!.data.step_description, namedFailed);
    assert.equal(failedVisible.memberEvent!.data.agent_employee_id, employee);
    assert.equal(failedVisible.guestEvent!.data.step_description, namedFailed);
    assert.equal(failedVisible.guestEvent!.data.agent_employee_id, employee);

    guestEvents.length = 0;
    memberEvents.length = 0;
    await handleAgentEmployeeTask({
      id: randomUUID(),
      name: 'agent-employee-task',
      data: { taskId: taskIds.inOrg, orgId: org, employeeId: employee, assignedBy: member, assignmentRevisionId: `live-2-${run}` },
    } as any);
    const queuedVisible = await waitFor('queued');
    assert.ok(queuedVisible.guestEvent && queuedVisible.memberEvent, 'both receive queued hand-over event when agent is visible');
    assert.equal(queuedVisible.memberEvent!.data.step_description, namedQueued);
    assert.equal(queuedVisible.memberEvent!.data.agent_employee_id, employee);
    assert.equal(queuedVisible.guestEvent!.data.step_description, namedQueued);
    assert.equal(queuedVisible.guestEvent!.data.agent_employee_id, employee);
  } finally {
    await close();
    await c.query('UPDATE tasks SET assignee_id = NULL WHERE id = $1', [taskIds.inOrg]);
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestRoom, looseAgent]);
    await c.query(`DELETE FROM task_activity WHERE task_id = $1 AND action IN ('agent_progress', 'agent_handoff_queued')`, [taskIds.inOrg]);
    await c.query('DELETE FROM agent_actions WHERE org_id = $1 AND agent_employee_id = $2', [org, employee]);
    await c.query('DELETE FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2', [org, employee]);
    await c.query('DELETE FROM agent_employees WHERE id = $1', [employee]);
  }
});
