/**
 * A task's status change answers first. The assignee's notice and the agent's
 * event follow from a job written with the change. The line in linked spaces
 * and then the task rules are part of the change itself.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-status-effects-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { jobQueue } from '@deft/db/schema';
import { programPolls } from '../src/lib/agent-personal-program.js';
import { ensureAttentionBackfillForUser, resolveAttentionBySource } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { cleanupStaleJobs, completeJob, dequeueJob, failJob } from '../src/lib/queues.js';
import { QUEUE_WAKE_CHANNEL } from '../src/lib/queue-wake.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { getIO, setupSocket } from '../src/socket.js';
import { _pollQueueBatchForTest, _processDequeuedJobForTest } from '../src/workers/index.js';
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
  for (const id of [owner, member]) await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, id]);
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
  await c.query('DELETE FROM space_members WHERE space_id=$1', [space]).catch(() => undefined);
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
const release = (jobId: string) => c.query('UPDATE job_queue SET run_at=now() WHERE id=$1', [jobId]);

/** Every statement the API sends, with the connection that sent it. */
function statements(t: TestContext) {
  const sent: { client: unknown; text: string }[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  t.mock.method(pg.Client.prototype, 'query', function (this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
    if (this !== c) sent.push({ client: this, text: text.replace(/\s+/g, ' ').trim() });
    return query.apply(this, args);
  });
  return sent;
}
/** Every live event the API sends, by name. */
function liveEvents(t: TestContext) {
  if (!getIO()) setupSocket(createServer());
  const sent: { room: string; event: string; data: any }[] = [];
  t.mock.method(getIO()!, 'to', (room: string) => ({ emit: (event: string, data: unknown) => { sent.push({ room, event, data }); return true; } }));
  return sent;
}
/** Run `then` once, as soon as the next transaction has committed. */
function afterNextCommit(t: TestContext, then: () => Promise<void>) {
  const transaction = db.transaction.bind(db) as (...args: any[]) => Promise<any>;
  const mocked = t.mock.method(db, 'transaction', async (...args: any[]) => {
    mocked.mock.restore();
    const result = await transaction(...args);
    await then();
    return result;
  });
}
const ruleJobs = async (id: string) => (await c.query(`SELECT id FROM job_queue WHERE name='workflow-execute' AND data->>'task_id'=$1`, [id])).rows.length;
/** Runs what the change started, as the worker does. */
const runRules = async (id: string) => {
  for (;;) {
    const job = await dequeueJob('agent-jobs', { orgId: org, jobName: 'workflow-execute' });
    if (!job) break;
    await _processDequeuedJobForTest('agent-jobs', job);
  }
  assert.equal((await c.query(`SELECT 1 FROM job_queue WHERE name='workflow-execute' AND status='completed' AND data->>'task_id'=$1`, [id])).rowCount, 1);
};
/** What the rule did to the task: its comments and its runs. */
const ruleSteps = async (id: string) => [
  (await c.query('SELECT 1 FROM task_comments WHERE task_id=$1', [id])).rowCount,
  (await c.query(`SELECT 1 FROM workflow_runs WHERE result->>'task_id'=$1`, [id])).rowCount,
];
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
  assert.deepEqual([await notices(id), (await lines(id)).length], [[], 1]);
  assert.equal(await ruleJobs(id), 1, 'only what the change itself wrote and started');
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
  assert.deepEqual(await events(id), []);
  await c.query(`UPDATE job_queue SET run_at=now() WHERE id=$1`, [first.id]);
  await drain();
  assert.deepEqual((await lines(id)).map((line) => line.split(' status to ')[1]), ['in review', 'done']);
  assert.deepEqual(await events(id), [
    { kind: 'task.status_changed', old: 'in_progress', new: 'in_review', status: 'in_review' },
    { kind: 'task.status_changed', old: 'in_review', new: 'done', status: 'done' },
  ]);
  assert.equal(await ruleJobs(id), 1);
});

test('the line in a linked space is written and sent before the change answers', async (t) => {
  const live = liveEvents(t);
  const id = await task();
  const { number } = await patch(id, { status: 'done' });
  const line = `Olive changed EFX-${number} status to done`;
  assert.deepEqual(await lines(id), [line]);
  assert.deepEqual(live.filter((one) => one.event === 'message:new').map((one) => [one.room, one.data.content, one.data.user_name]),
    [[`space:${space}`, line, 'Olive']]);
  await drain();
  assert.deepEqual(await lines(id), [line]);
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

test('an agent given the task with a new status hears of it once', async () => {
  const id = await task({ status: 'todo' });
  await patch(id, { assignee_id: agent, status: 'in_progress' });
  const handedOver = (await c.query(`SELECT 1 FROM agent_channel_events WHERE source_id=$1 AND kind='task.assigned'
    UNION ALL SELECT 1 FROM job_queue WHERE name='agent-employee-task' AND data::text LIKE '%'||$1||'%'`, [id])).rowCount;
  assert.ok(handedOver, 'handed over in the request');
  await drain();
  assert.deepEqual((await events(id)).filter((event) => event.kind === 'task.status_changed'), [], 'told once, by the handover');
  assert.equal((await lines(id)).length, 1, 'the space still hears of the new status');
  await patch(id, { status: 'in_review' });
  await drain();
  assert.deepEqual((await events(id)).filter((event) => event.kind === 'task.status_changed').map((event) => event.new), ['in_review']);
});

test('an agent given a task that the same change closes gets no handover, and hears of the closing', async () => {
  for (const status of ['done', 'cancelled']) {
    const id = await task();
    await patch(id, { assignee_id: agent, status });
    await drain();
    assert.deepEqual((await events(id)).map((event) => [event.kind, event.new]), [['task.status_changed', status]]);
  }
});

test('a task deleted in between tells nobody', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  await c.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [id]);
  await drain();
  assert.equal((await effectJobs(id))[0].status, 'completed');
  assert.deepEqual(await notices(id), []);
  await runRules(id);
  assert.deepEqual(await ruleSteps(id), [0, 0], 'the rule finds no task');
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
  assert.deepEqual(await items(id), []);
});

test('an assignee who has left the workspace is not told; everyone else is', async () => {
  const leave = async (person: string, active: boolean) => {
    await c.query('UPDATE org_members SET is_active=$3 WHERE org_id=$1 AND user_id=$2', [org, person, active]);
    if (person === agent) await c.query('UPDATE agent_employees SET is_active=$2 WHERE id=$1', [employee, active]);
  };
  for (const person of [member, agent]) {
    const id = await task({ assignee: person });
    await patch(id, { status: 'done' });
    await leave(person, false);
    try { await drain(); } finally { await leave(person, true); }
    assert.deepEqual([await notices(id), await items(id), await events(id)], [[], [], []]);
    assert.deepEqual([(await lines(id)).length, await ruleJobs(id)], [1, 1]);
  }
});

test('an active agent is told without a membership of its own', async () => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'in_review' });
  await c.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [org, agent]);
  try { await drain(); } finally { await c.query('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [org, agent]); }
  assert.deepEqual([(await notices(id)).length, (await events(id)).length], [1, 1]);
});

test('a guest is told without the name of someone they may not see', async () => {
  const id = await task({ assignee: guest });
  const { number } = await patch(id, { status: 'in_review' });
  await drain();
  assert.deepEqual(await notices(id), [{ user_id: guest, title: `A collaborator moved EFX-${number} to In Review` }]);
});

test('a worker that lost the job of an agent\'s task writes no event and wakes nobody', async (t) => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'in_review' });
  const job = await dequeueJob('task-effects', { orgId: org });
  assert.ok(job);
  await c.query(`UPDATE job_queue SET lock_token='another' WHERE id=$1`, [job.id]);
  const woken = t.mock.method(programPolls, 'notify', () => undefined);
  await assert.rejects(handleTaskStatusEffects({ ...job }), /lost its job lease/);
  assert.deepEqual([await events(id), await notices(id), woken.mock.callCount()], [[], [], 0]);
});

test('the job marks itself first and reads and writes on that one connection until it commits', async (t) => {
  const team = randomUUID();
  await c.query(`INSERT INTO teams(id,org_id,name,handle) VALUES($1,$2,'Effects','effects')`, [team, org]);
  await c.query(`INSERT INTO team_members(id,org_id,team_id,user_id) VALUES($1,$2,$3,$4)`, [randomUUID(), org, team, member]);
  await c.query(`UPDATE agent_employees SET heartbeat_overrides=$2 WHERE id=$1`,
    [employee, { access_policy: { preset: 'team', allowed_team_ids: [team] } }]);
  try {
    for (const actor of [owner, member]) {
      const id = await task({ assignee: agent });
      await patch(id, { status: 'in_review' }, actor);
      const job = await dequeueJob('task-effects', { orgId: org });
      assert.ok(job);
      const sent = statements(t);
      await handleTaskStatusEffects({ ...job });
      t.mock.restoreAll();
      const begin = sent.findIndex((one) => /^begin/i.test(one.text));
      const commit = sent.findIndex((one) => /^commit/i.test(one.text));
      assert.ok(begin >= 0 && commit > begin);
      assert.match(sent[begin + 1]!.text, /^UPDATE job_queue SET data = data \|\| '\{"applied": true\}'/);
      assert.deepEqual(sent.slice(0, begin).filter((one) => !/^SELECT .* FROM job_queue self/.test(one.text)), []);
      const elsewhere = sent.slice(begin, commit).filter((one) => one.client !== sent[begin]!.client);
      assert.deepEqual(elsewhere.map((one) => one.text), []);
      assert.ok(sent.slice(begin, commit).some((one) => /^insert into "agent_channel_events"/.test(one.text)));
      assert.equal((await events(id)).length, 1);
    }
  } finally {
    await c.query(`UPDATE agent_employees SET heartbeat_overrides=NULL WHERE id=$1`, [employee]);
    await c.query('DELETE FROM team_members WHERE team_id=$1', [team]);
    await c.query('DELETE FROM teams WHERE id=$1', [team]);
  }
});

test('an agent waiting for work is woken once its event can be read', async (t) => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'in_review' });
  const seen: Promise<{ kind: string }[]>[] = [];
  t.mock.method(programPolls, 'notify', (orgId: string, employeeId: string) => {
    assert.deepEqual([orgId, employeeId], [org, employee]);
    seen.push(events(id));
  });
  await drain();
  assert.deepEqual((await Promise.all(seen)).map((rows) => rows.length), [1]);
});

test('a job stopped between its commit and the live send repeats nothing and still fills the Inbox', async (t) => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'done' });
  const job = await dequeueJob('task-effects', { orgId: org });
  assert.ok(job);
  t.mock.method(programPolls, 'notify', () => { throw new Error('stopped'); });
  await assert.rejects(handleTaskStatusEffects({ ...job }), /stopped/);
  t.mock.restoreAll();
  assert.deepEqual([(await notices(id)).length, (await events(id)).length, (await items(id)).length], [1, 1, 0]);
  await failJob(job.id, job.lockToken, 'stopped');
  await release(job.id);
  await drain();
  assert.deepEqual([(await notices(id)).length, (await events(id)).length, (await items(id)).length, (await lines(id)).length, await ruleJobs(id)],
    [1, 1, 1, 1, 1]);
});

test('the live notice is sent only to someone who may still see the task', async (t) => {
  const live = liveEvents(t);
  const shown = await task({ assignee: guest }), hidden = await task({ assignee: guest });
  await patch(shown, { status: 'in_review' });
  await drain();
  await patch(hidden, { status: 'in_review' });
  afterNextCommit(t, async () => {
    await c.query('UPDATE tasks SET assignee_id=NULL WHERE id=$1', [hidden]);
  });
  await drain();
  assert.equal((await notices(hidden)).length, 1);
  assert.deepEqual(live.filter((one) => one.event === 'notification:new').map((one) => [one.room, one.data.metadata.task_id]),
    [[`org-user:${org}:${guest}`, shown]]);
});

test('a failed release still answers with the saved change and sends task:updated', async (t) => {
  const live = liveEvents(t);
  const id = await task({ assignee: member });
  const update = db.update.bind(db) as (table: unknown) => any;
  t.mock.method(db, 'update', (table: unknown) => {
    if (table === jobQueue) throw new Error('private detail');
    return update(table);
  });
  const warned = t.mock.method(console, 'warn', () => undefined);
  assert.equal((await patch(id, { status: 'done' })).status, 'done');
  t.mock.reset();
  assert.deepEqual(live.filter((one) => one.event === 'task:updated').map((one) => one.data.id), [id]);
  assert.equal(warned.mock.calls.length, 1);
  assert.doesNotMatch(String(warned.mock.calls[0]!.arguments), /private detail/);
  const [job] = await effectJobs(id);
  assert.deepEqual([job.status, job.due], ['pending', false], 'it runs when its hold is over');
  await release(job.id);
  await drain();
  assert.equal((await notices(id)).length, 1);
});

test('the change, its activity, its job, its lines and then its task rules are one transaction', async (t) => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  const sent = statements(t);
  await patch(id, { status: 'in_progress', title: 'Ship it soon' });
  t.mock.restoreAll();
  const from = sent.findIndex((one) => /^begin/i.test(one.text));
  const to = sent.findIndex((one) => /^commit/i.test(one.text));
  assert.deepEqual(sent.slice(from, to + 1).map((one) => one.text.split(' ').slice(0, 3).join(' ')),
    // Under the row lock the task is read once more, for whoever may see it by then.
    ['begin', 'select "id" from', 'select "id", "org_id",', 'select "tasks"."id", "tasks"."created_by",', 'update "tasks" set', 'insert into "task_activity"', 'insert into "job_queue"',
      'select "project_spaces"."space_id", "users"."name"',
      // Who reads the linked space, and whether all of them can open the task.
      'savepoint sp1', 'SELECT conv.id AS', 'SELECT CASE WHEN', 'release savepoint sp1', 'insert into "messages"', 'WITH started AS', 'commit']);
  const { rows } = await c.query(`SELECT action FROM task_activity WHERE task_id=$1 ORDER BY action`, [id]);
  assert.deepEqual(rows.map((row) => row.action), ['status_changed', 'status_changed', 'title_changed']);
});

test('a later change of the task is claimed only once the earlier one has ended', async () => {
  const id = await task({ assignee: member }), other = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await patch(id, { status: 'done' });
  await patch(other, { status: 'in_review' });
  const [first, second] = await effectJobs(id);
  await c.query(`UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE id=$1`, [first.id]);
  const claim = () => dequeueJob('task-effects', { orgId: org });
  assert.equal((await claim())?.data.task_id, other, 'another task does not wait');
  assert.equal(await claim(), null, 'the earlier one is still held');
  await release(first.id);
  const running = await claim();
  assert.equal(running?.id, first.id);
  assert.equal(await claim(), null, 'the earlier one is running');
  await c.query(`UPDATE job_queue SET lock_expires_at=now()-interval '1 second' WHERE id=$1`, [first.id]);
  assert.equal(await claim(), null, 'and still comes first when its worker stopped');
  await c.query(`UPDATE job_queue SET lock_expires_at=now()+interval '1 minute' WHERE id=$1`, [first.id]);
  assert.equal(await completeJob(first.id, running!.lockToken), true);
  assert.equal((await claim())?.id, second.id);
});

test('the handler itself also waits for an earlier change', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await patch(id, { status: 'done' });
  const [, second] = await effectJobs(id);
  await assert.rejects(handleTaskStatusEffects({ id: second.id, name: 'task-status-effects', data: second.data, attempts: 1, orgId: org }),
    /an earlier change of this task comes first/);
});

test('an earlier job that failed for good does not hold up the next', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await patch(id, { status: 'done' });
  const job = await dequeueJob('task-effects', { orgId: org });
  await failJob(job!.id, job!.lockToken, 'broken', { terminal: true });
  await drain();
  assert.deepEqual((await effectJobs(id)).map((row) => row.status), ['failed', 'completed']);
  assert.deepEqual((await notices(id)).map((notice) => notice.title.split(' to ')[1]), ['Done']);
});

test('a job that ends wakes the next change of its task, and only then', async () => {
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await listener.connect();
  const heard: string[] = [];
  listener.on('notification', (notice) => { if (notice.payload?.startsWith('task-effects:')) heard.push(notice.payload); });
  await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
  const during = async (work: () => Promise<unknown>) => {
    await listener.query('SELECT 1');
    heard.length = 0;
    await work();
    await listener.query('SELECT 1');
    return heard.map((payload) => payload.endsWith('!'));
  };
  try {
    const ends: [string, (jobId: string, token: string) => Promise<unknown>][] = [
      ['completed', completeJob],
      ['failed for good', (jobId, token) => failJob(jobId, token, 'broken', { terminal: true })],
      ['stopped for good', async (jobId) => {
        await c.query(`UPDATE job_queue SET lock_expires_at=now()-interval '1 second', attempts=max_attempts WHERE id=$1`, [jobId]);
        await cleanupStaleJobs();
      }],
    ];
    for (const [name, end] of ends) {
      const id = await task({ assignee: member });
      await patch(id, { status: 'in_review' });
      await patch(id, { status: 'done' });
      await patch(await task({ assignee: member }), { status: 'in_review' });
      const first = await dequeueJob('task-effects', { orgId: org });
      assert.deepEqual(await during(() => end(first!.id, first!.lockToken)), [true], name);
      const second = await dequeueJob('task-effects', { orgId: org });
      assert.equal(second?.data.new_status, 'done');
      assert.deepEqual(await during(() => end(second!.id, second!.lockToken)), [], `${name}, only another task waits`);
      await c.query('DELETE FROM job_queue WHERE org_id=$1', [org]);
    }
  } finally {
    await listener.end();
  }
});

test('claiming a task-effects job reads the queue by index behind 10,000 other waiting jobs', async (t) => {
  await patch(await task({ assignee: member }), { status: 'in_review' });
  await c.query(`INSERT INTO job_queue(id,org_id,queue,name,data,status,run_at)
    SELECT gen_random_uuid(),$1,'agent-jobs','plan-check','{}','pending',now() FROM generate_series(1,10000)`, [org]);
  await c.query('ANALYZE job_queue');
  let claim: { text: string; values: unknown[] } | undefined;
  const query = pg.Client.prototype.query as (...args: any[]) => unknown;
  t.mock.method(pg.Client.prototype, 'query', function (this: unknown, ...args: any[]) {
    if (/\bclaimed AS \(\s*UPDATE job_queue/.test(args[0]?.text ?? '')) claim = { text: args[0].text, values: args[1] ?? args[0].values };
    return query.apply(this, args);
  });
  assert.ok(await dequeueJob('task-effects'));
  t.mock.restoreAll();
  const { rows } = await c.query(`EXPLAIN ${claim!.text}`, claim!.values);
  const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
  assert.doesNotMatch(plan, /Seq Scan on job_queue/, plan);
  assert.match(plan, /job_queue_poll_idx/);
  await c.query('DELETE FROM job_queue WHERE org_id=$1', [org]);
  await c.query('ANALYZE job_queue');
});

test('a job that runs before the request is done does not lose its notice', async (t) => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await drain();
  assert.equal((await items(id))[0].state, 'open_unseen');
  afterNextCommit(t, async () => {
    await release((await effectJobs(id)).at(-1)!.id);
    await drain();
  });
  const { number } = await patch(id, { status: 'done' });
  assert.deepEqual(await items(id), [{ user_id: member, state: 'open_unseen', title: `Olive moved EFX-${number} to Done` }]);
});

test('an Inbox item that takes the new notice while the old one is being closed stays open', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await drain();
  const close = (except: string) => resolveAttentionBySource({
    orgId: org, sourceType: 'task', sourceId: id, resolution: 'task_completed', actorUserId: owner, exceptSourceEventId: except,
  });
  await c.query('BEGIN');
  await c.query(`UPDATE attention_items SET source_event_id='notification:new' WHERE org_id=$1 AND source_id=$2`, [org, id]);
  const closing = close('notification:new');
  await new Promise((resolve) => setTimeout(resolve, 200));
  await c.query('COMMIT');
  await closing;
  assert.equal((await items(id))[0].state, 'open_unseen');
  await close('notification:other');
  assert.equal((await items(id))[0].state, 'resolved');
});

test('a late notice of a task closed, given away or deleted since opens nothing in the Inbox', async (t) => {
  const live = liveEvents(t);
  const since: Record<string, (id: string) => Promise<unknown>> = {
    closed: (id) => patch(id, { status: 'done' }, member),
    'closed, opened and closed again': async (id) => {
      await patch(id, { status: 'in_progress' }, member);
      await patch(id, { status: 'done' }, member);
    },
    'given away': (id) => patch(id, { assignee_id: owner }),
    'given away and back': async (id) => {
      await patch(id, { assignee_id: null }, member);
      await patch(id, { assignee_id: member }, member);
    },
    'due another day': (id) => patch(id, { due_date: '2027-04-01' }, member),
    deleted: (id) => c.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [id]),
  };
  for (const [name, change] of Object.entries(since)) {
    const id = await task({ assignee: member });
    await patch(id, { status: name.startsWith('closed,') ? 'done' : 'in_review' });
    // The notice is written, and the worker stops before it copies it.
    const job = await dequeueJob('task-effects', { orgId: org });
    afterNextCommit(t, async () => { throw new Error('stopped'); });
    await assert.rejects(handleTaskStatusEffects({ ...job! }), /stopped/);
    await change(id);
    await failJob(job!.id, job!.lockToken, 'stopped');
    await release(job!.id);
    live.length = 0;
    await drain();
    await ensureAttentionBackfillForUser({ orgId: org, userId: member, role: 'member' });
    assert.equal((await notices(id)).length, 1, name);
    assert.deepEqual((await items(id)).filter((item) => item.user_id === member && item.state !== 'resolved'), [], name);
    assert.deepEqual(live.filter((one) => one.event === 'attention:new' && one.data.source_id === id), [], name);
  }
});

test('a notice shown before the task was closed is closed with it', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'in_review' });
  await drain();
  await c.query(`UPDATE tasks SET status='done' WHERE id=$1`, [id]);
  await c.query(`UPDATE job_queue SET status='pending', run_at=now() WHERE name='task-status-effects' AND org_id=$1`, [org]);
  await drain();
  assert.deepEqual((await items(id)).map((item) => item.state), ['resolved']);
});

test('the assignee keeps the open notice of the change that closed the task', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  await drain();
  assert.deepEqual((await items(id)).map((item) => item.state), ['open_unseen']);
});

test('at most two of these jobs run at once', async () => {
  for (let i = 0; i < 3; i += 1) await patch(await task(), { status: 'in_review' });
  let running = 0, most = 0;
  const poll = () => _pollQueueBatchForTest('task-effects', {
    resolveHandler: async () => async () => {
      most = Math.max(most, running += 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      running -= 1;
    },
  });
  await poll();
  const { rows } = await c.query(`SELECT status, count(*)::int AS n FROM job_queue WHERE org_id=$1 AND queue='task-effects' GROUP BY 1 ORDER BY 1`, [org]);
  assert.deepEqual([most, rows], [2, [{ status: 'completed', n: 2 }, { status: 'pending', n: 1 }]]);
});

test('a job that waited for days still tells everyone', async () => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'done' });
  await c.query(`UPDATE job_queue SET created_at=now()-interval '3 days' WHERE org_id=$1`, [org]);
  await drain();
  assert.equal((await effectJobs(id))[0].status, 'completed');
  assert.deepEqual((await events(id)).map((event) => event.new), ['done']);
  assert.equal((await lines(id)).length, 1);
  assert.equal(await ruleJobs(id), 1, 'the change had started its rule already');
});

test('a change in a project deleted since tells nobody', async () => {
  const id = await task({ assignee: agent });
  await patch(id, { status: 'done' });
  await c.query('UPDATE projects SET is_deleted=true WHERE id=$1', [project]);
  try { await drain(); await runRules(id); } finally { await c.query('UPDATE projects SET is_deleted=false WHERE id=$1', [project]); }
  assert.equal((await effectJobs(id))[0].status, 'completed');
  assert.deepEqual([await notices(id), await events(id)], [[], []]);
  assert.deepEqual(await ruleSteps(id), [0, 0], 'the rule leaves a task of a deleted project alone');
});

test('a job from before changes started the rules themselves starts them once', async () => {
  const id = await task({ assignee: member });
  await patch(id, { status: 'done' });
  await c.query(`DELETE FROM job_queue WHERE name='workflow-execute' AND org_id=$1`, [org]);
  await c.query(`UPDATE job_queue SET data = data - 'rules_started' WHERE name='task-status-effects' AND org_id=$1`, [org]);
  await drain();
  assert.equal(await ruleJobs(id), 1);
  await c.query(`UPDATE job_queue SET status='pending', run_at=now() WHERE name='task-status-effects' AND org_id=$1`, [org]);
  await drain();
  assert.equal(await ruleJobs(id), 1);
});
