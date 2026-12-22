import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import { eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentActions } from '@deft/db/schema';
import { approvalEmployeeContext, approveAction } from '../src/lib/agent-approval-resolver.js';
import { agentMayActOnEventSql, currentAgentActionSourceAuthoritySql } from '../src/lib/agent-channel-authority.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import { closeDb, db } from '../src/lib/db.js';
import { createExternalDecisionProposal } from '../src/lib/external-decisions.js';
import { humanApprovalApprove, humanApprovalGet, humanApprovalList, humanApprovalReject } from '../src/lib/mcp-tools/human/domains/triage.js';
import { agentRoutes } from '../src/routes/agent.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const cardsEnabled = process.env.DEFT_EXTERNAL_DECISION_CARDS;

type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Employee = Awaited<ReturnType<Workspace['agent']>>;
type Origin = { event: string; message: string | null };
let ws: Workspace;
let owner: string, sam: string, project: string, task: string;
const app = new Hono<{ Variables: { user: { id: string; org_id: string; role: 'member'; name: string; email: string; sid: string } } }>();
app.use('*', async (c, next) => {
  c.set('user', { id: sam, org_id: ws.orgId, name: 'Sam', role: 'member', email: 'sam@test.invalid', sid: sam });
  await next();
});
app.route('/api/agent', agentRoutes);

beforeEach(async () => {
  if (options.skip) return;
  process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
  ws = await createAgentAccessWorkspace('Review');
  owner = await ws.person('Olu', 'owner');
  sam = await ws.person('Sam');
  task = await ws.task(owner);
  project = String((await ws.run(sql`SELECT id FROM projects WHERE org_id = ${ws.orgId}`)).rows[0]!.id);
});

afterEach(async () => {
  if (cardsEnabled === undefined) delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
  else process.env.DEFT_EXTERNAL_DECISION_CARDS = cardsEnabled;
  if (ws) {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('deft.app_run_maintenance', 'on', true)`);
      await tx.execute(sql`DELETE FROM agent_actions WHERE org_id = ${ws.orgId} AND app_run_id IS NOT NULL`);
      await tx.execute(sql`DELETE FROM app_runs WHERE org_id = ${ws.orgId}`);
      await tx.execute(sql`DELETE FROM capability_provider_snapshots WHERE org_id = ${ws.orgId}`);
    });
    await ws.run(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
});
after(() => closeDb());

const robin = () => ws.agent('Robin', owner, { preset: 'workspace', allowed_user_ids: [], allowed_team_ids: [] });
async function change(agent: Employee, fields: SQL) {
  await ws.run(sql`UPDATE agent_employees SET ${fields} WHERE org_id = ${ws.orgId} AND id = ${agent.id}`);
}

async function origin(agent: Employee, kind: string, source: string, id: string, room: string | null = null): Promise<Origin> {
  const event = randomUUID();
  await ws.run(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, payload, created_at)
    VALUES (${event}, ${ws.orgId}, ${agent.id}, ${kind}, ${source}, ${id}, ${room}, ${sam},
      ${`${source}:${id}:employee:${agent.id}`}, '{"author_role":"member"}', now() - interval '2 minutes')`);
  return { event, message: source === 'message' ? id : null };
}

async function inRoom(agent: Employee, type: 'private' | 'dm' = 'private') {
  const room = await ws.room(type, [sam, agent.userId]);
  return { room, ...await origin(agent, 'message.created', 'message', await ws.say(room, sam), room) };
}

async function appRun(agent: Employee) {
  const run = randomUUID(), snapshot = randomUUID(), action = randomUUID();
  await db.execute(sql`INSERT INTO capability_provider_snapshots (id, org_id, provider_kind, provider_instance_id,
    adapter_contract_version, snapshot_digest, safe_snapshot, captured_at)
    VALUES (${snapshot}, ${ws.orgId}, 'mcp', ${agent.id}, 'deft.capability.v1', ${'sha256:' + '1'.repeat(64)}, '{}', now())`);
  await db.execute(sql`INSERT INTO app_runs (id, org_id, contract_version, origin_kind, initiating_actor_type, initiating_actor_id,
    execution_actor_type, execution_actor_id, provider_kind, provider_instance_id, operation_name, provider_snapshot_id,
    state, risk_class, review_requirement, review_scope, retry_class, retention_class, idempotency_key_version,
    idempotency_fingerprint, input_fingerprint_key_version, input_fingerprint, authorization_snapshot, safe_preview,
    root_run_id, input_expires_at, result_expires_at, idempotency_expires_at, attempt_limit)
    VALUES (${run}, ${ws.orgId}, 'deft.app_run.v1', 'core', 'human', ${sam}, 'agent_employee', ${agent.id}, 'mcp', ${agent.id},
      'review', ${snapshot}, 'pending_approval', 'external_write', 'always', 'per_invocation', 'idempotent_with_key',
      'standard', 'v1', ${'hmac-sha256:' + '1'.repeat(64)}, 'v1', ${'hmac-sha256:' + '2'.repeat(64)}, '{}', '{}', ${run},
      now() + interval '5 minutes', now() + interval '10 minutes', now() + interval '1 day', 1)`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, app_run_id, action, params, approval_tier, approval_status)
    VALUES (${action}, ${ws.orgId}, ${sam}, ${agent.id}, 'app_run', ${run}, 'app_run_invoke', ${JSON.stringify({ run_id: run })}::jsonb, 'full', 'pending')`);
  return action;
}

async function propose(agent: Employee, from?: Origin, action = 'create_task', params?: Record<string, unknown>) {
  const id = randomUUID();
  if (action === 'app_run_invoke') return appRun(agent);
  const mcp = action === 'task_create' && from;
  await ws.run(sql`INSERT INTO agent_actions
    (id, org_id, user_id, agent_employee_id, message_id, channel_event_id, source, action, params, approval_tier, approval_status)
    VALUES (${id}, ${ws.orgId}, ${mcp ? agent.userId : sam}, ${agent.id}, ${from?.message ?? null}, ${from?.event ?? null},
      ${mcp ? 'mcp' : 'agent'}, ${action}, ${JSON.stringify(params ?? { title: id, resolved_project_id: project, project_id: project })}::jsonb, 'quick', 'pending')`);
  return id;
}

type Card = { id: string; employee_state?: string; viewer_can_reject?: boolean; viewer_can_approve?: boolean };
async function list(path: string): Promise<Card[]> {
  const res = await app.request('/api/agent/actions/' + path);
  assert.equal(res.status, 200, path);
  const body = await res.json() as Card[] | { actions: Card[] };
  return Array.isArray(body) ? body : body.actions;
}

async function decide(id: string, decision: 'approve' | 'reject', expected: number) {
  const res = await app.request(`/api/agent/actions/${id}/${decision}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const body = await res.json() as { code: string; error: string; success?: boolean };
  assert.equal(res.status, expected, `${decision} ${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function pending(id: string) {
  const [row] = await db.select().from(agentActions).where(eq(agentActions.id, id));
  assert.ok(row);
  assert.equal(row.approval_status, 'pending');
  assert.equal(row.approved_by_user_id, null);
  assert.equal(row.executed_at, null);
  return row;
}

const states = [
  ['paused', sql`is_active = false`, 'EMPLOYEE_MISSING', /Robin is paused.*resume/i],
  ['stopped', sql`is_active = false, unhealthy = true`, 'INVALID_STATE', /Robin was stopped.*restart/i],
  ['owner_left', sql`is_active = false, heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb`,
    'EMPLOYEE_MISSING', /owner has left.*take it over/i],
  ['removed', sql`is_active = false, is_deleted = true`, 'EMPLOYEE_MISSING', /removed.*another agent/i],
  ['posting_only', sql`disabled_tools = ARRAY[${POST_MESSAGES_ONLY_MARKER}]::text[]`, 'FORBIDDEN', /disabled/i],
] as const;

for (const [state, fields, code, reason] of states) {
  test(`${state}: review, approve and reject room and sourceless proposals without enabling work`, options, async () => {
    const agent = await robin();
    const from = await inRoom(agent);
    const native = await propose(agent, from);
    const bare = await propose(agent);
    const mcp = await propose(agent, from, 'task_create');
    const done = await propose(agent, from);
    const created = await decide(done, 'approve', 200);
    assert.equal(created.success, true, JSON.stringify(created));
    const authority = () => ws.run(sql`SELECT ${agentMayActOnEventSql(sql`${from.event}::text`)} AS may_act,
      (${currentAgentActionSourceAuthoritySql('agent_actions', sql`${sam}`)}) AS may_deliver
      FROM agent_actions WHERE id = ${mcp}`);
    assert.deepEqual((await authority()).rows, [{ may_act: true, may_deliver: true }]);
    await change(agent, fields);
    assert.deepEqual((await authority()).rows, [{ may_act: false, may_deliver: false }]);

    const queue = await list('pending');
    const room = await list('pending-by-space?space_id=' + from.room);
    const recent = await list('recent?limit=50');
    for (const id of [native, bare, mcp]) {
      const proposal = queue.find(card => card.id === id);
      assert.ok(proposal?.viewer_can_reject && proposal.viewer_can_approve, 'reviewer can decide ' + id);
      assert.equal(proposal.employee_state, state);
      assert.equal(room.some(card => card.id === id), id !== bare);
      assert.ok(recent.some(card => card.id === id));
      const result = await decide(id, 'approve', code === 'FORBIDDEN' ? 403 : 400);
      assert.equal(result.code, code);
      assert.match(result.error, reason);
      await pending(id);
      await decide(id, 'reject', 200);
      const row = (await ws.run(sql`SELECT approval_status FROM agent_actions WHERE id = ${id}`)).rows[0];
      assert.equal(row?.approval_status, 'rejected');
    }
    assert.ok(recent.some(card => card.id === done && !card.employee_state));
    assert.ok((await list('settled-by-space?space_id=' + from.room)).some(card => card.id === done));
    await decide(done, 'approve', 200);
    const tasks = await ws.run(sql`SELECT title FROM tasks WHERE org_id = ${ws.orgId} AND title IN (${done}, ${native}, ${bare}, ${mcp})`);
    assert.deepEqual(tasks.rows, [{ title: done }]);
  });
}

for (const source of ['dm', 'task', 'document'] as const) {
  test(`a paused agent's ${source} proposal still requires access to its source`, options, async () => {
    const agent = await robin();
    const readers = [sam, agent.userId];
    let from: Origin, revoke: SQL;
    if (source === 'dm') {
      const dm = await inRoom(agent, 'dm');
      from = dm;
      revoke = sql`DELETE FROM space_members WHERE space_id = ${dm.room} AND user_id = ${sam}`;
    } else if (source === 'task') {
      await ws.run(sql`UPDATE tasks SET assignee_id = ${agent.userId},
        metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: readers })}::jsonb WHERE id = ${task}`);
      from = await origin(agent, 'task.assigned', 'task', task);
      revoke = sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: [agent.userId] })}::jsonb WHERE id = ${task}`;
    } else {
      const doc = await ws.commentedDocument(owner, readers);
      from = await origin(agent, 'document.commented', 'document_comment', doc.commentId);
      revoke = sql`DELETE FROM drive_members WHERE drive_id = ${doc.driveId} AND principal_id = ${sam}`;
    }
    const first = await propose(agent, from);
    const second = await propose(agent, from);
    await change(agent, sql`is_active = false`);
    assert.ok((await list('pending')).some(card => card.id === first));
    assert.match((await decide(first, 'approve', 400)).error, /paused/i);
    await decide(first, 'reject', 200);
    await ws.run(revoke);
    assert.ok(!(await list('pending')).some(card => card.id === second));
    await decide(second, 'approve', 404);
    await decide(second, 'reject', 404);
    await pending(second);
  });
}

for (const [state, fields, code, reason] of [
  ...states.slice(0, 4),
  ['stopped while active', sql`unhealthy = true, unhealthy_reason = 'Repeated errors'`, 'INVALID_STATE', /stopped.*Repeated errors.*restart/i] as const,
]) {
  test(`${state}: check the employee before any special decision or task claim`, options, async () => {
    const agent = await robin();
    await change(agent, fields);
    for (const kind of ['external_decision', 'app_record_mirror_nominate', 'app_run_invoke', 'task_create']) {
      const id = await propose(agent, undefined, kind);
      const result = await approveAction(id, sam, { humanWebSessionId: sam });
      assert.equal(result.status, 'error', kind);
      assert.equal(result.code, code, kind);
      assert.match(result.message, reason, kind);
      assert.ok('employeeRefusal' in result && result.employeeRefusal, kind);
      await pending(id);
    }
  });
}

test('personal MCP shows a paused proposal to its asker and still accepts a rejection', options, async () => {
  const agent = await robin();
  const from = await inRoom(agent, 'dm');
  const action_id = await propose(agent, from, 'task_create');
  const ctx = { org_id: ws.orgId, user_id: sam, role: 'member' as const, scopes: ['read:workspace', 'write:workspace', 'write:tasks'] };
  await change(agent, sql`is_active = false`);
  const cards = JSON.parse((await humanApprovalList({}, ctx)).content[0]!.text) as Card[];
  const card = JSON.parse((await humanApprovalGet({ action_id }, ctx)).content[0]!.text) as Card;
  assert.equal(card.id, action_id);
  assert.ok(cards.some(row => row.id === action_id));
  const refused = await humanApprovalApprove({ action_id }, ctx);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /paused.*resume/i);
  assert.notEqual((await humanApprovalReject({ action_id }, ctx)).isError, true);
  assert.equal((await ws.run(sql`SELECT approval_status FROM agent_actions WHERE id = ${action_id}`)).rows[0]?.approval_status, 'rejected');
  assert.equal(cards.find(row => row.id === action_id)?.employee_state, 'paused');
  assert.equal(card.employee_state, 'paused');
});

for (const stopped of [false, true]) {
  test('only the workspace owner can ' + (stopped ? 'restart' : 'resume') + ' a protected agent', options, async () => {
    const agent = await robin();
    const id = await propose(agent, await inRoom(agent), 'task_create');
    await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${agent.userId}`);
    await change(agent, sql`is_active = false, unhealthy = ${stopped}, unhealthy_reason = 'Repeated errors'`);
    const result = await approveAction(id, sam);
    assert.equal(result.status, 'error');
    assert.equal(result.code, stopped ? 'INVALID_STATE' : 'EMPLOYEE_MISSING');
    assert.match(result.message, stopped ? /Repeated errors.*the workspace owner restarts it/i : /the workspace owner can resume it/i);
    assert.doesNotMatch(result.message, /admin/i);
    await pending(id);
  });
}

for (const [stored, tool, kind] of [
  ['create_document', 'document_create', 'document'],
  ['comment_on_document', 'document_comment', 'document'],
  ['edit_document', 'document_edit', 'document'],
  ['edit_document', 'sheet_write_cells', 'spreadsheet'],
  ['task_create', 'request_human_approval', 'document'],
] as const) {
  test('approval checks the proposing tool ' + tool + ' for ' + stored, options, async () => {
    const agent = await robin();
    const doc = await ws.commentedDocument(sam, [sam, agent.userId]);
    const documentId = kind === 'spreadsheet' ? randomUUID() : doc.documentId;
    if (kind === 'spreadsheet') {
      await ws.run(sql`INSERT INTO documents (id, org_id, drive_id, kind, title, content_json, created_by)
        VALUES (${documentId}, ${ws.orgId}, ${doc.driveId}, 'spreadsheet', 'Budget', '{}', ${sam})`);
    }
    const params = tool === 'request_human_approval' ? { requested_by_agent: 'robin' } : { document_id: documentId };
    const row = await pending(await propose(agent, undefined, stored, params));
    if (stored === 'edit_document') {
      const otherTool = kind === 'document' ? 'sheet_write_cells' : 'document_edit';
      await change(agent, sql`disabled_tools = ARRAY[${otherTool}]::text[]`);
      const allowed = await approvalEmployeeContext(row);
      assert.ok(allowed && 'employee_id' in allowed);
    }
    await change(agent, sql`disabled_tools = ARRAY[${tool}]::text[]`);
    assert.deepEqual(await approvalEmployeeContext(row), {
      status: 'error', code: 'FORBIDDEN', employeeRefusal: true,
      message: 'This tool is disabled for Robin. Ask an owner or admin to turn it on.',
    });
    await pending(row.id);
  });
}

test('both disabled names prevent authorizing an outstanding external decision', options, async () => {
  const agent = await robin();
  const id = await propose(agent, undefined, 'external_decision');
  for (const name of ['external_decision', 'request_external_decision']) {
    await change(agent, sql`disabled_tools = ARRAY[${name}]::text[]`);
    const result = await approveAction(id, sam);
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'FORBIDDEN');
    await pending(id);
  }
});

test('an absent or foreign employee cannot authorize a decision', options, async () => {
  const agent = await robin();
  const row = await pending(await propose(agent, undefined, 'external_decision'));
  const missing = await approvalEmployeeContext({ ...row, agent_employee_id: randomUUID() });
  assert.ok(missing && 'status' in missing && missing.code === 'EMPLOYEE_MISSING');
  const foreign = await approvalEmployeeContext({ ...row, org_id: randomUUID() });
  assert.ok(foreign && 'status' in foreign && foreign.code === 'FORBIDDEN');
});

async function externalProposal(agent: Employee) {
  const from = await inRoom(agent);
  const made = await createExternalDecisionProposal({
    orgId: ws.orgId, employeeId: agent.id, employeeSlug: 'robin', channelEventId: from.event,
    proposal: { external_system: 'calendar', external_operation: 'update', summary: 'Move the meeting',
      target_ref: 'event-1', pin_target_ref_only: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
  });
  assert.ok(made.ok, JSON.stringify(made));
  return made.decision.decision_id;
}

for (const [state, fields] of [
  ['paused', sql`is_active = false`],
  ['active but stopped', sql`is_active = true, unhealthy = true`],
] as const) {
  test('approval explains takeover when the owner left and the agent is ' + state, options, async () => {
    const agent = await robin();
    const id = await externalProposal(agent);
    await change(agent, sql`${fields}, heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb`);
    const result = await approveAction(id, sam);
    assert.equal(result.status, 'error');
    assert.equal(result.message, 'Its owner has left. Take it over first.');
    assert.equal((await list('pending')).find(card => card.id === id)?.employee_state, 'owner_left');
    assert.ok('employeeRefusal' in result && result.employeeRefusal);
    assert.equal(result.code, 'EMPLOYEE_MISSING');
    await pending(id);
  });
}

test('a running legacy agent can still receive approval after its owner left', options, async () => {
  const agent = await robin();
  const id = await externalProposal(agent);
  await change(agent, sql`heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb`);
  assert.equal((await approveAction(id, sam)).status, 'approved');
  const [row] = await db.select().from(agentActions).where(eq(agentActions.id, id));
  assert.equal(row?.approval_status, 'approved');
  assert.equal(row.approved_by_user_id, sam);
});

test('external authorization stays readable after a pause and is never repeated', options, async () => {
  const agent = await robin();
  const id = await externalProposal(agent);
  const first = await approveAction(id, sam);
  assert.equal(first.status, 'approved', JSON.stringify(first));
  await change(agent, sql`is_active = false`);
  const stored = async () => (await ws.run(sql`SELECT result, approved_at, updated_at FROM agent_actions WHERE id = ${id}`)).rows[0]!;
  const beforeReplay = await stored();
  const again = await approveAction(id, sam);
  assert.equal(again.status, 'approved', JSON.stringify(again));
  assert.equal(again.decidedElsewhere, true);
  assert.deepEqual(again.result, beforeReplay.result);
  assert.deepEqual(await stored(), beforeReplay);
});

test('a human nomination still reaches its own claim', options, async () => {
  const id = randomUUID(), sid = randomUUID();
  await ws.run(sql`INSERT INTO web_sessions (id, user_id, org_id, refresh_token_hash, expires_at)
    VALUES (${sid}, ${owner}, ${ws.orgId}, ${'a'.repeat(64)}, now() + interval '1 day')`);
  try {
    await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status)
      VALUES (${id}, ${ws.orgId}, ${owner}, 'app_record_mirror', 'app_record_mirror_nominate', '{}', 'full', 'pending')`);
    const result = await approveAction(id, owner, { humanWebSessionId: sid });
    assert.equal(result.status, 'error');
    const [row] = await db.select().from(agentActions).where(eq(agentActions.id, id));
    assert.equal(row?.approval_status, 'expired');
    assert.ok(row.error, 'the nomination handler recorded its missing inputs');
  } finally {
    await ws.run(sql`DELETE FROM web_sessions WHERE id = ${sid}`);
  }
});

test('the active system agent still executes a native task while hidden from the employee list', options, async () => {
  const agent = await robin();
  await change(agent, sql`runtime_kind = 'defty_system', slug = 'defty-system', is_deleted = true, is_byoa = false`);
  const id = await propose(agent);
  const created = await decide(id, 'approve', 200);
  assert.equal(created.success, true, JSON.stringify(created));
  assert.equal((await ws.run(sql`SELECT id FROM tasks WHERE org_id = ${ws.orgId} AND title = ${id}`)).rows.length, 1);
});

test('a disabled tool on a protected agent points only to the workspace owner', options, async () => {
  const agent = await robin();
  const id = await propose(agent, await inRoom(agent), 'task_create');
  await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${agent.userId}`);
  await change(agent, sql`disabled_tools = ARRAY['task_create']::text[]`);
  const result = await approveAction(id, sam);
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'FORBIDDEN');
  assert.match(result.message, /disabled.*workspace owner/i);
  assert.doesNotMatch(result.message, /admin/i);
  await pending(id);
});

test('a private agent stopped in a public room is visible only to its reviewer', options, async () => {
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');
  const { approvalReviewFacts } = await import('../src/lib/approval-review-facts.js');
  const member = await ws.person('Reader');
  const guest = await ws.person('Guest', 'guest');
  const agent = await ws.agent('Personal', sam, { preset: 'private', allowed_user_ids: [], allowed_team_ids: [] });
  const room = await ws.room('public', [sam, member, guest]);
  const from = await origin(agent, 'message.created', 'message', await ws.say(room, sam), room);
  const id = await propose(agent, from);
  await change(agent, sql`is_active = false, unhealthy = true`);
  for (const [viewer, role] of [[member, 'member'], [guest, 'guest'], [owner, 'owner']] as const) {
    const reader = new Hono<{ Variables: { user: { id: string; org_id: string; role: string; sid: string } } }>();
    const user = { id: viewer, org_id: ws.orgId, role, sid: viewer };
    reader.use('*', async (c, next) => { c.set('user', user); await next(); });
    reader.route('/api/agent', agentRoutes).route('/api/dashboard', dashboardRoutes);
    for (const path of ['/api/agent/actions/recent', '/api/agent/actions', '/api/dashboard', '/api/dashboard/agent-activity']) {
      const res = await reader.request(path);
      assert.equal(res.status, 200, path);
      assert.ok(!(await res.text()).includes(id), role + ' saw proposal at ' + path);
    }
    assert.equal((await reader.request('/api/agent/actions/' + id)).status, 404);
    const facts = (await approvalReviewFacts(user, [id])).get(id);
    assert.equal(facts?.employee_state, undefined, role);
  }
  const card = (await list('recent')).find(row => row.id === id);
  assert.equal(card?.employee_state, 'stopped');
  assert.ok((await list('pending')).find(row => row.id === id)?.viewer_can_reject);
  await decide(id, 'reject', 200);
});

test('removal preserves completed document decisions and closes outstanding suggestions', options, async () => {
  const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
  const { proposeDocumentEdit, applySuggestion, rejectSuggestion } = await import('../src/lib/document-suggestions.js');
  const agent = await robin();
  const doc = await ws.commentedDocument(owner, [owner, sam, agent.userId]);
  await ws.run(sql`UPDATE documents SET content_json = '{"type":"doc","content":[{"type":"paragraph","attrs":{"id":"b1"}}]}'
    WHERE id = ${doc.documentId}`);
  const from = await origin(agent, 'document.commented', 'document_comment', doc.commentId);
  const completed = await propose(agent, from);
  await decide(completed, 'approve', 200);
  const suggest = async (source?: Origin) => {
    const actionId = await propose(agent, source, 'edit_document', { document_id: doc.documentId });
    const { suggestionId } = await db.transaction(tx => proposeDocumentEdit(tx, {
      orgId: ws.orgId, documentId: doc.documentId, actionId, askerId: sam, agentUserId: agent.userId,
      ops: [{ op: 'append', markdown: 'New paragraph' }],
    }));
    return { orgId: ws.orgId, actionId, suggestionId, userId: sam, documentId: doc.documentId };
  };
  const suggestions = [await suggest(from), await suggest()];
  const manage = new Hono<{ Variables: { user: { id: string; org_id: string; role: 'owner'; sid: string } } }>();
  manage.use('*', async (c, next) => {
    c.set('user', { id: owner, org_id: ws.orgId, role: 'owner', sid: owner });
    await next();
  });
  manage.route('/api/agent-employees', agentEmployeeRoutes);
  const removed = await manage.request('/api/agent-employees/' + agent.id, { method: 'DELETE' });
  assert.equal(removed.status, 200, await removed.text());
  assert.ok((await list('recent?limit=50')).some(card => card.id === completed));
  await decide(completed, 'approve', 200);
  assert.equal((await ws.run(sql`SELECT count(*)::int AS n FROM tasks WHERE org_id = ${ws.orgId} AND title = ${completed}`)).rows[0]?.n, 1);
  for (const item of suggestions) {
    const row = (await ws.run(sql`SELECT s.status, a.approval_status FROM document_suggestions s
      JOIN agent_actions a ON a.id = s.action_id WHERE s.id = ${item.suggestionId}`)).rows[0];
    assert.deepEqual(row, { status: 'cancelled', approval_status: 'expired' });
    for (const status of ['cancelled', 'pending']) {
      // An older expiry can still be waiting for the repair job.
      if (status === 'pending') await ws.run(sql`UPDATE document_suggestions SET status = 'pending' WHERE id = ${item.suggestionId}`);
      const settled = { status: 409, code: 'SUGGESTION_ALREADY_RESOLVING' };
      await assert.rejects(applySuggestion({ ...item, blockIds: 'all' }), settled);
      await assert.rejects(rejectSuggestion(item), settled);
    }
  }
  await ws.run(sql`DELETE FROM drive_members WHERE drive_id = ${doc.driveId} AND principal_id = ${sam}`);
  assert.equal((await app.request('/api/agent/actions/' + completed)).status, 404);
  await decide(completed, 'approve', 404);
});
