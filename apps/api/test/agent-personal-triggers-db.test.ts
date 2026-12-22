import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { closeDb } from '../src/lib/db.js';
import { getAgentChannelPrincipal, listPendingChannelEvents, publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import { emitMemberJoinedTrigger } from '../src/lib/member-joined-trigger.js';
import { pollPendingWork } from '../src/lib/mcp-tools/cooperative.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { handleEmployeeTrigger } from '../src/workers/handlers/employee-trigger.js';
import { handleAgentEmployeeTrigger } from '../src/workers/handlers/agent-employee-trigger.js';
import { findNudgeEmployee } from '../src/workers/handlers/nudge-check.js';
import { findTaskExtractEmployee } from '../src/workers/handlers/task-extract.js';
import { handleTriggerDispatch } from '../src/workers/handlers/trigger-dispatch.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string;
const skillId = randomUUID();
const kinds = ['cron:standup', 'member.joined', 'event:task-overdue', 'event:task-extract'];

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Personal triggers');
  owner = await ws.person('Owner', 'owner');
  admin = await ws.person('Admin', 'admin');
  await ws.run(sql`INSERT INTO skills (id, org_id, name, slug, description, source, version, agent_config)
    VALUES (${skillId}, ${ws.orgId}, 'Daily', ${skillId}, 'Daily tasks', 'org', '1.0.0',
      ${JSON.stringify({ triggers: kinds })}::jsonb)`);
});

after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM agent_employee_skills WHERE skill_id = ${skillId}`);
    for (const table of ['skills', 'triggers', 'agent_webhooks', 'agent_certification_challenges']) {
      await ws.run(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${ws.orgId}`);
    }
    await ws.drop();
  }
  await closeDb();
});

async function personal(kind: 'codex' | 'claude_code' | 'personal adapter' = 'codex') {
  const agent = await ws.agent('Helper', owner, { preset: 'private' });
  if (kind === 'personal adapter') {
    await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, metadata)
      VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'claude_code', 'disconnected',
        '{"runtime_capabilities":["personal_program_v1"]}'::jsonb)`);
    return agent.id;
  }
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${kind}
    WHERE org_id = ${ws.orgId} AND id = ${agent.id}`);
  return agent.id;
}

function post(actor: string, path: string, body: object = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: actor === owner ? 'owner' : 'admin' });
    await next();
  });
  app.route('/agents', agentEmployeeRoutes).route('/hooks', agentWebhookRoutes);
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function job(name: string, data: Record<string, unknown>) {
  return { name, id: randomUUID(), attempts: 0, data: { org_id: ws.orgId, ...data } };
}

const dispatch = (employee_id: string, trigger_kind: string, context = {}) => handleEmployeeTrigger(
  job('employee-trigger', { employee_id, trigger_kind, context, goal: 'Handle this' }),
);
const move = (actor: string, id: string, trigger_kind: string) =>
  post(actor, `/agents/${id}/reassign-trigger`, { trigger_kind, skill_id: skillId });

async function actions(id: string) {
  return (await ws.run(sql`SELECT id FROM agent_actions WHERE org_id = ${ws.orgId}
    AND agent_employee_id = ${id} AND action = 'trigger_dispatch'`)).rows;
}

async function jobs(id: string) {
  return (await ws.run(sql`SELECT data FROM job_queue WHERE org_id = ${ws.orgId}
    AND name = 'employee-trigger' AND data->>'employee_id' = ${id}`)).rows;
}

for (const kind of ['claude_code', 'codex', 'personal adapter'] as const) {
  test(kind + ' refuses another manager before creating any work', options, async () => {
    const id = await personal(kind);
    const responses = [
      await move(admin, id, 'cron:standup'),
      await post(admin, '/hooks', { agent_employee_id: id }),
      await post(admin, `/agents/${id}/channel-test/start`),
      await post(admin, `/agents/${id}/certification/start`),
    ];
    assert.deepEqual(responses.map(r => r.status), [403, 403, 403, 403]);
    for (const response of responses) assert.match((await response.json() as { error: string }).error, /owner/i);
    const { rows } = await ws.run(sql`SELECT id FROM agent_channel_events WHERE org_id = ${ws.orgId} AND agent_employee_id = ${id}`);
    assert.equal(rows.length, 0);
  });
}

test('old subscriptions cannot select a personal program or deliver queued work', options, async () => {
  const id = await personal();
  await ws.run(sql`UPDATE agent_employees SET trigger_subscriptions = ARRAY['cron:standup','member.joined','event:task-overdue','event:task-extract']
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await emitMemberJoinedTrigger({ org_id: ws.orgId, new_user_id: admin, inviter_user_id: owner, role: 'admin' });
  await handleTriggerDispatch(job('trigger-dispatch', { trigger_kind: 'cron:standup' }));
  for (const kind of [...kinds, 'webhook']) await dispatch(id, kind);
  assert.deepEqual([(await jobs(id)).length, (await actions(id)).length,
    (await findNudgeEmployee(ws.orgId, 'event:task-overdue'))?.id === id,
    (await findTaskExtractEmployee(ws.orgId))?.id === id], [0, 0, false, false]);
});

test('only the trigger the owner chose is authorized, until ownership changes', options, async () => {
  const id = await personal('claude_code');
  const response = await move(owner, id, 'cron:standup');
  assert.equal(response.status, 200, await response.clone().text());
  const { employee } = await response.json() as { employee: { heartbeat_overrides: Record<string, unknown> } };
  assert.equal('trigger_owners' in employee.heartbeat_overrides, false, 'the authorization record stays private');
  for (const trigger_kind of kinds) await handleTriggerDispatch(job('trigger-dispatch', { trigger_kind }));
  assert.equal((await jobs(id)).length, 1);
  await dispatch(id, 'cron:standup');
  await dispatch(id, 'member.joined');
  assert.equal((await actions(id)).length, 1);
  await ws.run(sql`UPDATE agent_employees SET created_by = ${admin} WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await dispatch(id, 'cron:standup');
  assert.equal((await actions(id)).length, 1);
  const peer = await personal();
  assert.equal((await move(owner, peer, 'cron:standup')).status, 403, 'a move also changes the previous holder');
  await ws.run(sql`UPDATE agent_employees SET created_by = ${owner} WHERE org_id = ${ws.orgId} AND id = ${id}`);
  assert.equal((await move(owner, peer, 'cron:standup')).status, 200);
});

test('owner choices enable member joins, nudges and extraction separately and moving them away revokes access', options, async () => {
  const id = await personal();
  const join = () => emitMemberJoinedTrigger({ org_id: ws.orgId, new_user_id: admin, inviter_user_id: owner, role: 'admin' });
  for (const kind of ['member.joined', 'event:task-overdue', 'event:task-extract']) {
    assert.equal((await move(owner, id, kind)).status, 200);
  }
  await emitMemberJoinedTrigger({ org_id: ws.orgId, new_user_id: owner, inviter_user_id: admin, role: 'owner' });
  assert.equal((await jobs(id)).length, 0);
  await join();
  assert.equal((await jobs(id)).length, 1);
  assert.equal((await findNudgeEmployee(ws.orgId, 'event:task-overdue'))?.id, id);
  assert.equal((await findTaskExtractEmployee(ws.orgId))?.id, id);
  const peer = await personal();
  assert.equal((await move(owner, peer, 'member.joined')).status, 200);
  await dispatch(id, 'member.joined');
  assert.equal((await actions(id)).length, 0);
  assert.equal((await move(owner, id, 'cron:standup')).status, 200);
  await handleTriggerDispatch(job('trigger-dispatch', { trigger_kind: 'member.joined', context: { inviter_user_id: owner } }));
  assert.equal((await jobs(id)).length, 1);
  assert.equal((await jobs(peer)).length, 1);
});

test('webhooks require a live owner at acceptance, dispatch and both MCP reads', options, async () => {
  const id = await personal();
  const res = await post(owner, '/hooks', { agent_employee_id: id });
  assert.equal(res.status, 201);
  const { webhook, hmac_key } = await res.json() as { webhook: { slug: string }; hmac_key: string };
  const body = JSON.stringify({ event: 'build' });
  const fire = () => publicAgentWebhookRoutes.request('/' + webhook.slug, {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': 'sha256=' + createHmac('sha256', hmac_key).update(body).digest('hex') },
  });
  assert.equal((await fire()).status, 200);
  const [queued] = await jobs(id);
  assert.ok(queued);
  const data = queued.data as Record<string, unknown>;
  const run = () => handleEmployeeTrigger(job('employee-trigger', data));
  await run();
  const [action] = await actions(id);
  assert.ok(action);
  const actionId = String(action.id);
  const ctx = { org_id: ws.orgId, employee_id: id, employee_slug: 'helper', trust_level: 'standard' as const };
  async function reads(expected: boolean) {
    for (const call of [pollPendingWork, fetchUnread]) {
      const result = await call({}, ctx);
      assert.ok(!result.isError, result.content[0]?.text);
      assert.equal(result.content[0]!.text.includes(actionId), expected, call.name);
    }
  }
  await reads(true);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await reads(false);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides - 'owner_left'
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  await ws.run(sql`UPDATE agent_webhooks SET created_by = ${admin} WHERE org_id = ${ws.orgId} AND slug = ${webhook.slug}`);
  await fire();
  await run();
  assert.deepEqual([(await jobs(id)).length, (await actions(id)).length], [1, 1]);
  await reads(false);
});

test('stored triggers use the creator of the workspace record', options, async () => {
  const id = await personal();
  const triggerId = randomUUID();
  await ws.run(sql`INSERT INTO triggers (id,org_id,name,event_type,agent_employee_id,created_by,actions)
    VALUES (${triggerId},${ws.orgId},'Daily','cron',${id},${admin},'[{"type":"run_agent","prompt":"Daily"}]')`);
  const run = () => handleAgentEmployeeTrigger(job('agent-employee-trigger', { triggerId, eventType: 'cron', eventData: {} }));
  await run();
  assert.equal((await actions(id)).length, 0);
  await ws.run(sql`UPDATE triggers SET created_by = ${owner} WHERE org_id = ${ws.orgId} AND id = ${triggerId}`);
  await run();
  assert.equal((await actions(id)).length, 1);
});

test('only the person who started an authorized test can send the challenge to a personal program', options, async () => {
  const id = await personal();
  const principal = await getAgentChannelPrincipal(id, ws.orgId);
  assert.ok(principal);
  const challenge = (actorUserId: string) => publishAgentChannelEvent({
    orgId: ws.orgId, employeeId: id, kind: 'certification.challenge', sourceKind: 'certification',
    sourceId: randomUUID(), actorUserId, idempotencyKey: randomUUID(), payload: {},
  });
  const own = await challenge(owner);
  assert.ok(own.event);
  const other = await challenge(admin);
  await ws.run(sql`INSERT INTO agent_channel_events (id,org_id,agent_employee_id,kind,source_kind,source_id,actor_user_id,idempotency_key,payload)
    VALUES (${randomUUID()},${ws.orgId},${id},'certification.challenge','certification',${randomUUID()},${admin},${randomUUID()},'{}')`);
  const claimed = await listPendingChannelEvents({ principal, workerId: 'personal', onlyKind: 'certification.challenge' });
  assert.deepEqual(claimed.map(event => event.id), [own.event.id]);
  assert.equal(other.event, null);
  for (const route of ['channel-test', 'certification']) {
    const res = await post(owner, `/agents/${id}/${route}/start`);
    assert.equal(res.status, 201, await res.clone().text());
    const body = await res.json() as { event?: { id: string }; channel_event?: { id: string } };
    const eventId = (body.event ?? body.channel_event)?.id;
    assert.ok(eventId, route);
    const { rows } = await ws.run(sql`SELECT actor_user_id FROM agent_channel_events
      WHERE org_id = ${ws.orgId} AND agent_employee_id = ${id} AND id = ${eventId}`);
    assert.deepEqual(rows, [{ actor_user_id: owner }]);
  }
});

for (const personal of [true, false]) {
  test(`retry on a ${personal ? 'personal' : 'workspace'} agent checks the operator as well as the original asker`, options, async () => {
    const { id, userId } = await ws.agent('Delivery', owner, { preset: 'private' });
    if (personal) await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex'
      WHERE org_id = ${ws.orgId} AND id = ${id}`);
    const room = await ws.room('private', [owner, userId]);
    const source = await ws.say(room, owner);
    for (const status of ['failed', 'cancelled']) {
      const event = randomUUID();
      await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id,
          space_id, actor_user_id, idempotency_key, status, error)
        VALUES (${event}, ${ws.orgId}, ${id}, 'message.created', 'message', ${source}, ${room}, ${owner}, ${event}, ${status}, 'timeout')`);
      const path = '/agents/' + id + '/channel-events/' + event + '/retry';
      if (personal) {
        const res = await post(admin, path);
        assert.equal(res.status, 403);
        assert.deepEqual(await res.json(), { error: 'Only the owner of this personal agent can send it work.', code: 'FORBIDDEN' });
      }
      assert.equal((await post(personal ? owner : admin, path)).status, 200);
    }
  });
}
