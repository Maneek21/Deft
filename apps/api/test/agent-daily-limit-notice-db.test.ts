/**
 * An agent that has used its actions for today says so: the person who asked
 * reads it where they asked, once, and the owners and admins are told once a
 * day. It is never called offline for that. Its work waits, and goes out once
 * when the limit resets or an admin raises it.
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
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, issueAgentChannelToken, publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { returnDailyAction, tellAdminsOfDailyLimit } from '../src/lib/agent-daily-limit.js';
import { consumeAgentDailyActionBudget } from '../src/lib/agent-tool-policy.js';
import { refreshDeliveryLines } from '../src/lib/agent-delivery-line.js';
import { claimUnifiedWorkLease } from '../src/lib/agent-work-lease.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { handleAgentDailyReset } from '../src/workers/handlers/agent-daily-reset.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';

const org = randomUUID(), owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID();
const agent = randomUUID(), employeeId = randomUUID(), room = randomUUID();
const LIMIT = "Robin has reached today's limit and will continue after the daily reset, or when an owner or admin raises it.";
let bearer = '', defty = '';
const app = new Hono();
app.route('/channel', agentChannelRoutes);
app.use('/employees/*', async (c, next) => {
  c.set('user', { id: owner, org_id: org, email: `${owner}@test.invalid` });
  await next();
});
app.route('/employees', agentEmployeeRoutes);

async function changeBudget(raise = false) {
  const result = await app.request(`/employees/${employeeId}${raise ? '' : '/action-budget/reset'}`, {
    method: raise ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(raise ? { max_daily_actions: 50 } : {}),
  });
  assert.equal(result.status, 200, await result.text());
}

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

/** The program takes the question asked in `sourceId`. */
async function claim(sourceId: string) {
  const event = (await poll()).find((item) => item.source_id === sourceId);
  assert.ok(event, 'the question is handed out');
  return event;
}
const taken = async () => (await poll()).map((event) => event.source_id);
const used = async () => (await db.select().from(agentEmployees).where(eq(agentEmployees.id, employeeId)))[0]!.daily_action_count;
function pollResponse() {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'limit-test', worker_id: `limit-${randomUUID()}`,
    capabilities: AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.join(','), limit: '100',
  });
  return app.request(`/channel/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
}
async function poll() {
  const response = await pollResponse();
  assert.equal(response.status, 200);
  return (await response.json() as { events: Array<{ id: string; source_id: string; claim_token: string }> }).events;
}
async function answer(event: { id: string; claim_token: string }, content: string, outcome = 'completed') {
  const response = await app.request('/channel/reply', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: event.id, content, idempotency_key: randomUUID(), claim_token: event.claim_token, outcome }),
  });
  return { status: response.status, body: await response.json() as { code?: string } };
}

before(async () => {
  await db.execute(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${org}, 'Limit test', ${`limit-${org}`}, 'UTC')`);
  for (const [id, name, role] of [[owner, 'Olu', 'owner'], [admin, 'Ada', 'admin'], [member, 'Mia', 'member'], [guest, 'Gil', 'guest']]) {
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
  // Nothing is heard of its program until a test lets it call.
  await db.execute(sql`DELETE FROM agent_channel_cursors WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM agent_channel_connections WHERE org_id = ${org}`);
  // The charge and its reset fence must use the same clock, even when the DB is on a different host.
  await db.execute(sql`UPDATE agent_employees SET daily_action_count = 0, max_daily_actions = 5,
    daily_action_reset_at = clock_timestamp() AT TIME ZONE 'UTC', unhealthy = false, unhealthy_reason = NULL,
    last_mcp_call_at = NULL WHERE id = ${employeeId} AND org_id = ${org}`);
});

after(async () => {
  for (const table of [
    'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections', 'agent_channel_tokens',
    'action_receipts', 'agent_cooperative_log', 'agent_actions', 'agent_channel_events',
  ]) await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM job_queue WHERE data->>'orgId' = ${org}`);
  await db.execute(sql`UPDATE messages SET parent_id = NULL WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${org})`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${org}`);
  await db.execute(sql`UPDATE users SET agent_employee_id = NULL WHERE id = ${agent}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${owner}, ${admin}, ${member}, ${agent}, ${guest})`);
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
  const { rows } = await db.execute(sql`SELECT (metadata->>'delivery_reset_at')::timestamptz =
    (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC' AS correct
    FROM messages WHERE org_id = ${org} AND user_id = ${defty} AND NOT is_deleted`);
  assert.equal(rows[0]?.correct, true);
  const told = await limitNotices();
  assert.deepEqual(told.map((row) => row.user_id).sort(), [owner, admin].sort(), 'the owner and the admin, not the member');
  assert.equal(told[0]!.title, "Robin has reached today's limit");
  assert.equal(told[0]!.link, `/settings/agent-employees/${employeeId}/heartbeats`);
  const entries = await db.execute(sql`SELECT user_id FROM attention_items WHERE org_id = ${org} AND source_id IN (${told[0]!.id}, ${told[1]!.id})`);
  assert.deepEqual(entries.rows.map((row) => row.user_id).sort(), [owner, admin].sort(), 'their Inbox has it without being read first');

  await mention(await say('@robin and one more'));
  assert.deepEqual(await notes(), [LIMIT, LIMIT], 'every message gets its answer');
  assert.equal((await limitNotices()).length, 2, 'the admins are told once a day');
  await db.execute(sql`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE org_id = ${org}`);
  await mention(await say('@robin good morning'));
  assert.equal((await limitNotices()).length, 4, 'and again the next day');
});

test('a waiting question hidden from a guest still tells admins about the limit without room details', async () => {
  const guestRoom = randomUUID(), question = randomUUID();
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${guestRoom}, ${org}, 'Guest discussion', 'public', ${member})`);
  for (const user of [member, guest]) await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${guestRoom}, ${user})`);
  await setAgent({ daily_action_count: 5 });
  await db.insert(messages).values({ id: question, org_id: org, space_id: guestRoom, user_id: member, content: '@robin confidential question' });
  await handleAgentEmployeeMessage({ data: { messageId: question, spaceId: guestRoom, orgId: org, employeeId, isDM: false } } as never);
  assert.deepEqual(await notes(), [], 'there is no public line naming the agent');
  const { rows: [event] } = await db.execute(sql`SELECT id FROM agent_channel_events WHERE org_id = ${org} AND source_id = ${question}`);
  assert.ok(event);
  await tellAdminsOfDailyLimit(org, employeeId);
  const notices = await limitNotices();
  assert.deepEqual(notices.map(n => n.user_id).sort(), [owner, admin].sort());
  for (const n of notices) {
    assert.equal(n.title, "Robin has reached today's limit");
    assert.equal(n.link, `/settings/agent-employees/${employeeId}/heartbeats`);
    assert.deepEqual(n.metadata, { subtype: 'agent_daily_limit', agent_employee_id: employeeId });
    for (const detail of [question, guestRoom, member, 'Guest discussion', 'confidential question']) {
      assert.equal(JSON.stringify(n).includes(detail), false);
    }
  }
  await db.delete(notifications).where(eq(notifications.org_id, org));
  await db.execute(sql`UPDATE agent_channel_events SET payload = payload || '{"manual_answer_id":"answered"}'::jsonb WHERE id = ${event.id}`);
  await tellAdminsOfDailyLimit(org, employeeId);
  assert.deepEqual(await limitNotices(), [], 'a question with a manual answer no longer counts');
});

test('UTC midnight divides admin notices and first-day counters in the database session time zone', async () => {
  // Defaults for created_at are session-local, unlike the explicit UTC reset stamp.
  const midnight = sql`(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
  await db.execute(sql`UPDATE agent_employees SET daily_action_count = 5, daily_action_reset_at = NULL,
    created_at = ${midnight} WHERE org_id = ${org} AND id = ${employeeId}`);
  await mention(await say('@robin first day'));
  assert.deepEqual(await notes(), [LIMIT]);
  assert.equal((await limitNotices()).length, 2);
  await db.execute(sql`UPDATE notifications SET created_at = ${midnight} WHERE org_id = ${org}`);
  await tellAdminsOfDailyLimit(org, employeeId);
  assert.equal((await limitNotices()).length, 2, 'midnight belongs to the new day');
  await db.execute(sql`UPDATE notifications SET created_at = ${midnight} - interval '1 second' WHERE org_id = ${org}`);
  await tellAdminsOfDailyLimit(org, employeeId);
  assert.equal((await limitNotices()).length, 4, 'one second before midnight belongs to yesterday');
  await handleAgentDailyReset();
  assert.equal(await used(), 5);
  await db.execute(sql`UPDATE agent_employees SET created_at = ${midnight} - interval '1 second'
    WHERE org_id = ${org} AND id = ${employeeId}`);
  await handleAgentDailyReset();
  assert.equal(await used(), 0);
  assert.ok(!(await notes()).includes(LIMIT));
});

test('the limit is reached while it works: the answer it may not send is replaced by one line, and the work waits', async () => {
  const root = await say('Names for a fruit shop?');
  const ask = await say('@robin three please', root);
  await mention(ask);
  const event = await claim(ask);
  await setAgent({ daily_action_count: 5 });
  const refused = await answer(event, 'Mango');
  assert.deepEqual([refused.status, refused.body.code], [409, 'DAILY_ACTION_LIMIT']);
  assert.equal((await db.execute(sql`SELECT claim_token FROM agent_channel_events WHERE id = ${event.id}`)).rows[0]?.claim_token, null);
  assert.deepEqual(await notes(root), [LIMIT], 'said once, in the thread it was asked in');
  assert.equal((await limitNotices()).length, 2);

  assert.deepEqual(await taken(), [], 'held, so that the program does not run it again');
  assert.deepEqual(await notes(root), [LIMIT]);

  await changeBudget(true);
  assert.ok((await notes(root))[0]?.startsWith('Sent to Robin.'));
  const again = await claim(ask);
  assert.equal((await answer(again, 'Mango')).status, 200);
  assert.deepEqual(await taken(), [], 'it goes out once');
  assert.equal(await used(), 6);
});

test('scheduler catches up once, preserves same-day usage across boots and schedules midnight UTC', async () => {
  const { initScheduler } = await import('../src/lib/job-scheduler.js');
  await setAgent({ daily_action_count: 4, daily_action_reset_at: new Date(Date.now() - 86_400_000) });
  await initScheduler();
  assert.equal(await used(), 0);
  assert.ok((await consumeAgentDailyActionBudget(org, employeeId)).allowed);
  await initScheduler();
  await handleAgentDailyReset({} as never); // A delayed or duplicate worker tick.
  assert.equal(await used(), 1);
  const next = await db.execute(sql`SELECT id FROM job_queue WHERE name = 'agent-daily-reset' AND status = 'pending'
    AND run_at = (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC'`);
  assert.equal(next.rows.length, 1);
});

test('a charge before the midnight worker reaches the row belongs to the new day', async () => {
  await setAgent({ daily_action_count: 5 });
  await mention(await say('@robin first'));
  await mention(await say('@robin second'));
  assert.deepEqual(await notes(), [LIMIT, LIMIT]);
  await setAgent({ daily_action_reset_at: new Date(Date.now() - 86_400_000) });
  const charged = await consumeAgentDailyActionBudget(org, employeeId);
  assert.ok(charged.allowed);
  await handleAgentDailyReset({} as never);
  assert.equal(await used(), 1);
  const waiting = await notes();
  assert.equal(waiting.length, 2);
  assert.ok(!waiting.includes(LIMIT), 'the worker updates every held line even after an early charge');
});

test('questions held overnight go out after the daily reset, and their lines say so', async () => {
  await setAgent({ daily_action_count: 5 });
  const asked = await say('@robin good evening');
  await mention(asked);
  assert.deepEqual(await taken(), []);
  assert.deepEqual(await notes(), [LIMIT]);
  await setAgent({ daily_action_reset_at: new Date(Date.now() - 86_400_000) });
  await handleAgentDailyReset({} as never);
  assert.ok(!(await notes()).includes(LIMIT), 'the line changes without a word from the program');
  assert.deepEqual(await taken(), [asked]);
});

test('an agent that fetches its work by hand gets none either while it is over its limit', async () => {
  const asked = await say('@robin anything?');
  await mention(asked);
  await setAgent({ daily_action_count: 5 });
  const { rows } = await db.execute(sql`SELECT id FROM agent_channel_events WHERE source_id = ${asked}`);
  const fetch = () => claimUnifiedWorkLease({ orgId: org, employeeId, eventId: rows[0]!.id as string, workerId: `mcp-manual:${employeeId}` });
  assert.equal((await fetch()).ok, false);
  await setAgent({ daily_action_count: 4 });
  assert.equal((await fetch()).ok, true);
});

test('a visible answer counts even when the program reports failure', async () => {
  const asked = await say('@robin are you there?');
  await mention(asked);
  assert.equal((await answer(await claim(asked), 'I could not finish this: Claude is signed out.', 'failed')).status, 200);
  assert.equal(await used(), 1);
  const next = await say('@robin and now?');
  await mention(next);
  assert.equal((await answer(await claim(next), 'Yes.')).status, 200);
  assert.equal(await used(), 2);
});

test('an older refund cannot touch the first action after a settings reset', async () => {
  await setAgent({ daily_action_count: 4 });
  const charged = await consumeAgentDailyActionBudget(org, employeeId);
  assert.ok(charged.allowed);
  await mention(await say('@robin one more'));
  assert.deepEqual(await notes(), [LIMIT]);
  await changeBudget();
  assert.ok(!(await notes()).includes(LIMIT));
  assert.ok((await consumeAgentDailyActionBudget(org, employeeId)).allowed);
  await returnDailyAction(org, employeeId, charged.chargedAt);
  assert.equal(await used(), 1);
});

test('a thrown tool gives its action back and wakes work held at the limit', async () => {
  await setAgent({ daily_action_count: 4 });
  const charged = await consumeAgentDailyActionBudget(org, employeeId);
  assert.ok(charged.allowed);
  await mention(await say('@robin hello'));
  assert.deepEqual(await notes(), [LIMIT]);
  const { runChargedTool } = await import('../src/lib/agent-daily-limit.js');
  await assert.rejects(runChargedTool(org, employeeId, charged, async () => { throw new Error('refused'); }), /refused/);
  assert.equal(await used(), 4);
  assert.ok(!(await notes()).includes(LIMIT));
});

test('testing the connection is free even at the limit', async () => {
  await setAgent({ daily_action_count: 5 });
  const sourceId = await say('Connection check');
  await publishAgentChannelEvent({ orgId: org, employeeId, kind: 'certification.challenge',
    sourceKind: 'certification', sourceId, spaceId: room, threadId: sourceId,
    actorUserId: member, idempotencyKey: randomUUID() });
  assert.equal((await answer(await claim(sourceId), 'Connected')).status, 200);
  assert.equal(await used(), 5);
});

test('a pair of pollers can take only as much work as the agent has left', async () => {
  await setAgent({ daily_action_count: 4 });
  for (let n = 0; n < 4; n++) await mention(await say('@robin another'));
  const batches = await Promise.all([taken(), taken()]);
  assert.equal(batches.flat().length, 1);
  assert.deepEqual(await taken(), [], 'the last action is still in use');
});

test('using the last action immediately explains why the next question is waiting', async () => {
  await setAgent({ daily_action_count: 4 });
  const first = await say('@robin first');
  await mention(first);
  await mention(await say('@robin second'));
  assert.equal((await answer(await claim(first), 'Mango')).status, 200);
  assert.equal(await used(), 5);
  assert.equal((await notes())[1], LIMIT);
});

test('all lines beyond the first fifty recover at midnight', async () => {
  await setAgent({ daily_action_count: 5 });
  for (let n = 0; n < 51; n++) await mention(await say('@robin still waiting'));
  assert.equal((await notes()).filter((line) => line === LIMIT).length, 51);
  await setAgent({ daily_action_reset_at: new Date(Date.now() - 86_400_000) });
  await handleAgentDailyReset({} as never);
  assert.ok(!(await notes()).includes(LIMIT));
});

test('calls refused at the same moment tell each admin once, whatever tool asked', async () => {
  await setAgent({ daily_action_count: 5 });
  assert.equal((await consumeAgentDailyActionBudget(org, employeeId)).allowed, false);
  assert.equal((await limitNotices()).length, 0, 'no question is waiting');
  await setAgent({ daily_action_count: 4 });
  await mention(await say('@robin hello'));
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
    assert.ok(personal.some((row) => row.body?.includes('Robin is stopped')));
    assert.deepEqual(personal.map((row) => row.link).sort(), [limited, stopped].map((id) => `/chat?space=${room}&message=${id}`).sort());
    const sentToAsker = () => delivered.filter(({ target }) => target === `org-user:${org}:${member}`);
    assert.deepEqual(sentToAsker().map((row) => row.id).sort(), personal.map((row) => row.id).sort());
    assert.deepEqual(sentToAsker().map((row) => row.link).sort(), personal.map((row) => row.link).sort());

    await setAgent({ unhealthy: false, daily_action_count: 0, last_mcp_call_at: new Date() });
    const healthy = await say('@robin another name');
    await mention(healthy);
    assert.deepEqual(await notes(), [], 'the healthy agent is hidden too');
    const privateNotices = async () => db.select().from(notifications).where(and(
      eq(notifications.org_id, org), eq(notifications.user_id, member), eq(notifications.link, `/chat?space=${room}&message=${healthy}`),
    ));
    assert.deepEqual(await privateNotices(), [], 'routine delivery needs no notification');
    const { rows } = await db.execute(sql`SELECT id FROM agent_channel_events WHERE org_id = ${org} AND source_id = ${healthy}`);
    const eventId = rows[0]!.id as string;
    await db.execute(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, protocol_version, last_seen_at)
      VALUES (${randomUUID()}, ${org}, ${employeeId}, 'hermes', 'connected', 'test', now())`);
    const refresh = async () => Promise.all([refreshDeliveryLines(org, employeeId), refreshDeliveryLines(org, employeeId)]);
    await refresh();
    const claimed = await claim(healthy);
    assert.equal(claimed.id, eventId);
    assert.deepEqual(await privateNotices(), [], 'sent and working are quiet');
    await setAgent({ daily_action_count: 5 });
    await refresh();
    await setAgent({ daily_action_count: 0, unhealthy: true });
    await refresh();
    await setAgent({ unhealthy: false, is_active: false });
    await refresh();
    await setAgent({ is_active: true, daily_action_count: 5 });
    await refresh();
    await db.execute(sql`UPDATE agent_channel_events SET status = 'failed' WHERE id = ${eventId}`);
    const { refreshDeliveryLine } = await import('../src/lib/agent-delivery-line.js');
    await Promise.all([refreshDeliveryLine(eventId), refreshDeliveryLine(eventId)]);
    const changes = await privateNotices();
    assert.deepEqual(changes.map(n => n.body).sort(), [
      LIMIT, 'Robin is paused. An owner or admin can resume it.', 'Robin is stopped. An owner or admin can restart it.',
      "Robin couldn't finish this answer. Ask again.",
    ].sort());
    assert.deepEqual(await notes(), []);
    assert.deepEqual(sentToAsker().filter(n => n.link.endsWith(healthy)).map(n => n.id).sort(), changes.map(n => n.id).sort());
    assert.equal((await db.select().from(notifications).where(and(eq(notifications.org_id, org), eq(notifications.user_id, admin)))).length, 0);
  } finally {
    await setAgent({ is_active: true });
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
    assert.deepEqual(await notes(), ['Robin is stopped. The workspace owner can restart it.']);
  } finally {
    await db.execute(sql`UPDATE org_members SET role='member' WHERE org_id=${org} AND user_id=${agent}`);
  }
});

test('an agent under its limit, and one that was stopped, are not said to be at it', async () => {
  await mention(await say('@robin hello'));
  assert.deepEqual(await notes(), ["Robin isn't running right now. It will answer when it's back."]);
  await setAgent({ unhealthy: true, unhealthy_reason: 'it sent the same message 5 times in a row' });
  await mention(await say('@robin hello again'));
  assert.equal((await notes())[1], 'Robin is stopped. An owner or admin can restart it.');
  await consumeAgentDailyActionBudget(org, employeeId);
  assert.equal((await limitNotices()).length, 0);
});

for (const state of ['paused', 'stopped']) {
  test(`a refused reply from a ${state} agent returns the question before its lease expires`, async () => {
    const asked = await say('@robin ready?');
    await mention(asked);
    const first = await claim(asked);
    const change = async (hold: boolean) => {
      if (state === 'stopped') {
        await setAgent({ unhealthy: hold });
      } else {
        const res = await app.request(`/employees/${employeeId}/${hold ? 'pause' : 'resume'}`, { method: 'POST' });
        assert.equal(res.status, 200, await res.text());
      }
    };
    await change(true);
    const refused = await answer(first, 'Not sent');
    await change(false);
    assert.deepEqual([refused.status, refused.body.code], [403, state === 'stopped' ? 'AGENT_UNHEALTHY' : 'AGENT_PAUSED']);
    const fresh = await claim(asked);
    assert.notEqual(fresh.claim_token, first.claim_token);
    assert.equal((await answer(first, 'Old reply')).status, 409);
    assert.equal((await answer(fresh, 'Yes.')).status, 200);
    assert.equal(await used(), 1);
  });
}

test('a stopped agent receives a waiting question once after restart', async () => {
  await setAgent({ unhealthy: true, unhealthy_reason: 'repeated answers' });
  const asked = await say('@robin are you there?');
  await mention(asked);
  for (let attempt = 0; attempt < 2; ++attempt) {
    const response = await pollResponse();
    assert.equal(response.status, 403);
    const body = await response.json() as { code: string; events?: unknown };
    assert.equal(body.code, 'AGENT_UNHEALTHY');
    assert.equal(body.events, undefined);
  }
  const { rows } = await db.execute(sql`SELECT status, delivery_count, claim_token FROM agent_channel_events
    WHERE org_id = ${org} AND agent_employee_id = ${employeeId} AND source_id = ${asked}`);
  assert.deepEqual(rows, [{ status: 'pending', delivery_count: 0, claim_token: null }]);
  assert.deepEqual(await notes(), ['Robin is stopped. An owner or admin can restart it.']);
  await setAgent({ unhealthy: false, unhealthy_reason: null });
  await refreshDeliveryLines(org, employeeId);
  assert.ok(!(await notes())[0]?.includes('stopped'));
  const event = await claim(asked);
  assert.deepEqual(await taken(), []);
  assert.equal((await answer(event, 'Yes.')).status, 200);
  assert.deepEqual(await taken(), []);
});

test('manual pickup also holds a stopped question, including a repeat fetch of its own claim', async () => {
  const asked = await say('@robin hello');
  await mention(asked);
  const { rows } = await db.execute(sql`SELECT id FROM agent_channel_events WHERE source_id = ${asked}`);
  const fetch = () => claimUnifiedWorkLease({ orgId: org, employeeId, eventId: rows[0]!.id as string, workerId: `mcp-manual:${employeeId}` });
  await setAgent({ unhealthy: true });
  assert.equal((await fetch()).ok, false);
  await setAgent({ unhealthy: false });
  assert.equal((await fetch()).ok, true);
  await setAgent({ unhealthy: true });
  assert.equal((await fetch()).ok, false);
});

async function programStatus() {
  const { agentProgramStatuses } = await import('../src/lib/agent-program-status.js');
  const [employee] = await db.select().from(agentEmployees).where(eq(agentEmployees.id, employeeId));
  const program = { employee: { ...employee!, runtime_kind: 'claude_code' as const }, ownerId: owner };
  return (await agentProgramStatuses(org, owner, [program])).get(employeeId)!;
}

test('a manually answered question no longer counts as pending on program status pages', async () => {
  const { recordManualAnswer } = await import('../src/lib/agent-delivery-line.js');
  const pending = async () => (await programStatus()).pending;
  const question = await say('@robin which name?');
  await mention(question);
  assert.equal(await pending(), 1);
  const [answer] = await db.insert(messages).values({
    org_id: org, user_id: agent, space_id: room, parent_id: question, content: 'Mango',
  }).returning({ id: messages.id });
  // It names the question. Without that it would be a guess, and the question would still be handed out.
  await recordManualAnswer({ org_id: org, employee_id: employeeId }, answer!.id, question);
  assert.deepEqual(await taken(), []);
  assert.equal(await pending(), 0);
});

test('program status gives the UTC reset time and ignores yesterday’s count and cost before the job runs', async () => {
  const status = async () => (await programStatus()).recovery;
  try {
    await setAgent({ daily_action_count: 5, daily_cost_cents: 10_000, daily_budget_cents: 10_000 });
    const limited = await status();
    assert.equal(limited.state, 'daily_limit');
    const next = new Date();
    next.setUTCHours(24, 0, 0, 0);
    assert.ok(limited.detail.includes(`${next.toISOString().slice(0, 10)} 00:00 UTC`), limited.detail);
    await setAgent({ daily_action_reset_at: new Date(Date.now() - 86_400_000) });
    assert.ok(!['daily_limit', 'over_budget'].includes((await status()).state));
    const response = await app.request(`/employees/${employeeId}`);
    assert.equal(response.status, 200);
    const detail = await response.json() as { daily_action_count: number; daily_cost_cents: number };
    assert.deepEqual([detail.daily_action_count, detail.daily_cost_cents], [0, 0]);
    assert.equal(await used(), 5, 'a read does not charge or reset the stored counter');
  } finally {
    await setAgent({ daily_cost_cents: 0 });
  }
});

test('personal app agent reads hide restricted activity and show only today’s actions to allowed people', async () => {
  const { humanAgentEmployeeGet, humanAgentEmployeeList } = await import('../src/lib/mcp-tools/human/domains/agents.js');
  const ctx = { org_id: org, user_id: member, role: 'member' as const, scopes: ['read:workspace'] };
  const get = async () => JSON.parse((await humanAgentEmployeeGet({ employee_id: employeeId }, ctx)).content[0]!.text);
  const list = async () => JSON.parse((await humanAgentEmployeeList({}, ctx)).content[0]!.text)
    .find((row: { id: string }) => row.id === employeeId);
  try {
    await setAgent({ daily_action_count: 5, unhealthy: true, unhealthy_reason: 'diagnosis',
      last_mcp_call_at: new Date(), heartbeat_overrides: { access_policy: { preset: 'private' } } });
    for (const preset of ['private', 'team']) {
      await setAgent({ heartbeat_overrides: { access_policy: { preset, allowed_team_ids: [randomUUID()] } } });
      for (const row of [await list(), await get()]) {
        assert.equal(row.id, employeeId);
        for (const key of ['daily_action_count', 'max_daily_actions', 'unhealthy_reason', 'last_mcp_call_at', 'last_work_outcome_at']) {
          assert.ok(!(key in row), `${preset} must hide ${key}`);
        }
      }
    }
    await setAgent({ heartbeat_overrides: { access_policy: { preset: 'private', allowed_user_ids: [member] } } });
    assert.equal((await list()).unhealthy_reason, 'diagnosis');
    assert.equal((await get()).daily_action_count, 5);
    await setAgent({ daily_action_reset_at: new Date(Date.now() - 86_400_000) });
    assert.equal((await get()).daily_action_count, 0);
  } finally {
    await setAgent({ heartbeat_overrides: {}, unhealthy: false, unhealthy_reason: null });
  }
});
