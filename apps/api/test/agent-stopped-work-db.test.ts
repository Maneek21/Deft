/**
 * When a person loses access to an agent, what they asked it stops with the
 * change itself: waiting and running requests are cancelled and proposals
 * closed, in the same transaction, for every way access is lost over HTTP.
 * Restoring access brings none of it back, nobody else's work is touched, a
 * paused agent keeps its queue, and the person is told once.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-stopped-work-db.test.ts
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { ASKER_LOST_ACCESS_REASON } from '../src/lib/agent-channel-authority.js';
import { closeStoppedAgentWorkInTx, sweepStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { issueEmployeeToken } from '../src/lib/mcp-token.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { teamRoutes } from '../src/routes/teams.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', maya = '';
type Agent = { id: string; userId: string; name: string };

const agents = new Hono();
agents.route('/api/agent-channel/v1', agentChannelRoutes);
agents.route('/api/mcp/v1', mcpServerV1Routes);

/** The app as this person sees it. */
async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rowsOf<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `stopped-${userId}` } as never);
    await next();
  });
  for (const [at, routes] of [['agent', agentRoutes], ['agent-employees', agentEmployeeRoutes], ['members', memberRoutes], ['messages', messageRoutes], ['spaces', spaceRoutes], ['tasks', taskRoutes], ['teams', teamRoutes]] as const) app.route(`/api/${at}`, routes);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}
async function ok(request: ReturnType<typeof as>) {
  const { status, body } = await request;
  assert.ok(status >= 200 && status < 300, `${status} ${JSON.stringify(body)}`);
  return body;
}

const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
const one = async <T>(query: SQL) => (await rowsOf<T>(query))[0]!;

/** Something `asker` asked the agent: its delivery, waiting or already running. */
async function request(agent: Agent, asker: string, source: { kind: 'message'; room: string } | { kind: 'task'; id: string }, running = false) {
  const id = randomUUID();
  const sourceId = source.kind === 'message' ? await ws.say(source.room, asker) : source.id;
  const claim = running ? `claim-${id}` : null;
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, claim_token, claim_owner, claimed_at, lease_expires_at)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, ${source.kind === 'message' ? 'message.created' : 'task.assigned'}, ${source.kind}, ${sourceId}, ${source.kind === 'message' ? source.room : null}, ${asker}, ${id},
      ${running ? 'running' : 'pending'}, ${claim}, ${running ? 'worker' : null}, ${running ? sql`now()` : null}, ${running ? sql`now() + interval '1 minute'` : null})`);
  return { id, sourceId, claim };
}
/** A row waiting for the pull tools, or a proposal waiting for a decision, that belongs to a request. */
async function action(agent: Agent, asker: string, eventId: string | null, name = 'message_post', messageId: string | null = null) {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id, message_id)
    VALUES (${id}, ${ws.orgId}, ${asker}, ${agent.id}, 'mcp', ${name}, '{}'::jsonb, 'full', 'pending', ${eventId}, ${messageId})`);
  return id;
}
const eventState = async (id: string) => one<{ status: string; outcome_detail: string | null }>(sql`SELECT status, outcome_detail FROM agent_channel_events WHERE id = ${id}`);
const actionState = async (id: string) => (await one<{ approval_status: string }>(sql`SELECT approval_status FROM agent_actions WHERE id = ${id}`)).approval_status;
const linesFor = async (userId: string) => (await rowsOf<{ title: string; link: string | null }>(
  sql`SELECT title, link FROM notifications WHERE user_id = ${userId} AND metadata->>'subtype' = 'agent_request_stopped' ORDER BY created_at`));

beforeEach(async () => {
  ws = await createAgentAccessWorkspace('Stopped work');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});
afterEach(async () => {
  await db.execute(sql`DELETE FROM agent_plans WHERE org_id = ${ws.orgId}`);
  await ws.drop();
});

type Way = { access: (sam: string, team: string) => unknown; room?: 'public'; lose: (sam: string, team: string, agent: Agent, room: string) => Promise<unknown>; restore?: (sam: string, team: string, agent: Agent, room: string) => Promise<unknown>; told: boolean };
const settings = (agent: Agent, body: Record<string, unknown>) => ok(as(owner, 'PUT', `/api/agent-employees/${agent.id}/access-preset`, body));
const WAYS: Record<string, Way> = {
  'the agent’s access settings are saved without them': {
    access: (sam) => ({ preset: 'private', allowed_user_ids: [sam, owner] }), told: true,
    lose: (_sam, _team, agent) => settings(agent, { preset: 'private', allowed_user_ids: [owner] }),
    restore: (_sam, _team, agent) => settings(agent, { preset: 'workspace' }),
  },
  'they are taken off the team': {
    access: (_sam, team) => ({ preset: 'team', allowed_team_ids: [team], allowed_user_ids: [owner] }), told: true,
    lose: (sam, team) => ok(as(owner, 'DELETE', `/api/teams/${team}/members/${sam}`)),
    restore: (sam, team) => ok(as(owner, 'POST', `/api/teams/${team}/members`, { user_id: sam, user_ids: [sam] })),
  },
  'the team is archived': {
    access: (_sam, team) => ({ preset: 'team', allowed_team_ids: [team], allowed_user_ids: [owner] }), told: true,
    lose: (_sam, team) => ok(as(owner, 'POST', `/api/teams/${team}/archive`)),
    restore: (_sam, team) => ok(as(owner, 'PATCH', `/api/teams/${team}`, { is_archived: false })),
  },
  'the team is archived from its settings': {
    access: (_sam, team) => ({ preset: 'team', allowed_team_ids: [team], allowed_user_ids: [owner] }), told: true,
    lose: (_sam, team) => ok(as(owner, 'PATCH', `/api/teams/${team}`, { is_archived: true })),
  },
  'they are removed from the room': {
    access: () => ({ preset: 'workspace' }), told: true,
    lose: (sam, _team, _agent, room) => ok(as(owner, 'DELETE', `/api/spaces/${room}/members/${sam}`)),
    restore: (sam, _team, _agent, room) => ws.join(room, sam),
  },
  'they leave the room': {
    access: () => ({ preset: 'workspace' }), told: true,
    lose: (sam, _team, _agent, room) => ok(as(sam, 'DELETE', `/api/spaces/${room}/members/me`)),
  },
  'they become a guest': {
    access: () => ({ preset: 'workspace' }), told: true, room: 'public',
    lose: (sam) => ok(as(owner, 'PATCH', `/api/members/${sam}`, { role: 'guest' })),
    restore: (sam) => ok(as(owner, 'PATCH', `/api/members/${sam}`, { role: 'member' })),
  },
  'they are removed from the workspace': {
    access: () => ({ preset: 'workspace' }), told: false,
    lose: (sam) => ok(as(owner, 'DELETE', `/api/members/${sam}`, {})),
    restore: (sam) => db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${sam}`),
  },
};

for (const [name, way] of Object.entries(WAYS)) {
  test(`what they asked stops when ${name}`, async () => {
    const sam = await ws.person('Sam');
    const team = await ws.team([sam]);
    const agent = await ws.agent('Robin', maya, way.access(sam, team));
    const room = way.room === 'public' ? await ws.room('public', [owner, agent.userId]) : await ws.room('private', [owner, sam, agent.userId]);
    const waiting = await request(agent, sam, { kind: 'message', room });
    const running = await request(agent, sam, { kind: 'message', room }, true);
    const pulled = await action(agent, sam, waiting.id, 'chat_mention', waiting.sourceId);
    const proposal = await action(agent, sam, running.id);
    const theirs = await request(agent, owner, { kind: 'message', room });
    const theirProposal = await action(agent, owner, theirs.id);

    await way.lose(sam, team, agent, room);

    for (const id of [waiting.id, running.id]) assert.deepEqual(await eventState(id), { status: 'cancelled', outcome_detail: 'Stopped because access changed' });
    for (const id of [pulled, proposal]) assert.equal(await actionState(id), 'expired');
    assert.equal((await eventState(theirs.id)).status, 'pending', 'another person’s request goes on');
    assert.equal(await actionState(theirProposal), 'pending', 'and so does their proposal');
    assert.deepEqual((await linesFor(sam)).map((line) => line.title), way.told ? ['Your 2 requests to Robin stopped because access changed.'] : [], 'told once, and only while they are here');
    assert.deepEqual(await linesFor(owner), []);

    await way.restore?.(sam, team, agent, room);
    await sweepStoppedAgentWork();
    assert.equal((await eventState(waiting.id)).status, 'cancelled', 'getting access back does not bring it back');
    assert.equal(await actionState(proposal), 'expired');
    assert.equal((await linesFor(sam)).length, way.told ? 1 : 0, 'and nobody is told twice');
  });
}

test('the preview counts the requests that will stop, each once, and changes nothing', async () => {
  const sam = await ws.person('Sam'), pat = await ws.person('Pat');
  const agent = await ws.agent('Robin', maya, { preset: 'private', allowed_user_ids: [sam, pat] });
  const room = await ws.room('private', [sam, pat, maya, agent.userId]);
  const first = await request(agent, sam, { kind: 'message', room });
  await action(agent, sam, first.id, 'chat_mention', first.sourceId);
  await action(agent, sam, first.id);
  const second = await request(agent, sam, { kind: 'message', room }, true);
  const task = await ws.task(pat, { assigneeId: agent.userId });
  const third = await request(agent, pat, { kind: 'task', id: task });
  const mine = await request(agent, maya, { kind: 'message', room });

  const narrower = { preset: 'private', allowed_user_ids: [] };
  assert.equal((await settings(agent, { ...narrower, dry_run: true })).preview.requests_stopped, 3);
  assert.equal((await settings(agent, { preset: 'private', allowed_user_ids: [pat], dry_run: true })).preview.requests_stopped, 2);
  assert.equal((await settings(agent, { preset: 'workspace', dry_run: true })).preview.requests_stopped, 0);
  for (const event of [first, second, third, mine]) assert.notEqual((await eventState(event.id)).status, 'cancelled', 'a preview changes nothing');
  assert.deepEqual([...await linesFor(sam), ...await linesFor(pat)], []);

  assert.equal((await settings(agent, narrower)).preview.requests_stopped, 3, 'saving stops what the preview said');
  assert.equal((await eventState(mine.id)).status, 'pending', 'the owner’s own request goes on');
  const [line] = await linesFor(pat);
  assert.equal(line!.title, 'Your request to Robin stopped because access changed.');
  assert.match(line!.link!, /^\/tasks\?task=SHOP-\d+$/);
});

test('a task says that nothing is running on it any more', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'private', allowed_user_ids: [sam] });
  const task = await ws.task(sam, { assigneeId: agent.userId });
  await request(agent, sam, { kind: 'task', id: task }, true);
  assert.equal((await ok(as(sam, 'GET', `/api/tasks/${task}`))).agent_progress.status, 'started');
  await settings(agent, { preset: 'private', allowed_user_ids: [] });
  const shown = await ok(as(sam, 'GET', `/api/tasks/${task}`));
  assert.equal(shown.agent_outcome.business_outcome, 'cancelled');
  assert.equal(shown.agent_outcome.summary, 'Stopped because access changed');
});

test('a paused agent keeps its queue, except what a change of access ends', async () => {
  const sam = await ws.person('Sam'), pat = await ws.person('Pat');
  const agent = await ws.agent('Robin', maya, { preset: 'private', allowed_user_ids: [sam, pat] });
  const room = await ws.room('private', [sam, pat, agent.userId]);
  const fromSam = await request(agent, sam, { kind: 'message', room });
  const fromPat = await request(agent, pat, { kind: 'message', room });
  await ok(as(owner, 'POST', `/api/agent-employees/${agent.id}/pause`));
  await sweepStoppedAgentWork();
  assert.equal((await eventState(fromSam.id)).status, 'pending');
  await settings(agent, { preset: 'private', allowed_user_ids: [pat] });
  assert.equal((await eventState(fromSam.id)).status, 'cancelled');
  assert.equal((await eventState(fromPat.id)).status, 'pending', 'held until the agent is resumed');
});

test('removing the agent from a private room stops human requests and proposals immediately', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Rowan', maya, { preset: 'workspace' });
  const other = await ws.agent('Aster', maya, { preset: 'workspace' });
  const room = await ws.room('private', [owner, sam, agent.userId, other.userId]);
  const retained = await ws.room('private', [owner, sam, agent.userId]);
  const open = await ws.room('public', [owner, sam, agent.userId]);
  const waiting = await request(agent, sam, { kind: 'message', room });
  const working = await request(agent, sam, { kind: 'message', room }, true);
  const proposal = await action(agent, sam, working.id);
  const different = await request(other, sam, { kind: 'message', room });
  const kept = await request(agent, sam, { kind: 'message', room: retained });
  const publicRequest = await request(agent, sam, { kind: 'message', room: open });
  await ok(as(owner, 'DELETE', `/api/spaces/${room}/members/${agent.userId}`));
  for (const id of [waiting.id, working.id]) {
    assert.deepEqual(await eventState(id), { status: 'cancelled', outcome_detail: 'Stopped because access changed' });
  }
  assert.equal(await actionState(proposal), 'expired');
  assert.deepEqual(await linesFor(sam), [{ title: 'Your 2 requests to Rowan stopped because access changed.', link: null }]);
  await ok(as(owner, 'DELETE', `/api/spaces/${open}/members/${agent.userId}`));
  await ws.join(room, agent.userId);
  await sweepStoppedAgentWork({ orgId: ws.orgId });
  for (const event of [different, kept, publicRequest]) assert.equal((await eventState(event.id)).status, 'pending');
  assert.equal((await eventState(working.id)).status, 'cancelled');
  assert.equal((await linesFor(sam)).length, 1);
  // Older removals and the rest of a large batch use the same test, even if the human kept the room.
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${retained} AND user_id = ${agent.userId}`);
  await sweepStoppedAgentWork({ orgId: ws.orgId });
  assert.equal((await eventState(kept.id)).status, 'cancelled');
  assert.equal((await linesFor(sam))[1]?.link, `/chat?space=${retained}&message=${kept.sourceId}`);
});

test('the sweep stops what no route closed, once', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const task = await ws.task(maya, { assigneeId: agent.userId });
  const event = await request(agent, sam, { kind: 'task', id: task });
  await sweepStoppedAgentWork();
  assert.equal((await eventState(event.id)).status, 'pending');
  await db.execute(sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: [maya] })}::jsonb WHERE id = ${task}`);
  await sweepStoppedAgentWork();
  await sweepStoppedAgentWork();
  assert.equal((await eventState(event.id)).status, 'cancelled');
  assert.deepEqual(await linesFor(sam), [{ title: 'Your request to Robin stopped because access changed.', link: null }], 'no link to a task they cannot open');
});

test('a proposal closes with the chat message it hangs on, and the sweep closes older ones', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const room = await ws.room('private', [sam, agent.userId]);
  const asked = await request(agent, sam, { kind: 'message', room });
  const onDelivery = await action(agent, sam, asked.id);
  const onMessage = await action(agent, sam, null, 'message_post', asked.sourceId);
  const other = await action(agent, sam, (await request(agent, sam, { kind: 'message', room })).id);
  await ok(as(sam, 'DELETE', `/api/messages/${asked.sourceId}`));
  assert.deepEqual([await actionState(onDelivery), await actionState(onMessage)], ['expired', 'expired']);
  assert.equal(await actionState(other), 'pending');

  const old = await ws.say(room, agent.userId, 'Shall I post this?');
  const onOld = await action(agent, sam, null, 'message_post', old);
  await db.execute(sql`UPDATE messages SET is_deleted = true WHERE id = ${old}`);
  await sweepStoppedAgentWork();
  assert.equal(await actionState(onOld), 'expired');
});

/** Robin, open to Sam, with a live key for its channel and its tools, running what Sam asked. */
async function runningForSam(round = 0) {
  const sam = await ws.person('Sam');
  const agent = await ws.agent(`Robin ${round}`, maya, { preset: 'private', allowed_user_ids: [sam] });
  const bearer = `deft_ch_stopped-${randomUUID()}`;
  await db.execute(sql`INSERT INTO agent_channel_tokens (id, org_id, agent_employee_id, name, token_hash, token_prefix, created_by)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'key', ${await bcrypt.hash(bearer, 4)}, ${bearer.slice(0, 18)}, ${maya})`);
  const mcp = await issueEmployeeToken(ws.orgId, agent.id);
  const room = await ws.room('private', [sam, agent.userId]);
  const event = await request(agent, sam, { kind: 'message', room });
  const send = async (path: string, key: string, body: unknown) => {
    const response = await agents.request(path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return response.status;
  };
  const query = new URLSearchParams({
    protocol_version: 'deft.agent_channel.v2', adapter_version: '0.2.0-test', worker_id: 'worker', lease_ms: '30000', limit: '10',
    capabilities: 'single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1',
  });
  const polled = await agents.request(`/api/agent-channel/v1/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
  const [taken] = ((await polled.json()) as { events: Array<{ claim_token: string }> }).events;
  assert.ok(taken, 'the agent took the request');
  const runtimeRequestKey = `run-${randomUUID()}`;
  const run = { event_id: event.id, claim_token: taken.claim_token, runtime_request_key: runtimeRequestKey };
  assert.equal(await send('/api/agent-channel/v1/ack', bearer, { ...run, state: 'received' }), 200);
  return {
    agent, room, event,
    reply: () => send('/api/agent-channel/v1/reply', bearer, { ...run, content: 'Here is the answer', idempotency_key: randomUUID() }),
    settle: () => send('/api/agent-channel/v1/ack', bearer, { ...run, state: 'completed' }),
    call: () => send('/api/mcp/v1/tools/call', mcp, { name: 'send_message', arguments: { target: { space_id: room }, content: 'late answer' } }),
    end: () => as(owner, 'PUT', `/api/agent-employees/${agent.id}/access-preset`, { preset: 'private', allowed_user_ids: [] }),
    posts: async () => Number((await one<{ n: string }>(sql`SELECT count(*) AS n FROM messages WHERE user_id = ${agent.userId}`)).n),
  };
}

test('a run that was stopped can neither answer nor post an ordinary message', async () => {
  const run = await runningForSam();
  assert.equal((await run.end()).status, 200);
  assert.notEqual(await run.reply(), 200);
  assert.notEqual(await run.settle(), 200);
  assert.equal(await run.call(), 403, 'its own tool call is still known as part of the stopped run');
  assert.equal(await run.posts(), 0);
  assert.equal((await eventState(run.event.id)).status, 'cancelled');
});

test('an answer and the loss of access at the same moment: one of them wins, whole', async () => {
  const seen = { answered: 0, stopped: 0 };
  for (let round = 0; round < 6; round += 1) {
    const run = await runningForSam(round);
    const [replied, ended] = await Promise.all([run.reply(), run.end()]);
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    assert.ok(replied < 500, `the reply answered ${replied}`);
    const { status } = await eventState(run.event.id);
    assert.equal(await run.posts(), replied === 200 ? 1 : 0, `round ${round}: a post only with an accepted answer`);
    if (replied !== 200) assert.equal(status, 'cancelled');
    seen[replied === 200 ? 'answered' : 'stopped'] += 1;
  }
  assert.equal(seen.answered + seen.stopped, 6);
});

test('a run settling, or two people changing access, at the same moment never deadlocks', async () => {
  for (let round = 0; round < 6; round += 1) {
    const run = await runningForSam(round);
    const [settled, ...ended] = await Promise.all([run.settle(), run.end(), run.end()]);
    assert.ok(settled < 500, `settling answered ${settled}`);
    for (const { status, body } of ended) assert.equal(status, 200, JSON.stringify(body));
    assert.ok(['completed', 'cancelled'].includes((await eventState(run.event.id)).status));
  }
});

test('work is stopped only when the change commits', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [sam, agent.userId]);
  const event = await request(agent, sam, { kind: 'message', room });
  await assert.rejects(db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${agent.id}`);
    assert.equal((await closeStoppedAgentWorkInTx(tx, { orgId: ws.orgId, employeeId: agent.id })).requests, 1);
    throw new Error('the change failed');
  }), /the change failed/);
  assert.equal((await eventState(event.id)).status, 'pending');
  assert.deepEqual(await linesFor(sam), []);
});

async function waitingPlanStep(opts: {
  ownerId: string;
  agent: Agent;
  roomId: string | null;
  context?: Record<string, unknown>;
  content?: string;
  attentionUserId?: string;
}) {
  const planId = randomUUID();
  const actionId = randomUUID();
  const params = opts.roomId
    ? { space_id: opts.roomId, content: opts.content ?? 'plan update' }
    : { content: opts.content ?? 'plan update' };
  await db.execute(sql`INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, conversation_id, title, steps, status, current_step, context)
    VALUES (${planId}, ${ws.orgId}, ${opts.ownerId}, ${opts.agent.id}, ${opts.roomId}, 'Agent plan',
      ${JSON.stringify([{ id: 'step-1', tool: 'post_message', params, status: 'waiting_approval' }])}::jsonb,
      'paused', 0, ${JSON.stringify(opts.context ?? {})}::jsonb)`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, conversation_id, agent_employee_id, source, plan_id, plan_step_id, action, params, approval_tier, approval_status)
    VALUES (${actionId}, ${ws.orgId}, ${opts.ownerId}, ${opts.roomId}, ${opts.agent.id}, 'plan', ${planId}, 'step-1', 'post_message',
      ${JSON.stringify(params)}::jsonb, 'quick', 'pending')`);
  if (opts.attentionUserId) {
    await db.execute(sql`INSERT INTO attention_items (id, org_id, user_id, kind, lane, dedupe_key, source_type, source_id, title)
      VALUES (${randomUUID()}, ${ws.orgId}, ${opts.attentionUserId}, 'approval', 'approvals', ${`plan-step-${actionId}`}, 'agent_action', ${actionId}, 'Approve: post plan update')`);
  }
  return { planId, actionId };
}

const actionOutcome = async (id: string) => one<{
  approval_status: string;
  error: string | null;
  approved_at: Date | null;
  executed_at: Date | null;
}>(sql`SELECT approval_status, error, approved_at, executed_at FROM agent_actions WHERE id = ${id}`);

const attentionStates = async (sourceId: string) => (await rowsOf<{ state: string }>(
  sql`SELECT state FROM attention_items WHERE org_id = ${ws.orgId} AND source_id = ${sourceId}`,
)).map((row) => row.state);

async function pendingActionIds(userId: string) {
  const body = await ok(as(userId, 'GET', '/api/agent/actions/pending'));
  return (body.actions as Array<{ id: string }>).map((row) => row.id);
}

async function assertStepStopped(id: string, label: string) {
  const row = await actionOutcome(id);
  assert.equal(row.approval_status, 'expired', label);
  assert.equal(row.error, ASKER_LOST_ACCESS_REASON, `${label}: reason recorded`);
  assert.equal(row.approved_at, null, `${label}: never approved`);
  assert.equal(row.executed_at, null, `${label}: never ran`);
}

test('a waiting plan step of an outside agent closes when the creator of its plan is removed from the workspace', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const room = await ws.room('private', [owner, sam, agent.userId]);
  const step = await waitingPlanStep({ ownerId: sam, agent, roomId: room, attentionUserId: sam });

  await ok(as(owner, 'DELETE', `/api/members/${sam}`, {}));

  await assertStepStopped(step.actionId, 'removed from workspace');
  assert.deepEqual(await attentionStates(step.actionId), ['resolved']);
  assert.ok(!(await pendingActionIds(owner)).includes(step.actionId), 'owner pending list drops closed step');
  assert.deepEqual(await linesFor(sam), [], 'departed person is not told');
  assert.deepEqual(await linesFor(owner), []);
});

test('a waiting plan step of an outside agent closes when the creator of its plan becomes a guest', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const room = await ws.room('private', [owner, sam, agent.userId]);
  const step = await waitingPlanStep({ ownerId: sam, agent, roomId: room, attentionUserId: sam });

  await ok(as(owner, 'PATCH', `/api/members/${sam}`, { role: 'guest' }));

  await assertStepStopped(step.actionId, 'became a guest');
  assert.deepEqual(await attentionStates(step.actionId), ['resolved']);
  assert.ok(!(await pendingActionIds(owner)).includes(step.actionId), 'owner pending list drops closed step');
  assert.deepEqual(await linesFor(sam), [{ title: 'Your request to Robin stopped because access changed.', link: null }]);
  assert.deepEqual(await linesFor(owner), []);
});

test('a waiting plan step of an outside agent closes when the creator of its plan is removed from the plan room', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const room = await ws.room('private', [owner, sam, agent.userId]);
  const step = await waitingPlanStep({ ownerId: sam, agent, roomId: room, attentionUserId: sam });

  await ok(as(owner, 'DELETE', `/api/spaces/${room}/members/${sam}`));

  await assertStepStopped(step.actionId, 'removed from plan room');
  assert.deepEqual(await attentionStates(step.actionId), ['resolved']);
  assert.ok(!(await pendingActionIds(sam)).includes(step.actionId));
  assert.deepEqual(await linesFor(sam), [{ title: 'Your request to Robin stopped because access changed.', link: null }]);
  assert.deepEqual(await linesFor(owner), []);

  // Giving room access back does not bring the step back or tell them twice.
  await ws.join(room, sam);
  await sweepStoppedAgentWork({ orgId: ws.orgId });
  await assertStepStopped(step.actionId, 'stays expired after access is restored');
  assert.equal((await linesFor(sam)).length, 1);
});

test('taking someone out of a room runs again when the database ended it to resolve a deadlock', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const room = await ws.room('private', [owner, sam, agent.userId]);
  const step = await waitingPlanStep({ ownerId: sam, agent, roomId: room });
  const name = `stop_once_${randomUUID().replaceAll('-', '')}`;
  await db.execute(sql.raw(`CREATE SEQUENCE ${name}`));
  // The first run is ended while it closes the step. A sequence keeps its count when the run is taken back.
  await db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('${name}') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$`));
  await db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE UPDATE ON agent_actions FOR EACH ROW
    WHEN (NEW.id = '${step.actionId}') EXECUTE FUNCTION ${name}()`));
  try {
    assert.equal((await as(owner, 'DELETE', `/api/spaces/${room}/members/${sam}`)).status, 200);
    const { runs } = await one<{ runs: number }>(sql.raw(`SELECT last_value::int AS runs FROM ${name}`));
    assert.ok(runs >= 2, 'the first run was ended');
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER ${name} ON agent_actions`));
    await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    await db.execute(sql.raw(`DROP SEQUENCE ${name}`));
  }
  await assertStepStopped(step.actionId, 'closed by the second run');
  assert.equal((await rowsOf(sql`SELECT 1 FROM space_members WHERE space_id = ${room} AND user_id = ${sam}`)).length, 0);
  assert.equal((await linesFor(sam)).length, 1, 'told once');
});

test('a waiting plan step of an outside agent in an archived public room closes on the sweep', async () => {
  const sam = await ws.person('Sam');
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const open = await ws.room('public', [owner, agent.userId]);
  const step = await waitingPlanStep({ ownerId: sam, agent, roomId: open, attentionUserId: sam });

  await db.execute(sql`UPDATE spaces SET is_archived = true WHERE id = ${open}`);
  await sweepStoppedAgentWork();

  await assertStepStopped(step.actionId, 'archived public room closed by sweep');
  assert.deepEqual(await attentionStates(step.actionId), ['resolved']);
  assert.deepEqual(await linesFor(sam), [{ title: 'Your request to Robin stopped because access changed.', link: null }]);
});

test('a stuck outside-agent plan step closes on the sweep; live, API-created, and paused-agent steps stay pending', async () => {
  const agent = await ws.agent('Robin', maya, { preset: 'workspace' });
  const pausedAgent = await ws.agent('Slate', maya, { preset: 'workspace' });
  await ok(as(owner, 'POST', `/api/agent-employees/${pausedAgent.id}/pause`));

  // Stuck row written with access already gone: owner sees it before the sweep, approve returns 404.
  const stuckUser = await ws.person('Hugo');
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${stuckUser}`);
  const stuckRoom = await ws.room('private', [owner, agent.userId]);
  const stuckStep = await waitingPlanStep({ ownerId: stuckUser, agent, roomId: stuckRoom, attentionUserId: owner });
  assert.ok((await pendingActionIds(owner)).includes(stuckStep.actionId), 'stuck step listed before sweep');
  assert.equal((await as(owner, 'POST', `/api/agent/actions/${stuckStep.actionId}/approve`)).status, 404);

  // Live steps, API-created roomless plan step, and paused agent's step while creator keeps access.
  const liveUser = await ws.person('Zara');
  const liveRoom = await ws.room('private', [owner, liveUser, agent.userId, pausedAgent.userId]);
  const liveMemberStep = await waitingPlanStep({ ownerId: liveUser, agent, roomId: liveRoom, content: 'member update' });
  const liveOwnerStep = await waitingPlanStep({ ownerId: owner, agent, roomId: liveRoom, content: 'owner update' });
  const apiStep = await waitingPlanStep({ ownerId: liveUser, agent, roomId: null, context: { created_via: 'api' }, content: 'api update' });
  const pausedStep = await waitingPlanStep({ ownerId: liveUser, agent: pausedAgent, roomId: liveRoom, content: 'paused update' });

  await sweepStoppedAgentWork();

  await assertStepStopped(stuckStep.actionId, 'stuck plan step closed by sweep');
  assert.deepEqual(await attentionStates(stuckStep.actionId), ['resolved']);
  assert.ok(!(await pendingActionIds(owner)).includes(stuckStep.actionId), 'owner pending list drops swept step');
  assert.deepEqual(await linesFor(stuckUser), []);

  assert.equal(await actionState(apiStep.actionId), 'pending', 'API-created plan step without a room stays pending');
  assert.equal(await actionState(pausedStep.actionId), 'pending', 'paused agent plan step stays pending while creator keeps access');
  assert.equal(await actionState(liveMemberStep.actionId), 'pending');
  assert.equal(await actionState(liveOwnerStep.actionId), 'pending');

  // Approving live steps works as before for both the person and the owner.
  await ok(as(liveUser, 'POST', `/api/agent/actions/${liveMemberStep.actionId}/approve`));
  const memberFinal = await actionOutcome(liveMemberStep.actionId);
  assert.equal(memberFinal.approval_status, 'approved');
  assert.ok(memberFinal.executed_at);

  await ok(as(owner, 'POST', `/api/agent/actions/${liveOwnerStep.actionId}/approve`));
  const ownerFinal = await actionOutcome(liveOwnerStep.actionId);
  assert.equal(ownerFinal.approval_status, 'approved');
  assert.ok(ownerFinal.executed_at);
});
