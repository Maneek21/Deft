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
import { sql, type SQL } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { memberRoutes } from '../src/routes/members.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl(), timeout: 60_000 };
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
