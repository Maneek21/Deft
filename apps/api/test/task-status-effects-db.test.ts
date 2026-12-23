/**
 * A task's status change answers first. The assignee's notice, the agent's
 * event, the workflow rules and the line in linked spaces follow from a job
 * written with the change.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-status-effects-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { dequeueJob } from '../src/lib/queues.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { _pollQueueBatchForTest } from '../src/workers/index.js';
import { handleTaskStatusEffects } from '../src/workers/handlers/task-status-effects.js';
import { drainTaskEffects } from './fixtures/drain-task-effects.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), owner = randomUUID(), member = randomUUID(), guest = randomUUID(), agent = randomUUID();
const employee = randomUUID(), project = randomUUID(), space = randomUUID(), rule = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  for (const [id, name, role] of [[owner, 'Olive', 'owner'], [member, 'Mo', 'member'], [guest, 'Gus', 'guest'], [agent, 'Claude', 'member']] as const) {
    await c.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@effects.test',$2,$3::user_kind,$4)`,
      [id, name, id === agent ? 'agent' : 'human', id === agent]);
    await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)`, [randomUUID(), org, id, role]);
  }
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Effects','EFX')`, [project, org]);
  await c.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,is_byoa,is_active,created_by,project_ids)
    VALUES($1,$2,$3,'Claude',$1,'custom','test',true,true,$4,$5)`, [employee, org, agent, owner, [project]]);
  await c.query('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [employee, agent]);
  await c.query(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'effects','private',$3)`, [space, org, owner]);
  await c.query(`INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)`, [randomUUID(), project, space]);
  await c.query(`INSERT INTO workflow_rules(id,org_id,name,trigger_type,trigger_config,action_type,action_config,is_active,created_by)
    VALUES($1,$2,'Closed','task.status_changed','{"to_status":"done"}','add_comment','{"template":"Closed."}',true,$3)`, [rule, org, owner]);
});

beforeEach(async () => { await c.query('DELETE FROM job_queue WHERE org_id=$1', [org]); });

after(async () => {
  await c.query('UPDATE users SET agent_employee_id=NULL WHERE id=$1', [agent]).catch(() => undefined);
  for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications', 'agent_actions', 'agent_channel_events',
    'messages', 'workflow_rules', 'task_activity', 'task_comments', 'tasks', 'agent_employees']) {
    await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
  }
  await c.query('DELETE FROM project_spaces WHERE project_id=$1', [project]).catch(() => undefined);
  for (const table of ['spaces', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[owner, member, guest, agent]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function task(fields: { assignee?: string; recurrence?: string; status?: string } = {}): Promise<string> {
  const id = randomUUID();
  const { rows: [{ number }] } = await c.query('UPDATE projects SET task_counter=task_counter+1 WHERE id=$1 RETURNING task_counter AS number', [project]);
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,assignee_id,recurrence,due_date)
    VALUES($1,$2,$3,$4,'Ship it',$5,$6,$7,$8,'2027-03-01')`,
  [id, org, project, number, fields.status ?? 'in_progress', owner, fields.assignee ?? null, fields.recurrence ?? null]);
  return id;
}
async function patch(id: string, body: Record<string, unknown>, actor = owner) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { id: actor, org_id: org, email: `${actor}@effects.test`, role: actor === owner ? 'owner' : 'member', sid: 's' } as never);
    await next();
  });
  app.route('/', taskRoutes);
  const res = await app.request(`/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text);
}
const drain = () => drainTaskEffects(org);
const notices = async (id: string) => (await c.query(
  `SELECT user_id, title FROM notifications WHERE metadata->>'task_id'=$1 AND type='task_updated' ORDER BY created_at`, [id])).rows;
const items = async (id: string) => (await c.query(
  `SELECT user_id, state, title FROM attention_items WHERE org_id=$1 AND source_type='task' AND source_id=$2`, [org, id])).rows;
const lines = async (id: string) => (await c.query(
  `SELECT m.content FROM messages m JOIN tasks t ON t.id=$2 WHERE m.space_id=$1 AND m.content LIKE '%EFX-'||t.number||' %' ORDER BY m.created_at`, [space, id])).rows.map((row) => row.content);
const events = async (id: string) => (await c.query(
  `SELECT kind, payload->>'old_status' AS old, payload->>'new_status' AS new, payload->>'status' AS status
   FROM agent_channel_events WHERE source_id=$1 ORDER BY created_at`, [id])).rows;
const ruleJobs = async (id: string) => (await c.query(`SELECT id FROM job_queue WHERE name='workflow-execute' AND data->>'task_id'=$1`, [id])).rows.length;
const effectJobs = async (id: string) => (await c.query(
  `SELECT id, queue, status, attempts, run_at <= now() AS due, data FROM job_queue WHERE name='task-status-effects' AND data->>'task_id'=$1 ORDER BY created_at`, [id])).rows;

test('the change answers with its activity saved, and the rest waits in a job due now', async () => {
  const id = await task({ assignee: member });
  const answer = await patch(id, { status: 'in_review' });
  assert.equal(answer.status, 'in_review');
  assert.equal(answer.project_prefix, 'EFX');
  assert.equal(answer.project_name, 'Effects');
  const { rows: activity } = await c.query(`SELECT id, old_value, new_value FROM task_activity WHERE task_id=$1 AND action='status_changed'`, [id]);
  assert.deepEqual(activity.map((row) => [row.old_value, row.new_value]), [['in_progress', 'in_review']]);
  assert.deepEqual(await notices(id), []);
  const [job, ...others] = await effectJobs(id);
  assert.equal(others.length, 0);
  assert.equal(job.status, 'pending');
  assert.equal(job.due, true);
  assert.equal(job.data.activity_id, activity[0].id);

  await drain();
  assert.deepEqual(await notices(id), [{ user_id: member, title: `Olive moved EFX-${answer.number} to In Review` }]);
  assert.equal((await items(id))[0].state, 'open_unseen');
  assert.deepEqual(await lines(id), [`Olive changed EFX-${answer.number} status to in review`]);
  assert.equal(await ruleJobs(id), 0, 'the rule is for done only');
});

test('a server that knows only the older queues does not claim the job', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  for (const queue of ['agent-jobs', 'scheduled-jobs'] as const) assert.equal(await dequeueJob(queue, { orgId: org }), null);
  assert.equal((await effectJobs(id))[0].status, 'pending');
});

test('a change of something else queues no job', async () => {
  const id = await task({ assignee: member });
  await patch(id, { title: 'Ship it now' });
  await patch(id, { title: 'Ship it later', sort_order: 3 });
  assert.equal((await effectJobs(id)).length, 0);
});

test('a job that runs again repeats nothing', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  const job = await dequeueJob('task-effects', { orgId: org });
  assert.ok(job);
  await handleTaskStatusEffects({ ...job });
  // Stopped before the job was settled: the lease runs out and it is claimed again.
  await c.query(`UPDATE job_queue SET status='pending', lock_token=NULL, run_at=now() WHERE id=$1`, [job.id]);
  await drain();
  assert.equal((await effectJobs(id))[0].attempts, 2);
  assert.equal((await notices(id)).length, 1);
  assert.equal((await items(id)).length, 1);
  assert.equal((await lines(id)).length, 1);
  assert.equal(await ruleJobs(id), 1);
});

test('a job stopped before the Inbox copy makes it on the next run', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await drain();
  await c.query(`DELETE FROM attention_events WHERE org_id=$1`, [org]);
  await c.query(`DELETE FROM attention_items WHERE org_id=$1`, [org]);
  await c.query(`UPDATE job_queue SET status='pending', run_at=now() WHERE name='task-status-effects' AND org_id=$1`, [org]);
  await drain();
  assert.equal((await notices(id)).length, 1);
  assert.equal((await items(id)).length, 1);
});

test('a worker that lost the job changes nothing', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  const job = await dequeueJob('task-effects', { orgId: org });
  assert.ok(job);
  await c.query(`UPDATE job_queue SET lock_token='another' WHERE id=$1`, [job.id]);
  await assert.rejects(handleTaskStatusEffects({ ...job }), /lost its job lease/);
  assert.deepEqual([await notices(id), await lines(id), await ruleJobs(id)], [[], [], 0]);
});

test('two quick changes are told in their order, with their own statuses', async () => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'in_review' });
  await patch(id, { status: 'done' });
  // The later one alone waits for the earlier one.
  const [first, second] = await effectJobs(id);
  await c.query(`UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE id=$1`, [first.id]);
  await _pollQueueBatchForTest('task-effects');
  const waiting = (await effectJobs(id)).find((job) => job.id === second.id);
  assert.equal(waiting.status, 'pending');
  assert.deepEqual(await lines(id), []);
  await c.query(`UPDATE job_queue SET run_at=now() WHERE id=$1`, [first.id]);
  await drain();
  assert.deepEqual((await lines(id)).map((line) => line.split(' status to ')[1]), ['in review', 'done']);
  assert.deepEqual(await events(id), [
    { kind: 'task.status_changed', old: 'in_progress', new: 'in_review', status: 'in_review' },
    { kind: 'task.status_changed', old: 'in_review', new: 'done', status: 'done' },
  ]);
  assert.equal(await ruleJobs(id), 1);
});

test('two changes at the same moment queue one job per saved change, in the order saved', async () => {
  const id = await task({ assignee: member });
  await Promise.all([patch(id, { status: 'backlog' }), patch(id, { status: 'cancelled' })]);
  const jobs = await effectJobs(id);
  assert.equal(jobs.length, 2);
  jobs.reduce((before, job) => { assert.equal(job.data.old_status, before); return job.data.new_status; }, 'in_progress');
  await drain();
  assert.equal((await lines(id)).length, jobs.length);
});

test('closing a task twice at the same moment tells everyone once', async () => {
  const id = await task({ assignee: agent });
  await Promise.all([patch(id, { status: 'done' }), patch(id, { status: 'done' })]);
  assert.equal((await effectJobs(id)).length, 1);
  await drain();
  assert.deepEqual([(await notices(id)).length, (await events(id)).length, (await lines(id)).length, await ruleJobs(id)], [1, 1, 1, 1]);
});

test('closing a repeating task has made the next one before the job may run', async () => {
  const id = await task({ assignee: member, recurrence: 'weekly' });
  await patch(id, { status: 'done' });
  assert.equal((await c.query('SELECT 1 FROM tasks WHERE recurrence_source_id=$1', [id])).rowCount, 1);
  assert.equal((await effectJobs(id))[0].due, true, 'released');
  await drain();
  await drain();
  assert.equal((await c.query('SELECT 1 FROM tasks WHERE recurrence_source_id=$1', [id])).rowCount, 1);
  assert.equal(await ruleJobs(id), 1);
});

test('an agent given the task with a new status hears of the task first', async () => {
  const id = await task({ status: 'todo' });
  await patch(id, { assignee_id: agent, status: 'in_progress' });
  const handedOver = (await c.query(`SELECT 1 FROM agent_channel_events WHERE source_id=$1 AND kind='task.assigned'
    UNION ALL SELECT 1 FROM job_queue WHERE name='agent-employee-task' AND data::text LIKE '%'||$1||'%'`, [id])).rowCount;
  assert.ok(handedOver, 'handed over in the request');
  assert.deepEqual((await events(id)).filter((event) => event.kind === 'task.status_changed'), []);
  await drain();
  assert.deepEqual((await events(id)).filter((event) => event.kind === 'task.status_changed').map((event) => event.new), ['in_progress']);
});

test('a task deleted in between tells nobody', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  await c.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [id]);
  await drain();
  assert.equal((await effectJobs(id))[0].status, 'completed');
  assert.deepEqual([await notices(id), await lines(id), await ruleJobs(id)], [[], [], 0]);
});

test('an assignee who may no longer see the task is not told', async () => {
  for (const person of [member, agent]) {
    const id = await task({ assignee: person });
    await patch(id, { status: 'in_review' });
    await c.query(`UPDATE tasks SET assignee_id=NULL, metadata='{"visibility":"restricted"}' WHERE id=$1`, [id]);
    await drain();
    assert.deepEqual([await notices(id), await items(id), await events(id)], [[], [], []]);
  }
});

test('a late notice of a task closed since does not stay open in the Inbox', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await patch(id, { status: 'done' }, member);
  await drain();
  assert.equal((await notices(id)).length, 1, 'only the change someone else made');
  assert.deepEqual((await items(id)).map((item) => item.state), ['resolved']);
});
