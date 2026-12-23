// Task rules start from every change of a task (lib/task-rules.ts): whoever or
// whatever made it, with the change itself, and once.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-rules-start-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { executeAction } from '../src/lib/agent-actions.js';
import { executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import { humanTaskTransition, humanTaskUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { agentRoutes } from '../src/routes/agent.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { closeTasksForMergedPR } from '../src/workers/github-sync.js';
import { taskRulesWorkspace } from './fixtures/task-rules-workspace.js';

let w: Awaited<ReturnType<typeof taskRulesWorkspace>>;
let rule: string;
before(async () => { w = await taskRulesWorkspace(); });
after(async () => { await w.clearRules(); await w.end(); await closeDb(); });
beforeEach(async () => {
  await w.clearRules();
  rule = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' } });
  await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, is_active: false });
  await w.rule('task.status_changed', { trigger_config: { to_status: 'in_review' } });
  await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, org_id: w.otherOrg, created_by: w.P.outsider });
});

const tasksApi = async (who: string) => w.as(who, { '/api/tasks': taskRoutes });
const action = async (name: string, params: Record<string, unknown>) => {
  const id = randomUUID();
  await w.q(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status) VALUES ($1, $2, $3, $4, $5, 'quick', 'approved')`, [id, w.org, w.P.owner, name, params]);
  const done = await executeAction(id, name, params, w.org, w.P.owner);
  assert.equal(done.success, true, done.error);
  return id;
};
const employeeContext = () => ({ org_id: w.org, employee_id: w.employee, employee_slug: `rob-${w.tag}`, trust_level: 'autonomous' as const });
const appContext = (who: string) => ({ org_id: w.org, user_id: who, role: 'member' as const, scopes: ['read:tasks', 'write:tasks'] });
const keyOf = async (taskId: string) => (await w.q(`SELECT p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`, [taskId]))[0].key as string;
const comments = async (taskId: string) => (await w.q(`SELECT content FROM task_comments WHERE task_id = $1 AND content LIKE 'The rule%'`, [taskId])).length;

const PATHS: Array<[string, (task: string) => Promise<unknown>, () => string]> = [
  ['a person', async (task) => (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' }), () => w.P.member],
  ['a bulk edit', async (task) => (await tasksApi(w.P.member))('PATCH', '/api/tasks/bulk', { task_ids: [task, await w.task({ status: 'done' })], updates: { status: 'done' } }), () => w.P.member],
  ['Defty moving a task', (task) => action('update_task_status', { resolved_task_id: task, new_status: 'done' }), () => w.P.owner],
  ['Defty closing a task', (task) => action('close_task', { resolved_task_id: task }), () => w.P.owner],
  ['an agent', (task) => executeTaskUpdate({ caller_employee_slug: `rob-${w.tag}`, task_id: task, patch: { status: 'done' } }, employeeContext()), () => w.P.agent],
  ['a personal AI app that edits', (task) => humanTaskUpdate({ task_id: task, patch: { status: 'done' } }, appContext(w.P.second)), () => w.P.second],
  ['a personal AI app that moves', (task) => humanTaskTransition({ task_id: task, status: 'done' }, appContext(w.P.second)), () => w.P.second],
  ['a merged pull request', async (task) => closeTasksForMergedPR({ org_id: w.org, pr_number: 7, title: `Ship ${await keyOf(task)}`, body: null, url: null }), () => w.P.agent],
];

for (const [name, change, actor] of PATHS) {
  test(`a status change by ${name} starts the rule once`, async () => {
    const task = await w.task({ status: 'in_progress' });
    await change(task);
    assert.equal((await w.q('SELECT status FROM tasks WHERE id = $1', [task]))[0].status, 'done');
    const jobs = await w.started(task);
    assert.deepEqual(jobs.map((job) => [job.workflow_id, job.actor_user_id, job.event.kind, job.event.status]), [[rule, actor(), 'task.status_changed', 'done']]);
    assert.ok(jobs[0]!.event.id && Date.parse(jobs[0]!.event.at));
    // The same again changes nothing, so it starts nothing.
    await change(task).catch(() => undefined);
    assert.equal((await w.started(task)).length, 1);
    assert.equal(await w.drain('workflow-execute'), 1);
    assert.equal(await comments(task), 1);
  });
}

test('undoing a status change starts the rules on the status it goes back to', async () => {
  const back = await w.rule('task.status_changed', { trigger_config: { to_status: 'in_progress' } });
  const task = await w.task({ status: 'in_progress' });
  const id = await action('update_task_status', { resolved_task_id: task, new_status: 'done' });
  const undone = await (await w.as(w.P.owner, { '/api/agent': agentRoutes }))('POST', `/api/agent/actions/${id}/undo`);
  assert.equal(undone.status, 200, undone.text);
  assert.deepEqual((await w.started(task)).map((job) => [job.workflow_id, job.event.status]), [[rule, 'done'], [back, 'in_progress']]);
});

test('an edit that leaves the status starts nothing', async () => {
  const task = await w.task({ status: 'done' });
  const api = await tasksApi(w.P.member);
  assert.equal((await api('PATCH', `/api/tasks/${task}`, { title: 'Renamed', status: 'done' })).status, 200);
  assert.equal((await api('PATCH', `/api/tasks/${task}`, { status: 'in_progress' })).status, 200);
  assert.deepEqual(await w.started(task), []);
});

test('a change whose rules cannot be queued is not saved', async () => {
  await w.q(`CREATE OR REPLACE FUNCTION refuse_rules_${w.tag}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.name = 'workflow-execute' AND NEW.org_id = '${w.org}' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$`);
  await w.q(`CREATE TRIGGER refuse_rules_${w.tag} BEFORE INSERT ON job_queue FOR EACH ROW EXECUTE FUNCTION refuse_rules_${w.tag}()`);
  try {
    for (const [name, change] of PATHS) {
      const task = await w.task({ status: 'in_progress' });
      await Promise.resolve(change(task)).catch(() => undefined);
      assert.equal((await w.q('SELECT status FROM tasks WHERE id = $1', [task]))[0].status, 'in_progress', name);
    }
  } finally {
    await w.q(`DROP TRIGGER refuse_rules_${w.tag} ON job_queue`);
    await w.q(`DROP FUNCTION refuse_rules_${w.tag}()`);
  }
});

test('a run that is delivered again does nothing more', async () => {
  const task = await w.task({ status: 'in_progress' });
  await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' });
  await w.drain('workflow-execute');
  // The worker stopped after the steps were saved and before the job was settled.
  await w.q(`UPDATE job_queue SET status = 'pending', run_at = now() WHERE name = 'workflow-execute' AND org_id = $1`, [w.org]);
  assert.equal(await w.drain('workflow-execute'), 1);
  assert.equal(await comments(task), 1);
  assert.equal((await w.q('SELECT id FROM workflow_runs WHERE rule_id = $1', [rule])).length, 1);
});

test('a step that fails is undone alone', async () => {
  await w.q('UPDATE workflow_rules SET action_type = $2, action_config = $3 WHERE id = $1', [rule, 'composite', { actions: [
    { kind: 'add_comment', template: 'The rule ran.' }, { kind: 'notify', user_id: w.P.left }, { kind: 'notify', user_id: w.P.second },
  ] }]);
  const task = await w.task({ status: 'in_progress' });
  await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' });
  await w.drain('workflow-execute');
  assert.equal(await comments(task), 1);
  const [run] = await w.q('SELECT status, result FROM workflow_runs WHERE rule_id = $1', [rule]);
  assert.deepEqual([run.status, run.result.actions.map((step: any) => step.ok)], ['failed', [true, false, true]]);
  assert.equal((await w.q(`SELECT id FROM notifications WHERE user_id = $1 AND metadata->>'task_id' = $2`, [w.P.second, task])).length, 1);
  const [sync] = await w.q(`SELECT data FROM job_queue WHERE name = 'notification-attention-sync' AND org_id = $1`, [w.org]);
  assert.equal(sync.data.notificationIds.length, 1, 'its Inbox copy is made from the queue');
});

test('the next copy of a repeating task does not carry what the rule adds to the finished one', async () => {
  const label = randomUUID();
  await w.q(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Shipped', '#000000')`, [label, w.org]);
  await w.q('UPDATE workflow_rules SET action_type = $2, action_config = $3 WHERE id = $1', [rule, 'add_label', { label_id: label }]);
  const task = await w.task({ status: 'in_progress', recurrence: 'daily', due_date: '2027-03-01' });
  await humanTaskTransition({ task_id: task, status: 'done' }, appContext(w.P.second));
  const [job] = await w.started(task);
  assert.equal(job!.due, false, 'the run waits until the copy is made');
  const throughPatch = await w.task({ status: 'in_progress', recurrence: 'daily', due_date: '2027-03-01' });
  await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${throughPatch}`, { status: 'done' });
  assert.equal((await w.started(throughPatch))[0]!.due, true, 'a saved page change lets it go once the copy is there');
});
