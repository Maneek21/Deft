/**
 * The one line under a question to a connected agent: sent, being worked on,
 * gone with the answer; "isn't running right now" when nobody takes it or the
 * run is lost. The open screen is told of every change, with a name.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-delivery-line-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, mock, test } from 'node:test';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, issueAgentChannelToken } from '../src/lib/agent-channel.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';

const org = randomUUID(), owner = randomUUID(), member = randomUUID();
const agent = randomUUID(), employeeId = randomUUID(), room = randomUUID();
const OFF = "Robin isn't running right now. It will answer when it's back.";
const WORKING = 'Robin is working on it.';
/** What the open screens were told: the event and the row it carried. */
const live: Array<{ event: string; row: any }> = [];
const io = { to: () => io, in: () => ({ fetchSockets: async () => [] }), emit: (event: string, row: unknown) => { live.push({ event, row }); return true; } };
let bearer = '', defty = '';
let app: Hono;
let deliver: (job: never) => Promise<void>;
let refresh: (eventId: string) => Promise<unknown>;
let refreshAll: (orgId: string, employeeId: string) => Promise<void>;

async function say(content: string, parent: string | null = null, user = member) {
  const id = randomUUID();
  await db.insert(messages).values({ id, org_id: org, space_id: room, user_id: user, content, parent_id: parent });
  return id;
}
/** Asks in the room or in a thread; returns the question's event. */
async function ask(parent: string | null = null) {
  const messageId = await say('@robin three names please', parent);
  await deliver({ data: { messageId, spaceId: room, orgId: org, employeeId, isDM: false } } as never);
  const { rows } = await db.execute(sql`SELECT id FROM agent_channel_events WHERE org_id = ${org} AND source_id = ${messageId}`);
  return { messageId, eventId: rows[0]!.id as string };
}
/** The lines that stand now, oldest first, with where they stand. */
const lines = async () => (await db.select().from(messages)
  .where(and(eq(messages.org_id, org), eq(messages.user_id, defty), eq(messages.is_deleted, false)))
  .orderBy(messages.created_at)).map((row) => row.content);
const lineEvents = () => live.filter(({ row }) => String(row.id).startsWith('agent-line:')).map(({ event }) => event);
/** The program was last heard `seconds` ago. */
const heard = (seconds: number, status = 'connected') => db.execute(sql`
  INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, protocol_version, last_seen_at)
  VALUES (${randomUUID()}, ${org}, ${employeeId}, 'hermes', ${status}, 'test', now() - ${seconds} * interval '1 second')
  ON CONFLICT (org_id, agent_employee_id) DO UPDATE SET status = ${status}, last_seen_at = now() - ${seconds} * interval '1 second'`);
/** When Deft looks at a question's line again, in seconds from now. */
const nextLooks = async (eventId: string) => (await db.execute(sql`SELECT EXTRACT(EPOCH FROM (run_at - now()))::int AS seconds FROM job_queue
  WHERE name = 'agent-delivery-line' AND data->>'eventId' = ${eventId} ORDER BY run_at`)).rows.map((row) => Number(row.seconds));

async function poll() {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'line-test', worker_id: `line-${randomUUID()}`,
    capabilities: AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.join(','), limit: '100',
  });
  const response = await app.request(`/channel/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
  return (await response.json() as { events: Array<{ id: string; claim_token: string }> }).events;
}
async function answer(event: { id: string; claim_token: string }, content: string, outcome = 'completed') {
  const response = await app.request('/channel/reply', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: event.id, content, idempotency_key: randomUUID(), claim_token: event.claim_token, outcome }),
  });
  assert.equal(response.status, 200, await response.clone().text());
}

before(async () => {
  const socket = await import('../src/socket.js');
  mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: { ...socket, getIO: () => io } });
  const [{ agentChannelRoutes }, { handleAgentEmployeeMessage }, line] = await Promise.all([
    import('../src/routes/agent-channel.js'), import('../src/workers/handlers/agent-employee-message.js'), import('../src/lib/agent-delivery-line.js'),
  ]);
  app = new Hono();
  app.route('/channel', agentChannelRoutes);
  deliver = handleAgentEmployeeMessage as never;
  ({ refreshDeliveryLine: refresh, refreshDeliveryLines: refreshAll } = line);

  await db.execute(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${org}, 'Line test', ${`line-${org}`}, 'UTC')`);
  for (const [id, name, role] of [[owner, 'Olu', 'owner'], [member, 'Mia', 'member']]) {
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
  await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${org} AND user_id = ${defty}`);
  await db.execute(sql`DELETE FROM agent_channel_cursors WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM agent_channel_connections WHERE org_id = ${org}`);
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = NULL WHERE id = ${employeeId}`);
  live.length = 0;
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
  await db.execute(sql`DELETE FROM users WHERE id IN (${owner}, ${member}, ${agent})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`);
  await closeDb();
});

test('sent, being worked on, gone with the answer: one line, changed in place on the open screen', async () => {
  await heard(1);
  const root = await say('Names for a shop?');
  const { eventId } = await ask(root);
  assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in this thread.']);
  const shown = live.find(({ event }) => event === 'message:new')!.row;
  assert.equal(shown.parent_id, root);
  assert.equal(shown.user_name, 'Defty', 'the live line has a name');
  assert.ok('user_avatar' in shown);

  const claimed = (await poll()).find((event) => event.id === eventId)!;
  assert.deepEqual(await lines(), [WORKING]);
  await answer(claimed, 'Mango, Papaya, Fig');
  assert.deepEqual(await lines(), []);
  assert.deepEqual(lineEvents(), ['message:new', 'message:edited', 'message:deleted']);
  assert.equal(live.findLast(({ event }) => event === 'thread:updated')?.row.reply_count, 2, 'the question and the answer');
});

test('asked in the room, the line says that the answer comes in a thread', async () => {
  await heard(1);
  await ask();
  assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
});

test('a program that is off is said to be off, until it is back', async () => {
  const { eventId } = await ask();
  assert.deepEqual(await lines(), [OFF]);
  assert.deepEqual(await nextLooks(eventId), [], 'nothing to look at until it calls');
  await heard(0);
  await refreshAll(org, employeeId);
  assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
});

test('nobody takes it within a minute: the line says that the program is not running', async () => {
  await heard(1);
  const { eventId } = await ask();
  const looks = await nextLooks(eventId);
  assert.equal(looks.length, 1);
  assert.ok(looks[0]! > 50 && looks[0]! <= 70, `looks again in ${looks[0]} s`);
  await heard(61);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
});

test('a lost run: once its claim has ended, the line says that the program is not running, and the next one takes it', async () => {
  await heard(1);
  const { eventId } = await ask();
  await poll();
  assert.deepEqual(await lines(), [WORKING]);
  await heard(119);
  await refresh(eventId);
  assert.deepEqual(await lines(), [WORKING], 'a long answer: the claim still holds');
  await db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 second' WHERE id = ${eventId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);

  const again = (await poll()).find((event) => event.id === eventId);
  assert.ok(again, 'the question is handed out again');
  assert.deepEqual(await lines(), [WORKING]);
  await answer(again, 'Mango');
  assert.deepEqual(await lines(), []);
});

test('a program busy with one question is not called off for the next', async () => {
  await heard(1);
  const first = await ask();
  await poll();
  await heard(100);
  const second = await ask();
  assert.deepEqual(await lines(), [WORKING, 'Sent to Robin. The answer comes in a thread under the question.']);
  assert.notEqual(first.eventId, second.eventId);
});

test('a client without a program of its own checks in now and then: not called off', async () => {
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = now() - interval '20 minutes' WHERE id = ${employeeId}`);
  const { eventId } = await ask();
  assert.deepEqual(await lines(), ['Sent to Robin. It answers the next time it checks for messages.']);
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = now() - interval '2 hours' WHERE id = ${employeeId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
});

test('a failed run says so, and a deleted question takes its line with it', async () => {
  await heard(1);
  const failed = await ask();
  await answer((await poll()).find((event) => event.id === failed.eventId)!, 'It broke.', 'failed');
  assert.ok(!(await lines()).includes(WORKING), 'nothing says that it is still working');

  const withdrawn = await ask();
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, withdrawn.messageId));
  await refresh(withdrawn.eventId);
  assert.ok(!(await lines()).some((line) => line.startsWith('Sent to')));
});

test('looking at the same moment writes one line', async () => {
  await heard(1);
  const { eventId } = await ask();
  await Promise.all(Array.from({ length: 6 }, () => refresh(eventId)));
  assert.equal((await lines()).length, 1);
  assert.equal(lineEvents().length, 1);
});
