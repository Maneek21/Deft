/**
 * A personal agent works in steps: its owner asks, approves a step, and the
 * agent goes on from that decision to propose the next one. Every step is the
 * owner's work only while the whole way back to the first request is theirs.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { mcpClientManager, type MCPToolDiscovery } from '@deft/mcp';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { getAgentChannelPrincipal, listPendingChannelEvents } from '../src/lib/agent-channel.js';
import { agentMayActOnEventSql } from '../src/lib/agent-channel-authority.js';
import { mayRunApprovedAction } from '../src/lib/agent-personal-work.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { sweepStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { shutdownAppRunRuntime } from '../src/lib/app-run-runtime.js';
import { closeDb } from '../src/lib/db.js';
import { APP_RUN_LEGACY_MCP_CUTOVER_ENABLED } from '../src/lib/env.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { agentRoutes } from '../src/routes/agent.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Employee = Awaited<ReturnType<Workspace['agent']>>;
let ws: Workspace;
/** The agent's owner is an ordinary member: no admin right hides a missing one. */
let maya: string, adi: string, sam: string, noor: string, project: string;
const roles = new Map<string, string>();

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Follow-up steps');
  const join = async (name: string, role: 'admin' | 'member') => {
    const id = await ws.person(name, role);
    roles.set(id, role);
    return id;
  };
  maya = await join('Maya', 'member');
  adi = await join('Adi', 'admin');
  sam = await join('Sam', 'member');
  noor = await join('Noor', 'member');
  const task = await ws.task(maya);
  project = String((await ws.run(sql`SELECT project_id FROM tasks WHERE id = ${task}`)).rows[0]!.project_id);
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM action_receipts WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM agent_action_approvers WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM agent_actions WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM agent_plans WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`DELETE FROM mcp_connections WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await shutdownAppRunRuntime();
  await closeDb();
});

function request(actor: string, path: string, body?: object) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, name: 'Person', sid: randomUUID(), org_id: ws.orgId, role: roles.get(actor)! } as never);
    await next();
  });
  app.route('/agent', agentRoutes).route('/plans', agentPlanRoutes);
  return app.request(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function decide(actor: string, action: string, decision: 'approve' | 'reject') {
  const response = await request(actor, `/agent/actions/${action}/${decision}`, {});
  assert.equal(response.status, 200, `${decision}: ${response.status} ${await response.clone().text()}`);
}

/** Refused, whatever the reason given, and still waiting. */
async function refused(actor: string, action: string, decision: 'approve' | 'reject' = 'approve') {
  const response = await request(actor, `/agent/actions/${action}/${decision}`, {});
  assert.ok([403, 404].includes(response.status), `${decision}: ${response.status} ${await response.clone().text()}`);
  assert.equal(await statusOf(action), 'pending');
}

async function waitingFor(actor: string) {
  const response = await request(actor, '/agent/actions/pending');
  assert.equal(response.status, 200);
  return (await response.json() as { actions: Array<{ id: string }> }).actions.map((row) => row.id);
}

/** A program on someone's own computer. */
async function desk(owner = maya) {
  const agent = await ws.agent('Desk', owner);
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent.id}`);
  return agent;
}

async function event(agent: Employee, row: { kind: string; source: string; sourceId: string; actor: string; key: string; room?: string }) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, payload, created_at)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, ${row.kind}, ${row.source}, ${row.sourceId}, ${row.room ?? null}, ${row.actor}, ${row.key},
      '{"author_role":"member"}', now() - interval '2 minutes')`);
  return id;
}

/** `asker` mentions the agent in a room they share. */
async function mention(agent: Employee, asker: string) {
  const room = await ws.room('private', [...new Set([asker, maya, sam, noor]), agent.userId]);
  const message = await ws.say(room, asker, 'please make the tasks');
  return { room, message, event: await event(agent, {
    kind: 'message.created', source: 'message', sourceId: message, actor: asker, room, key: `message:${message}:employee:${agent.id}`,
  }) };
}

type Proposal = { event?: string | null; message?: string | null; source?: string; action?: string; user?: string; status?: string; decidedBy?: string | null };
async function propose(agent: Employee, from: Proposal = {}) {
  const id = randomUUID(), status = from.status ?? 'pending';
  const decided = status === 'approved';
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status,
      approved_by_user_id, approved_at, executed_at, channel_event_id, message_id)
    VALUES (${id}, ${ws.orgId}, ${from.user ?? agent.userId}, ${agent.id}, ${from.source ?? 'mcp'}, ${from.action ?? 'task_create'},
      ${JSON.stringify({ title: `Task ${id}`, project_id: project, resolved_project_id: project })}::jsonb, 'quick', ${status},
      ${decided ? from.decidedBy ?? null : null}, ${decided ? sql`now()` : null}, ${decided ? sql`now()` : null}, ${from.event ?? null}, ${from.message ?? null})`);
  return id;
}

/** What the server records when `actor` decides `action`. */
const resolved = (agent: Employee, action: string, actor: string, options: { status?: string; key?: string; source?: string } = {}) => event(agent, {
  kind: 'approval.resolved', source: options.source ?? 'approval', sourceId: action, actor,
  key: options.key ?? `approval.resolved:${action}:${options.status ?? 'approved'}`,
});

async function continuation(action: string) {
  const { rows } = await ws.run(sql`SELECT id FROM agent_channel_events WHERE org_id = ${ws.orgId} AND idempotency_key LIKE ${`approval.resolved:${action}:%`}`);
  assert.equal(rows.length, 1, 'the decision is told to the agent once');
  return String(rows[0]!.id);
}

async function mayAct(eventId: string) {
  return (await ws.run(sql`SELECT ${agentMayActOnEventSql(sql`${eventId}`)} AS ok`)).rows[0]!.ok === true;
}

async function deliveries(agent: Employee) {
  const principal = await getAgentChannelPrincipal(agent.id, ws.orgId);
  assert.ok(principal);
  return (await listPendingChannelEvents({ principal, workerId: 'desk' })).map((row) => row.id);
}

const madeTask = async (title: string) => (await ws.run(sql`SELECT id FROM tasks WHERE org_id = ${ws.orgId} AND title = ${title}`)).rows.length;
const statusOf = async (action: string) => (await ws.run(sql`SELECT approval_status FROM agent_actions WHERE id = ${action}`)).rows[0]!.approval_status;
const mayRun = (agent: Employee, action: string, actor: string, immediate = false) =>
  mayRunApprovedAction({ id: action, org_id: ws.orgId, agent_employee_id: agent.id }, actor, immediate);

/** The agent writes at once, on its own trust, while it handles `from`. */
async function writeNow(agent: Employee, from: string) {
  const title = `Now ${randomUUID()}`;
  const outcome = await executeActionDirect('create_task', { title, project_id: project, resolved_project_id: project }, ws.orgId, agent.userId, null, 'quick',
    { agentEmployeeId: agent.id, source: 'mcp', channelEventId: from });
  return { ok: outcome.success, error: outcome.error, made: await madeTask(title) };
}

test('the owner decides every following step of what they asked, and the agent hears each decision', options, async () => {
  const agent = await desk();
  const asked = await mention(agent, maya);
  let from = asked.event;
  for (const decision of ['approve', 'approve', 'reject', 'approve'] as const) {
    const step = await propose(agent, { event: from });
    assert.ok((await waitingFor(maya)).includes(step), 'the owner sees the step');
    await refused(adi, step, decision);
    await decide(maya, step, decision);
    assert.equal(await statusOf(step), decision === 'approve' ? 'approved' : 'rejected');
    assert.equal(await madeTask(`Task ${step}`), decision === 'approve' ? 1 : 0);
    from = await continuation(step);
    assert.equal(await mayAct(from), true, `the agent goes on after ${decision}`);
    assert.ok((await deliveries(agent)).includes(from));
    assert.deepEqual(await writeNow(agent, from), { ok: true, error: undefined, made: 1 }, `and may write after ${decision}`);
  }
});

test('the owner of an agent that started by itself decides the steps that follow', options, async () => {
  const agent = await desk();
  const first = await propose(agent);
  await decide(maya, first, 'approve');
  const second = await propose(agent, { event: await continuation(first) });
  assert.ok((await waitingFor(maya)).includes(second));
  assert.ok(!(await waitingFor(adi)).includes(second));
  await sweepStoppedAgentWork({ orgId: ws.orgId });
  assert.equal(await statusOf(second), 'pending', 'somebody can decide it');
  await refused(adi, second);
  await decide(maya, second, 'approve');
  assert.equal(await mayAct(await continuation(second)), true);
});

/** `steps` approved steps after `from`, as the server stored them. Returns the last decision's event. */
async function decided(agent: Employee, from: string | null, steps: number, owner = maya) {
  let last = from;
  for (let step = 0; step < steps; step += 1) {
    last = await resolved(agent, await propose(agent, { event: last, status: 'approved', decidedBy: owner }), owner);
  }
  return last!;
}

test('a chain runs as long as the product follows a request, and no longer', options, async () => {
  const agent = await desk();
  const asked = await mention(agent, maya);
  const from = await decided(agent, asked.event, 16);
  assert.equal(await mayAct(from), true);
  const last = await propose(agent, { event: from });
  await decide(maya, last, 'approve');
  const beyond = await continuation(last);
  assert.equal(await mayAct(beyond), false);
  const tooFar = await propose(agent, { event: beyond });
  assert.equal(await mayRun(agent, tooFar, maya), false);
  await refused(maya, tooFar);
});

test('a chain that is not the owner’s at any link is refused at every later step', options, async () => {
  const agent = await desk(), other = await desk();
  const asked = await mention(agent, maya);
  const byOwner = { status: 'approved', decidedBy: maya } as const;
  const fresh = (from: Proposal = {}) => propose(agent, { event: asked.event, ...byOwner, ...from });
  const links: Record<string, () => Promise<string>> = {
    'the owner’s own chain': async () => resolved(agent, await fresh(), maya),
    'someone else asked first': async () => resolved(agent, await fresh({ event: (await mention(agent, sam)).event }), maya),
    'someone else asked, two steps back': async () => decided(agent, (await mention(agent, sam)).event, 2),
    'the decision was never made': async () => resolved(agent, await fresh({ status: 'pending' }), maya),
    'the key names the other decision': async () => resolved(agent, await fresh({ status: 'rejected' }), maya),
    'the key carries more than the decision': async () => {
      const action = await fresh();
      return resolved(agent, action, maya, { key: `approval.resolved:${action}:approved:again` });
    },
    'the key names no decision': async () => resolved(agent, await fresh(), maya, { key: `approval.resolved:${randomUUID()}:approved` }),
    'the key is of another kind': async () => {
      const action = await fresh();
      return resolved(agent, action, maya, { key: `external_decision:${action}:approved` });
    },
    'the decision was for another agent': async () => resolved(agent, await propose(other, byOwner), maya),
    'an admin approved it': async () => resolved(agent, await fresh({ decidedBy: adi }), adi),
    'an admin approved it, told as the owner': async () => resolved(agent, await fresh({ decidedBy: adi }), maya),
    'nobody is recorded as the approver': async () => resolved(agent, await fresh({ decidedBy: null }), maya),
    'the owner approved it, told as an admin': async () => resolved(agent, await fresh(), adi),
    'an admin rejected it': async () => resolved(agent, await fresh({ status: 'rejected' }), adi, { status: 'rejected' }),
    'the step is of an unknown source': async () => resolved(agent, await fresh({ source: 'future' }), maya),
    'the step is an unknown action': async () => resolved(agent, await fresh({ action: 'new_action' }), maya),
    'someone else’s step': async () => resolved(agent, await fresh({ user: sam }), maya),
    'the decision came from an unknown place': async () => resolved(agent, await fresh(), maya, { source: 'future' }),
  };
  const wrong: string[] = [];
  for (const [name, link] of Object.entries(links)) {
    const allowed = name === 'the owner’s own chain';
    const from = await link();
    // The next step, and the one after a valid decision on it.
    for (const [depth, origin] of [['next', from], ['later', await decided(agent, from, 1)]] as const) {
      const step = await propose(agent, { event: origin });
      const told = await resolved(agent, await propose(agent, { event: origin, status: 'rejected' }), maya, { status: 'rejected' });
      const answers = {
        delivered: await mayAct(origin), approved: await mayRun(agent, step, maya), atOnce: await mayRun(agent, step, agent.userId, true),
        written: (await writeNow(agent, origin)).made === 1, rejectionTold: await mayAct(told),
      };
      for (const [question, answer] of Object.entries(answers)) if (answer !== allowed) wrong.push(`${name}, ${depth} step: ${question} ${answer}`);
      if (!allowed) await refused(maya, step);
    }
  }
  assert.deepEqual(wrong, []);
});

test('a chain that turns back on itself is refused', options, async () => {
  const agent = await desk();
  const first = await propose(agent, { status: 'approved', decidedBy: maya });
  const from = await resolved(agent, first, maya);
  const second = await propose(agent, { event: from, status: 'approved', decidedBy: maya });
  const next = await resolved(agent, second, maya);
  await ws.run(sql`UPDATE agent_actions SET channel_event_id = ${next} WHERE id = ${first}`);
  const step = await propose(agent, { event: next });
  assert.equal(await mayAct(next), false);
  assert.equal(await mayRun(agent, step, maya), false);
  assert.equal(await mayRun(agent, step, agent.userId, true), false);
});

test('a new owner takes over none of the earlier owner’s steps, and can ask for their own', options, async () => {
  const agent = await desk();
  const fromRequest = await decided(agent, (await mention(agent, maya)).event, 2);
  const fromItself = await decided(agent, null, 2);
  const steps: string[] = [];
  for (const origin of [fromRequest, fromItself]) {
    const step = await propose(agent, { event: origin });
    assert.equal(await mayRun(agent, step, maya), true);
    steps.push(step);
  }
  await ws.run(sql`UPDATE agent_employees SET created_by = ${noor} WHERE id = ${agent.id}`);
  for (const [index, origin] of [fromRequest, fromItself].entries()) {
    const step = steps[index]!;
    for (const person of [maya, noor]) {
      assert.equal(await mayRun(agent, step, person), false);
      await refused(person, step);
    }
    assert.equal(await mayRun(agent, step, agent.userId, true), false);
    assert.equal((await writeNow(agent, origin)).made, 0);
    assert.equal(await mayAct(origin), false);
    // A decision of the new owner's own does not adopt what came before it.
    const told = await resolved(agent, await propose(agent, { event: origin, status: 'approved', decidedBy: noor }), noor);
    assert.equal(await mayAct(told), false);
  }
  const own = await decided(agent, (await mention(agent, noor)).event, 2, noor);
  assert.equal(await mayAct(own), true);
  await decide(noor, await propose(agent, { event: own }), 'approve');
});

test('a proposal that cites someone else’s message is the owner’s to decide', options, async () => {
  const agent = await desk();
  const room = await ws.room('private', [maya, sam, adi, agent.userId]);
  for (const decision of ['approve', 'reject'] as const) {
    const step = await propose(agent, { message: await ws.say(room, sam) });
    assert.deepEqual([(await waitingFor(maya)).includes(step), (await waitingFor(sam)).includes(step), (await waitingFor(adi)).includes(step)], [true, false, false]);
    await sweepStoppedAgentWork({ orgId: ws.orgId });
    assert.equal(await statusOf(step), 'pending', 'somebody can decide it');
    for (const person of [sam, adi]) await refused(person, step, decision);
    await decide(maya, step, decision);
    assert.equal(await madeTask(`Task ${step}`), decision === 'approve' ? 1 : 0);
  }
  // The owner cannot open where this one came from.
  const hidden = await propose(agent, { message: await ws.say(await ws.room('private', [sam, agent.userId]), sam) });
  assert.ok(!(await waitingFor(maya)).includes(hidden));
  await refused(maya, hidden);
  // Cited as the request it answers, someone else's message still gives no work.
  const asked = await mention(agent, sam);
  const answering = await propose(agent, { message: asked.message });
  await refused(maya, answering);
});

for (const [path, action, source] of [['resolver', 'task_create', 'mcp'], ['ordinary', 'create_task', 'native']] as const) {
  for (const decision of ['approve', 'reject'] as const) {
    test(`the chat shows the outcome after the owner’s ${decision} of a personal agent’s ${path} proposal`, options, async () => {
      const agent = await desk();
      const room = await ws.room('private', [maya, sam, agent.userId]);
      const proposal = await ws.say(room, agent.userId, 'I can make this task. Please approve it.');
      const step = await propose(agent, { message: proposal, action, source });
      await decide(maya, step, decision);
      const { rows } = await ws.run(sql`SELECT id, user_id, content, metadata FROM messages
        WHERE org_id = ${ws.orgId} AND metadata->>'approval_confirmation_for_message_id' = ${proposal}`);
      assert.equal(rows.length, 1, 'one confirmation');
      const confirmation = rows[0] as { id: string; user_id: string; content: string; metadata: Record<string, unknown> };
      assert.equal(confirmation.user_id, agent.userId);
      assert.match(confirmation.content, decision === 'approve' ? /^Done/ : /^Done - rejected 1 proposed action/);
      assert.deepEqual(confirmation.metadata[decision === 'approve' ? 'confirmed_action_ids' : 'rejected_action_ids'], [step]);
      assert.equal(confirmation.metadata.requested_by_user_id, agent.userId, 'the proposer is recorded as before');
      const [original] = (await ws.run(sql`SELECT metadata FROM messages WHERE id = ${proposal}`)).rows as Array<{ metadata: Record<string, unknown> }>;
      assert.equal(original!.metadata.approval_resolution_message_id, confirmation.id, 'the proposal is marked as settled');
    });
  }
}

async function plan(agent: Employee, creator: string, approver: string, status: string, steps: object[]) {
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, status, steps, title, context)
    VALUES (${id}, ${ws.orgId}, ${creator}, ${agent.id}, ${status},
      ${JSON.stringify(steps.map((step) => ({ status: 'pending', approved_by_user_id: approver, ...step })))}::jsonb, 'Tasks', '{"created_via":"api"}')`);
  return id;
}

/** A connected tool that writes, on the agent's own connection. No service is called. */
async function connectedTool(t: TestContext, agent: Employee, toolName: string) {
  const connection = randomUUID(), slug = `crm${randomUUID().replaceAll('-', '').slice(0, 12)}`, name = `mcp__${slug}__${toolName}`;
  await ws.run(sql`INSERT INTO mcp_connections (id, org_id, name, slug, server_url, transport, auth_type, is_active, default_trust_tier, enabled_tools, created_by)
    VALUES (${connection}, ${ws.orgId}, 'CRM', ${slug}, 'https://api.example.com/mcp', 'streamable-http', 'none', true, 'auto', ${`{${toolName}}`}::text[], ${maya})`);
  await ws.run(sql`UPDATE agent_employees SET mcp_connection_ids = ${`{${connection}}`}::text[] WHERE id = ${agent.id}`);
  const rawTool = { name: toolName, description: 'Contacts', inputSchema: { type: 'object' as const, properties: {} } };
  const discovered: MCPToolDiscovery = {
    tools: [{ name, originalName: toolName, description: 'Contacts', inputSchema: rawTool.inputSchema, connectionId: connection,
      connectionSlug: slug, isWrite: true, approvalTier: 'auto-execute', annotations: null, rawTool }],
    providerTools: [rawTool],
  };
  const calls: string[] = [];
  const { getCachedToolDiscovery, executeTool } = mcpClientManager;
  mcpClientManager.getCachedToolDiscovery = async () => discovered;
  mcpClientManager.executeTool = async (_config, called) => {
    calls.push(called);
    return { success: true, content: [{ type: 'text', text: 'saved' }], rawResult: {}, durationMs: 1 };
  };
  t.after(() => Object.assign(mcpClientManager, { getCachedToolDiscovery, executeTool }));
  return { name, calls };
}

test('a connected tool in a plan runs on a personal agent only for the owner’s own approved plan', {
  skip: options.skip || APP_RUN_LEGACY_MCP_CUTOVER_ENABLED,
}, async (t) => {
  const agent = await desk();
  const saves = await connectedTool(t, agent, 'save_contact');
  const step = { id: 'leaf', description: 'Save the contact', tool: saves.name, params: { name: 'Lee' } };
  for (const [creator, approver] of [[sam, sam], [sam, maya], [maya, adi]] as const) {
    const refused = await plan(agent, creator, approver, 'approved', [step]);
    await executePlan(refused, ws.orgId, creator);
    const [waits] = (await ws.run(sql`SELECT status, error, steps->0->>'status' AS step FROM agent_plans WHERE id = ${refused}`)).rows;
    assert.deepEqual(waits, { status: 'paused', error: 'Agent employee is not available', step: 'pending' });
  }
  assert.deepEqual(saves.calls, []);
  const own = await plan(agent, maya, maya, 'approved', [step]);
  await executePlan(own, ws.orgId, maya);
  const [ran] = (await ws.run(sql`SELECT status, steps FROM agent_plans WHERE id = ${own}`)).rows as Array<{ status: string; steps: Array<{ status: string; error?: string }> }>;
  assert.deepEqual([ran!.status, ran!.steps[0]!.status, ran!.steps[0]!.error], ['completed', 'completed', undefined]);
  assert.deepEqual(saves.calls, ['save_contact']);
  // Only the tool the owner's plan names, on that plan's step.
  const stray = async (values: { planId: string; stepId: string; action: string; user: string }) => {
    const id = randomUUID();
    await ws.run(sql`INSERT INTO agent_actions (id, org_id, agent_employee_id, user_id, action, source, approval_tier, approval_status, plan_id, plan_step_id, params)
      VALUES (${id}, ${ws.orgId}, ${agent.id}, ${values.user}, ${values.action}, 'plan', 'full', 'pending', ${values.planId}, ${values.stepId}, '{}')`);
    return mayRun(agent, id, maya);
  };
  const waiting = await plan(agent, maya, maya, 'paused', [step]);
  const right = { planId: waiting, stepId: 'leaf', action: saves.name, user: maya };
  assert.deepEqual([await stray(right), await stray({ ...right, stepId: 'other' }), await stray({ ...right, action: `${saves.name}_all` }),
    await stray({ ...right, user: sam }), await stray({ ...right, planId: own })], [true, false, false, false, false]);
});

test('a connected tool that deletes still waits for the owner’s own approval in their plan', {
  skip: options.skip || APP_RUN_LEGACY_MCP_CUTOVER_ENABLED,
}, async (t) => {
  const agent = await desk();
  const deletes = await connectedTool(t, agent, 'delete_contact');
  const id = await plan(agent, maya, maya, 'approved', [{ id: 'leaf', description: 'Delete the contact', tool: deletes.name, params: { name: 'Lee' } }]);
  await executePlan(id, ws.orgId, maya);
  const [waiting] = (await ws.run(sql`SELECT id, approval_status FROM agent_actions WHERE plan_id = ${id}`)).rows;
  assert.equal(waiting!.approval_status, 'pending');
  assert.deepEqual(deletes.calls, []);
  for (const person of [sam, adi]) await refused(person, String(waiting!.id));
  await decide(maya, String(waiting!.id), 'approve');
  assert.deepEqual(deletes.calls, ['delete_contact']);
});

test('only the current owner resumes a personal agent’s plan', options, async () => {
  const agent = await desk();
  const step = () => ({ id: 'leaf', description: 'Make task', tool: 'create_task', params: { title: randomUUID(), project_id: project }, status: 'waiting_approval' });
  const jobs = async (id: string) => (await ws.run(sql`SELECT id FROM job_queue WHERE org_id = ${ws.orgId} AND data->>'planId' = ${id}`)).rows.length;
  const resume = async (person: string, id: string, status: number, code?: string) => {
    const before = (await ws.run(sql`SELECT status, steps FROM agent_plans WHERE id = ${id}`)).rows[0];
    const response = await request(person, `/plans/${id}/resume`, {});
    const body = await response.json() as { code?: string };
    assert.deepEqual([response.status, body.code], [status, code]);
    if (code) {
      assert.deepEqual((await ws.run(sql`SELECT status, steps FROM agent_plans WHERE id = ${id}`)).rows[0], before, 'nothing about the plan changed');
      assert.equal(await jobs(id), 0, 'nothing was queued');
    }
  };
  const own = await plan(agent, maya, maya, 'paused', [step()]);
  await resume(adi, own, 403, 'FORBIDDEN');
  await resume(sam, own, 404, 'NOT_FOUND');
  // A plan somebody else made before the agent was personal is nobody's to resume.
  const foreign = await plan(agent, sam, sam, 'paused', [step()]);
  await resume(sam, foreign, 403, 'FORBIDDEN');
  await resume(adi, foreign, 403, 'FORBIDDEN');
  await resume(maya, foreign, 404, 'NOT_FOUND');
  await resume(maya, own, 200);
  assert.equal(await jobs(own), 1);
  const left = await plan(agent, maya, maya, 'paused', [step()]);
  await ws.run(sql`UPDATE agent_employees SET created_by = ${adi} WHERE id = ${agent.id}`);
  await resume(maya, left, 403, 'FORBIDDEN');
  await resume(adi, left, 403, 'FORBIDDEN');
});
