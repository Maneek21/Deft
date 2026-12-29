import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { postProactiveAgentComment } from '../src/workers/handlers/nudge-check.js';
import { findTaskExtractEmployee, postAutoAcceptedExtractComment } from '../src/workers/handlers/task-extract.js';
import { agentRoutes } from '../src/routes/agent.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { mayRunApprovedAction, personalWorkAllowedSql } from '../src/lib/agent-personal-work.js';
import { resolveAssignableAssigneeId } from '../src/lib/resolve-assignee.js';
import { actionReviewerSql } from '../src/lib/agent-action-requester.js';
import { getWorkRecordTool, upsertWorkRecord } from '../src/lib/agent-work-records.js';
import { buildHeartbeatPrompt } from '../src/lib/heartbeat-prompt.js';
import { listNativeMentionAttention } from '../src/lib/native-mentions.js';
import { taskQuery } from '../src/lib/mcp-tools/tasks.js';
import { getAgentChannelPrincipal, listPendingChannelEvents } from '../src/lib/agent-channel.js';
import { agentMayActOnEventSql } from '../src/lib/agent-channel-authority.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { closeDb } from '../src/lib/db.js';
import { MCP_ACTION_KINDS } from '../src/lib/mcp-approval-actions.js';
import { pollPendingWork } from '../src/lib/mcp-tools/cooperative.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string, project: string;
const refusal = 'Only the owner of this personal agent can send it work.';

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Personal work');
  owner = await ws.person('Owner', 'owner');
  admin = await ws.person('Admin', 'admin');
  member = await ws.person('Member');
  const task = await ws.task(owner);
  project = String((await ws.run(sql`SELECT project_id FROM tasks WHERE id = ${task}`)).rows[0]!.project_id);
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM agent_plans WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM native_reference_states WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

async function employee(kind = 'codex') {
  const row = await ws.agent('Desk', owner);
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind} WHERE id = ${row.id}`);
  return row;
}

function request(actor: string, path: string, body: object = {}, method = 'POST') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId,
      role: actor === owner ? 'owner' : actor === admin ? 'admin' : 'member' });
    await next();
  });
  app.route('/plans', agentPlanRoutes);
  return app.request('/plans' + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

const step = () => ({ id: 'leaf', description: 'Make task', tool: 'create_task', params: { title: randomUUID(), project_id: project } });

async function storedPlan(employeeId: string, creator: string, approver: string | null, status = 'approved') {
  const id = randomUUID(), leaf = step();
  const steps = [{ ...leaf, approved_by_user_id: approver, status: 'pending' }];
  await ws.run(sql`INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, status, steps, title, context)
    VALUES (${id}, ${ws.orgId}, ${creator}, ${employeeId}, ${status}, ${JSON.stringify(steps)}::jsonb, 'Tasks', '{"created_via":"api"}')`);
  return { id, title: leaf.params.title };
}

test('only the owner can bind a personal employee to a plan, shared employees still work', options, async () => {
  const personal = await employee();
  const shared = await employee('custom_mcp');
  for (const [actor, target, expected] of [[owner, personal, 201], [member, shared, 201], [member, personal, 403]] as const) {
    const res = await request(actor, '', { title: 'Tasks', agent_employee_id: target.id, steps: [step()] });
    assert.equal(res.status, expected, await res.clone().text());
    if (expected === 403) assert.deepEqual(await res.json(), { error: refusal, code: 'FORBIDDEN' });
  }
});

for (const [operation, status] of [['edit', 'draft'], ['approve', 'draft'], ['execute', 'approved'], ['resume', 'paused']] as const) {
  test(`a manager cannot ${operation} another owner's personal plan or use an old binding`, options, async () => {
    const { id } = await employee();
    for (const creator of operation === 'edit' ? [admin] : [owner, admin]) {
      const plan = await storedPlan(id, creator, creator, status);
      const response = operation === 'edit'
        ? await request(admin, '/' + plan.id, { title: 'Changed', steps: [step()] }, 'PUT')
        : await request(admin, '/' + plan.id + '/' + operation);
      assert.equal(response.status, 403, await response.clone().text());
      assert.deepEqual(await response.json(), { error: refusal, code: 'FORBIDDEN' });
    }
  });
}

test('a direct leaf runs only for a plan created and approved by the current personal owner', options, async () => {
  const { id } = await employee();
  for (const [creator, approver] of [[owner, owner], [member, member], [member, owner], [owner, admin], [owner, null]] as const) {
    const plan = await storedPlan(id, creator, approver);
    const allowed = creator === owner && approver === owner;
    await executePlan(plan.id, ws.orgId, creator);
    const { rows: [after] } = await ws.run(sql`SELECT status, error FROM agent_plans WHERE id = ${plan.id}`);
    // Running it again would change nothing: it waits and says why.
    assert.deepEqual(after, allowed ? { status: 'completed', error: null } : { status: 'paused', error: 'Agent employee is not available' });
    const { rows } = await ws.run(sql`SELECT id FROM tasks WHERE org_id = ${ws.orgId} AND title = ${plan.title}`);
    assert.equal(rows.length, allowed ? 1 : 0);
  }
});

async function queue(id: string, actor: string, source: string | null, action: string,
  extra: { plan?: string; message?: string; event?: string; params?: object } = {}) {
  const row = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, agent_employee_id, user_id, action, source, approval_tier,
    plan_id, plan_step_id, message_id, channel_event_id, params)
    VALUES (${row}, ${ws.orgId}, ${id}, ${actor}, ${action}, ${source}, 'full',
      ${extra.plan ?? null}, ${extra.plan ? 'leaf' : null}, ${extra.message ?? null}, ${extra.event ?? null}, ${JSON.stringify(extra.params ?? {})}::jsonb)`);
  return row;
}

async function pickups(id: string, expected: string[], blocked: string[]) {
  const ctx = { org_id: ws.orgId, employee_id: id, employee_slug: 'desk', trust_level: 'standard' as const };
  const failures: string[] = [];
  for (const read of [pollPendingWork, fetchUnread]) {
    const result = await read({ limit: 50 }, ctx);
    const text = result.content[0]!.text;
    assert.ok(!result.isError, text);
    for (const row of expected) if (!text.includes(row)) failures.push(read.name + ' missed ' + row);
    for (const row of blocked) if (text.includes(row)) failures.push(read.name + ' exposed ' + row);
  }
  assert.deepEqual(failures, []);
}

test('both pickup tools require a known action and source with owner authority', options, async () => {
  const { id } = await employee();
  const forbidden = [
    ...[...MCP_ACTION_KINDS, 'email_send', 'document_edit', 'document_send', 'module_record_bulk_create',
      'workspace_plan_import', 'app_record_mirror_nominate', 'external_decision'].map(action => ['mcp', action]),
    ...['create_task', 'update_task_status', 'bulk_update_tasks', 'assign_task', 'post_message', 'add_knowledge',
      'comment_on_task', 'set_due_date', 'set_priority', 'add_label', 'add_dependency', 'remove_dependency',
      'create_reminder', 'mark_decision_implemented', 'post_thread_reply', 'create_note', 'note_to_wiki',
      'link_decision_to_tasks', 'send_email', 'write_canvas', 'close_task', 'reopen_task', 'wiki_write',
      'create_document', 'edit_document', 'write_sheet_cells', 'comment_on_document', 'module_record_task_link',
      'module_record_task_unlink', 'module_record_create', 'module_record_update', 'module_record_archive',
      'module_record_bulk_create', 'document_send'].map(action => ['native', action]),
    ...['plan', 'agent', 'app_run', 'runtime', 'background', 'defty_capture', 'mcp_api', 'native_email', 'external_decision',
      'blocked_classifier', 'action_compiler', 'user', 'work_intent', 'future'].map(source => [source, 'create_task']),
    ['external_decision', 'external_decision'], ['native_email', 'email_send'],
    ['mention', 'chat_mention'], ['task_assignment', 'task_assigned'], ['heartbeat', 'heartbeat_tick'], ['trigger', 'trigger_dispatch'],
  ];
  for (const [source, action] of forbidden) await queue(id, member, source!, action!);
  for (const [source, action] of [['native', 'new_action'], ['mcp', 'new_action'], ['new_source', 'create_task'],
    ['native', 'heartbeat_tick'], ['plan', 'create_task'], [null, 'create_task']] as const) await queue(id, owner, source, action);
  const badPlan = await storedPlan(id, owner, admin);
  await queue(id, owner, 'plan', 'create_task', { plan: badPlan.id });
  const goodPlan = await storedPlan(id, owner, owner);
  const expected = [
    await queue(id, owner, 'native', 'create_task'),
    await queue(id, owner, 'mcp', 'task_create'),
    await queue(id, owner, 'plan', 'create_task', { plan: goodPlan.id }),
  ];
  const { rows } = await ws.run(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${id}`);
  await pickups(id, expected, rows.map(row => String(row.id)).filter(row => !expected.includes(row)));
  assert.equal((await ws.run(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${id} AND approval_status = 'pending'`)).rows.length, rows.length);
});

test('unread chat and channel pickup require the current owner and a recognized kind and source', options, async () => {
  const { id, userId } = await employee();
  const room = await ws.room('private', [owner, member, userId]);
  const message = await ws.say(room, owner, 'Owner question');
  const other = await ws.say(room, member, 'Another question');
  const mention = await queue(id, owner, 'mention', 'chat_mention', { message });
  const unauthorized = await queue(id, member, 'mention', 'chat_mention', { message: other });
  await pickups(id, [mention], [unauthorized, other, 'Another question']);
  const expected: string[] = [];
  for (const [kind, source, actor, allowed] of [
    ['message.created', 'message', owner, true], ['message.created', 'message', member, false],
    ['certification.challenge', 'certification', owner, true], ['certification.challenge', 'future', owner, false],
    ['certification.restart_proof', 'certification', owner, true],
    ['certification.restart_proof', 'certification', admin, false],
    ['future.event', 'message', owner, false], ['future.event', 'future', member, false],
  ] as const) {
    const event = randomUUID();
    await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id,
      space_id, actor_user_id, idempotency_key, payload) VALUES (${event}, ${ws.orgId}, ${id}, ${kind}, ${source},
      ${actor === owner ? message : other}, ${room}, ${actor}, ${event}, '{}')`);
    const { rows } = await ws.run(sql`SELECT ${agentMayActOnEventSql(sql`${event}`)} AS allowed`);
    assert.equal(rows[0]!.allowed, allowed, kind + '/' + source);
    if (allowed) expected.push(event);
  }
  const principal = await getAgentChannelPrincipal(id, ws.orgId);
  assert.ok(principal);
  const events = await listPendingChannelEvents({ principal, workerId: 'desk' });
  assert.deepEqual(events.map(row => row.id).sort(), expected.sort());
});

test('unowned attention and work records stay out of personal pickup even in a shared room', options, async () => {
  const { id, userId } = await employee();
  const room = await ws.room('private', [owner, member, userId]);
  const ctx = { org_id: ws.orgId, employee_id: id, employee_slug: 'desk', trust_level: 'standard' as const };
  const results = [];
  for (const actor of [owner, member]) {
    const message = await ws.say(room, actor);
    const state = randomUUID(), delivery = randomUUID(), attention = randomUUID(), work = randomUUID();
    await ws.run(sql`INSERT INTO native_reference_states (id, org_id, source_kind, source_id, content_hash, current_refs)
      VALUES (${state}, ${ws.orgId}, 'message', ${message}, 'test',
        ${JSON.stringify([{ resource_type: 'person', resource_id: userId, added_by: actor }])}::jsonb)`);
    await ws.run(sql`INSERT INTO native_mention_deliveries (id, org_id, source_state_id, publication_revision,
      recipient_user_id, actor_user_id, status) VALUES (${delivery}, ${ws.orgId}, ${state}, 1, ${userId}, ${actor}, 'delivered')`);
    await ws.run(sql`INSERT INTO attention_items (id, org_id, user_id, lane, kind, dedupe_key, source_type, source_id, title, state, last_event_at, metadata)
      VALUES (${attention}, ${ws.orgId}, ${userId}, 'needs_you', 'mention', ${attention}, 'native_mention', ${delivery}, 'New request',
        'open_unseen', now(), ${JSON.stringify({ native_mention_source: { kind: 'message', id: message } })}::jsonb)`);
    await upsertWorkRecord({ org_id: ws.orgId, work_record_id: work, anchor_kind: 'space', anchor_id: room,
      log_employee_id: id, owner_kind: 'human', owner_id: actor, goal: 'Review project' });
    const record = await getWorkRecordTool({ work_record_id: work }, ctx);
    results.push([(await listNativeMentionAttention({ orgId: ws.orgId, employeeId: id, userId })).some(row => row.id === attention), !record.isError]);
  }
  assert.deepEqual(results, [[true, true], [false, false]]);
});

test('only a current assignment from the owner is personal work, including the heartbeat and mine query', options, async () => {
  const { id, userId } = await employee();
  assert.equal((await resolveAssignableAssigneeId(userId, ws.orgId, { visibleTo: owner }))?.id, userId);
  assert.equal(await resolveAssignableAssigneeId(userId, ws.orgId, { visibleTo: member }), null);
  const assigned = randomUUID(), other = randomUUID();
  await ws.run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id) VALUES
    (${assigned}, ${ws.orgId}, ${project}, 12, 'Assigned by owner', ${owner}, ${userId}),
    (${other}, ${ws.orgId}, ${project}, 13, 'Other assignment', ${member}, ${userId})`);
  const event = randomUUID();
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id,
    actor_user_id, idempotency_key, payload) VALUES (${event}, ${ws.orgId}, ${id}, 'task.assigned', 'task', ${assigned},
      ${owner}, ${event}, ${JSON.stringify({ task_id: assigned })}::jsonb)`);
  const row = await queue(id, owner, 'task_assignment', 'task_assigned', { event, params: { task_id: assigned } });
  const ctx = { org_id: ws.orgId, employee_id: id, employee_slug: 'desk', trust_level: 'standard' as const };
  const mine = await taskQuery({ mine: true, caller_employee_slug: 'desk' }, ctx);
  assert.ok(!mine.isError, mine.content[0]!.text);
  const prompt = JSON.stringify(await buildHeartbeatPrompt(id));
  for (const result of [mine.content[0]!.text, prompt]) {
    assert.ok(result.includes(assigned), result);
    assert.ok(!result.includes(other), 'a saved assignment without an owner request is not work');
  }
  await pickups(id, [row], [other]);
});

test('another admin cannot approve a personal program’s own proposal or attach it to a conversation', options, async () => {
  const { id, userId } = await employee();
  const action = await queue(id, userId, 'mcp', 'task_create');
  const [row] = (await ws.run(sql`SELECT ${actionReviewerSql(sql`${admin}`)} AS other, ${actionReviewerSql(sql`${owner}`)} AS own
    FROM agent_actions WHERE id = ${action}`)).rows;
  assert.deepEqual(row, { other: false, own: true });
  const saved = { id: action, org_id: ws.orgId, agent_employee_id: id };
  assert.equal(await mayRunApprovedAction(saved, admin), false);
  assert.equal(await mayRunApprovedAction(saved, owner), true);
  assert.equal(await mayRunApprovedAction(saved, userId, true), true);
  const unknown = await queue(id, owner, 'future', 'create_task');
  assert.equal(await mayRunApprovedAction({ ...saved, id: unknown }, owner), false);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: admin, email: `${admin}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: 'admin' });
    await next();
  });
  app.route('/agent', agentRoutes).route('/spaces', spaceRoutes);
  const room = await ws.room('private', [admin]);
  for (const [path, body] of [
    ['/agent/conversations', { agent_employee_id: id }], ['/spaces', { name: 'Chat', type: 'dm', user_ids: [userId] }],
    ['/spaces/' + room + '/members', { user_id: userId }],
  ] as const) {
    const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 403, path + ' ' + await res.clone().text());
  }
});

test('approval deliveries require a real decision on the same personal request, including bulk pickup', options, async () => {
  const { id, userId } = await employee();
  const allowed: string[] = [];
  for (const [author, actor, status, expected] of [
    [owner, owner, 'approved', true], [member, owner, 'approved', false], [owner, admin, 'approved', false],
    [userId, owner, 'approved', true], [userId, owner, 'rejected', true], [userId, admin, 'rejected', false],
  ] as const) {
    const action = await queue(id, author, 'mcp', 'task_create');
    const event = randomUUID();
    await ws.run(sql`UPDATE agent_actions SET approval_status = ${status}, approved_by_user_id = ${status === 'approved' ? actor : null} WHERE id = ${action}`);
    await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id,
      actor_user_id, idempotency_key, payload) VALUES (${event}, ${ws.orgId}, ${id}, 'approval.resolved', 'approval',
      ${action}, ${actor}, ${'approval.resolved:' + action + ':' + status}, '{}')`);
    assert.equal((await ws.run(sql`select ${agentMayActOnEventSql(sql`${event}`)} as ok`)).rows[0]!.ok, expected);
    if (expected) allowed.push(event);
  }
  const principal = await getAgentChannelPrincipal(id, ws.orgId);
  assert.ok(principal);
  const events = await listPendingChannelEvents({ principal, workerId: 'desk' });
  assert.deepEqual(events.map(row => row.id).sort(), allowed.sort());
});

test('a personal employee may continue its own record or a transfer made by its current owner', options, async () => {
  const { id } = await employee();
  for (const assignedBy of [owner, member, admin, undefined]) {
    const predicate = personalWorkAllowedSql({ kind: 'record', orgId: ws.orgId, employeeId: id,
      holder: 'employee', holderId: id, assignedBy });
    assert.equal((await ws.run(sql`select ${predicate} as ok`)).rows[0]!.ok, !assignedBy || assignedBy === owner);
  }
});

test('an org trigger needs the owner’s source and cannot post as a personal employee', options, async () => {
  const { id, userId } = await employee();
  const spaceId = await ws.room('private', [owner, member, userId]);
  const messageId = await ws.say(spaceId, owner);
  const foreignMessage = await ws.say(spaceId, member);
  const taskId = randomUUID();
  await ws.run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by)
    VALUES (${taskId}, ${ws.orgId}, ${project}, 14, 'Review request', ${owner})`);
  await ws.run(sql`UPDATE agent_employees SET trigger_subscriptions = ARRAY['event:task-extract','event:task-overdue'],
    heartbeat_overrides = ${JSON.stringify({ trigger_owners: { 'event:task-extract': owner, 'event:task-overdue': owner } })}::jsonb
    WHERE id = ${id}`);
  assert.equal((await findTaskExtractEmployee(ws.orgId, messageId))?.id, id);
  assert.equal(await findTaskExtractEmployee(ws.orgId, foreignMessage), null);
  const nudge = () => postProactiveAgentComment({ orgId: ws.orgId, taskId, agentUserId: userId, body: 'Update?' });
  const extract = () => postAutoAcceptedExtractComment({ orgId: ws.orgId, taskId, messageId, spaceId });
  const comments = async () => (await ws.run(sql`SELECT id FROM task_comments WHERE task_id = ${taskId} AND user_id = ${userId}`)).rows;
  await nudge();
  await extract();
  assert.equal((await comments()).length, 0);
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'custom' WHERE id = ${id}`);
  await nudge();
  assert.equal((await comments()).length, 1);
  await ws.run(sql`DELETE FROM task_comments WHERE task_id = ${taskId}`);
  await extract();
  assert.equal((await comments()).length, 1);
  await ws.run(sql`DELETE FROM task_comments WHERE task_id = ${taskId}`);
});
