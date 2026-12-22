/**
 * Many tasks given to an agent at once all reach it. The ordinary pool has
 * four connections and the worker runs five jobs at a time, so a job that
 * holds a connection in its transaction must not wait for another one: four
 * such jobs would hold the whole pool, time out and lose their task, and
 * every other request would wait with them. A hand-over that still fails for
 * good is shown in the task's activity.
 *
 *   pnpm --filter @deft/api test test/agent-task-handover-pool-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import type { DequeuedJob } from '../src/lib/queues.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

const options = { skip: !safeTestDatabaseUrl(), timeout: 180_000 };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Agent = Awaited<ReturnType<Workspace['agent']>>;

const TASKS = 20;
/** As many as the worker runs at once (DEFT_WORKER_BATCH_SIZE). */
const SLOTS = 5;

let ws: Workspace;
let db: typeof import('../src/lib/db.js').db;
let closeDb: () => Promise<void>;
let queues: typeof import('../src/lib/queues.js');
let workers: typeof import('../src/workers/index.js');
let app: Hono;
let dana = '';

const rows = async <T>(query: SQL) => (await ws.run(query)).rows as T[];

async function call(method: string, path: string, body?: unknown) {
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() as any };
}

const nextHandOver = () => queues.dequeueJob(queues.QUEUE_NAMES.AGENT_JOBS, { orgId: ws.orgId, jobName: 'agent-employee-task' });
const run = (job: DequeuedJob) => workers._processDequeuedJobForTest(queues.QUEUE_NAMES.AGENT_JOBS, job);

/** The worker's slots, on this workspace's hand-overs only, until `until` settles and nothing is left to run. */
async function work(until: Promise<unknown>) {
  let given = false;
  const settled = until.finally(() => { given = true; });
  const waiting = async () => (await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM job_queue
    WHERE org_id = ${ws.orgId} AND name = 'agent-employee-task' AND status IN ('pending', 'running')`))[0]!.n;
  const slot = async () => {
    for (;;) {
      const job = await nextHandOver().catch(() => null);
      if (job) await run(job).catch(() => undefined);
      else if (given && await waiting().catch(() => 1) === 0) return;
      else await delay(50);
    }
  };
  await Promise.all([settled, ...Array.from({ length: SLOTS }, slot)]);
}

/** Somebody else opens their task list again and again while `during` runs. */
async function otherRequests(during: Promise<unknown>) {
  let running = true, slowest = 0;
  const statuses = new Set<number>();
  const done = during.finally(() => { running = false; });
  const look = async () => {
    while (running) {
      const from = performance.now();
      statuses.add((await call('GET', '/api/tasks/my')).status);
      slowest = Math.max(slowest, performance.now() - from);
      await delay(20);
    }
  };
  await Promise.all([done, look()]);
  return { slowest, statuses: [...statuses] };
}

const newTasks = async () => { const ids: string[] = []; for (let i = 0; i < TASKS; i += 1) ids.push(await ws.task(dana)); return ids; };
const give = (ids: string[], agent: Agent) => Promise.all(ids.map((id) => call('PATCH', `/api/tasks/${id}`, { assignee_id: agent.userId })));

async function assertEachArrivedOnce(agent: Agent, ids: string[]) {
  const events = await rows<{ source_id: string }>(sql`SELECT source_id FROM agent_channel_events WHERE agent_employee_id = ${agent.id} AND kind = 'task.assigned'`);
  assert.deepEqual(events.map((event) => event.source_id).sort(), [...ids].sort());
  const pickups = await rows<{ task_id: string }>(sql`SELECT params->>'task_id' AS task_id FROM agent_actions WHERE agent_employee_id = ${agent.id} AND action = 'task_assigned'`);
  assert.deepEqual(pickups.map((action) => action.task_id).sort(), [...ids].sort());
  const jobs = await rows<{ status: string; attempts: number }>(sql`SELECT DISTINCT status, attempts FROM job_queue
    WHERE org_id = ${ws.orgId} AND name = 'agent-employee-task' AND data->>'employeeId' = ${agent.id}`);
  assert.deepEqual(jobs, [{ status: 'completed', attempts: 1 }], 'no hand-over needed a second try');
}

/** Takes every ordinary connection but one while `fn` runs. */
async function withOneConnection<T>(fn: () => Promise<T>): Promise<T> {
  const { APP_DATABASE_POOL_BUDGET } = await import('../src/lib/app-database-pool-budget.js');
  const pool = (db as any).$client;
  const held = await Promise.all(Array.from({ length: APP_DATABASE_POOL_BUDGET.ordinary - 1 }, () => pool.connect()));
  try { return await fn(); } finally { for (const client of held) client.release(); }
}

before(async () => {
  if (options.skip) return;
  const { createAgentAccessWorkspace: create } = await import('./fixtures/agent-access-workspace.js');
  ({ db, closeDb } = await import('../src/lib/db.js'));
  queues = await import('../src/lib/queues.js');
  workers = await import('../src/workers/index.js');
  const { taskRoutes } = await import('../src/routes/tasks.js');
  ws = await create('Many hand-overs');
  dana = await ws.person('Dana', 'owner');
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: dana, org_id: ws.orgId, email: `${dana}@test.invalid`, name: 'Dana', role: 'owner', sid: `hand-over-${dana}` } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
});

after(async () => {
  if (options.skip) return;
  await ws?.drop();
  await closeDb();
});

test('twenty tasks given at the same moment each arrive once, and other requests are answered meanwhile', options, async () => {
  const agent = await ws.agent('Robin', dana, { preset: 'workspace' });
  const ids = await newTasks();
  const given = give(ids, agent);
  const others = await otherRequests(work(given));
  assert.deepEqual([...new Set((await given).map((answer) => answer.status))], [200]);
  await assertEachArrivedOnce(agent, ids);
  assert.deepEqual(others.statuses, [200]);
  assert.ok(others.slowest < 4_000, `the slowest other request took ${Math.round(others.slowest)} ms`);
});

test('twenty hand-overs waiting when the worker starts each arrive once, and other requests are answered meanwhile', options, async () => {
  const agent = await ws.agent('Wren', dana, { preset: 'workspace' });
  const ids = await newTasks();
  assert.deepEqual([...new Set((await give(ids, agent)).map((answer) => answer.status))], [200]);
  const others = await otherRequests(work(Promise.resolve()));
  await assertEachArrivedOnce(agent, ids);
  assert.deepEqual(others.statuses, [200]);
  assert.ok(others.slowest < 4_000, `the slowest other request took ${Math.round(others.slowest)} ms`);
});

test('a hand-over needs one connection, not a second one while it holds the first', options, async () => {
  const agent = await ws.agent('Finch', dana, { preset: 'workspace' });
  const id = await ws.task(dana);
  await give([id], agent);
  const job = await nextHandOver();
  await withOneConnection(() => run(job!));
  await assertEachArrivedOnce(agent, [id]);
});

test('progress an agent reports from a room needs one connection, not a second one while it holds the first', options, async () => {
  const agent = await ws.agent('Ember', dana, { preset: 'workspace' });
  const id = await ws.task(dana, { assigneeId: agent.userId });
  const { publishAgentChannelEvent } = await import('../src/lib/agent-channel.js');
  const { event } = await publishAgentChannelEvent({
    orgId: ws.orgId, employeeId: agent.id, kind: 'task.assigned', sourceKind: 'task', sourceId: id, actorUserId: dana,
    idempotencyKey: `task:${id}`, payload: { task_id: id, assignee_user_id: agent.userId },
  });
  const { recordProgress } = await import('../src/lib/mcp-tools/cooperative.js');
  const result = await withOneConnection(() => recordProgress({ summary: 'Halfway there', idempotency_key: randomUUID() }, {
    org_id: ws.orgId, employee_id: agent.id, employee_slug: 'ember', trust_level: 'autonomous',
    channel_event_id: event!.id, runtime_request_key: `deft-channel:${event!.id}:attempt:1`, room: {},
  } as any));
  assert.notEqual(result.isError, true, result.content[0]?.text);
});

const activity = (taskId: string) => rows<{ old_value: string; new_value: string; acting_agent_employee_id: string }>(sql`
  SELECT old_value, new_value, acting_agent_employee_id FROM task_activity WHERE task_id = ${taskId} AND action = 'agent_progress'`);
/** The next hand-over fails, on its last try. */
async function failForGood(before?: () => Promise<unknown>) {
  const waiting = await nextHandOver();
  await ws.run(sql`UPDATE job_queue SET attempts = max_attempts WHERE id = ${waiting!.id}`);
  await before?.();
  await workers._processDequeuedJobForTest(queues.QUEUE_NAMES.AGENT_JOBS, waiting!, {
    resolveHandler: async () => async () => { throw new Error('the database did not answer'); },
  });
  const [job] = await rows<{ status: string }>(sql`SELECT status FROM job_queue WHERE id = ${waiting!.id}`);
  assert.equal(job!.status, 'failed');
}

test('a hand-over that failed for good is shown in the activity of the task', options, async () => {
  const agent = await ws.agent('Lark', dana, { preset: 'workspace' });
  const id = await ws.task(dana);
  await give([id], agent);
  await failForGood();
  assert.deepEqual(await activity(id), [{
    old_value: 'failed', new_value: 'Lark could not be told about this task. Try again.', acting_agent_employee_id: agent.id,
  }]);
  const shown = await call('GET', `/api/tasks/${id}/activity`);
  assert.ok(shown.json.some((line: any) => line.action === 'agent_progress' && line.agent_employee_name === 'Lark'), JSON.stringify(shown.json));

  // Trying again works, and adds no second line.
  assert.equal((await call('POST', `/api/tasks/${id}/agent-handoff`)).status, 200);
  await work(Promise.resolve());
  const events = await rows(sql`SELECT id FROM agent_channel_events WHERE agent_employee_id = ${agent.id}`);
  assert.equal(events.length, 1);
  assert.equal((await activity(id)).length, 1);
});

test('a worker that died on the last try is shown the same way', options, async () => {
  const agent = await ws.agent('Heron', dana, { preset: 'workspace' });
  const id = await ws.task(dana);
  await give([id], agent);
  const job = await nextHandOver();
  await ws.run(sql`UPDATE job_queue SET attempts = max_attempts, lock_expires_at = now() - interval '1 minute' WHERE id = ${job!.id}`);
  await queues.cleanupStaleJobs();
  assert.equal((await activity(id)).length, 1);
});

test('nothing is shown for a task that is no longer the agent’s, or that did arrive', options, async () => {
  const agent = await ws.agent('Swift', dana, { preset: 'workspace' });
  const moved = await ws.task(dana);
  await give([moved], agent);
  await failForGood(() => call('PATCH', `/api/tasks/${moved}`, { assignee_id: dana }));
  assert.deepEqual(await activity(moved), []);

  const arrived = await ws.task(dana);
  await give([arrived], agent);
  await failForGood(async () => {
    const { handleAgentEmployeeTask } = await import('../src/workers/handlers/agent-employee-task.js');
    const [job] = await rows<{ id: string; data: any }>(sql`SELECT id, data FROM job_queue WHERE org_id = ${ws.orgId} AND data->>'taskId' = ${arrived}`);
    await handleAgentEmployeeTask({ id: job!.id, name: 'agent-employee-task', data: job!.data } as any);
  });
  assert.equal((await rows(sql`SELECT id FROM agent_channel_events WHERE source_id = ${arrived}`)).length, 1);
  assert.deepEqual(await activity(arrived), []);
});
