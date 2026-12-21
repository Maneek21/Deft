/**
 * An agent that has used its actions for today says so: the person who asked
 * reads it where they asked, once, and the owners and admins are told once a
 * day. It is never called offline for that.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-daily-limit-notice-db.test.ts
 */
import { after, before, beforeEach, mock, test } from 'node:test';
import { createServer } from 'node:http';
import { setupSocket } from '../src/socket.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { agentEmployees, messages, notifications } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, issueAgentChannelToken } from '../src/lib/agent-channel.js';
import { consumeAgentDailyActionBudget } from '../src/lib/agent-tool-policy.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';

const org = randomUUID(), owner = randomUUID(), admin = randomUUID(), member = randomUUID();
const agent = randomUUID(), employeeId = randomUUID(), room = randomUUID();
const LIMIT = "Robin has reached today's limit and will continue tomorrow, or when an admin raises it.";
let bearer = '', defty = '';
const app = new Hono();
app.route('/channel', agentChannelRoutes);

async function say(content: string, parent: string | null = null) {
  const id = randomUUID();
  await db.insert(messages).values({ id, org_id: org, space_id: room, user_id: member, content, parent_id: parent });
  return id;
}
const mention = (messageId: string) => handleAgentEmployeeMessage({ data: { messageId, spaceId: room, orgId: org, employeeId, isDM: false } } as never);
const setAgent = (values: Partial<typeof agentEmployees.$inferInsert>) => db.update(agentEmployees).set(values).where(eq(agentEmployees.id, employeeId));
/** What the room is told in the agent's place, in the thread under `parent` or in the room itself. */
const notes = async (parent: string | null = null) => (await db.select().from(messages)
  .where(and(eq(messages.org_id, org), eq(messages.user_id, defty), parent ? eq(messages.parent_id, parent) : sql`${messages.parent_id} IS NULL`))
  .orderBy(messages.created_at)).map((row) => row.content);
const limitNotices = async () => (await db.select().from(notifications)
  .where(and(eq(notifications.org_id, org), sql`${notifications.metadata}->>'subtype' = 'agent_daily_limit'`)));

/** The next work the agent's program is handed, answered with `content`. */
async function claim(sourceId: string) {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'limit-test', worker_id: `limit-${randomUUID()}`,
    capabilities: AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.join(','), limit: '100',
  });
  const response = await app.request(`/channel/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
  const body = await response.json() as { events: Array<{ id: string; source_id: string; claim_token: string }> };
  const event = body.events.find((item) => item.source_id === sourceId);
  assert.ok(event, JSON.stringify(body));
  return event;
}
async function answer(event: { id: string; claim_token: string }, content: string) {
  const response = await app.request('/channel/reply', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: event.id, content, idempotency_key: randomUUID(), claim_token: event.claim_token, outcome: 'completed' }),
  });
  return { status: response.status, body: await response.json() as { code?: string } };
}

before(async () => {
  await db.execute(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${org}, 'Limit test', ${`limit-${org}`}, 'UTC')`);
  for (const [id, name, role] of [[owner, 'Olu', 'owner'], [admin, 'Ada', 'admin'], [member, 'Mia', 'member']]) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${id}, ${`${id}@test.invalid`}, ${name}, 'human', false, true)`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, true)`);
  }
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent) VALUES (${agent}, ${`${agent}@test.invalid`}, 'Robin', 'agent', true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${agent}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES (${employeeId}, ${org}, ${agent}, 'Robin', ${`robin-${employeeId}`}, 'custom', 'test', true, true, ${owner})`);
  await db.execute(sql`UPDATE users SET agent_employee_id = ${employeeId} WHERE id = ${agent}`);
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${room}, ${org}, 'names', 'private', ${owner})`);
  for (const user of [owner, member, agent]) await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${user})`);
  defty = await ensureDeftyMembership(org);
  bearer = (await issueAgentChannelToken({ orgId: org, employeeId, employeeName: 'Robin', createdBy: owner })).raw;
});

beforeEach(async () => {
  await db.delete(notifications).where(eq(notifications.org_id, org));
  await db.execute(sql`UPDATE agent_channel_events SET status = 'completed' WHERE org_id = ${org}`);
  await db.execute(sql`UPDATE messages SET parent_id = NULL WHERE org_id = ${org} AND user_id = ${defty}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${org} AND user_id = ${defty}`);
  await setAgent({ daily_action_count: 0, max_daily_actions: 5, unhealthy: false, unhealthy_reason: null, last_mcp_call_at: null });
});

after(async () => {
  for (const table of [
    'notifications', 'agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections', 'agent_channel_tokens',
    'action_receipts', 'agent_cooperative_log', 'agent_actions', 'agent_channel_events',
  ]) await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM job_queue WHERE data->>'orgId' = ${org}`);
  await db.execute(sql`UPDATE messages SET parent_id = NULL WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${room}`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${org}`);
  await db.execute(sql`UPDATE users SET agent_employee_id = NULL WHERE id = ${agent}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${owner}, ${admin}, ${member}, ${agent})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`);
  await closeDb();
});

test('a stopped or over-limit agent never sends an offline alert to admins', async () => {
  await setAgent({ unhealthy: true });
  await mention(await say('@robin check this'));
  await setAgent({ unhealthy: false, daily_action_count: 5 });
  await mention(await say('@robin check this too'));
  const offline = await db.select().from(notifications).where(and(
    eq(notifications.org_id, org), sql`${notifications.metadata}->>'subtype' = 'agent_runtime_offline'`,
  ));
  assert.equal(offline.length, 0);
});

test('asked when its actions for today are used up: the asker is told that, not that it is offline', async () => {
  await setAgent({ daily_action_count: 5 });
  await mention(await say('@robin three names please'));
  assert.deepEqual(await notes(), [LIMIT]);
  const told = await limitNotices();
  assert.deepEqual(told.map((row) => row.user_id).sort(), [owner, admin].sort(), 'the owner and the admin, not the member');
  assert.equal(told[0]!.title, "Robin has reached today's limit");
  assert.equal(told[0]!.link, `/settings/agent-employees/${employeeId}/heartbeats`);

  await mention(await say('@robin and one more'));
  assert.deepEqual(await notes(), [LIMIT, LIMIT], 'every message gets its answer');
  assert.equal((await limitNotices()).length, 2, 'the admins are told once a day');
  await db.execute(sql`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE org_id = ${org}`);
  await mention(await say('@robin good morning'));
  assert.equal((await limitNotices()).length, 4, 'and again the next day');
});

test('the limit is reached while it works: the answer it may not send is replaced by one line, and the work waits', async () => {
  const root = await say('Names for a fruit shop?');
  const ask = await say('@robin three please', root);
  await mention(ask);
  await setAgent({ daily_action_count: 5 });
  const event = await claim(ask);
  for (let turn = 0; turn < 2; turn += 1) {
    const refused = await answer(event, 'Mango');
    assert.deepEqual([refused.status, refused.body.code], [409, 'DAILY_ACTION_LIMIT']);
  }
  assert.equal((await notes(root)).filter((content) => content === LIMIT).length, 1, 'said once, in the thread it was asked in');
  assert.equal((await limitNotices()).length, 2);

  await setAgent({ max_daily_actions: 50 });
  const sent = await answer(event, 'Mango');
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
});

test('calls refused at the same moment tell each admin once, whatever tool asked', async () => {
  await setAgent({ daily_action_count: 5 });
  const refused = await Promise.all(Array.from({ length: 8 }, () => consumeAgentDailyActionBudget(org, employeeId)));
  assert.ok(refused.every((budget) => !budget.allowed));
  assert.deepEqual((await limitNotices()).map((row) => row.user_id).sort(), [owner, admin].sort());
});

test('when a guest cannot see the agent only the asker gets the delivery notice', async () => {
  const io = setupSocket(createServer());
  const delivered: { target: string; id: string; link: string }[] = [];
  const stub = mock.method(io, 'to', (target: string | string[]) => ({
    emit: (event: string, row: { id: string; link: string }) => {
      if (event === 'notification:new') delivered.push({ target: String(target), id: row.id, link: row.link });
    },
  }) as never);
  await db.execute(sql`UPDATE spaces SET type='public' WHERE id=${room}`);
  await db.execute(sql`UPDATE org_members SET role='guest' WHERE org_id=${org} AND user_id=${admin}`);
  await db.execute(sql`UPDATE space_members SET user_id=${admin} WHERE space_id=${room} AND user_id=${agent}`);
  try {
    await setAgent({ daily_action_count: 5 });
    const limited = await say('@robin the first name');
    await mention(limited);
    const stopped = await say('@robin the second name');
    await setAgent({ unhealthy: true });
    await mention(stopped);
    await mention(stopped);
    assert.deepEqual(await notes(), []);
    const personal = await db.select().from(notifications).where(and(eq(notifications.org_id, org), eq(notifications.user_id, member)));
    assert.equal(personal.length, 2);
    assert.ok(personal.some((row) => row.body === LIMIT));
    assert.ok(personal.some((row) => row.body?.includes('Robin was stopped')));
    assert.deepEqual(personal.map((row) => row.link).sort(), [limited, stopped].map((id) => `/chat?space=${room}&message=${id}`).sort());
    const sentToAsker = () => delivered.filter(({ target }) => target === `org-user:${org}:${member}`);
    assert.deepEqual(sentToAsker().map((row) => row.id).sort(), personal.map((row) => row.id).sort());
    assert.deepEqual(sentToAsker().map((row) => row.link).sort(), personal.map((row) => row.link).sort());

    await setAgent({ unhealthy: false, daily_action_count: 0, last_mcp_call_at: new Date() });
    const healthy = await say('@robin another name');
    await mention(healthy);
    assert.deepEqual(await notes(), [], 'the healthy agent is hidden too');
    const [notice] = await db.select().from(notifications).where(and(
      eq(notifications.org_id, org), eq(notifications.user_id, member), eq(notifications.link, `/chat?space=${room}&message=${healthy}`),
    ));
    assert.match(notice?.body ?? '', /^(Sent to|Queued for) Robin\./);
    assert.equal(sentToAsker().filter((row) => row.id === notice!.id).length, 1);
    assert.equal((await db.select().from(notifications).where(and(eq(notifications.org_id, org), eq(notifications.user_id, admin)))).length, 0);
  } finally {
    stub.mock.restore();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await db.execute(sql`UPDATE space_members SET user_id=${agent} WHERE space_id=${room} AND user_id=${admin}`);
    await db.execute(sql`UPDATE org_members SET role='admin' WHERE org_id=${org} AND user_id=${admin}`);
    await db.execute(sql`UPDATE spaces SET type='private' WHERE id=${room}`);
  }
});

test('a protected agent can only be restarted by the workspace owner', async () => {
  await setAgent({ unhealthy: true });
  await db.execute(sql`UPDATE org_members SET role='admin' WHERE org_id=${org} AND user_id=${agent}`);
  try {
    await mention(await say('@robin help'));
    assert.deepEqual(await notes(), ['Robin was stopped and will not answer until the workspace owner restarts it.']);
  } finally {
    await db.execute(sql`UPDATE org_members SET role='member' WHERE org_id=${org} AND user_id=${agent}`);
  }
});

test('an agent under its limit, and one that was stopped, are not said to be at it', async () => {
  await mention(await say('@robin hello'));
  const [first, ...more] = await notes();
  assert.match(first!, /^(Sent to|Queued for) Robin\./);
  assert.equal(more.length, 0);
  await setAgent({ unhealthy: true, unhealthy_reason: 'it sent the same message 5 times in a row' });
  await mention(await say('@robin hello again'));
  assert.equal((await notes())[1], 'Robin was stopped and will not answer until an owner or admin restarts it.');
  await consumeAgentDailyActionBudget(org, employeeId);
  assert.equal((await limitNotices()).length, 0);
});
