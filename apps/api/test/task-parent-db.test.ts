import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { parseCsvMatrix } from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { PROJECT_DELETED } from '../src/lib/deleted-project.js';
import { INVALID_TASK_PARENT } from '../src/lib/task-parent.js';
import { spawnNextRecurringTaskIfNeeded } from '../src/lib/task-recurrence-service.js';
import { humanTaskUpdate, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupSocket } from '../src/socket.js';

const connect = async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
};

const run = randomUUID().slice(0, 8);
const org = randomUUID();
const otherOrg = randomUUID();
const owner = randomUUID();
const member = randomUUID();
const colleague = randomUUID();
const guest = randomUUID();
const outsider = randomUUID();
const agentUser = randomUUID();
const agentEmployee = randomUUID();
const projA = randomUUID();
const projB = randomUUID();
const guestProj = randomUUID();
const deletedProj = randomUUID();
const hiddenDeletedProj = randomUUID();
const otherProj = randomUUID();
const guestSpace = randomUUID();

let c: pg.Client;
let seq = 0;

function appFor(userId: string, orgId = org, role = 'member') {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { id: userId, org_id: orgId, email: `${userId}@parent.test`, role, sid: 's' } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/projects', projectRoutes);
  app.route('/api/task-imports', taskImportRoutes);
  return app;
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  opts: { user?: string; orgId?: string; role?: string; key?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (opts.key) headers['Idempotency-Key'] = opts.key;
  const res = await appFor(opts.user ?? member, opts.orgId ?? org, opts.role ?? 'member').request(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, raw: text };
}

async function seedTask(
  title: string,
  extra: {
    id?: string;
    orgId?: string;
    projectId?: string;
    createdBy?: string;
    assigneeId?: string | null;
    parentTaskId?: string | null;
    status?: string;
    isDeleted?: boolean;
    recurrence?: string | null;
    dueDate?: string | null;
    metadata?: Record<string, unknown> | null;
    sortOrder?: number;
  } = {},
) {
  const id = extra.id ?? randomUUID();
  const targetOrg = extra.orgId ?? org;
  const targetProj = extra.projectId ?? projA;
  seq += 1;
  await c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id, parent_task_id, is_deleted, recurrence, due_date, metadata, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      targetOrg,
      targetProj,
      seq,
      title,
      extra.status ?? 'todo',
      extra.createdBy ?? owner,
      extra.assigneeId ?? null,
      extra.parentTaskId ?? null,
      extra.isDeleted ?? false,
      extra.recurrence ?? null,
      extra.dueDate ?? null,
      extra.metadata ? JSON.stringify(extra.metadata) : null,
      extra.sortOrder ?? seq,
    ],
  );
  return id;
}

const taskRow = async (id: string) => {
  const { rows } = await c.query(
    'SELECT id, title, status, priority, parent_task_id, is_deleted, metadata, recurrence_source_id FROM tasks WHERE id = $1',
    [id],
  );
  return rows[0] as {
    id: string;
    title: string;
    status: string;
    priority: string;
    parent_task_id: string | null;
    is_deleted: boolean;
    metadata: Record<string, unknown> | null;
    recurrence_source_id: string | null;
  };
};

const activityRows = async (taskId: string) =>
  (await c.query(
    'SELECT action, field, old_value, new_value FROM task_activity WHERE task_id = $1 ORDER BY created_at, id',
    [taskId],
  )).rows as Array<{ action: string; field: string | null; old_value: string | null; new_value: string | null }>;

const taskJobsCount = async (taskId: string) =>
  Number((await c.query(
    `SELECT count(*)::int AS n FROM job_queue WHERE data->>'taskId' = $1 OR data->>'task_id' = $1`,
    [taskId],
  )).rows[0].n);

async function waitForBlockedBy(blockerPid: number, expectedCount: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const { rows } = await c.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
      [blockerPid],
    );
    if (Number(rows[0].n) >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${expectedCount} backend(s) to block on pid ${blockerPid}`);
}

/**
 * Acquires the workspace parent hierarchy advisory lock on an independent client,
 * runs `setup` inside that open tx (optional mutations), launches `actions`, waits
 * for `expectedBlocked` backends to queue on the advisory lock, then finishes the
 * blocker transaction (`COMMIT` or `ROLLBACK`).
 */
async function withParentLockBarrier<T>(
  targetOrg: string,
  expectedBlocked: number,
  actions: () => Promise<T>,
  options: {
    beforeRelease?: (blocker: pg.Client) => Promise<void>;
    finish?: 'COMMIT' | 'ROLLBACK';
  } = {},
): Promise<T> {
  const blocker = await connect();
  let ended = false;
  try {
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`task-parent:${targetOrg}`]);
    if (options.beforeRelease) await options.beforeRelease(blocker);
    const pending = actions();
    await waitForBlockedBy(Number(pid), expectedBlocked);
    await blocker.query(options.finish ?? 'COMMIT');
    ended = true;
    return await pending;
  } finally {
    if (!ended) await blocker.query('ROLLBACK').catch(() => undefined);
    await blocker.end();
  }
}

before(async () => {
  c = await connect();
  await c.query(
    `INSERT INTO orgs (id, name, slug) VALUES ($1, 'Parent Test', $2), ($3, 'Other Org', $4)`,
    [org, `parent-a-${run}`, otherOrg, `parent-b-${run}`],
  );
  for (const [id, name, kind] of [
    [owner, 'Owner', 'human'],
    [member, 'Member', 'human'],
    [colleague, 'Colleague', 'human'],
    [guest, 'Guest', 'human'],
    [outsider, 'Outsider', 'human'],
    [agentUser, 'Bot', 'agent'],
  ] as const) {
    await c.query(
      `INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`,
      [id, `${id}@parent.test`, name, kind, kind === 'agent'],
    );
  }
  for (const [orgId, userId, role] of [
    [org, owner, 'owner'],
    [org, member, 'member'],
    [org, colleague, 'member'],
    [org, guest, 'guest'],
    [org, agentUser, 'member'],
    [otherOrg, outsider, 'owner'],
  ] as const) {
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), orgId, userId, role],
    );
  }
  await c.query(
    `INSERT INTO projects (id, org_id, name, prefix, task_counter, is_deleted) VALUES
      ($1, $7, 'Alpha', 'ALP', 1000, false),
      ($2, $7, 'Beta', 'BET', 1000, false),
      ($3, $7, 'Guest Proj', 'GUE', 1000, false),
      ($4, $7, 'Deleted Proj', 'DEL', 1000, true),
      ($5, $7, 'Hidden Deleted', 'HDL', 1000, true),
      ($6, $8, 'Other Proj', 'OTH', 1000, false)`,
    [projA, projB, guestProj, deletedProj, hiddenDeletedProj, otherProj, org, otherOrg],
  );
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`,
    [guestSpace, org, `guest-space-${run}`, owner],
  );
  await c.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
    [randomUUID(), guestSpace, guest, randomUUID(), owner],
  );
  await c.query(
    `INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3), ($4, $5, $6)`,
    [randomUUID(), guestProj, guestSpace, randomUUID(), deletedProj, guestSpace],
  );
  await c.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, project_ids)
     VALUES ($1, $2, $3, 'Bot', $4, 'custom', 'test', true, true, $5, $6)`,
    [agentEmployee, org, agentUser, `bot-${run}`, owner, [projA, projB]],
  );
  await c.query('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [agentEmployee, agentUser]);
});

after(async () => {
  try {
    await c.query('UPDATE users SET agent_employee_id = NULL WHERE id = $1', [agentUser]);
    for (const statement of [
      `DELETE FROM job_queue WHERE org_id = ANY($1::text[]) OR data->>'orgId' = ANY($1::text[])`,
      'DELETE FROM native_create_requests WHERE org_id = ANY($1::text[])',
      'DELETE FROM task_imports WHERE org_id = ANY($1::text[])',
      'DELETE FROM audit_log WHERE org_id = ANY($1::text[])',
      'DELETE FROM notifications WHERE org_id = ANY($1::text[])',
      'DELETE FROM task_activity WHERE org_id = ANY($1::text[])',
      'DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))',
      'DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))',
      'DELETE FROM tasks WHERE org_id = ANY($1::text[])',
      'DELETE FROM messages WHERE org_id = ANY($1::text[])',
      'DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))',
      'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))',
      'DELETE FROM spaces WHERE org_id = ANY($1::text[])',
      'DELETE FROM agent_employees WHERE org_id = ANY($1::text[])',
      'DELETE FROM projects WHERE org_id = ANY($1::text[])',
      'DELETE FROM org_members WHERE org_id = ANY($1::text[])',
      'DELETE FROM orgs WHERE id = ANY($1::text[])',
    ]) {
      await c.query(statement, [[org, otherOrg]]);
    }
    await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner, member, colleague, guest, outsider, agentUser]]);
  } finally {
    await c.end();
    await closeDb();
  }
});

test('PATCH rejects direct self-parent and reciprocal 2-hop cycles without partial writes or history', { timeout: 30_000 }, async () => {
  const a = await seedTask('Self A');
  const b = await seedTask('Reciprocal B');

  const selfRes = await req('PATCH', `/api/tasks/${a}`, { title: 'Mutated Self A', parent_task_id: a });
  assert.equal(selfRes.status, 400);
  assert.deepEqual(selfRes.body, INVALID_TASK_PARENT);
  assert.equal((await taskRow(a)).title, 'Self A');
  assert.equal((await taskRow(a)).parent_task_id, null);
  assert.deepEqual(await activityRows(a), []);

  const linkBA = await req('PATCH', `/api/tasks/${b}`, { parent_task_id: a });
  assert.equal(linkBA.status, 200, linkBA.raw);
  assert.equal((await taskRow(b)).parent_task_id, a);

  const reciprocal = await req('PATCH', `/api/tasks/${a}`, { status: 'in_progress', parent_task_id: b });
  assert.equal(reciprocal.status, 400);
  assert.deepEqual(reciprocal.body, INVALID_TASK_PARENT);
  assert.equal((await taskRow(a)).parent_task_id, null);
  assert.equal((await taskRow(a)).status, 'todo');
  assert.deepEqual(await activityRows(a), []);
  assert.equal(await taskJobsCount(a), 0);
});

test('PATCH rejects cycles deeper than 6 hops without leaking path IDs', { timeout: 30_000 }, async () => {
  const chain: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    chain.push(await seedTask(`Deep ${i}`, { parentTaskId: i === 0 ? null : chain[i - 1]! }));
  }
  const root = chain[0]!;
  const leaf = chain[7]!;

  const res = await req('PATCH', `/api/tasks/${root}`, { parent_task_id: leaf });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, INVALID_TASK_PARENT);
  for (const id of chain) assert.equal(res.raw.includes(id), false);
  assert.equal((await taskRow(root)).parent_task_id, null);
});

test('legacy loops allow omission edits and detach/repair via null or blank string while rejecting new links', { timeout: 30_000 }, async () => {
  const l1 = await seedTask('Legacy 1');
  const l2 = await seedTask('Legacy 2', { parentTaskId: l1 });
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [l2, l1]);

  const selfLoop = await seedTask('Legacy Self');
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $1', [selfLoop]);

  const fresh = await seedTask('Fresh Outside');

  // Omission does nothing and lets ordinary edits succeed.
  const editTitle = await req('PATCH', `/api/tasks/${l1}`, { title: 'Legacy 1 Edited' });
  assert.equal(editTitle.status, 200, editTitle.raw);
  assert.equal((await taskRow(l1)).title, 'Legacy 1 Edited');

  // Linking another task or re-confirming the corrupt parent fails with 400.
  assert.deepEqual(await req('PATCH', `/api/tasks/${fresh}`, { parent_task_id: l1 }).then((r) => [r.status, r.body]), [400, INVALID_TASK_PARENT]);
  assert.deepEqual(await req('PATCH', `/api/tasks/${l1}`, { parent_task_id: l2 }).then((r) => [r.status, r.body]), [400, INVALID_TASK_PARENT]);

  // Detach with null repairs the legacy 2-cycle without traversal.
  const repair = await req('PATCH', `/api/tasks/${l1}`, { parent_task_id: null });
  assert.equal(repair.status, 200, repair.raw);
  assert.equal((await taskRow(l1)).parent_task_id, null);
  const attachAfterRepair = await req('PATCH', `/api/tasks/${fresh}`, { parent_task_id: l2 });
  assert.equal(attachAfterRepair.status, 200, attachAfterRepair.raw);

  // Detach with normalized empty string repairs legacy self-loop without traversal.
  const blankRepair = await req('PATCH', `/api/tasks/${selfLoop}`, { parent_task_id: '   ' });
  assert.equal(blankRepair.status, 200, blankRepair.raw);
  assert.equal((await taskRow(selfLoop)).parent_task_id, null);
});

test('valid same-org cross-project moves succeed and non-root placement with after_task_id stays refused', { timeout: 30_000 }, async () => {
  const parentInA = await seedTask('Parent A', { projectId: projA });
  const childInB = await seedTask('Child B', { projectId: projB });
  const rootAnchorInB = await seedTask('Root Anchor B', { projectId: projB, status: 'todo' });
  const siblingInB = await seedTask('Sibling B', { projectId: projB, status: 'todo' });

  const moved = await req('PATCH', `/api/tasks/${childInB}`, { parent_task_id: parentInA });
  assert.equal(moved.status, 200, moved.raw);
  assert.equal((await taskRow(childInB)).parent_task_id, parentInA);

  const nonRootPlace = await req('PATCH', `/api/tasks/${siblingInB}`, {
    parent_task_id: parentInA,
    after_task_id: rootAnchorInB,
  });
  assert.equal(nonRootPlace.status, 409);
  assert.equal(nonRootPlace.body.code, 'TASK_STALE');
  assert.equal((await taskRow(siblingInB)).parent_task_id, null);

  // Detaching to root with after_task_id succeeds.
  const detachPlace = await req('PATCH', `/api/tasks/${childInB}`, {
    parent_task_id: null,
    after_task_id: rootAnchorInB,
  });
  assert.equal(detachPlace.status, 200, detachPlace.raw);
  assert.equal((await taskRow(childInB)).parent_task_id, null);
});

test('hidden, soft-deleted, and cross-org ancestors block cycles silently; subtree is unique and masks hidden middle', { timeout: 30_000 }, async () => {
  // Hidden middle (restricted to colleague)
  const root = await seedTask('Visible Root', { projectId: guestProj, createdBy: owner });
  const hiddenMid = await seedTask('Secret Middle', {
    projectId: guestProj,
    createdBy: colleague,
    parentTaskId: root,
    metadata: { visibility: 'restricted', visible_user_ids: [colleague] },
  });
  const leaf = await seedTask('Visible Leaf', { projectId: guestProj, createdBy: owner, parentTaskId: hiddenMid });

  const cycleViaHidden = await req('PATCH', `/api/tasks/${root}`, { parent_task_id: leaf }, { user: member });
  assert.equal(cycleViaHidden.status, 400);
  assert.deepEqual(cycleViaHidden.body, INVALID_TASK_PARENT);
  assert.equal(cycleViaHidden.raw.includes(hiddenMid), false);
  assert.equal(cycleViaHidden.raw.includes('Secret Middle'), false);

  // Subtree hides middle and reattaches visible grandchild to root at depth 0
  const subHidden = await req('GET', `/api/tasks/${root}/subtree`, undefined, { user: guest });
  assert.equal(subHidden.status, 200, subHidden.raw);
  const subRows = subHidden.body.subtasks as Array<{ id: string; parent_task_id: string | null; depth: number }>;
  assert.deepEqual(subRows.map((r) => ({ id: r.id, parent_task_id: r.parent_task_id, depth: r.depth })), [
    { id: leaf, parent_task_id: root, depth: 0 },
  ]);

  // Soft-deleted middle
  const dRoot = await seedTask('DelMid Root');
  const dMid = await seedTask('DelMid Gone', { parentTaskId: dRoot, isDeleted: true });
  const dLeaf = await seedTask('DelMid Leaf', { parentTaskId: dMid });
  const cycleViaDeleted = await req('PATCH', `/api/tasks/${dRoot}`, { parent_task_id: dLeaf });
  assert.equal(cycleViaDeleted.status, 400);
  assert.deepEqual(cycleViaDeleted.body, INVALID_TASK_PARENT);

  // Cross-org continuation
  const foreignRoot = await seedTask('Foreign Root', { orgId: otherOrg, projectId: otherProj, createdBy: outsider });
  const brokenLocal = await seedTask('Broken Local', { parentTaskId: foreignRoot });
  const victim = await seedTask('Victim');
  const crossOrgRefuse = await req('PATCH', `/api/tasks/${victim}`, { parent_task_id: brokenLocal });
  assert.equal(crossOrgRefuse.status, 400);
  assert.deepEqual(crossOrgRefuse.body, INVALID_TASK_PARENT);

  // Legacy cycle subtree never repeats root or duplicates IDs
  const cycRoot = await seedTask('Cycle Root');
  const cyc1 = await seedTask('Cycle 1', { parentTaskId: cycRoot });
  const cyc2 = await seedTask('Cycle 2', { parentTaskId: cyc1 });
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [cyc2, cycRoot]);
  const cycSub = await req('GET', `/api/tasks/${cycRoot}/subtree`);
  assert.equal(cycSub.status, 200, cycSub.raw);
  const cycList = cycSub.body.subtasks as Array<{ id: string; depth: number }>;
  assert.deepEqual(cycList.map((r) => [r.id, r.depth]), [[cyc1, 0], [cyc2, 1]]);

  const selfRoot = await seedTask('Self Subtree');
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $1', [selfRoot]);
  const selfSub = await req('GET', `/api/tasks/${selfRoot}/subtree`);
  assert.equal(selfSub.status, 200);
  assert.deepEqual(selfSub.body.subtasks, []);
});

test('all 3 create endpoints enforce parent ancestry, normalize blank parents, and preserve idempotent replay', { timeout: 30_000 }, async () => {
  const goodParent = await seedTask('Good Parent', { projectId: projA });
  const badLoop = await seedTask('Bad Loop', { projectId: projA });
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $1', [badLoop]);

  const endpoints = [
    { name: 'POST /api/tasks', path: '/api/tasks', body: (parent: string | null) => ({ project_id: projB, title: 'Sub 1', parent_task_id: parent }) },
    { name: 'POST /api/tasks/project/:id', path: `/api/tasks/project/${projB}`, body: (parent: string | null) => ({ title: 'Sub 2', parent_task_id: parent }) },
    { name: 'POST /api/projects/:id/tasks', path: `/api/projects/${projB}/tasks`, body: (parent: string | null) => ({ title: 'Sub 3', parent_task_id: parent }) },
  ] as const;

  for (const ep of endpoints) {
    const beforeCounter = Number((await c.query('SELECT task_counter FROM projects WHERE id = $1', [projB])).rows[0].task_counter);
    const failKey = `fail-${randomUUID()}`;
    const refused = await req('POST', ep.path, ep.body(badLoop), { key: failKey });
    assert.equal(refused.status, 400, `${ep.name}: ${refused.raw}`);
    assert.deepEqual(refused.body, INVALID_TASK_PARENT);
    const afterFailCounter = Number((await c.query('SELECT task_counter FROM projects WHERE id = $1', [projB])).rows[0].task_counter);
    assert.equal(afterFailCounter, beforeCounter, `${ep.name} must not bump task_counter on failed create`);

    // Blank parent creates a root task without traversal.
    const blank = await req('POST', ep.path, ep.body('   '));
    assert.equal(blank.status, 201, `${ep.name}: ${blank.raw}`);
    assert.equal(blank.body.parent_task_id, null);

    // Valid parent + idempotent replay returns the exact same task without duplicating.
    const key = `ok-${randomUUID()}`;
    const first = await req('POST', ep.path, ep.body(goodParent), { key });
    assert.equal(first.status, 201, `${ep.name}: ${first.raw}`);
    assert.equal(first.body.parent_task_id, goodParent);

    const replay = await req('POST', ep.path, ep.body(goodParent), { key });
    assert.equal(replay.status, 201, `${ep.name} replay: ${replay.raw}`);
    assert.equal(replay.body.id, first.body.id);

    const conflict = await req('POST', ep.path, { ...ep.body(goodParent), title: 'Different' }, { key });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');
  }

  // Repairing the corrupt parent allows retrying with the same previously failed Idempotency-Key.
  const retryKey = `retry-${randomUUID()}`;
  const firstFail = await req('POST', '/api/tasks', { project_id: projB, title: 'Retry Sub', parent_task_id: badLoop }, { key: retryKey });
  assert.equal(firstFail.status, 400);
  assert.equal((await req('PATCH', `/api/tasks/${badLoop}`, { parent_task_id: null })).status, 200);
  const afterRepair = await req('POST', '/api/tasks', { project_id: projB, title: 'Retry Sub', parent_task_id: badLoop }, { key: retryKey });
  assert.equal(afterRepair.status, 201, afterRepair.raw);
  assert.equal(afterRepair.body.parent_task_id, badLoop);
});

test('recurrence drops corrupt inherited parent while preserving restrictions, keeps valid parent, and never takes hierarchy lock', { timeout: 30_000 }, async () => {
  const loopA = await seedTask('Rec Loop A');
  const loopB = await seedTask('Rec Loop B', { parentTaskId: loopA });
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [loopB, loopA]);

  const corruptRecurring = await seedTask('Restricted Corrupt Weekly', {
    createdBy: owner,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: loopA,
    metadata: { visibility: 'restricted', visible_user_ids: [colleague] },
  });

  const closed = await req('PATCH', `/api/tasks/${corruptRecurring}`, { status: 'done' }, { user: owner, role: 'owner' });
  assert.equal(closed.status, 200, closed.raw);
  const copies = (await c.query(
    'SELECT id, parent_task_id, metadata FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
    [corruptRecurring],
  )).rows as Array<{ id: string; parent_task_id: string | null; metadata: { visibility?: string; visible_user_ids?: string[] } | null }>;
  assert.equal(copies.length, 1);
  assert.equal(copies[0]!.parent_task_id, null);
  assert.equal(copies[0]!.metadata?.visibility, 'restricted');
  assert.deepEqual([...(copies[0]!.metadata?.visible_user_ids ?? [])].sort(), [owner, colleague].sort());

  // Corrupt parent + restricted task assigned to a personal agent left out as assignee:
  // clone drops corrupt parent and assignee while keeping the personal agent in visible_user_ids.
  await c.query(`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = $1`, [agentEmployee]);
  try {
    const personalCorrupt = await seedTask('Restricted Personal Agent Corrupt Weekly', {
      createdBy: owner,
      assigneeId: agentUser,
      status: 'in_progress',
      recurrence: 'weekly',
      dueDate: '2027-05-01T00:00:00.000Z',
      parentTaskId: loopA,
      metadata: { visibility: 'restricted', visible_user_ids: [colleague] },
    });
    const closedByColleague = await req('PATCH', `/api/tasks/${personalCorrupt}`, { status: 'done' }, { user: colleague, role: 'member' });
    assert.equal(closedByColleague.status, 200, closedByColleague.raw);
    const personalCopies = (await c.query(
      'SELECT id, parent_task_id, assignee_id, metadata FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
      [personalCorrupt],
    )).rows as Array<{
      id: string;
      parent_task_id: string | null;
      assignee_id: string | null;
      metadata: { visibility?: string; visible_user_ids?: string[] } | null;
    }>;
    assert.equal(personalCopies.length, 1);
    assert.equal(personalCopies[0]!.parent_task_id, null);
    assert.equal(personalCopies[0]!.assignee_id, null);
    assert.equal(personalCopies[0]!.metadata?.visibility, 'restricted');
    assert.deepEqual([...(personalCopies[0]!.metadata?.visible_user_ids ?? [])].sort(), [owner, colleague, agentUser].sort());
  } finally {
    await c.query('UPDATE agent_employees SET runtime_kind = DEFAULT WHERE id = $1', [agentEmployee]);
  }

  // Valid parent is inherited, and closing works even while another connection holds task-parent:<org>.
  const validParent = await seedTask('Rec Valid Parent');
  const validRecurring = await seedTask('Valid Weekly', {
    createdBy: owner,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: validParent,
  });
  const holder = await connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`task-parent:${org}`]);
    const next = await spawnNextRecurringTaskIfNeeded({
      task: { id: validRecurring, created_by: owner, metadata: null, recurrence: 'weekly' },
      nextStatus: 'done',
      actorUserId: owner,
    });
    assert.equal(next.created, true);
    assert.equal((await taskRow(next.nextTaskId!)).parent_task_id, validParent);
    await holder.query('COMMIT');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }

  // Valid parent chains traversing a soft-deleted or restricted/hidden ancestor keep parent_task_id.
  const delRoot = await seedTask('Rec Del Chain Root');
  const delMid = await seedTask('Rec Del Chain Mid', { parentTaskId: delRoot, isDeleted: true });
  const delLeaf = await seedTask('Rec Del Chain Leaf', { parentTaskId: delMid });
  const delRecurring = await seedTask('Rec Under Deleted Mid', {
    createdBy: owner,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: delLeaf,
  });
  const closedDelChain = await req('PATCH', `/api/tasks/${delRecurring}`, { status: 'done' }, { user: owner, role: 'owner' });
  assert.equal(closedDelChain.status, 200, closedDelChain.raw);
  const delChainCopies = (await c.query(
    'SELECT parent_task_id FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
    [delRecurring],
  )).rows as Array<{ parent_task_id: string | null }>;
  assert.deepEqual(delChainCopies, [{ parent_task_id: delLeaf }]);

  const hidRoot = await seedTask('Rec Hidden Chain Root');
  const hidMid = await seedTask('Rec Hidden Chain Mid', {
    createdBy: colleague,
    parentTaskId: hidRoot,
    metadata: { visibility: 'restricted', visible_user_ids: [colleague] },
  });
  const hidLeaf = await seedTask('Rec Hidden Chain Leaf', { parentTaskId: hidMid });
  const hidRecurring = await seedTask('Rec Under Hidden Mid', {
    createdBy: owner,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: hidLeaf,
  });
  const closedHidChain = await req('PATCH', `/api/tasks/${hidRecurring}`, { status: 'done' }, { user: member, role: 'member' });
  assert.equal(closedHidChain.status, 200, closedHidChain.raw);
  const hidChainCopies = (await c.query(
    'SELECT parent_task_id FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
    [hidRecurring],
  )).rows as Array<{ parent_task_id: string | null }>;
  assert.deepEqual(hidChainCopies, [{ parent_task_id: hidLeaf }]);

  // Second workspace retains its own valid parent; a cross-org parent is dropped to null.
  const otherValidParent = await seedTask('Other Org Valid Parent', { orgId: otherOrg, projectId: otherProj, createdBy: outsider });
  const otherRecurring = await seedTask('Other Org Weekly', {
    orgId: otherOrg,
    projectId: otherProj,
    createdBy: outsider,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: otherValidParent,
  });
  const closedOther = await req(
    'PATCH',
    `/api/tasks/${otherRecurring}`,
    { status: 'done' },
    { user: outsider, orgId: otherOrg, role: 'owner' },
  );
  assert.equal(closedOther.status, 200, closedOther.raw);
  const otherCopies = (await c.query(
    'SELECT parent_task_id FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
    [otherRecurring],
  )).rows as Array<{ parent_task_id: string | null }>;
  assert.deepEqual(otherCopies, [{ parent_task_id: otherValidParent }]);

  const crossOrgRecurring = await seedTask('Cross Org Parent Weekly', {
    createdBy: owner,
    status: 'in_progress',
    recurrence: 'weekly',
    dueDate: '2027-05-01T00:00:00.000Z',
    parentTaskId: otherValidParent,
  });
  const closedCrossOrg = await req('PATCH', `/api/tasks/${crossOrgRecurring}`, { status: 'done' }, { user: owner, role: 'owner' });
  assert.equal(closedCrossOrg.status, 200, closedCrossOrg.raw);
  const crossOrgCopies = (await c.query(
    'SELECT parent_task_id FROM tasks WHERE recurrence_source_id = $1 AND is_deleted = false',
    [crossOrgRecurring],
  )).rows as Array<{ parent_task_id: string | null }>;
  assert.deepEqual(crossOrgCopies, [{ parent_task_id: null }]);
});

test('bulk update and MCP updates exclude parent_task_id; CSV import warns on loops and CSV export visits cyclic IDs once', { timeout: 30_000 }, async () => {
  const t1 = await seedTask('Surface T1');
  const t2 = await seedTask('Surface T2');

  // Bulk excludes parent_task_id
  const bulkOnly = await req('PATCH', '/api/tasks/bulk', { task_ids: [t1], updates: { parent_task_id: t2 } });
  assert.equal(bulkOnly.status, 400);
  const bulkMixed = await req('PATCH', '/api/tasks/bulk', { task_ids: [t1], updates: { priority: 'p1', parent_task_id: t2 } });
  assert.equal(bulkMixed.status, 200, bulkMixed.raw);
  assert.equal((await taskRow(t1)).priority, 'p1');
  assert.equal((await taskRow(t1)).parent_task_id, null);

  // Human MCP update excludes parent_task_id
  const humanCtx = { org_id: org, user_id: owner, role: 'owner', scopes: ['write:tasks'] } as unknown as HumanToolContext;
  const humanRes = await humanTaskUpdate({ task_id: t1, patch: { parent_task_id: t2 } }, humanCtx);
  assert.equal(humanRes.isError, true);
  assert.equal((await taskRow(t1)).parent_task_id, null);

  // Employee MCP update excludes parent_task_id
  const empCtx = {
    org_id: org,
    employee_id: agentEmployee,
    employee_slug: `bot-${run}`,
    trust_level: 'autonomous',
  } as unknown as ToolContext;
  const empRes = await executeTaskUpdate(
    { caller_employee_slug: `bot-${run}`, task_id: t1, patch: { parent_task_id: t2 } as never },
    empCtx,
    { skipReceipt: true },
  );
  assert.equal(empRes.isError, true);
  assert.equal((await taskRow(t1)).parent_task_id, null);

  // CSV import check warns on parent loop and drops it
  const form = new FormData();
  form.set('file', new File(['Key,Title,Parent key\nL-1,Import Loop A,L-2\nL-2,Import Loop B,L-1\n'], 'loops.csv', { type: 'text/csv' }));
  form.set('options', JSON.stringify({ project_id: projA }));
  const checkRes = await appFor(owner, org, 'owner').request('/api/task-imports/check', { method: 'POST', body: form });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json() as { problems: Array<{ messages: string[] }> };
  assert.ok(checkBody.problems.some((p) => p.messages.some((m) => m.includes('leads back to itself'))));

  // CSV export terminates cleanly and emits cyclic rows once each
  const csvProj = randomUUID();
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'CSV Loop', 'CSV', 10)`, [csvProj, org]);
  const c1 = await seedTask('CSV Cycle 1', { projectId: csvProj });
  const c2 = await seedTask('CSV Cycle 2', { projectId: csvProj, parentTaskId: c1 });
  await c.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [c2, c1]);
  const exportRes = await appFor(owner, org, 'owner').request(`/api/tasks/table/export?project_id=${csvProj}`);
  assert.equal(exportRes.status, 200);
  const csvText = await exportRes.text();
  const [, ...dataRows] = parseCsvMatrix(csvText.replace(/^\uFEFF/, ''));
  const exportedTitles = dataRows.map((row) => row[1]);
  assert.deepEqual(exportedTitles.sort(), ['CSV Cycle 1', 'CSV Cycle 2']);
});

test('guest, foreign, missing, restricted, and deleted parents give identical 404s; visible deleted project gives 409', { timeout: 30_000 }, async () => {
  const guestChild = await seedTask('Guest Child', { projectId: guestProj, createdBy: guest });
  const missingId = randomUUID();
  const deletedTask = await seedTask('Deleted Target', { projectId: guestProj, isDeleted: true });
  const restrictedTarget = await seedTask('Restricted Target', {
    projectId: guestProj,
    createdBy: colleague,
    metadata: { visibility: 'restricted', visible_user_ids: [colleague] },
  });
  const unsharedProjTask = await seedTask('Hidden From Guest', { projectId: projA });
  const foreignTask = await seedTask('Foreign Target', { orgId: otherOrg, projectId: otherProj, createdBy: outsider });
  const hiddenDeletedProjTask = await seedTask('Hidden Deleted Proj Task', { projectId: hiddenDeletedProj });
  const visibleDeletedProjTask = await seedTask('Visible Deleted Proj Task', { projectId: deletedProj });

  const notFoundTargets = [missingId, deletedTask, restrictedTarget, unsharedProjTask, foreignTask, hiddenDeletedProjTask];
  const expected404 = { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } };

  for (const target of notFoundTargets) {
    const patchRes = await req('PATCH', `/api/tasks/${guestChild}`, { parent_task_id: target }, { user: guest, role: 'guest' });
    assert.deepEqual({ status: patchRes.status, body: patchRes.body }, expected404);

    for (const [path, payload] of [
      ['/api/tasks', { project_id: guestProj, title: 'Sub', parent_task_id: target }],
      [`/api/tasks/project/${guestProj}`, { title: 'Sub', parent_task_id: target }],
      [`/api/projects/${guestProj}/tasks`, { title: 'Sub', parent_task_id: target }],
    ] as const) {
      const createRes = await req('POST', path, payload, { user: guest, role: 'guest' });
      assert.deepEqual({ status: createRes.status, body: createRes.body }, expected404);
    }
  }

  // Visible task in deleted project -> 409 PROJECT_DELETED on PATCH and all 3 creates
  const expected409 = { status: 409, body: PROJECT_DELETED };
  const patch409 = await req('PATCH', `/api/tasks/${guestChild}`, { parent_task_id: visibleDeletedProjTask }, { user: guest, role: 'guest' });
  assert.deepEqual({ status: patch409.status, body: patch409.body }, expected409);

  for (const [path, payload] of [
    ['/api/tasks', { project_id: guestProj, title: 'Sub', parent_task_id: visibleDeletedProjTask }],
    [`/api/tasks/project/${guestProj}`, { title: 'Sub', parent_task_id: visibleDeletedProjTask }],
    [`/api/projects/${guestProj}/tasks`, { title: 'Sub', parent_task_id: visibleDeletedProjTask }],
  ] as const) {
    const create409 = await req('POST', path, payload, { user: guest, role: 'guest' });
    assert.deepEqual({ status: create409.status, body: create409.body }, expected409);
  }

  // Detaching from a hidden old parent masks old_value to null and skips parent_changed; detaching from visible deleted project -> 409
  const childUnderHidden = await seedTask('Under Hidden', { projectId: guestProj, createdBy: guest, parentTaskId: unsharedProjTask });
  const detachHidden = await req('PATCH', `/api/tasks/${childUnderHidden}`, { parent_task_id: null }, { user: guest, role: 'guest' });
  assert.equal(detachHidden.status, 200, detachHidden.raw);
  assert.deepEqual(await activityRows(childUnderHidden), []);

  const childUnderDeletedProj = await seedTask('Under Deleted Proj', { projectId: guestProj, createdBy: guest, parentTaskId: visibleDeletedProjTask });
  const detachDeletedProj = await req('PATCH', `/api/tasks/${childUnderDeletedProj}`, { parent_task_id: null }, { user: guest, role: 'guest' });
  assert.deepEqual({ status: detachDeletedProj.status, body: detachDeletedProj.body }, expected409);
});

test('PATCH derives parent_changed from lockedTask after waiting rather than stale pre-lock read', { timeout: 30_000 }, async () => {
  const p1 = await seedTask('Old P1');
  const p2 = await seedTask('Concurrent P2');
  const p3 = await seedTask('Target P3');
  const child = await seedTask('Moved Child', { parentTaskId: p1 });

  // While PATCH waits on task-parent:<org>, another writer moves child from p1 -> p2
  const res = await withParentLockBarrier(
    org,
    1,
    () => req('PATCH', `/api/tasks/${child}`, { parent_task_id: p3 }),
    {
      beforeRelease: async (blocker) => {
        await blocker.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [p2, child]);
      },
    },
  );
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(await activityRows(child), [
    { action: 'parent_changed', field: 'parent_task_id', old_value: p2, new_value: p3 },
  ]);

  // If concurrent writer already moved child to p3, identical visible parent skips parent_changed
  const child2 = await seedTask('Already At P3', { parentTaskId: p1 });
  const res2 = await withParentLockBarrier(
    org,
    1,
    () => req('PATCH', `/api/tasks/${child2}`, { parent_task_id: p3 }),
    {
      beforeRelease: async (blocker) => {
        await blocker.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [p3, child2]);
      },
    },
  );
  assert.equal(res2.status, 200, res2.raw);
  assert.deepEqual(await activityRows(child2), []);
});

test('concurrent opposite cross-project moves and 3-node ring: exactly one edge fails with 0 deadlocks and 0 partial side effects', { timeout: 30_000 }, async () => {
  const updatedEventTaskIds: string[] = [];
  const server = createServer();
  const sockets = setupSocket(server);
  const origBroadcast = sockets.sockets.adapter.broadcast;
  sockets.sockets.adapter.broadcast = function (packet, options) {
    const [event, payload] = packet.data as [string, { id?: string }];
    if (event === 'task:updated' && payload?.id) updatedEventTaskIds.push(payload.id);
    return origBroadcast.call(this, packet, options);
  };

  try {
    // 1. Opposite cross-project moves: A (projA) -> B (projB) vs B (projB) -> A (projA)
    const a = await seedTask('Opp A', { projectId: projA, status: 'todo' });
    const b = await seedTask('Opp B', { projectId: projB, status: 'todo' });
    const [resA, resB] = await withParentLockBarrier(org, 2, () => Promise.all([
      req('PATCH', `/api/tasks/${a}`, { parent_task_id: b, title: 'Opp A Won', status: 'in_progress' }, { user: owner, role: 'owner' }),
      req('PATCH', `/api/tasks/${b}`, { parent_task_id: a, title: 'Opp B Won', status: 'in_progress' }, { user: member, role: 'member' }),
    ]));

    const oppResults = [
      { id: a, origTitle: 'Opp A', target: b, res: resA },
      { id: b, origTitle: 'Opp B', target: a, res: resB },
    ];
    const oppWinners = oppResults.filter((x) => x.res.status === 200);
    const oppLosers = oppResults.filter((x) => x.res.status === 400);
    assert.equal(oppWinners.length, 1, JSON.stringify([resA, resB]));
    assert.equal(oppLosers.length, 1, JSON.stringify([resA, resB]));
    assert.deepEqual(oppLosers[0]!.res.body, INVALID_TASK_PARENT);

    const loserRow = await taskRow(oppLosers[0]!.id);
    assert.equal(loserRow.parent_task_id, null);
    assert.equal(loserRow.title, oppLosers[0]!.origTitle);
    assert.equal(loserRow.status, 'todo');
    assert.deepEqual(await activityRows(oppLosers[0]!.id), []);
    assert.equal(await taskJobsCount(oppLosers[0]!.id), 0);
    assert.equal(updatedEventTaskIds.includes(oppLosers[0]!.id), false);
    assert.equal((await taskRow(oppWinners[0]!.id)).parent_task_id, oppWinners[0]!.target);

    // 2. 3-node ring: r1 -> r2, r2 -> r3, r3 -> r1
    updatedEventTaskIds.length = 0;
    const r1 = await seedTask('Ring 1', { projectId: projA, status: 'todo' });
    const r2 = await seedTask('Ring 2', { projectId: projB, status: 'todo' });
    const r3 = await seedTask('Ring 3', { projectId: projA, status: 'todo' });

    const [rr1, rr2, rr3] = await withParentLockBarrier(org, 3, () => Promise.all([
      req('PATCH', `/api/tasks/${r1}`, { parent_task_id: r2, title: 'Ring 1 Won', status: 'in_progress' }, { user: owner, role: 'owner' }),
      req('PATCH', `/api/tasks/${r2}`, { parent_task_id: r3, title: 'Ring 2 Won', status: 'in_progress' }, { user: member, role: 'member' }),
      req('PATCH', `/api/tasks/${r3}`, { parent_task_id: r1, title: 'Ring 3 Won', status: 'in_progress' }, { user: colleague, role: 'member' }),
    ]));

    const ringResults = [
      { id: r1, origTitle: 'Ring 1', res: rr1 },
      { id: r2, origTitle: 'Ring 2', res: rr2 },
      { id: r3, origTitle: 'Ring 3', res: rr3 },
    ];
    const ringWinners = ringResults.filter((x) => x.res.status === 200);
    const ringLosers = ringResults.filter((x) => x.res.status === 400);
    assert.equal(ringWinners.length, 2, JSON.stringify([rr1, rr2, rr3]));
    assert.equal(ringLosers.length, 1, JSON.stringify([rr1, rr2, rr3]));
    assert.deepEqual(ringLosers[0]!.res.body, INVALID_TASK_PARENT);

    const ringLoser = ringLosers[0]!;
    const ringLoserRow = await taskRow(ringLoser.id);
    assert.equal(ringLoserRow.parent_task_id, null);
    assert.equal(ringLoserRow.title, ringLoser.origTitle);
    assert.equal(ringLoserRow.status, 'todo');
    assert.deepEqual(await activityRows(ringLoser.id), []);
    assert.equal(await taskJobsCount(ringLoser.id), 0);
    assert.equal(updatedEventTaskIds.includes(ringLoser.id), false);
  } finally {
    await new Promise<void>((resolve) => { void sockets.close(() => resolve()); });
  }
});

test('deletion and revocation races under lock refuse cleanly without orphan links or deadlocks', { timeout: 30_000 }, async () => {
  // 1. Live race between DELETE parent and PATCH reparenting child under parent
  const delParent = await seedTask('Race Delete Parent', { createdBy: owner });
  const delChild = await seedTask('Race Delete Child', { createdBy: owner });
  const [delRes, linkRes] = await withParentLockBarrier(org, 2, () => Promise.all([
    req('DELETE', `/api/tasks/${delParent}`, undefined, { user: owner, role: 'owner' }),
    req('PATCH', `/api/tasks/${delChild}`, { parent_task_id: delParent }, { user: member, role: 'member' }),
  ]));
  assert.equal(delRes.status, 200);
  assert.ok([200, 404].includes(linkRes.status), JSON.stringify(linkRes));
  assert.equal((await taskRow(delParent)).is_deleted, true);
  assert.equal((await taskRow(delChild)).parent_task_id, null, 'child is never left pointing at a deleted parent');

  // 2. Parent deleted mid-flight before POST create acquires task-parent lock
  const postDelParent = await seedTask('Post Del Parent');
  const postDelRes = await withParentLockBarrier(
    org,
    1,
    () => req('POST', '/api/tasks', { project_id: projA, title: 'Orphan Attempt', parent_task_id: postDelParent }),
    {
      beforeRelease: async (blocker) => {
        await blocker.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [postDelParent]);
      },
    },
  );
  assert.deepEqual({ status: postDelRes.status, body: postDelRes.body }, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });

  // 3. Parent restricted mid-flight -> both PATCH and POST /projects/:id/tasks return 404
  const revParent = await seedTask('Revoke Parent', { createdBy: colleague });
  const revChild = await seedTask('Revoke Child', { createdBy: member });
  const [revPatch, revCreate] = await withParentLockBarrier(
    org,
    2,
    () => Promise.all([
      req('PATCH', `/api/tasks/${revChild}`, { parent_task_id: revParent }, { user: member }),
      req('POST', `/api/projects/${projA}/tasks`, { title: 'Revoke Sub', parent_task_id: revParent }, { user: member }),
    ]),
    {
      beforeRelease: async (blocker) => {
        await blocker.query(`UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`, [revParent]);
      },
    },
  );
  assert.deepEqual({ status: revPatch.status, body: revPatch.body }, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });
  assert.deepEqual({ status: revCreate.status, body: revCreate.body }, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });

  // 4. Guest loses space membership to parent's project mid-flight -> 404
  const guestRevParent = await seedTask('Guest Revoke Parent', { projectId: guestProj, createdBy: owner });
  const guestRevChild = await seedTask('Guest Revoke Child', { projectId: guestProj, createdBy: guest, assigneeId: guest });
  try {
    const guestRevRes = await withParentLockBarrier(
      org,
      1,
      () => req('PATCH', `/api/tasks/${guestRevChild}`, { parent_task_id: guestRevParent }, { user: guest, role: 'guest' }),
      {
        beforeRelease: async (blocker) => {
          await blocker.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [guestSpace, guest]);
        },
      },
    );
    assert.deepEqual({ status: guestRevRes.status, body: guestRevRes.body }, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });
  } finally {
    await c.query(
      'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [randomUUID(), guestSpace, guest],
    );
  }

  // 5. Parent's project deleted mid-flight -> 409 PROJECT_DELETED
  const tempProj = randomUUID();
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'Temp', 'TMP', 10)`, [tempProj, org]);
  const projParent = await seedTask('Temp Proj Parent', { projectId: tempProj });
  const projChild = await seedTask('Temp Proj Child', { projectId: projA });
  const projRace = await withParentLockBarrier(
    org,
    1,
    () => req('PATCH', `/api/tasks/${projChild}`, { parent_task_id: projParent }),
    {
      beforeRelease: async (blocker) => {
        await blocker.query('UPDATE projects SET is_deleted = true WHERE id = $1', [tempProj]);
      },
    },
  );
  assert.deepEqual({ status: projRace.status, body: projRace.body }, { status: 409, body: PROJECT_DELETED });

  // 6. Actor removed mid-flight while waiting on holdAccount -> 404 on parent-bearing POST
  const removable = randomUUID();
  await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Removable')`, [removable, `${removable}@parent.test`]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [randomUUID(), org, removable]);
  const ownParent = await seedTask('Own Parent', { createdBy: removable });
  const remover = await connect();
  try {
    const { rows: [{ pid }] } = await remover.query('SELECT pg_backend_pid() AS pid');
    await remover.query('BEGIN');
    await remover.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [removable]);
    await remover.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, removable]);
    const creating = req('POST', '/api/tasks', { project_id: projA, title: 'After Removal', parent_task_id: ownParent }, { user: removable });
    await waitForBlockedBy(Number(pid), 1);
    await remover.query('COMMIT');
    const createdRes = await creating;
    assert.deepEqual({ status: createdRes.status, body: createdRes.body }, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });
  } finally {
    await remover.query('ROLLBACK').catch(() => undefined);
    await remover.end();
    await c.query('DELETE FROM tasks WHERE created_by = $1', [removable]).catch(() => undefined);
    await c.query('DELETE FROM org_members WHERE user_id = $1', [removable]).catch(() => undefined);
    await c.query('DELETE FROM users WHERE id = $1', [removable]).catch(() => undefined);
  }
});

test('rollback releases the hierarchy lock and another workspace proceeds concurrently', { timeout: 30_000 }, async () => {
  const orgParent = await seedTask('Org Lock Parent');
  const orgChild = await seedTask('Org Lock Child');
  const otherParent = await seedTask('Other Lock Parent', { orgId: otherOrg, projectId: otherProj, createdBy: outsider });
  const otherChild = await seedTask('Other Lock Child', { orgId: otherOrg, projectId: otherProj, createdBy: outsider });

  const blocker = await connect();
  try {
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`task-parent:${org}`]);

    const blockedOrgMove = req('PATCH', `/api/tasks/${orgChild}`, { parent_task_id: orgParent });
    await waitForBlockedBy(Number(pid), 1);

    // Another org proceeds immediately without blocking on org's lock.
    const otherMove = await req(
      'PATCH',
      `/api/tasks/${otherChild}`,
      { parent_task_id: otherParent },
      { user: outsider, orgId: otherOrg, role: 'owner' },
    );
    assert.equal(otherMove.status, 200, otherMove.raw);
    assert.equal((await taskRow(otherChild)).parent_task_id, otherParent);

    // Rolling back releases the advisory lock and lets the queued org move finish.
    await blocker.query('ROLLBACK');
    const orgRes = await blockedOrgMove;
    assert.equal(orgRes.status, 200, orgRes.raw);
    assert.equal((await taskRow(orgChild)).parent_task_id, orgParent);
  } finally {
    await blocker.query('ROLLBACK').catch(() => undefined);
    await blocker.end();
  }
});

test('PATCH setting both parent_task_id and a distinct assignee locks assignee account before task-parent advisory lock', { timeout: 30_000 }, async () => {
  const parent = await seedTask('Assignee Lock Parent');
  const child = await seedTask('Assignee Lock Child');
  const accountHolder = await connect();
  const probe = await connect();
  try {
    const { rows: [{ pid }] } = await accountHolder.query('SELECT pg_backend_pid() AS pid');
    await accountHolder.query('BEGIN');
    await accountHolder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [colleague]);

    const moving = req(
      'PATCH',
      `/api/tasks/${child}`,
      { parent_task_id: parent, assignee_id: colleague },
      { user: member, role: 'member' },
    );
    await waitForBlockedBy(Number(pid), 1);

    // While PATCH is blocked on the assignee's users row, task-parent:<org> is not held yet.
    await probe.query('BEGIN');
    const { rows: [{ acquired }] } = await probe.query(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
      [`task-parent:${org}`],
    );
    await probe.query('ROLLBACK');
    assert.equal(acquired, true);

    await accountHolder.query('COMMIT');
    const res = await moving;
    assert.equal(res.status, 200, res.raw);
    const updated = (await c.query('SELECT parent_task_id, assignee_id FROM tasks WHERE id = $1', [child])).rows[0] as {
      parent_task_id: string | null;
      assignee_id: string | null;
    };
    assert.deepEqual(updated, { parent_task_id: parent, assignee_id: colleague });
  } finally {
    await probe.query('ROLLBACK').catch(() => undefined);
    await accountHolder.query('ROLLBACK').catch(() => undefined);
    await probe.end();
    await accountHolder.end();
  }
});
