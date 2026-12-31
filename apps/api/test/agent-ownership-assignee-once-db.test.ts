/**
 * Taking over an agent whose historical account was stored as both primary
 * assignee and additional assignee on the same open task must not leave the
 * new agent account in both places, while still transferring tasks where the
 * old account was only an additional assignee.
 *
 * Run: DEFT_TEST_DATABASE_URL=... npx tsx --test test/agent-ownership-assignee-once-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { sql, type SQL } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { memberRoutes } from '../src/routes/members.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const dbUrl = safeTestDatabaseUrl();
const options = { skip: !dbUrl, timeout: 60_000 };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', departing = '';
const extraUsers: string[] = [];

const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];

async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rowsOf<{ role: string }>(
    sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`,
  ))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, {
      id: userId,
      org_id: ws.orgId,
      email: `${userId}@test.invalid`,
      name: 'Person',
      role,
      sid: `own-asgn-${userId}`,
    } as never);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  app.route('/api/members', memberRoutes);
  app.route('/api/tasks', taskRoutes);
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Agent ownership assignee once');
  owner = await ws.person('Owner', 'owner');
  departing = await ws.person('Departing', 'member');
});

after(async () => {
  if (!ws) return;
  await ws.run(sql`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = ${ws.orgId})`);
  await ws.run(sql`DELETE FROM workflow_rules WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
  await ws.drop();
  for (const id of extraUsers) {
    await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
  }
  await closeDb();
});

test('taking over an agent moves a duplicated task to primary only while keeping additional-only assignments', options, async () => {
  const agent = await ws.agent('Cobalt', departing, { preset: 'workspace' });
  const bothTask = await ws.task(owner, { assigneeId: agent.userId });
  const extraOnlyTask = await ws.task(owner, { assigneeId: owner });
  // Simulate historical duplicate on bothTask and ordinary additional assignment on extraOnlyTask.
  await ws.run(sql`INSERT INTO task_assignees(id, task_id, user_id) VALUES (${randomUUID()}, ${bothTask}, ${agent.userId})`);
  await ws.run(sql`INSERT INTO task_assignees(id, task_id, user_id) VALUES (${randomUUID()}, ${extraOnlyTask}, ${agent.userId})`);

  const removed = await as(owner, 'DELETE', `/api/members/${departing}`, {});
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  const takenOver = await as(owner, 'POST', `/api/agent-employees/${agent.id}/take-over`);
  assert.equal(takenOver.status, 200, JSON.stringify(takenOver.body));

  const live = await as(owner, 'GET', `/api/agent-employees/${agent.id}`);
  assert.equal(live.status, 200, JSON.stringify(live.body));
  const liveUserId = live.body.user_id as string;
  assert.notEqual(liveUserId, agent.userId);
  extraUsers.push(liveUserId);

  const [bothRow] = await rowsOf<{ assignee_id: string | null }>(sql`SELECT assignee_id FROM tasks WHERE id = ${bothTask}`);
  const bothExtras = await rowsOf<{ user_id: string }>(sql`SELECT user_id FROM task_assignees WHERE task_id = ${bothTask}`);
  assert.equal(bothRow?.assignee_id, liveUserId);
  assert.deepEqual(bothExtras, [], 'new agent account must not be both primary and additional assignee');

  const [extraRow] = await rowsOf<{ assignee_id: string | null }>(sql`SELECT assignee_id FROM tasks WHERE id = ${extraOnlyTask}`);
  const extraOnlyExtras = await rowsOf<{ user_id: string }>(sql`SELECT user_id FROM task_assignees WHERE task_id = ${extraOnlyTask}`);
  assert.equal(extraRow?.assignee_id, owner);
  assert.deepEqual(extraOnlyExtras.map((r) => r.user_id), [liveUserId]);
});

test('taking over a personal-runtime agent promoted by a rule removes its duplicate additional row while moving other tasks', options, async () => {
  const departingTwo = await ws.person('Departing Personal', 'member');
  const agent = await ws.agent('PersonalCodex', departingTwo, { preset: 'workspace' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent.id}`);

  const bothTask = await ws.task(departingTwo, { assigneeId: owner });
  const extraOnlyTask = await ws.task(departingTwo, { assigneeId: owner });
  assert.equal((await as(departingTwo, 'POST', `/api/tasks/${bothTask}/assignees`, { user_id: agent.userId })).status, 200);
  assert.equal((await as(departingTwo, 'POST', `/api/tasks/${extraOnlyTask}/assignees`, { user_id: agent.userId })).status, 200);

  // Rule promotes the personal-runtime agent to primary on bothTask; its additional row stays before takeover.
  const ruleId = randomUUID();
  await ws.run(sql`INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
    VALUES (${ruleId}, ${ws.orgId}, 'Assign Codex', 'task.status_changed', '{}'::jsonb, 'assign_to', ${JSON.stringify({ user_id: agent.userId })}::jsonb, ${departingTwo}, true)`);
  await handleWorkflowExecute({
    id: randomUUID(),
    name: 'workflow-execute',
    orgId: ws.orgId,
    data: { workflow_id: ruleId, org_id: ws.orgId, task_id: bothTask, actor_user_id: departingTwo },
  } as any);

  assert.equal((await as(owner, 'DELETE', `/api/members/${departingTwo}`, {})).status, 200);
  const takenOver = await as(owner, 'POST', `/api/agent-employees/${agent.id}/take-over`);
  assert.equal(takenOver.status, 200, JSON.stringify(takenOver.body));

  const live = await as(owner, 'GET', `/api/agent-employees/${agent.id}`);
  assert.equal(live.status, 200, JSON.stringify(live.body));
  const liveUserId = live.body.user_id as string;
  extraUsers.push(liveUserId);

  const [bothRow] = await rowsOf<{ assignee_id: string | null }>(sql`SELECT assignee_id FROM tasks WHERE id = ${bothTask}`);
  const bothExtras = await rowsOf<{ user_id: string }>(sql`SELECT user_id FROM task_assignees WHERE task_id = ${bothTask}`);
  assert.equal(bothRow?.assignee_id, liveUserId);
  assert.deepEqual(bothExtras, [], 'taken-over personal-runtime agent must not stay in both places');

  const [extraRow] = await rowsOf<{ assignee_id: string | null }>(sql`SELECT assignee_id FROM tasks WHERE id = ${extraOnlyTask}`);
  const extraOnlyExtras = await rowsOf<{ user_id: string }>(sql`SELECT user_id FROM task_assignees WHERE task_id = ${extraOnlyTask}`);
  assert.equal(extraRow?.assignee_id, owner);
  assert.deepEqual(extraOnlyExtras.map((r) => r.user_id), [liveUserId]);
});

async function waitForBlockedPid(client: pg.Client, holderPid: number, timeoutMs = 10_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await client.query(
      'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) LIMIT 1',
      [holderPid],
    );
    if (rows.length > 0) return Number(rows[0].pid);
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

test('member handover and agent takeover lock tasks in ascending ID order so concurrent task locks never deadlock', options, async (t) => {
  const probe = new pg.Client({ connectionString: dbUrl! });
  const holder = new pg.Client({ connectionString: dbUrl! });
  await probe.connect();
  await holder.connect();
  const spy = t.mock.method(pg.Client.prototype, 'query');
  const queryTextsSince = (start: number) => spy.mock.calls.slice(start)
    .filter((call) => call.this !== probe && call.this !== holder)
    .map((call) => {
      const q = call.arguments[0] as unknown as string | { text?: string };
      return typeof q === 'string' ? q : (q?.text ?? '');
    });
  try {
    const seedTask = await ws.task(owner);
    const [{ project_id: projectId }] = await rowsOf<{ project_id: string }>(
      sql`SELECT project_id FROM tasks WHERE id = ${seedTask}`,
    );

    // 1. Member handover: insert higher-ID task FIRST so physical heap order is opposite to ID order.
    const leaver = await ws.person('Order Leaver', 'member');
    const tag1 = randomUUID().slice(0, 8);
    const taskHigh1 = `zzzz-${tag1}-b`;
    const taskLow1 = `0000-${tag1}-a`;
    await probe.query(
      `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
       VALUES ($1, $3, $4, 701, 'High first', 'todo', $5, $6), ($2, $3, $4, 702, 'Low second', 'todo', $5, $6)`,
      [taskHigh1, taskLow1, ws.orgId, projectId, owner, leaver],
    );
    // Ensure physical heap order is strictly high-ID before low-ID (opposite of ID order).
    await probe.query(`UPDATE tasks SET title = 'Low moved' WHERE id = $1`, [taskLow1]);

    await holder.query('BEGIN');
    const [{ pid: holderPid1 }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // House order: lock lower task ID first.
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskLow1]);

    const beforeRemove = spy.mock.calls.length;
    const removePromise = as(owner, 'DELETE', `/api/members/${leaver}`, { replacement_user_id: owner });
    const waiter1 = await Promise.race([waitForBlockedPid(probe, holderPid1), removePromise.then(() => null)]);
    assert.ok(waiter1 !== null, 'member handover waited on lower-ID task lock');

    // Lock higher task ID NOWAIT while holding lower task ID: fails with 55P03 if handover locked high before low.
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskHigh1]);
    await holder.query('ROLLBACK');
    const removeRes = await removePromise;
    assert.equal(removeRes.status, 200, JSON.stringify(removeRes.body));
    const removeSql = queryTextsSince(beforeRemove);
    assert.ok(
      removeSql.some((s) => /from\s+"tasks"/i.test(s) && /order by\s+"tasks"\."id"/i.test(s) && /for no key update/i.test(s)),
      'member handover must lock tasks in ascending ID order with FOR NO KEY UPDATE before updating',
    );

    // 2. Agent takeover: same opposite physical vs ID order.
    const leaver2 = await ws.person('Takeover Leaver', 'member');
    const agent = await ws.agent('OrderAgent', leaver2, { preset: 'workspace' });
    const tag2 = randomUUID().slice(0, 8);
    const taskHigh2 = `zzzz-${tag2}-b`;
    const taskLow2 = `0000-${tag2}-a`;
    await probe.query(
      `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
       VALUES ($1, $3, $4, 703, 'High first', 'todo', $5, $6), ($2, $3, $4, 704, 'Low second', 'todo', $5, $6)`,
      [taskHigh2, taskLow2, ws.orgId, projectId, owner, agent.userId],
    );
    await probe.query(`UPDATE tasks SET title = 'Low moved' WHERE id = $1`, [taskLow2]);
    assert.equal((await as(owner, 'DELETE', `/api/members/${leaver2}`, {})).status, 200);

    await holder.query('BEGIN');
    const [{ pid: holderPid2 }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskLow2]);

    const beforeTakeOver = spy.mock.calls.length;
    const takeOverPromise = as(owner, 'POST', `/api/agent-employees/${agent.id}/take-over`);
    const waiter2 = await Promise.race([waitForBlockedPid(probe, holderPid2), takeOverPromise.then(() => null)]);
    assert.ok(waiter2 !== null, 'agent takeover waited on lower-ID task lock');

    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskHigh2]);
    await holder.query('ROLLBACK');
    const takeOverRes = await takeOverPromise;
    assert.equal(takeOverRes.status, 200, JSON.stringify(takeOverRes.body));
    const takeOverSql = queryTextsSince(beforeTakeOver);
    assert.ok(
      takeOverSql.some((s) => /from\s+"tasks"/i.test(s) && /order by\s+"tasks"\."id"/i.test(s) && /for no key update/i.test(s)),
      'agent takeover must lock tasks in ascending ID order with FOR NO KEY UPDATE before updating',
    );

    const live = await as(owner, 'GET', `/api/agent-employees/${agent.id}`);
    if (live.body?.user_id) extraUsers.push(live.body.user_id as string);
  } finally {
    spy.mock.restore();
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await probe.end();
  }
});

test('a member handover lets a subtask be added to a task it holds', options, async () => {
  const leaver = await ws.person('Leading Leaver', 'member');
  const taskId = await ws.task(owner);
  const [{ project_id: projectId }] = await rowsOf<{ project_id: string }>(sql`SELECT project_id FROM tasks WHERE id = ${taskId}`);
  await db.execute(sql`UPDATE tasks SET assignee_id = ${leaver} WHERE id = ${taskId}`);
  await db.execute(sql`UPDATE projects SET lead_id = ${leaver} WHERE id = ${projectId}`);
  const probe = new pg.Client({ connectionString: dbUrl! });
  const holder = new pg.Client({ connectionString: dbUrl! });
  await probe.connect();
  await holder.connect();
  try {
    // Whoever makes the next repeating subtask holds the project for its number, then names the parent task.
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);

    const removal = as(owner, 'DELETE', `/api/members/${leaver}`, { replacement_user_id: owner });
    assert.ok((await Promise.race([waitForBlockedPid(probe, holderPid), removal.then(() => null)])) !== null, 'the handover waits for the project');
    await assert.rejects(probe.query('SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [taskId]), { code: '55P03' }, 'it holds the task');
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR KEY SHARE NOWAIT', [taskId]);
    await holder.query('COMMIT');

    const answer = await removal;
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal((await rowsOf<{ assignee_id: string }>(sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`))[0]?.assignee_id, owner);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await probe.end();
  }
});
