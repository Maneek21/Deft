/**
 * Nobody but its owner assigns a task to someone's personal agent, whichever
 * way the assignment is made: the page, a personal app, Defty, another agent,
 * a spreadsheet import or a task read from chat. It is refused, nothing is
 * stored, and the person is told why. The owner assigns their own agent
 * everywhere, and an agent others share is assigned as before.
 *
 *   pnpm --filter @deft/api test test/personal-agent-assignee-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Agent = Awaited<ReturnType<Workspace['agent']>>;

const LINE = 'Robin answers only Dana.';
const NEUTRAL = 'Only the owner of this personal agent can send it work.';
const REFUSED = { error: LINE, code: 'FORBIDDEN', reason: 'invoke_not_allowed' };

let ws: Workspace;
let routes: Array<[string, Hono<any, any, any>]>;
let closeDb: () => Promise<void>;
let olive = '', maya = '', dana = '', omar = '', project = '';
/** Dana's personal agent. */
let robin: Agent;
/** Dana's agent that everyone may use, and the one she shares with nobody. */
let ember: Agent, scout: Agent;
/** Another person's personal agent, and Dana's other one. */
let finch: Agent, wren: Agent;

const rows = async <T>(query: SQL) => (await ws.run(query)).rows as T[];
const assigneeOf = async (taskId: string) => (await rows<{ assignee_id: string | null }>(sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`))[0]!.assignee_id;
/** Tasks and secondary assignments that name Robin. A refusal adds none. */
const given = async () => Number((await rows<{ n: string }>(sql`SELECT (SELECT count(*) FROM tasks WHERE org_id = ${ws.orgId} AND assignee_id = ${robin.userId})
  + (SELECT count(*) FROM task_assignees WHERE user_id = ${robin.userId}) AS n`))[0]!.n);
const taskCount = async () => Number((await rows<{ n: string }>(sql`SELECT count(*) AS n FROM tasks WHERE org_id = ${ws.orgId}`))[0]!.n);

async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rows<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `assignee-${userId}` } as never);
    await next();
  });
  for (const [at, route] of routes) app.route(`/api/${at}`, route);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() as any };
}
const personalApp = (userId: string) => ({
  org_id: ws.orgId, user_id: userId, role: 'member' as const, scopes: ['read:tasks', 'write:tasks'], token_id: userId, principal_kind: 'human' as const,
});
const agentCall = (agent: Agent): ToolContext => ({ org_id: ws.orgId, employee_id: agent.id, employee_slug: `${agent.name.toLowerCase()}-${agent.id}`, trust_level: 'autonomous' });
const text = (result: ToolResult) => result.content[0]?.text ?? '';
const made = (result: ToolResult) => {
  assert.ok(!result.isError, text(result));
  return JSON.parse(text(result));
};

before(async () => {
  if (options.skip) return;
  const [{ createAgentAccessWorkspace: create }, { taskRoutes }, { projectRoutes }] = await Promise.all([
    import('./fixtures/agent-access-workspace.js'), import('../src/routes/tasks.js'), import('../src/routes/projects.js'),
  ]);
  ({ closeDb } = await import('../src/lib/db.js'));
  routes = [['tasks', taskRoutes], ['projects', projectRoutes]];
  ws = await create('Personal agent assignee');
  olive = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
  dana = await ws.person('Dana');
  omar = await ws.person('Omar');
  // A stored grant from before the agent became personal does not count.
  robin = await ws.agent('Robin', dana, { preset: 'workspace' });
  wren = await ws.agent('Wren', dana, { preset: 'private' });
  finch = await ws.agent('Finch', omar, { preset: 'private' });
  ember = await ws.agent('Ember', dana, { preset: 'workspace' });
  scout = await ws.agent('Scout', dana, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id IN (${robin.id}, ${wren.id}, ${finch.id})`);
  const task = await ws.task(olive);
  project = (await rows<{ project_id: string }>(sql`SELECT project_id FROM tasks WHERE id = ${task}`))[0]!.project_id;
  // Tasks made through the app are numbered well past the ones the fixture inserts.
  await ws.run(sql`UPDATE projects SET task_counter = 1000 WHERE id = ${project}`);
});
after(async () => {
  if (!ws) return;
  await ws.run(sql`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
  await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${project}`);
  for (const table of ['work_intents', 'attachment_derivatives', 'native_reference_states', 'native_create_requests', 'human_mcp_idempotency', 'personal_mcp_idempotency']) {
    const present = await rows(sql`SELECT 1 FROM information_schema.columns WHERE table_name = ${table} AND column_name = 'org_id'`);
    if (present.length > 0) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
  }
  await ws.drop();
  await closeDb();
});

test('on the page every way to assign it is refused with the reason, for an admin and the workspace owner too', options, async () => {
  const before = await given(), tasks = await taskCount();
  for (const actor of [omar, maya, olive]) {
    for (const [path, body] of [
      ['/api/tasks', { title: 'Take it', project_id: project, assignee_id: robin.userId }],
      [`/api/tasks/project/${project}`, { title: 'Take it', assignee_id: robin.userId }],
      [`/api/projects/${project}/tasks`, { title: 'Take it', assignee_id: robin.userId }],
    ] as const) {
      const refused = await as(actor, 'POST', path, body);
      assert.equal(refused.status, 403, `${path}: ${JSON.stringify(refused.json)}`);
      assert.deepEqual(refused.json, REFUSED, path);
    }
  }
  assert.equal(await taskCount(), tasks, 'no task was made without its assignee');
  const free = await ws.task(omar);
  for (const [method, path, body] of [
    ['PATCH', `/api/tasks/${free}`, { title: 'Renamed', assignee_id: robin.userId }],
    ['PATCH', '/api/tasks/bulk', { task_ids: [free], updates: { priority: 'p0', assignee_id: robin.userId } }],
    ['POST', `/api/tasks/${free}/assignees`, { user_id: robin.userId }],
  ] as const) {
    const refused = await as(omar, method, path, body);
    assert.equal(refused.status, 403, `${path}: ${JSON.stringify(refused.json)}`);
    assert.deepEqual(refused.json, REFUSED, path);
  }
  assert.equal(await given(), before);
  assert.equal((await rows<{ title: string }>(sql`SELECT title FROM tasks WHERE id = ${free}`))[0]!.title, 'Pick a name', 'the rest of a refused edit is not saved');
});

test('on the page its owner assigns it every way, and an edit by someone else that keeps it still saves', options, async () => {
  for (const [path, body] of [
    ['/api/tasks', { title: 'Mine', project_id: project, assignee_id: robin.userId }],
    [`/api/tasks/project/${project}`, { title: 'Mine', assignee_id: robin.userId }],
    [`/api/projects/${project}/tasks`, { title: 'Mine', assignee_id: robin.userId }],
  ] as const) {
    const created = await as(dana, 'POST', path, body);
    assert.equal(created.status, 201, `${path}: ${JSON.stringify(created.json)}`);
    assert.equal(created.json.assignee_id, robin.userId);
  }
  const free = await ws.task(omar);
  assert.equal((await as(dana, 'POST', `/api/tasks/${free}/assignees`, { user_id: robin.userId })).status, 200);
  await ws.run(sql`DELETE FROM task_assignees WHERE task_id = ${free}`);
  assert.equal((await as(dana, 'PATCH', `/api/tasks/${free}`, { assignee_id: robin.userId })).status, 200);
  assert.equal((await as(omar, 'PATCH', `/api/tasks/${free}`, { title: 'Renamed', assignee_id: robin.userId })).status, 200);
  assert.equal(await assigneeOf(free), robin.userId);
  assert.equal((await as(dana, 'PATCH', '/api/tasks/bulk', { task_ids: [await ws.task(omar)], updates: { assignee_id: robin.userId } })).status, 200);
});

test('an unknown person and a paused personal agent each get their own answer', options, async () => {
  for (const [path, body] of [
    ['/api/tasks', { title: 'Nobody', project_id: project, assignee_id: randomUUID() }],
    [`/api/tasks/project/${project}`, { title: 'Nobody', assignee_id: randomUUID() }],
    [`/api/projects/${project}/tasks`, { title: 'Nobody', assignee_id: randomUUID() }],
  ] as const) {
    const unknown = await as(omar, 'POST', path, body);
    assert.equal(unknown.status, 400, `${path}: ${JSON.stringify(unknown.json)}`);
    assert.equal(unknown.json.code, 'INVALID_ASSIGNEE');
  }
  await ws.run(sql`UPDATE agent_employees SET is_active = false WHERE id = ${robin.id}`);
  try {
    const refused = await as(omar, 'POST', '/api/tasks', { title: 'Paused', project_id: project, assignee_id: robin.userId });
    assert.deepEqual(refused.json, REFUSED, 'waiting for it to be resumed would not help');
  } finally {
    await ws.run(sql`UPDATE agent_employees SET is_active = true WHERE id = ${robin.id}`);
  }
  // A guest who shares no room with it is not told it exists.
  const guest = await ws.person('Gus', 'guest');
  const shared = await ws.task(omar);
  await ws.run(sql`INSERT INTO task_assignees (id, task_id, user_id) VALUES (${randomUUID()}, ${shared}, ${guest})`);
  const hidden = await as(guest, 'PATCH', `/api/tasks/${shared}`, { assignee_id: robin.userId });
  assert.equal(hidden.status, 400, JSON.stringify(hidden.json));
  assert.doesNotMatch(JSON.stringify(hidden.json), /Robin|Dana|personal/);
});

test('a shared agent is assigned as before, also when this person may not use it', options, async () => {
  const free = await as(omar, 'POST', '/api/tasks', { title: 'For Ember', project_id: project, assignee_id: ember.userId });
  assert.equal(free.status, 201, JSON.stringify(free.json));
  const closed = await as(omar, 'POST', `/api/tasks/project/${project}`, { title: 'For Scout', assignee_id: scout.userId });
  assert.equal(closed.status, 201, JSON.stringify(closed.json));
  assert.deepEqual(closed.json.agent_dispatch_notice, { queued: false, reason: 'invoke_not_allowed', message: 'Scout won’t respond. Ask Dana for access.' });
});

test('a personal app gets the same answer for a task, its subtasks, an edit and a bulk edit', options, async () => {
  const { humanTaskCreate, humanTaskUpdate, humanTaskBulkUpdate } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const before = await given(), tasks = await taskCount(), free = await ws.task(omar);
  const calls = (userId: string): Array<[string, () => Promise<ToolResult>]> => {
    const ctx = personalApp(userId), key = () => ({ idempotency_key: randomUUID() });
    return [
      ['by id', () => humanTaskCreate({ title: 'Take it', project_id: project, assignee_id: robin.userId, ...key() }, ctx)],
      ['by name', () => humanTaskCreate({ title: 'Take it', project_id: project, assignee_name: 'Robin', ...key() }, ctx)],
      ['a subtask by id', () => humanTaskCreate({ title: 'Plan', project_id: project, subtasks: [{ title: 'First' }, { title: 'Second', assignee_id: robin.userId }], ...key() }, ctx)],
      ['a subtask by name', () => humanTaskCreate({ title: 'Plan', project_id: project, subtasks: [{ title: 'First', assignee_name: 'robin' }], ...key() }, ctx)],
      ['an edit', () => humanTaskUpdate({ task_id: free, patch: { title: 'Renamed', assignee_id: robin.userId }, ...key() }, ctx)],
      ['a bulk edit', () => humanTaskBulkUpdate({ task_ids: [free], updates: { assignee_id: robin.userId }, ...key() }, ctx)],
    ];
  };
  for (const [how, call] of calls(omar)) {
    const refused = await call();
    assert.equal(refused.isError, true, how);
    assert.deepEqual(JSON.parse(text(refused)), REFUSED, how);
  }
  assert.equal(await given(), before);
  assert.equal(await taskCount(), tasks + 1, 'no parent task was made without its subtask');
  for (const [how, call] of calls(dana)) assert.ok(!(await call()).isError, `its owner: ${how}`);
  assert.equal(await given(), before + 5);
});

async function deftyAction(action: string, params: Record<string, unknown>, asker: string, approver: string | null = null) {
  const { executeAction } = await import('../src/lib/agent-actions.js');
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id)
    VALUES (${id}, ${ws.orgId}, ${asker}, 'native', ${action}, ${JSON.stringify(params)}::jsonb, 'quick', 'approved', ${approver})`);
  return executeAction(id, action, params, ws.orgId, asker);
}

test('Defty does not assign it for anyone else, and says why', options, async () => {
  const before = await given(), tasks = await taskCount();
  const first = await ws.task(omar), second = await ws.task(omar);
  const actions = (): Array<[string, Record<string, unknown>]> => [
    ['create_task', { title: 'Take it', resolved_project_id: project, assignee_name: 'Robin' }],
    ['create_task', { title: 'Plan', resolved_project_id: project, subtasks: [{ title: 'First', assignee_name: 'Robin' }] }],
    ['assign_task', { task_identifier: first, assignee_name: 'Robin' }],
    ['bulk_update_tasks', { task_identifiers: [first, second], updates: { assignee_name: 'Robin' } }],
  ];
  for (const [action, params] of actions()) {
    const refused = await deftyAction(action, params, omar, maya);
    assert.equal(refused.success, false, action);
    assert.equal(refused.error, LINE, action);
  }
  assert.equal(await given(), before);
  assert.equal(await taskCount(), tasks + 2);
  for (const [action, params] of actions()) {
    const done = await deftyAction(action, params, dana);
    assert.equal(done.success, true, `its owner asked: ${action} ${done.error ?? ''}`);
  }
  await ws.run(sql`UPDATE tasks SET assignee_id = NULL WHERE id IN (${first}, ${second})`);
  for (const [action, params] of actions()) {
    const done = await deftyAction(action, params, omar, dana);
    assert.equal(done.success, true, `its owner approved: ${action} ${done.error ?? ''}`);
  }
  assert.equal((await deftyAction('assign_task', { task_identifier: first, assignee_name: 'Robin' }, omar)).success, true, 'it is already theirs: nothing changes');
});

test('another agent does not assign it either, unless its owner asked or approved', options, async () => {
  const { executeTaskCreate, executeTaskUpdate } = await import('../src/lib/mcp-tools/writes.js');
  const before = await given(), free = await ws.task(omar);
  const caller = (agent: Agent) => `${agent.name.toLowerCase()}-${agent.id}`;
  type Options = Parameters<typeof executeTaskUpdate>[2];
  const calls = (agent: Agent, opts?: Options): Array<[string, () => Promise<ToolResult>]> => [
    ['by id', () => executeTaskCreate({ caller_employee_slug: caller(agent), title: 'Take it', project_id: project, assignee_id: robin.userId }, agentCall(agent), opts)],
    ['by name', () => executeTaskCreate({ caller_employee_slug: caller(agent), title: 'Take it', project_id: project, assignee_name: 'Robin' }, agentCall(agent), opts)],
    ['a subtask', () => executeTaskCreate({ caller_employee_slug: caller(agent), title: 'Plan', project_id: project, subtasks: [{ title: 'First', assignee_name: 'Robin' }] }, agentCall(agent), opts)],
    ['an edit', () => executeTaskUpdate({ caller_employee_slug: caller(agent), task_id: free, patch: { assignee_id: robin.userId } }, agentCall(agent), opts)],
  ];
  const approvedBy = async (person: string) => {
    const id = randomUUID();
    await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, approved_by_user_id)
      VALUES (${id}, ${ws.orgId}, ${ember.userId}, ${ember.id}, 'mcp', 'task_create', '{}'::jsonb, 'quick', 'approved', ${person})`);
    return { actionId: id, skipReceipt: true };
  };
  for (const [who, agent, opts] of [
    ['a shared agent, though Dana made it', ember, undefined],
    ['another person’s personal agent', finch, undefined],
    ['a request someone else wrote', ember, { sourceReaderUserId: omar, skipReceipt: true }],
    ['a proposal an admin approved', ember, await approvedBy(maya)],
  ] as const) {
    for (const [how, call] of calls(agent, opts)) {
      const refused = await call();
      assert.equal(refused.isError, true, `${who}, ${how}`);
      assert.match(text(refused), /Robin answers only Dana\./, `${who}, ${how}`);
    }
  }
  assert.equal(await given(), before);
  assert.equal(await assigneeOf(free), null);
  for (const [who, agent, opts] of [
    ['itself', robin, undefined], ['its owner’s other agent', wren, undefined],
    ['its owner wrote the request', ember, { sourceReaderUserId: dana, skipReceipt: true }],
    ['its owner approved the proposal', ember, await approvedBy(dana)],
  ] as const) {
    await ws.run(sql`UPDATE tasks SET assignee_id = NULL WHERE id = ${free}`);
    // One stored proposal makes one task, so an approved one is tried on the edit alone.
    for (const [how, call] of calls(agent, opts).filter(([how]) => !opts || !('actionId' in opts) || how === 'an edit')) {
      const done = await call();
      assert.ok(!done.isError, `${who}, ${how}: ${text(done)}`);
    }
    assert.equal(await assigneeOf(free), robin.userId, who);
  }
  const kept = await executeTaskUpdate({ caller_employee_slug: caller(ember), task_id: free, patch: { title: 'Renamed', assignee_id: robin.userId } }, agentCall(ember));
  assert.ok(!kept.isError, `keeping the assignee is no assignment: ${text(kept)}`);
});

test('in a room it is refused before anything is queued, unless the one person asking owns it', options, async () => {
  const { roomToolRefusal } = await import('../src/lib/mcp-tools/room-writes.js');
  const { loadRoomReads } = await import('../src/lib/mcp-tools/room-reads.js');
  const { executeTaskCreate } = await import('../src/lib/mcp-tools/writes.js');
  const room = await ws.room('private', [dana, omar, ember.userId, robin.userId]);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${project}, ${room})`);
  const asked = async (person: string) => {
    const event = randomUUID(), message = await ws.say(room, person);
    await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id,
      actor_user_id, idempotency_key, status, claim_token, claim_owner, claimed_at, lease_expires_at)
      VALUES (${event}, ${ws.orgId}, ${ember.id}, 'message.created', 'message', ${message}, ${room},
        ${person}, ${event}, 'running', ${randomUUID()}, 'worker', now(), now() + interval '10 minutes')`);
    return event;
  };
  const context = async (event?: string): Promise<ToolContext> => {
    const loaded = await loadRoomReads({ org_id: ws.orgId, employee_id: ember.id, ...(event ? { named_event_id: event } : {}) });
    assert.ok(loaded);
    return { ...agentCall(ember), room: loaded, ...(event ? { channel_event_id: event } : {}) };
  };
  const slug = `ember-${ember.id}`;
  const attempts = (): Array<[string, Record<string, unknown>]> => [
    ['task_create', { caller_employee_slug: slug, title: 'Take it', project_id: project, assignee_name: 'Robin' }],
    ['task_create', { caller_employee_slug: slug, title: 'Plan', project_id: project, subtasks: [{ title: 'First', assignee_id: robin.userId }] }],
    ['task_update', { caller_employee_slug: slug, task_id: shared, patch: { assignee_id: robin.userId } }],
  ];
  const shared = await ws.task(omar);
  const byOmar = await asked(omar);
  for (const [tool, args] of attempts()) assert.equal(await roomToolRefusal(tool, args, await context(byOmar)), NEUTRAL, `${tool}: the room may not know its owner`);
  const kept = await ws.task(omar, { assigneeId: robin.userId });
  assert.equal(await roomToolRefusal('task_update', { caller_employee_slug: slug, task_id: kept, patch: { title: 'Renamed', assignee_id: robin.userId } }, await context(byOmar)), null, 'it is already theirs');
  const byDana = await asked(dana);
  for (const [tool, args] of attempts()) assert.equal(await roomToolRefusal(tool, args, await context(byDana)), null, `${tool}: its owner asked`);
  const done = await executeTaskCreate({ caller_employee_slug: slug, title: 'Take it', project_id: project, assignee_name: 'Robin' }, await context(byDana));
  assert.equal(made(done).assignee_id, robin.userId);
  assert.equal(await roomToolRefusal('task_create', attempts()[0]![1], await context()), NEUTRAL, 'two people are asking: nobody can say it was its owner');
});

test('a spreadsheet import names it only for its owner, and that is checked again when the import runs', options, async () => {
  const { compileMessageWorkspacePlanImport, executeWorkspacePlanImport, WORKSPACE_PLAN_IMPORT_ACTION } = await import('../src/lib/workspace-plan-import.js');
  const plan = async (person: string, prefix: string) => {
    const room = await ws.room('private', [person]), message = await ws.say(room, person, 'Import this spreadsheet into projects and tasks'), file = randomUUID();
    const csv = `Project,Project Prefix,Task,Assignee\nPlan ${prefix},${prefix},Write it,Robin`;
    await ws.run(sql`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, detected_mime_type, size_bytes, storage_key, attachment_kind, processing_status, content_sha256, processed_at)
      VALUES (${file}, ${ws.orgId}, ${person}, 'plan.csv', 'text/csv', 'text/csv', ${csv.length}, ${`${file}-plan.csv`}, 'spreadsheet', 'ready', ${`sha256:${'c'.repeat(64)}`}, now())`);
    await ws.run(sql`INSERT INTO message_attachments (org_id, message_id, file_id, position) VALUES (${ws.orgId}, ${message}, ${file}, 0)`);
    await ws.run(sql`INSERT INTO attachment_derivatives (org_id, file_id, kind, mime_type, content, size_bytes) VALUES (${ws.orgId}, ${file}, 'text', 'text/plain', ${csv}, ${csv.length})`);
    return compileMessageWorkspacePlanImport({ orgId: ws.orgId, actorUserId: person, messageId: message, attachmentId: file, promptContent: 'Set up the projects and tasks from this spreadsheet' });
  };
  const refused = await plan(omar, 'OMR');
  assert.equal(refused?.actions.length ?? 0, 0);
  assert.match(refused?.clarification ?? '', /Robin answers only Dana\./);

  const own = await plan(dana, 'DAN');
  assert.equal(own?.clarification, undefined);
  const params = own!.actions[0]!.params as Record<string, unknown>;
  const actionId = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status)
    VALUES (${actionId}, ${ws.orgId}, ${dana}, 'deterministic_workspace_plan_import', ${WORKSPACE_PLAN_IMPORT_ACTION}, ${JSON.stringify(params)}::jsonb, 'full', 'approved')`);
  const run = () => executeWorkspacePlanImport({ actionId, actionParams: params, orgId: ws.orgId, userId: dana });
  await ws.run(sql`UPDATE agent_employees SET created_by = ${omar} WHERE id = ${robin.id}`);
  try {
    const tasks = await taskCount();
    await assert.rejects(run(), new RegExp(NEUTRAL));
    assert.equal(await taskCount(), tasks, 'nothing was imported');
  } finally {
    await ws.run(sql`UPDATE agent_employees SET created_by = ${dana} WHERE id = ${robin.id}`);
  }
  const done = await run();
  assert.equal(await assigneeOf(done.tasks[0]!.id), robin.userId);
});

test('a task read from chat leaves it out and says so on the card', options, async () => {
  const { queueDeftyCreateTaskCapture } = await import('../src/lib/defty-capture.js');
  const room = await ws.room('private', [dana, omar, robin.userId]);
  const capture = async (person: string, content: string, extra: { title?: string; assigneeName?: string } = {}) => {
    const messageId = await ws.say(room, person, content);
    const result = await queueDeftyCreateTaskCapture({
      orgId: ws.orgId, sourceUserId: person, spaceId: room, messageId, content, projectName: 'Shop', captureKind: 'task_candidate', captureReason: 'Someone asked for it.', ...extra,
    });
    const params = result.actionId ? (await rows<{ params: any }>(sql`SELECT params FROM agent_actions WHERE id = ${result.actionId}`))[0]!.params : null;
    return { ...result, params };
  };
  const others = await capture(omar, 'Robin should order the new chairs', { title: 'Order the new chairs', assigneeName: 'Robin' });
  assert.equal(others.queued, true, JSON.stringify(others));
  assert.deepEqual([others.params.assignee_id, others.params.assignee_name], [null, null]);
  assert.equal(others.params.capture_reason, `Someone asked for it. ${LINE}`);
  const own = await capture(dana, 'Robin should book the flights', { title: 'Book the flights', assigneeName: 'Robin' });
  assert.equal(own.params.assignee_id, robin.userId, JSON.stringify(own));
  assert.equal(own.params.capture_reason, 'Someone asked for it.');

  // The only task of its project, so its number is not the start of another one's.
  const task = await ws.task(omar), chairs = randomUUID();
  await ws.run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${chairs}, ${ws.orgId}, 'Chairs', 'CHAIR')`);
  await ws.run(sql`UPDATE tasks SET project_id = ${chairs}, number = 1 WHERE id = ${task}`);
  const mixed = await capture(omar, 'Set CHAIR-1 priority to p0 and assign it to Robin');
  assert.equal(mixed.queued, true, JSON.stringify(mixed));
  assert.equal(mixed.params.patch.priority, 'p0');
  assert.equal('assignee_id' in mixed.params.patch, false);
  assert.equal(mixed.params.capture_reason, `Someone asked for it. ${LINE}`);
  const only = await capture(omar, 'Assign CHAIR-1 to Robin');
  assert.equal(only.queued, false, 'there is nothing left to propose');
  const ownTask = await capture(dana, 'Assign CHAIR-1 to Robin');
  assert.equal(ownTask.params?.patch.assignee_id, robin.userId, JSON.stringify(ownTask));
});

test('Defty answers the reason instead of drafting a card that could only fail', options, async () => {
  const { resolvePendingActionTargets } = await import('../src/workers/handlers/agent-reply.js');
  const room = await ws.room('private', [dana, omar]);
  const draft = (person: string, params: Record<string, unknown> = {}) => resolvePendingActionTargets(ws.orgId, person, room, [{
    action: 'create_task', params: { title: 'Take it', project_name: 'Shop', assignee_name: 'Robin', ...params },
  }]);
  assert.deepEqual(await draft(omar), { actions: [], warnings: [LINE] });
  const own = await draft(dana);
  assert.deepEqual(own.warnings, []);
  assert.equal(own.actions.length, 1);
});

test('looking someone up is not assigning them: anyone still finds the agent and its tasks', options, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const found = await executeToolCall('search_members', { query: 'Robin' }, ws.orgId, omar) as { result: any };
  assert.equal(found.result.member?.id, robin.userId, JSON.stringify(found.result));
  const listed = await executeToolCall('search_tasks', { assignee_name: 'Robin' }, ws.orgId, omar) as { result: any };
  assert.equal(listed.result.error, undefined, JSON.stringify(listed.result));
  assert.ok(Array.isArray(listed.result) && listed.result.length > 0);
});
