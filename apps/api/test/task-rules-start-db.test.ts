// Task rules start from every change of a task (lib/task-rules.ts): whoever or
// whatever made it, with the change itself, and once.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-rules-start-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { executeAction } from '../src/lib/agent-actions.js';
import { executeTaskCreate, executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import { humanTaskCreate, humanTaskTransition, humanTaskUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { agentRoutes } from '../src/routes/agent.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { workflowRoutes } from '../src/routes/workflows.js';
import { memberRoutes } from '../src/routes/members.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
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

/** The rules that started on a task: what from, and by whom. */
const starts = async (task: string) => (await w.started(task)).map((job) => [job.event.kind, job.actor_user_id]);
const both = async () => {
  await w.clearRules();
  return { created: await w.rule('task.created'), assigned: await w.rule('task.assigned') };
};
const newest = async (title: string) => (await w.q('SELECT id FROM tasks WHERE org_id = $1 AND title = $2 ORDER BY created_at DESC, number DESC LIMIT 1', [w.org, title]))[0]?.id as string;

test('a new task starts the rules on creation, and with an assignee those on assignment too', async () => {
  await both();
  const api = await w.as(w.P.member, { '/api/tasks': taskRoutes, '/api/projects': projectRoutes });
  const made = await api('POST', '/api/tasks', { project_id: w.project, title: 'Plain' }, { 'Idempotency-Key': randomUUID() });
  assert.equal(made.status, 201, made.text);
  assert.deepEqual(await starts(made.body.id), [['task.created', w.P.member]]);
  const given = await api('POST', `/api/projects/${w.project}/tasks`, { title: 'Given', assignee_id: w.P.second });
  assert.equal(given.status, 201, given.text);
  assert.deepEqual(await starts(given.body.id), [['task.created', w.P.member], ['task.assigned', w.P.member]]);
  const copy = await api('POST', `/api/tasks/${given.body.id}/duplicate`);
  assert.equal(copy.status, 201, copy.text);
  assert.deepEqual(await starts(copy.body.id), [['task.created', w.P.member], ['task.assigned', w.P.member]]);
});

test('the same request sent again makes no task and starts nothing more', async () => {
  await both();
  const api = await tasksApi(w.P.member);
  const key = { 'Idempotency-Key': randomUUID() };
  const first = await api('POST', '/api/tasks', { project_id: w.project, title: 'Once' }, key);
  const second = await api('POST', '/api/tasks', { project_id: w.project, title: 'Once' }, key);
  assert.equal(second.body.id, first.body.id);
  assert.equal((await starts(first.body.id)).length, 1);
});

test('tasks and subtasks made by Defty, an agent and a personal AI app start them', async () => {
  await both();
  const bundle = { project_id: w.project, description: 'x', subtasks: [{ title: 'Part' }] };
  await action('create_task', { title: 'By Defty', project_name: 'Launch', resolved_project_id: w.project, subtasks: [{ title: 'Part' }] });
  const byAgent = await executeTaskCreate({ caller_employee_slug: `rob-${w.tag}`, title: 'By an agent', ...bundle } as never, employeeContext());
  assert.ok(!byAgent.isError, JSON.stringify(byAgent));
  const byApp = await humanTaskCreate({ title: 'By an app', ...bundle } as never, appContext(w.P.second));
  assert.ok(!byApp.isError, JSON.stringify(byApp));
  for (const [title, actor] of [['By Defty', w.P.owner], ['By an agent', w.P.agent], ['By an app', w.P.second]] as const) {
    const parent = await newest(title);
    assert.deepEqual(await starts(parent), [['task.created', actor]], title);
    const [part] = await w.q('SELECT id FROM tasks WHERE parent_task_id = $1', [parent]);
    assert.deepEqual(await starts(part.id), [['task.created', actor]], `the part of ${title}`);
  }
});

test('the next copy of a repeating task counts as created', async () => {
  await both();
  const task = await w.task({ status: 'in_progress', recurrence: 'daily', due_date: '2027-03-01', assignee_id: w.P.member });
  await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' });
  const [copy] = await w.q('SELECT id FROM tasks WHERE recurrence_source_id = $1', [task]);
  assert.deepEqual(await starts(copy.id), [['task.created', w.P.member], ['task.assigned', w.P.member]]);
});

test('giving a task to somebody starts the rules, whoever does it', async () => {
  await both();
  const api = await tasksApi(w.P.member);
  const ways: Array<[string, (task: string) => Promise<unknown>, string]> = [
    ['a person', (task) => api('PATCH', `/api/tasks/${task}`, { assignee_id: w.P.second }), w.P.member],
    ['a bulk edit', (task) => api('PATCH', '/api/tasks/bulk', { task_ids: [task], updates: { assignee_id: w.P.second } }), w.P.member],
    ['a co-assignee', (task) => api('POST', `/api/tasks/${task}/assignees`, { user_id: w.P.second }), w.P.member],
    ['Defty', (task) => action('assign_task', { resolved_task_id: task, assignee_name: 'Sam Second' }), w.P.owner],
    ['an agent', (task) => executeTaskUpdate({ caller_employee_slug: `rob-${w.tag}`, task_id: task, patch: { assignee_id: w.P.second } }, employeeContext()), w.P.agent],
    ['a personal AI app', (task) => humanTaskUpdate({ task_id: task, patch: { assignee_id: w.P.second } }, appContext(w.P.member)), w.P.member],
  ];
  for (const [name, give, actor] of ways) {
    const task = await w.task();
    await give(task);
    assert.deepEqual(await starts(task), [['task.assigned', actor]], name);
    await Promise.resolve(give(task)).catch(() => undefined);
    assert.equal((await starts(task)).length, 1, `${name}, again: nothing changed`);
  }
  const free = await w.task({ assignee_id: w.P.second });
  await api('PATCH', `/api/tasks/${free}`, { assignee_id: null });
  assert.deepEqual(await starts(free), [], 'taking a task from somebody gives it to nobody');
});

test('undoing an assignment gives the task back, which counts as assigned', async () => {
  await both();
  const task = await w.task({ assignee_id: w.P.member });
  const id = await action('assign_task', { resolved_task_id: task, assignee_name: 'Sam Second' });
  assert.equal((await (await w.as(w.P.owner, { '/api/agent': agentRoutes }))('POST', `/api/agent/actions/${id}/undo`)).status, 200);
  assert.equal((await starts(task)).length, 2);
});

test('the open tasks of a person who leaves count as assigned to who takes them over', async () => {
  await both();
  const leaver = randomUUID();
  await w.q(`INSERT INTO users (id, email, name, kind) VALUES ($1, $1 || '@rules.test', 'Gone Soon', 'human')`, [leaver]);
  await w.q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [w.org, leaver]);
  const [open, closed] = [await w.task({ assignee_id: leaver }), await w.task({ assignee_id: leaver, status: 'done' })];
  const res = await (await w.as(w.P.owner, { '/api/members': memberRoutes }))('DELETE', `/api/members/${leaver}`, { replacement_user_id: w.P.second });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([await starts(open), await starts(closed)], [[['task.assigned', w.P.owner]], []]);
});

test('imported tasks and those from a template start nothing', async () => {
  await both();
  const api = await w.as(w.P.owner, { '/api/task-imports': taskImportRoutes, '/api/projects': taskTemplateRoutes });
  const file = (digest?: string) => {
    const body = new FormData();
    body.set('file', new File(['Title,Assignee\nFrom a file,Sam Second\n'], 'tasks.csv', { type: 'text/csv' }));
    body.set('options', JSON.stringify({ project_id: w.project }));
    if (digest) body.set('digest', digest);
    return body;
  };
  const upload = async (path: string, body: FormData, headers: Record<string, string> = {}) => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.use('*', async (ctx, next) => { ctx.set('user' as never, { id: w.P.owner, org_id: w.org, email: 'x@rules.test', sid: 's', role: 'owner' } as never); await next(); });
    app.route('/api/task-imports', taskImportRoutes);
    return app.request(path, { method: 'POST', body, headers });
  };
  const checked = await (await upload('/api/task-imports/check', file())).json() as { digest: string };
  const brought = await upload('/api/task-imports', file(checked.digest), { 'Idempotency-Key': randomUUID() });
  assert.equal(brought.status, 201, await brought.clone().text());
  const template = randomUUID();
  await w.q(`INSERT INTO task_templates (id, org_id, slug, name, tasks, source, created_by) VALUES ($1, $2, $3, 'Plan', $4, 'org', $5)`,
    [template, w.org, `plan-${w.tag}`, JSON.stringify([{ title: 'From a template', status: 'todo', priority: 'p2' }]), w.P.owner]);
  const applied = await api('POST', `/api/projects/${w.project}/apply-template`, { template_id: template });
  assert.equal(applied.status, 201, applied.text);
  for (const title of ['From a file', 'From a template']) assert.deepEqual(await starts(await newest(title)), [], title);
});

test('a step that assigns a task starts no rule', async () => {
  await w.clearRules();
  await w.rule('task.created', { action_type: 'assign_to', action_config: { user_id: w.P.second } });
  await w.rule('task.assigned');
  const made = await (await tasksApi(w.P.member))('POST', '/api/tasks', { project_id: w.project, title: 'No chain' });
  await w.drain('workflow-execute');
  assert.equal((await w.q('SELECT assignee_id FROM tasks WHERE id = $1', [made.body.id]))[0].assignee_id, w.P.second);
  assert.deepEqual(await starts(made.body.id), [['task.created', w.P.member]]);
});

test('a rule for one project starts only there, and one without starts everywhere', async () => {
  await w.clearRules();
  const everywhere = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' } });
  const here = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' } });
  await w.q('INSERT INTO workflow_rule_settings (rule_id, org_id, project_id, saved_by) VALUES ($1, $2, $3, $4), ($5, $2, NULL, $4)', [here, w.org, w.project, w.P.owner, everywhere]);
  const [inside, outside] = [await w.task({ status: 'in_progress' }), await w.task({ status: 'in_progress', project_id: w.secondProject })];
  await (await tasksApi(w.P.member))('PATCH', '/api/tasks/bulk', { task_ids: [inside, outside], updates: { status: 'done' } });
  assert.deepEqual((await w.started(inside)).map((job) => job.workflow_id).sort(), [everywhere, here].sort());
  assert.deepEqual((await w.started(outside)).map((job) => job.workflow_id), [everywhere]);
});

test('a personal agent gets work only from a rule that its own owner saved last', async () => {
  await w.clearRules();
  const [{ runtime_kind: before }] = await w.q('SELECT runtime_kind FROM agent_employees WHERE id = $1', [w.employee]) as [{ runtime_kind: string }];
  await w.q(`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = $1`, [w.employee]);
  try {
    const run = async (id: string) => {
      const task = await w.task({ status: 'in_progress' });
      assert.equal((await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' })).status, 200);
      await w.drain('workflow-execute');
      const [row] = await w.q('SELECT result FROM workflow_runs WHERE rule_id = $1 ORDER BY executed_at DESC LIMIT 1', [id]);
      return [(await w.q('SELECT assignee_id FROM tasks WHERE id = $1', [task]))[0].assignee_id, row.result.actions[0]];
    };
    const assign = { action_type: 'assign_to', action_config: { user_id: w.P.agent } };
    const refusal = { kind: 'assign_to', ok: false, error: 'only the owner of this personal agent can send it work' };
    // From before the settings, its maker answers for it.
    assert.deepEqual(await run(await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, ...assign })), [w.P.agent, { kind: 'assign_to', ok: true }]);
    await w.clearRules();
    assert.deepEqual(await run(await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, created_by: w.P.admin, ...assign })), [null, refusal]);
    await w.clearRules();
    const [owner, admin] = [await w.as(w.P.owner, { '/api/workflows': workflowRoutes }), await w.as(w.P.admin, { '/api/workflows': workflowRoutes })];
    const { body: { id } } = await owner('POST', '/api/workflows', { name: 'Hand over', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'add_comment', action_config: { template: 'x' } });
    assert.equal((await admin('PATCH', `/api/workflows/${id}`, assign)).status, 200);
    assert.deepEqual(await run(id), [null, refusal]);
    assert.equal((await owner('PATCH', `/api/workflows/${id}`, { name: 'Hand it over' })).status, 200);
    assert.deepEqual(await run(id), [w.P.agent, { kind: 'assign_to', ok: true }]);
  } finally {
    await w.q('UPDATE agent_employees SET runtime_kind = $2 WHERE id = $1', [w.employee, before]);
  }
});

test('a rule from before the settings acts for its maker', async () => {
  await w.clearRules();
  const byGuest = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, created_by: w.P.guest });
  const byLeft = await w.rule('task.status_changed', { trigger_config: { to_status: 'done' }, created_by: w.P.left });
  const task = await w.task({ status: 'in_progress' });
  await (await tasksApi(w.P.member))('PATCH', `/api/tasks/${task}`, { status: 'done' });
  assert.equal(await w.drain('workflow-execute'), 2);
  assert.deepEqual((await w.q('SELECT rule_id FROM workflow_runs WHERE rule_id = ANY($1)', [[byGuest, byLeft]])).map((row) => row.rule_id), [byLeft]);
});
