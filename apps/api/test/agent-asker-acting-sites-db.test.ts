/**
 * An agent stops working for a person who lost access to it, at every place
 * it acts: the worker that queues the request, taking it, taking it again,
 * keeping it, answering it, the pull tools, its own tool calls during the run,
 * and an approval it asked for. Only the access is removed here; nothing
 * closes the queued work first (test/agent-stopped-work-db.test.ts does).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-asker-acting-sites-db.test.ts
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { approveAction, _setReviewerRecheckHookForTest } from '../src/lib/agent-approval-resolver.js';
import { currentAgentChannelEventAuthoritySql } from '../src/lib/agent-channel-authority.js';
import { issueEmployeeToken } from '../src/lib/mcp-token.js';
import { pollPendingWork } from '../src/lib/mcp-tools/cooperative.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { handleAgentEmployeeTask } from '../src/workers/handlers/agent-employee-task.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

const app = new Hono();
app.route('/api/agent-channel/v1', agentChannelRoutes);
app.route('/api/mcp/v1', mcpServerV1Routes);

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', maya = '', sam = '';

type Agent = Awaited<ReturnType<typeof newAgent>>;
let agentNumber = 0;
/** Maya's Private agent, open to Sam, with a live key for its channel and its tools. */
async function newAgent(access: unknown = { preset: 'private', allowed_user_ids: [sam] }) {
  const agent = await ws.agent(`Robin ${++agentNumber}`, maya, access);
  const bearer = `deft_ch_asker-${randomUUID()}`;
  await db.execute(sql`INSERT INTO agent_channel_tokens (id, org_id, agent_employee_id, name, token_hash, token_prefix, created_by)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'key', ${await bcrypt.hash(bearer, 4)}, ${bearer.slice(0, 18)}, ${maya})`);
  const { rows } = await db.execute(sql`SELECT slug FROM agent_employees WHERE id = ${agent.id}`);
  const room = await ws.room('private', [maya, sam, owner, agent.userId]);
  return { ...agent, slug: (rows[0] as { slug: string }).slug, bearer, mcpToken: await issueEmployeeToken(ws.orgId, agent.id), room };
}

/** Sam is taken off the agent's list; the room and the workspace stay open to them. */
const endSamsAccess = (agent: Agent) => db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${agent.id}`);

const one = async <T>(query: ReturnType<typeof sql>) => (await db.execute(query)).rows[0] as T;
const eventOf = (agent: Agent, sourceId: string) => one<{ id: string; status: string; claim_token: string | null; delivery_count: number } | undefined>(
  sql`SELECT id, status, claim_token, delivery_count FROM agent_channel_events WHERE agent_employee_id = ${agent.id} AND source_id = ${sourceId}`);
const postsBy = async (agent: Agent) => Number((await one<{ n: string }>(sql`SELECT count(*) AS n FROM messages WHERE user_id = ${agent.userId}`)).n);

const queueMessage = (agent: Agent, messageId: string, followed = false) => handleAgentEmployeeMessage({
  id: randomUUID(), name: 'agent-employee-message', attempts: 0, data: { messageId, spaceId: agent.room, orgId: ws.orgId, employeeId: agent.id, isDM: false, followed },
});
/** Sam's message, asked and queued while they had access. */
async function samAsks(agent: Agent) {
  const messageId = await ws.say(agent.room, sam);
  await queueMessage(agent, messageId);
  const event = await eventOf(agent, messageId);
  assert.ok(event, 'the request was queued');
  return { messageId, eventId: event.id };
}

const compatibility = (workerId: string) => new URLSearchParams({
  protocol_version: 'deft.agent_channel.v2', adapter_version: '0.2.0-test', worker_id: workerId, lease_ms: '30000', limit: '100',
  capabilities: 'single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1',
});
async function poll(agent: Agent, workerId = 'worker') {
  const response = await app.request(`/api/agent-channel/v1/events?${compatibility(workerId)}`, { headers: { authorization: `Bearer ${agent.bearer}` } });
  const body = await response.json() as { events: Array<{ id: string; claim_token: string }> };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.events;
}
async function post(agent: Agent, path: string, body: Record<string, unknown>) {
  const response = await app.request(`/api/agent-channel/v1/${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${agent.bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
/** Takes Sam's request and starts a run on it, as the bridge does. */
async function startRun(agent: Agent, eventId: string) {
  const claimed = (await poll(agent)).find((event) => event.id === eventId);
  assert.ok(claimed, 'the agent took the request');
  const runtimeRequestKey = `run-${randomUUID()}`;
  const started = await post(agent, 'ack', { event_id: eventId, state: 'received', claim_token: claimed.claim_token, runtime_request_key: runtimeRequestKey });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return { claim: claimed.claim_token, runtimeRequestKey };
}
async function callTool(agent: Agent, name: string, args: Record<string, unknown>) {
  const response = await app.request('/api/mcp/v1/tools/call', {
    method: 'POST', headers: { authorization: `Bearer ${agent.mcpToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, arguments: args }),
  });
  return { status: response.status, body: await response.text() };
}
const context = (agent: Agent): ToolContext => ({ org_id: ws.orgId, employee_id: agent.id, employee_slug: agent.slug, trust_level: 'autonomous' });
const pulled = (result: ToolResult) => {
  assert.ok(!result.isError, JSON.stringify(result));
  return (JSON.parse((result.content[0] as { text: string }).text) as { pending_actions: Array<{ action: string }> }).pending_actions.map((row) => row.action);
};

before(async () => {
  ws = await createAgentAccessWorkspace('Asker sites');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya');
  sam = await ws.person('Sam');
});
beforeEach(() => _setReviewerRecheckHookForTest(null));
after(async () => {
  _setReviewerRecheckHookForTest(null);
  await ws.drop();
});

test('a request that reaches the worker after the person lost access is not queued', async () => {
  const agent = await newAgent();
  const messageId = await ws.say(agent.room, sam);
  const task = await ws.task(sam, { assigneeId: agent.userId });
  await endSamsAccess(agent);
  await queueMessage(agent, messageId);
  await handleAgentEmployeeTask({ id: randomUUID(), name: 'agent-employee-task', attempts: 0, data: { taskId: task, orgId: ws.orgId, employeeId: agent.id, assignedBy: sam } });
  assert.equal(await eventOf(agent, messageId), undefined, 'the message');
  assert.equal(await eventOf(agent, task), undefined, 'the task');
  const { rows } = await db.execute(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${agent.id}`);
  assert.equal(rows.length, 0, 'nothing waits for the pull tools either');
});

test('a queued request is not taken, by either path, once the person lost access', async () => {
  const agent = await newAgent();
  const { eventId } = await samAsks(agent);
  assert.deepEqual(pulled(await pollPendingWork({}, context(agent))), ['chat_mention'], 'waiting while they have access');
  await db.execute(sql`UPDATE agent_channel_events SET status = 'pending', claim_token = null, claim_owner = null, claimed_at = null, lease_expires_at = null WHERE id = ${eventId}`);
  await endSamsAccess(agent);
  assert.deepEqual(await poll(agent), [], 'the live channel');
  assert.deepEqual(pulled(await pollPendingWork({}, context(agent))), [], 'poll_pending_work');
  assert.deepEqual(pulled(await fetchUnread({ caller_employee_slug: agent.slug, limit: 5 }, context(agent))), [], 'fetch_unread');
});

test('a request whose run was lost is not handed out again after the person lost access', async () => {
  const agent = await newAgent();
  const { eventId, messageId } = await samAsks(agent);
  await startRun(agent, eventId);
  const expire = () => db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 minute' WHERE id = ${eventId}`);
  await expire();
  assert.equal((await poll(agent, 'second-worker')).length, 1, 'another worker takes it over while they have access');
  await expire();
  await endSamsAccess(agent);
  assert.deepEqual(await poll(agent, 'third-worker'), []);
  assert.equal((await eventOf(agent, messageId))!.delivery_count, 2);
});

test('a run cannot be kept, answered or settled once the person lost access, and posts nothing', async () => {
  const agent = await newAgent();
  const { eventId, messageId } = await samAsks(agent);
  const { claim, runtimeRequestKey } = await startRun(agent, eventId);
  const before = await postsBy(agent);
  await endSamsAccess(agent);
  const run = { event_id: eventId, claim_token: claim };
  assert.notEqual((await post(agent, 'ack', { ...run, state: 'received', runtime_request_key: runtimeRequestKey })).status, 200, 'keeping the run');
  assert.notEqual((await post(agent, 'status', { ...run, state: 'working' })).status, 200, 'reporting on it');
  assert.notEqual((await post(agent, 'reply', { ...run, content: 'Here is the answer', runtime_request_key: runtimeRequestKey, idempotency_key: randomUUID() })).status, 200, 'answering');
  assert.notEqual((await post(agent, 'ack', { ...run, state: 'completed', runtime_request_key: runtimeRequestKey })).status, 200, 'settling it');
  assert.equal(await postsBy(agent), before, 'no late answer in the room');
  assert.notEqual((await eventOf(agent, messageId))!.status, 'completed');
});

test('a tool call during the run is refused and does not become an ordinary post', async () => {
  const agent = await newAgent();
  const { eventId, messageId } = await samAsks(agent);
  await startRun(agent, eventId);
  const during = await callTool(agent, 'send_message', { target: { thread_id: messageId }, content: 'working on it' });
  assert.equal(during.status, 200, during.body);
  const before = await postsBy(agent);
  assert.equal(before, 1);
  await endSamsAccess(agent);
  for (const target of [{ thread_id: messageId }, { space_id: agent.room }]) {
    const late = await callTool(agent, 'send_message', { target, content: 'late answer' });
    assert.equal(late.status, 403, late.body);
  }
  assert.equal(await postsBy(agent), before);
});

async function samsProposal(agent: Agent) {
  const { eventId, messageId } = await samAsks(agent);
  const actionId = randomUUID(), noteTitle = `Names ${randomUUID()}`;
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, message_id, channel_event_id)
    VALUES (${actionId}, ${ws.orgId}, ${sam}, ${agent.id}, 'mcp', 'message_post', ${JSON.stringify({ space_id: agent.room, content: noteTitle })}::jsonb, 'full', 'pending', ${messageId}, ${eventId})`);
  return {
    actionId,
    state: () => one<{ approval_status: string }>(sql`SELECT approval_status FROM agent_actions WHERE id = ${actionId}`),
    ran: async () => Number((await one<{ n: string }>(sql`SELECT count(*) AS n FROM messages WHERE content = ${noteTitle}`)).n),
  };
}

test('an approval runs while the person has access, and not once they lost it', async () => {
  const agent = await newAgent();
  const allowed = await samsProposal(agent);
  assert.equal((await approveAction(allowed.actionId, sam)).status, 'approved');
  assert.equal(await allowed.ran(), 1);

  const refused = await samsProposal(agent);
  await endSamsAccess(agent);
  assert.notEqual((await approveAction(refused.actionId, sam)).status, 'approved');
  assert.equal((await refused.state()).approval_status, 'pending', 'nobody claimed it');
  assert.equal(await refused.ran(), 0);
  assert.equal((await approveAction(allowed.actionId, sam)).status, 'approved', 'one that already ran still answers');
  assert.equal(await allowed.ran(), 1, 'and does not run again');
});

test('access removed during an approval: before the claim, and between the claim and the work', async () => {
  for (const point of ['before_decision', 'before_execute'] as const) {
    const agent = await newAgent();
    const proposal = await samsProposal(agent);
    let removed = 0;
    _setReviewerRecheckHookForTest(async (at, actionId) => {
      if (at === point && actionId === proposal.actionId && removed === 0) { removed += 1; await endSamsAccess(agent); }
    });
    await approveAction(proposal.actionId, sam);
    _setReviewerRecheckHookForTest(null);
    assert.equal(removed, 1, `${point}: the access ended there`);
    assert.equal(await proposal.ran(), 0, `${point}: nothing ran`);
  }
});

test('what must keep working: the owner, an allowed person, a follow-up, certification by an admin, a heartbeat', async () => {
  const agent = await newAgent();
  const fromSam = await samAsks(agent);
  const followUp = await ws.say(agent.room, sam, 'and one more thing', fromSam.messageId);
  await queueMessage(agent, followUp, true);
  await endSamsAccess(agent);
  const fromMaya = await ws.say(agent.room, maya);
  await queueMessage(agent, fromMaya);
  const system: string[] = [];
  for (const [kind, sourceKind, actorId] of [['heartbeat.tick', 'heartbeat', null], ['webhook.received', 'webhook', null], ['certification.challenge', 'certification', owner]] as const) {
    const id = randomUUID();
    system.push(id);
    await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key)
      VALUES (${id}, ${ws.orgId}, ${agent.id}, ${kind}, ${sourceKind}, ${id}, ${actorId}, ${id})`);
  }
  const taken = (await poll(agent)).map((event) => event.id).sort();
  assert.deepEqual(taken, [(await eventOf(agent, fromMaya))!.id, ...system].sort(), 'everything but what Sam asked');

  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify({ access_policy: { preset: 'private', allowed_user_ids: [sam] } })}::jsonb WHERE id = ${agent.id}`);
  const again = (await poll(agent)).map((event) => event.id).sort();
  assert.deepEqual(again, [fromSam.eventId, (await eventOf(agent, followUp))!.id].sort(), 'an allowed person, and their follow-up in the thread');
});

test('people still read what the agent did before the person lost access', async () => {
  const agent = await newAgent();
  const { eventId } = await samAsks(agent);
  const { claim, runtimeRequestKey } = await startRun(agent, eventId);
  const replied = await post(agent, 'reply', { event_id: eventId, claim_token: claim, content: 'Done: three names', runtime_request_key: runtimeRequestKey, idempotency_key: randomUUID() });
  assert.equal(replied.status, 200, JSON.stringify(replied.body));
  await endSamsAccess(agent);
  for (const reader of [sam, maya, owner]) {
    const readable = await one<{ readable: boolean }>(sql`SELECT ${currentAgentChannelEventAuthoritySql(sql`${eventId}`, sql`${reader}`)} AS readable`);
    assert.equal(readable.readable, true);
  }
});
