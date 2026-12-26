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
import { PgDialect } from 'drizzle-orm/pg-core';
import { messages } from '@deft/db/schema';
import { applyMessageEvent, type EventMessage } from '../../web/src/lib/chat-message-events.js';
import { closeDb, db } from '../src/lib/db.js';
import { AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, issueAgentChannelToken, publishAgentChannelEvent } from '../src/lib/agent-channel.js';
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

function channelQuery(adapterVersion = 'line-test') {
  return new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: adapterVersion, worker_id: `line-${randomUUID()}`,
    capabilities: AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.join(','), limit: '100',
  });
}
async function poll(adapterVersion?: string) {
  const query = channelQuery(adapterVersion);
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
  app.use('*', async (c, next) => {
    const id = c.req.path.startsWith('/messages') ? member : owner;
    c.set('user', { id, org_id: org, email: `${id}@test.invalid` });
    await next();
  });
  app.route('/members', (await import('../src/routes/members.js')).memberRoutes);
  app.route('/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  app.route('/messages', (await import('../src/routes/messages.js')).messageRoutes);
  app.route('/employees', (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes);
  deliver = handleAgentEmployeeMessage as never;
  refresh = line.refreshDeliveryLine;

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
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = NULL, is_active = true WHERE id = ${employeeId}`);
  await db.execute(sql`DELETE FROM notifications WHERE org_id = ${org}`);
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
  const edit = live.find(({ event }) => event === 'message:edited')!.row;
  assert.ok(edit.metadata.delivery_revision > shown.metadata.delivery_revision);
  assert.equal(edit.edited_at, null);
  await db.insert(messages).values({
    id: randomUUID(), org_id: org, space_id: room, user_id: defty, content: 'Another delivery notice',
    parent_id: root, metadata: { kind: 'system_note' } as never,
  });
  await answer(claimed, 'Mango, Papaya, Fig');
  assert.deepEqual(await lines(), ['Another delivery notice']);
  assert.deepEqual(lineEvents(), ['message:new', 'message:edited', 'message:deleted']);
  assert.equal(live.findLast(({ event }) => event === 'thread:updated')?.row.reply_count, 2, 'the question and the answer');
});

test('workspace export includes the question and leaves its live delivery line out', async () => {
  const { MESSAGES_AND_TASKS } = await import('../src/lib/workspace-export/datasets-content.js');
  const { messageId, eventId } = await ask();
  assert.deepEqual(await lines(), [OFF]);
  const dataset = MESSAGES_AND_TASKS.find((item) => item.path === 'data/messages.jsonl')!;
  const { rows } = await db.execute(dataset.query({ orgId: org, scope: { kind: 'workspace' } }));
  assert.ok(rows.some((row) => row.id === messageId));
  assert.ok(!rows.some((row) => row.id === `agent-line:${eventId}`));
});

test('asked in the room, the line says that the answer comes in a thread', async () => {
  await heard(1);
  await ask();
  assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
});

test('a program that is off is said to be off, until it is back', async () => {
  const { eventId } = await ask();
  assert.deepEqual(await lines(), [OFF]);
  assert.ok((await nextLooks(eventId))[0]! > 160, 'do not warn an admin at once');
  const connected = await app.request(`/channel/connect?${channelQuery()}`, { headers: { authorization: `Bearer ${bearer}` } });
  assert.equal(connected.status, 200, await connected.text());
  assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
});

test('nobody takes it within a minute: the line says that the program is not running', async () => {
  await heard(1);
  const { eventId } = await ask();
  const looks = await nextLooks(eventId);
  assert.equal(looks.length, 1);
  assert.ok(looks[0]! > 35 && looks[0]! <= 50, `looks again in ${looks[0]} s`);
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
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = now() - interval '59 minutes' WHERE id = ${employeeId}`);
  const { eventId } = await ask();
  assert.deepEqual(await lines(), ['Sent to Robin. It answers the next time it checks for messages.']);
  assert.ok((await nextLooks(eventId))[0]! <= 65);
  await db.execute(sql`UPDATE agent_employees SET last_mcp_call_at = now() - interval '2 hours' WHERE id = ${employeeId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
});

const FAILED = "Robin couldn't finish this answer. Ask again.";
async function report(path: string, data: Record<string, unknown>) {
  const result = await app.request('/channel/' + path, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  assert.equal(result.status, 200, await result.text());
}

test('an answer to the first question cannot hide the second failure in a thread', async () => {
  const parent = await say('Ideas?');
  const first = await ask(parent);
  const second = await ask(parent);
  const claims = await poll();
  await answer(claims.find((item) => item.id === first.eventId)!, 'Mango');
  const { id, claim_token } = claims.find((item) => item.id === second.eventId)!;
  await report('ack', { event_id: id, claim_token, state: 'failed' });
  assert.deepEqual(await lines(), [FAILED]);
  const deleted = await app.request('/messages/' + second.messageId, { method: 'DELETE' });
  assert.equal(deleted.status, 200, await deleted.text());
  assert.deepEqual(await lines(), []);
});

test('deleting the last reply sends a dated removal and an empty thread', async () => {
  const root = await say('Are we ready?');
  const messageId = await say('Almost.', root);
  const history = await app.request(`/messages/${room}?around=${root}`);
  assert.equal(history.status, 200);
  const { messages: shown } = await history.json() as { messages: EventMessage[] };
  const parent = shown.find((row) => row.id === root)!;
  assert.equal(parent.reply_count, 1);
  assert.ok(parent.latest_reply_at);
  const response = await app.request(`/messages/${messageId}`, { method: 'DELETE' });
  assert.equal(response.status, 200, await response.text());
  const emitted = live.find(({ event }) => event === 'thread:updated')?.row;
  assert.ok(emitted);
  // Compare the wire value. Socket.IO serializes Date objects before delivery.
  const thread = JSON.parse(JSON.stringify(emitted));
  assert.equal(thread.parent_id, root);
  assert.equal(thread?.reply_count, 0);
  assert.equal(thread?.latest_reply_at, null);
  assert.equal(thread.removed_reply_at, parent.latest_reply_at);
  const [after] = applyMessageEvent([parent], { type: 'thread_updated', ...thread });
  assert.equal(after?.reply_count, 0);
  assert.equal(after?.latest_reply_at, null);
});

test('deleting an offline question removes its line at once', async () => {
  const question = await ask();
  const deleted = await app.request('/messages/' + question.messageId, { method: 'DELETE' });
  assert.equal(deleted.status, 200, await deleted.text());
  assert.deepEqual(await lines(), []);
});

test('an approved tool in the middle of the run is not an answer', async () => {
  const { eventId } = await ask();
  await poll();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, channel_event_id, source, action, params, approval_status, approval_tier)
    VALUES (${randomUUID()}, ${org}, ${member}, ${employeeId}, ${eventId}, 'mention', 'task_update', '{}', 'approved', 'auto')`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [WORKING]);
});

test('a direct mention of an already paused agent gets a paused line and waits for resume', async () => {
  const { resolveAgentEmployeeMessageTargets } = await import('../src/lib/dispatch-agent-message.js');
  const paused = await app.request(`/employees/${employeeId}/pause`, { method: 'POST' });
  assert.equal(paused.status, 200, await paused.text());
  const content = `<@${agent}|Robin> are you there?`;
  const targets = await resolveAgentEmployeeMessageTargets({ orgId: org, spaceId: room, actorUserId: owner, content, mentionedUserIds: [agent] });
  assert.deepEqual(targets.employeeIds, [employeeId]);
  const messageId = await say(content, null, owner);
  await deliver({ data: { messageId, spaceId: room, orgId: org, employeeId, isDM: false } } as never);
  assert.deepEqual(await lines(), ['Robin is paused. An owner or admin can resume it.']);
  const resumed = await app.request(`/employees/${employeeId}/resume`, { method: 'POST' });
  assert.equal(resumed.status, 200, await resumed.text());
  assert.equal((await poll()).length, 1);
});

test('pausing and resuming an agent change an offline line without a poll', async () => {
  await ask();
  for (const [path, expected] of [['pause', 'Robin is paused. An owner or admin can resume it.'], ['resume', OFF]]) {
    const res = await app.request(`/employees/${employeeId}/${path}`, { method: 'POST' });
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(await lines(), [expected]);
  }
});

async function acceptQuestion() {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'line-test', worker_id: 'adapter',
    capabilities: 'autonomous_platform_adapter_v1,accepted_event_rehydration_v1',
  });
  const headers = { authorization: `Bearer ${bearer}` };
  const connected = await app.request(`/channel/connect?${query}`, { headers });
  assert.equal(connected.status, 200, await connected.text());
  const { eventId } = await ask();
  const response = await app.request(`/channel/events?${query}`, { headers });
  const { events } = await response.json() as { events: Array<{ id: string; claim_token: string }> };
  const { claim_token } = events.find((event) => event.id === eventId)!;
  await report('accept', { event_id: eventId, claim_token });
  return eventId;
}

test('an accepted run stays busy until the original delivery lease expires', async () => {
  const eventId = await acceptQuestion();
  await heard(60);
  await refresh(eventId);
  assert.deepEqual(await lines(), [WORKING]);
  await db.execute(sql`UPDATE agent_channel_events SET payload = payload || jsonb_build_object('accepted_until', now() - interval '1 second')
    WHERE id = ${eventId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await lines(), [WORKING]);
});

test('two answers to one question at the same moment: one is posted, also after the question was given out again', async () => {
  const reply = (body: Record<string, unknown>) => app.request('/channel/reply', {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const posted = async (eventId: string) => (await db.execute(sql`SELECT m.content FROM messages m JOIN agent_channel_events e ON m.parent_id = e.source_id
    WHERE e.id = ${eventId} AND m.user_id = ${agent}`)).rows.length;
  const twice = async (body: Record<string, unknown>) => (await Promise.all(['Mango', 'Papaya'].map((content) => reply({ ...body, content }))))
    .map((response) => response.status).sort();

  const accepted = await acceptQuestion();
  assert.deepEqual(await twice({ event_id: accepted, adapter_mode: 'autonomous_platform' }), [200, 409]);
  assert.equal(await posted(accepted), 1);

  await heard(1);
  const { eventId } = await ask();
  const claimed = (await poll()).find((event) => event.id === eventId)!;
  assert.deepEqual(await twice({ event_id: eventId, claim_token: claimed.claim_token }), [200, 409]);
  assert.equal(await posted(eventId), 1);

  await db.execute(sql`UPDATE agent_channel_events SET status = 'pending', acked_at = NULL, completed_at = NULL, work_outcome = NULL, outcome_at = NULL,
    claim_token = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = ${eventId}`);
  const again = (await poll()).find((event) => event.id === eventId)!;
  assert.equal((await reply({ event_id: eventId, claim_token: again.claim_token, content: 'Fig' })).status, 200);
  assert.equal(await posted(eventId), 2);
});

const sendReply = (body: Record<string, unknown>) => app.request('/channel/reply', {
  method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const tried = (eventId: string, key: string, status: string, created = sql`now()`, updated = created) => db.execute(sql`INSERT INTO agent_channel_delivery_attempts
  (id, org_id, agent_employee_id, event_id, direction, idempotency_key, status, request_json, created_at, updated_at)
  VALUES (${randomUUID()}, ${org}, ${employeeId}, ${eventId}, 'inbound_reply', ${key}, ${status}, '{}', ${created}, ${updated})`);
const answers = async (eventId: string) => (await db.execute(sql`SELECT m.id FROM messages m JOIN agent_channel_events e ON m.parent_id = e.source_id
  WHERE e.id = ${eventId} AND m.user_id = ${agent}`)).rows.length;

for (const same of [false, true]) test(same ? 'the same answer sent twice gets the same result, also when the first settles the question meanwhile'
  : 'an answer that comes to its turn after another one settled the question is not posted', async () => {
  await heard(1);
  const key = randomUUID();
  const { eventId } = await ask();
  const { claim_token } = (await poll()).find((event) => event.id === eventId)!;
  let late!: Promise<Response>;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-reply:${eventId}`}, 0))`);
    late = Promise.resolve(sendReply({ event_id: eventId, claim_token, idempotency_key: key, content: 'Late' }));
    let waits = false;
    for (let i = 0; i < 200 && !waits; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      waits = (await db.execute(sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows.length > 0;
    }
    assert.ok(waits, 'the late answer waits for its turn');
    await tried(eventId, same ? key : randomUUID(), 'completed');
    await db.execute(sql`UPDATE agent_channel_delivery_attempts SET response_json = '{"id":"first"}' WHERE event_id = ${eventId}`);
    await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', acked_at = clock_timestamp(), completed_at = clock_timestamp(),
      claim_owner = NULL, claim_token = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = ${eventId}`);
  });
  const response = await late;
  const body = await response.json() as { code?: string; idempotent?: boolean; result?: unknown };
  assert.deepEqual([response.status, same ? body.idempotent : body.code], same ? [200, true] : [409, 'DELIVERY_ALREADY_SETTLED'], JSON.stringify(body));
  assert.equal(await answers(eventId), 0);
});

test('a try that stopped before the question was given out again does not hold back the new answer', async () => {
  await heard(1);
  const { eventId } = await ask();
  await tried(eventId, randomUUID(), 'started', sql`now() - interval '40 seconds'`);
  const { claim_token } = (await poll()).find((event) => event.id === eventId)!;
  const response = await sendReply({ event_id: eventId, claim_token, content: 'Plum' });
  assert.equal(response.status, 200, await response.text());
  assert.equal(await answers(eventId), 1);
});

test('an earlier try that is taken up again after the question was given out again holds back another answer', async () => {
  await heard(1);
  const { eventId } = await ask();
  const { claim_token } = (await poll()).find((event) => event.id === eventId)!;
  await tried(eventId, randomUUID(), 'started', sql`now() - interval '40 seconds'`, sql`now()`);
  const response = await sendReply({ event_id: eventId, claim_token, content: 'Quince' });
  assert.deepEqual([response.status, (await response.json() as { code: string }).code], [409, 'IDEMPOTENCY_IN_PROGRESS']);
  assert.equal(await answers(eventId), 0);
});

test('a second try of a failed answer is not posted while or after another answer is', async () => {
  const eventId = await acceptQuestion();
  const send = () => sendReply({ event_id: eventId, idempotency_key: `pear-${eventId}`, content: 'Pear', adapter_mode: 'autonomous_platform' });
  const execute = db.execute.bind(db);
  const stub = mock.method(db, 'execute', ((query: any) => {
    if (/insert into messages/i.test(new PgDialect().sqlToQuery(query).sql)) throw new Error('test write refused');
    return execute(query);
  }) as typeof db.execute);
  try { assert.equal((await send()).ok, false); } finally { stub.mock.restore(); }
  await heard(0); // its program connects again

  const other = randomUUID();
  await tried(eventId, other, 'started');
  for (const [status, code] of [['started', 'IDEMPOTENCY_IN_PROGRESS'], ['completed', 'DELIVERY_ALREADY_SETTLED']]) {
    await db.execute(sql`UPDATE agent_channel_delivery_attempts SET status = ${status} WHERE event_id = ${eventId} AND idempotency_key = ${other}`);
    const response = await send();
    const body = await response.json() as { code: string };
    assert.deepEqual([response.status, body.code], [409, code]);
    assert.equal(await answers(eventId), 0);
  }
  await db.execute(sql`UPDATE agent_channel_delivery_attempts SET status = 'failed' WHERE event_id = ${eventId} AND idempotency_key = ${other}`);
  assert.equal((await send()).status, 200, 'and it is posted when the other one failed as well');
  assert.equal(await answers(eventId), 1);
});

test('a question that was dealt with in its six hours is not said to have failed after them', async () => {
  const late = (eventId: string) => db.execute(sql`UPDATE agent_channel_events SET payload = payload - 'accepted_until', acked_at = now() - interval '7 hours' WHERE id = ${eventId}`);
  const answered = await acceptQuestion();
  await late(answered);
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at)
    SELECT ${randomUUID()}, org_id, space_id, ${agent}, 'Here it is', thread_id, now() - interval '5 hours' FROM agent_channel_events WHERE id = ${answered}`);
  // Asked something else there before it wrote: its words can be the answer to that.
  const next = await acceptQuestion();
  await db.execute(sql`UPDATE agent_channel_events SET created_at = now() - interval '7 hours' WHERE id = ${answered}`);
  await db.execute(sql`UPDATE agent_channel_events SET created_at = now() - interval '6 hours', thread_id = (SELECT thread_id FROM agent_channel_events WHERE id = ${answered}) WHERE id = ${next}`);
  await refresh(answered);
  assert.equal((await lines()).includes(FAILED), true);
  await db.execute(sql`UPDATE agent_channel_events SET thread_id = source_id WHERE id = ${next}`);
  await refresh(answered);
  assert.equal((await lines()).includes(FAILED), false, 'the agent wrote where the answer goes');

  const closed = await acceptQuestion();
  await late(closed);
  const workId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, channel_event_id, source, action, params, approval_status, approval_tier, updated_at)
    VALUES (${workId}, ${org}, ${member}, ${employeeId}, ${closed}, 'mention', 'chat_mention', '{}', 'approved', 'auto', now() - interval '5 hours')`);
  await db.execute(sql`UPDATE agent_channel_events SET payload = payload || jsonb_build_object('pending_action_id', ${workId}::text) WHERE id = ${closed}`);
  await refresh(closed);
  assert.equal((await lines()).includes(FAILED), false, 'its work was closed in time');
});

test('a run that took the question and gave no answer in six hours is said to have failed', async () => {
  const eventId = await acceptQuestion();
  await heard(1);
  await refresh(eventId);
  assert.deepEqual(await lines(), [WORKING]);
  // The program is gone, and nothing else would make Deft look at this line again.
  await heard(600);
  await db.execute(sql`UPDATE agent_channel_events SET payload = payload - 'accepted_until', acked_at = now() - interval '5 hours' WHERE id = ${eventId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
  assert.ok((await nextLooks(eventId)).some((seconds) => seconds > 3_500 && seconds < 3_700), 'it looks again at the end of the six hours');

  await heard(1);
  await db.execute(sql`UPDATE agent_channel_events SET acked_at = now() - interval '7 hours' WHERE id = ${eventId}`);
  await refresh(eventId);
  assert.deepEqual(await lines(), [FAILED]);
  const { closeExpiredRequests } = await import('../src/lib/agent-work-lease.js');
  assert.equal(await closeExpiredRequests(org, employeeId), true);
  await refresh(eventId);
  assert.deepEqual(await lines(), [FAILED], 'and still says so once the request is closed');
});

test('an autonomous write that fails before posting refunds and shows the failure', async () => {
  const eventId = await acceptQuestion();
  const used = async () => (await db.execute(sql`SELECT daily_action_count FROM agent_employees WHERE id = ${employeeId}`)).rows[0]!.daily_action_count;
  const before = await used();
  const execute = db.execute.bind(db);
  const stub = mock.method(db, 'execute', ((query: any) => {
    if (/insert into messages/i.test(new PgDialect().sqlToQuery(query).sql)) throw new Error('test write refused');
    return execute(query);
  }) as typeof db.execute);
  try {
    const response = await app.request('/channel/reply', {
      method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ event_id: eventId, content: 'Mango', idempotency_key: randomUUID(), adapter_mode: 'autonomous_platform' }),
    });
    assert.equal(response.status, 500, await response.text());
  } finally { stub.mock.restore(); }
  assert.equal(await used(), before);
  assert.deepEqual(await lines(), [FAILED]);
});

test('offline status and an empty poll both change a waiting line', async () => {
  await heard(1);
  await ask();
  await report('status', { state: 'offline' });
  assert.deepEqual(await lines(), [OFF]);
  await db.execute(sql`UPDATE agent_channel_events SET status = 'acknowledged', acked_at = now() - interval '10 minutes'
    WHERE org_id = ${org} AND status = 'pending'`);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await lines(), [WORKING]);
});

test('three minutes of silence are required for a single offline notice', async () => {
  const notices = async () => (await db.execute(sql`SELECT body FROM notifications WHERE org_id = ${org}
    AND metadata->>'subtype' = 'agent_runtime_offline'`)).rows;
  await heard(55);
  const first = await ask();
  const second = await ask();
  assert.deepEqual(await notices(), []);
  assert.ok((await nextLooks(first.eventId))[0]! <= 130);
  await heard(181);
  await Promise.all([refresh(first.eventId), refresh(second.eventId)]);
  const rows = await notices();
  assert.equal(rows.length, 1);
  assert.doesNotMatch(String(rows[0]!.body), /runtime/i);
});

async function publishWithoutLine() {
  const messageId = await say('@robin how are you?');
  const { event } = await publishAgentChannelEvent({
    orgId: org, employeeId, kind: 'message.created', sourceKind: 'message', sourceId: messageId, spaceId: room,
    threadId: messageId, actorUserId: member, idempotencyKey: `message:${messageId}:employee:${employeeId}`,
    payload: { message_id: messageId },
  });
  return { eventId: event!.id, messageId };
}

test('a bridge poll sees the committed claim when it refreshes an offline line', async () => {
  const { eventId } = await publishWithoutLine();
  await refresh(eventId);
  assert.deepEqual(await lines(), [OFF]);
  const [claimed] = await poll('@deft/agent-bridge/test');
  assert.equal(claimed?.id, eventId);
  assert.deepEqual(await lines(), [WORKING]);
});

test('a retry after publishing recovers the missing line', async () => {
  const { messageId } = await publishWithoutLine();
  await deliver({ data: { messageId, spaceId: room, orgId: org, employeeId, isDM: false } } as never);
  assert.deepEqual(await lines(), [OFF]);
});

test('two workers starting before a line exists create it only once', async () => {
  await heard(1);
  const { eventId } = await publishWithoutLine();
  assert.deepEqual(await lines(), []);
  await Promise.all([refresh(eventId), refresh(eventId)]);
  assert.equal((await lines()).length, 1);
  assert.equal(lineEvents().length, 1);
});

for (const [who, user] of [['agent', agent], ['asker', member]] as const) {
  test(`removing the ${who} from the private room clears the line immediately`, async () => {
    const { eventId } = await ask();
    assert.deepEqual(await lines(), [OFF]);
    try {
      const response = await app.request(`/spaces/${room}/members/${user}`, { method: 'DELETE' });
      assert.equal(response.status, 200, await response.text());
      assert.deepEqual(await lines(), []);
      await refresh(eventId);
      assert.deepEqual(await lines(), []);
    } finally {
      await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${user}) ON CONFLICT DO NOTHING`);
    }
  });
}

test('renaming the agent changes a line already on screen', async () => {
  await ask();
  try {
    const response = await app.request(`/employees/${employeeId}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Finch' }) });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(await lines(), [OFF.replace('Robin', 'Finch')]);
  } finally {
    await db.execute(sql`UPDATE agent_employees SET name = 'Robin' WHERE id = ${employeeId}`);
  }
});

test('a stopped and paused agent needs a restart before it can resume', async () => {
  const { eventId } = await ask();
  await db.execute(sql`UPDATE agent_employees SET is_active = false, unhealthy = true WHERE id = ${employeeId}`);
  try {
    await refresh(eventId);
    assert.deepEqual(await lines(), ['Robin is stopped. An owner or admin can restart it.']);
  } finally {
    await db.execute(sql`UPDATE agent_employees SET is_active = true, unhealthy = false WHERE id = ${employeeId}`);
  }
});

test('the line about a personal agent names the one person who can act, and says "you" where only they read it', async () => {
  const guest = randomUUID(), rooms: string[] = [];
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${guest}, ${`${guest}@test.invalid`}, 'Gil', 'human', false, true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${guest}, 'guest', true)`);
  /** The owner's question in a new room, and its event. */
  const askIn = async (type: string, people: string[]) => {
    const space = randomUUID(), question = randomUUID(), event = randomUUID();
    rooms.push(space);
    await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${space}, ${org}, ${type}, ${type}, ${owner})`);
    for (const user of people) await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${space}, ${user})`);
    await db.insert(messages).values({ id: question, org_id: org, space_id: space, user_id: owner, content: '@robin help' });
    await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
      VALUES (${event}, ${org}, ${employeeId}, 'message.created', 'message', ${question}, ${space}, ${owner}, ${event}, 'pending')`);
    return event;
  };
  const read = async (event: string) => {
    await refresh(event);
    const [line] = await db.select().from(messages).where(and(eq(messages.id, `agent-line:${event}`), eq(messages.is_deleted, false)));
    return line?.content;
  };
  const agentIs = (change: ReturnType<typeof sql>) => db.execute(sql`UPDATE agent_employees SET is_active = true, unhealthy = false, daily_action_count = 0,
    runtime_kind = 'claude_code', created_by = ${owner} WHERE id = ${employeeId}`).then(() => db.execute(sql`UPDATE agent_employees SET ${change} WHERE id = ${employeeId}`));
  const { rows: [before] } = await db.execute(sql`SELECT runtime_kind FROM agent_employees WHERE id = ${employeeId}`);
  const paused = sql`is_active = false`, stopped = sql`unhealthy = true`;
  const limit = sql`daily_action_count = max_daily_actions, daily_action_reset_at = now() AT TIME ZONE 'UTC'`;
  const reached = "Robin has reached today's limit and will continue after the daily reset";
  try {
    const shared = await askIn('private', [owner, member, agent]);
    const alone = await askIn('dm', [owner, agent]);
    // The guest shares this room with the agent, and none with its owner.
    const stranger = await askIn('public', [guest, agent]);
    for (const [state, inRoom, toOwner, unnamed] of [
      [paused, 'Robin is paused. Only Olu can resume it.', 'Robin is paused. Only you can resume it.', 'Robin is paused. Only its owner can resume it.'],
      [stopped, 'Robin is stopped. Only Olu can restart it.', 'Robin is stopped. Only you can restart it.', 'Robin is stopped. Only its owner can restart it.'],
      [limit, `${reached}, or when Olu raises it.`, `${reached}, or when you raise it.`, `${reached}, or when its owner raises it.`],
    ] as const) {
      await agentIs(state);
      assert.deepEqual([await read(shared), await read(alone), await read(stranger)], [inRoom, toOwner, unnamed]);
    }

    // Where a reader may not see the agent, its owner alone is told.
    const hidden = await askIn('public', [owner, guest]);
    await db.execute(sql`DELETE FROM space_members WHERE user_id = ${agent} AND space_id = ${rooms[2]}`);
    await agentIs(paused);
    assert.equal(await read(hidden), undefined);
    const { rows: told } = await db.execute(sql`SELECT user_id, body FROM notifications WHERE id = ${`agent-line:${hidden}:paused`}`);
    assert.deepEqual(told, [{ user_id: owner, body: 'Robin is paused. Only you can resume it.' }]);

    // Raising the limit takes an owner or admin of the workspace: a member's own agent waits for the reset.
    await agentIs(sql`created_by = ${member}, ${limit}`);
    assert.equal(await read(shared), `${reached}.`);
    await agentIs(sql`created_by = ${member}, ${paused}`);
    assert.equal(await read(shared), 'Robin is paused. Only Mia can resume it.');
    // Its owner is a guest now, and so owns no agent.
    await agentIs(sql`created_by = ${guest}, ${paused}`);
    assert.equal(await read(shared), 'Robin is paused. Its owner has left. An owner or admin can take it over.');
    await agentIs(sql`created_by = ${guest}, ${stopped}`);
    assert.equal(await read(shared), 'Robin is stopped. Its owner has left. An owner or admin can take it over.');
  } finally {
    await agentIs(sql`runtime_kind = ${before!.runtime_kind}`);
    await db.execute(sql`DELETE FROM agent_channel_events WHERE org_id = ${org} AND space_id IN (${sql.join(rooms.map((id) => sql`${id}`), sql`, `)})`);
    await db.execute(sql`DELETE FROM space_members WHERE space_id IN (${sql.join(rooms.map((id) => sql`${id}`), sql`, `)})`);
    await db.execute(sql`DELETE FROM org_members WHERE user_id = ${guest}`);
    await db.execute(sql`DELETE FROM users WHERE id = ${guest}`);
  }
});

test('personal app pause releases the claim and restart and resume refresh the same line', async () => {
  const { humanAgentEmployeeUpdateState } = await import('../src/lib/mcp-tools/human/domains/agents.js');
  const change = async (state: string) => {
    const result = await humanAgentEmployeeUpdateState({ employee_id: employeeId, state, idempotency_key: randomUUID() },
      { org_id: org, user_id: owner, role: 'owner', scopes: ['write:workspace'] });
    assert.notEqual(result.isError, true, result.content[0]?.text);
  };
  const { eventId } = await ask();
  const [first] = await poll();
  assert.equal(first?.id, eventId);
  try {
    await change('paused');
    const { rows } = await db.execute(sql`SELECT status, claim_token, lease_expires_at FROM agent_channel_events WHERE id = ${eventId}`);
    assert.deepEqual(rows, [{ status: 'pending', claim_token: null, lease_expires_at: null }]);
    assert.deepEqual(await lines(), ['Robin is paused. An owner or admin can resume it.']);
    await change('active');
    assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
    const [resumed] = await poll();
    assert.equal(resumed?.id, eventId);
    assert.notEqual(resumed?.claim_token, first?.claim_token);
    await db.execute(sql`UPDATE agent_employees SET unhealthy = true WHERE id = ${employeeId}`);
    await refresh(eventId);
    assert.deepEqual(await lines(), ['Robin is stopped. An owner or admin can restart it.']);
    await change('healthy');
    assert.deepEqual(await lines(), ['Sent to Robin. The answer comes in a thread under the question.']);
    const [second] = await poll();
    assert.equal(second?.id, eventId);
    assert.notEqual(second?.claim_token, resumed?.claim_token);
    await change('healthy');
    assert.deepEqual(await poll(), [], 'clearing an already healthy state preserves live work');
  } finally {
    await db.execute(sql`UPDATE agent_employees SET is_active = true, unhealthy = false WHERE id = ${employeeId}`);
  }
});

test('personal app repeats a pause after resume unless it reuses an explicit key', async () => {
  const { humanAgentEmployeeUpdateState } = await import('../src/lib/mcp-tools/human/domains/agents.js');
  const change = async (state: string, key?: string) => {
    const result = await humanAgentEmployeeUpdateState({ employee_id: employeeId, state, idempotency_key: key },
      { org_id: org, user_id: owner, role: 'owner', scopes: ['write:workspace'] });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    return JSON.parse(result.content[0]!.text).employee.is_active;
  };
  const { eventId } = await ask();
  const state = async () => (await db.execute(sql`SELECT a.is_active, e.status, e.claim_token, e.lease_expires_at
    FROM agent_channel_events e JOIN agent_employees a ON a.id = e.agent_employee_id AND a.org_id = e.org_id
    WHERE e.id = ${eventId} AND a.org_id = ${org}`)).rows[0];
  try {
    assert.equal(await change('paused'), false);
    assert.equal(await change('active'), true);
    assert.equal((await poll())[0]?.id, eventId);
    assert.equal(await change('paused'), false);
    assert.deepEqual(await state(), { is_active: false, status: 'pending', claim_token: null, lease_expires_at: null });
    assert.deepEqual(await lines(), ['Robin is paused. An owner or admin can resume it.']);

    const key = randomUUID();
    assert.equal(await change('active', key), true);
    await change('paused');
    assert.equal(await change('active', key), true, 'the original receipt');
    assert.equal((await state())?.is_active, false, 'an explicit retry must not run again');
  } finally {
    await db.execute(sql`UPDATE agent_employees SET is_active = true WHERE id = ${employeeId}`);
  }
});

test('personal MCP retries reuse the original answer for existing edit and creation tools', async () => {
  const { withIdempotency } = await import('../src/lib/mcp-tools/human/idempotency.js');
  const { textResult } = await import('../src/lib/mcp-tools/types.js');
  const ctx = { org_id: org, user_id: owner, role: 'owner' as const, scopes: ['write:workspace' as const] };
  for (const tool of [
    'task_update', 'task_bulk_update', 'task_transition', 'project_update', 'project_archive', 'wiki_upsert',
    'note_update', 'note_archive', 'calendar_event_update', 'inbox_mark_read', 'inbox_mark_all_read',
    'attention_acknowledge', 'attention_snooze', 'attention_resolve', 'task_create',
  ]) {
    let writes = 0;
    const run = () => withIdempotency(tool, { title: 'A', archived: true, status: 'done' }, ctx,
      async () => textResult({ id: ++writes }));
    const first = await run();
    assert.deepEqual((await run()).content, first.content, tool);
    assert.equal(writes, 1, tool);
  }
});

test('operator cancellation removes a delivery line and retry restores it', async () => {
  const { eventId } = await ask();
  const change = async (action: string) => {
    const res = await app.request(`/employees/${employeeId}/channel-events/${eventId}/${action}`, { method: 'POST' });
    assert.equal(res.status, 200, await res.text());
  };
  assert.deepEqual(await lines(), [OFF]);
  await change('cancel');
  assert.deepEqual(await lines(), []);
  await change('retry');
  assert.deepEqual(await lines(), [OFF]);
  assert.deepEqual(lineEvents(), ['message:new', 'message:deleted', 'message:new']);
});

test('closing a request after access changes removes its delivery line after commit', async () => {
  const { closeStoppedAgentWorkInTx, finishStoppedAgentWork } = await import('../src/lib/agent-stopped-work.js');
  const { eventId } = await ask();
  assert.deepEqual(await lines(), [OFF]);
  const stopped = await db.transaction(async tx => {
    await tx.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}'::jsonb
      WHERE org_id = ${org} AND id = ${employeeId}`);
    return closeStoppedAgentWorkInTx(tx, { orgId: org, employeeId });
  });
  try {
    assert.deepEqual(await lines(), [OFF]);
    const { rows } = await db.execute(sql`SELECT status FROM agent_channel_events WHERE org_id = ${org} AND id = ${eventId}`);
    assert.deepEqual(rows, [{ status: 'cancelled' }]);
    await finishStoppedAgentWork(stopped);
    assert.deepEqual(await lines(), []);
  } finally {
    await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{}'::jsonb WHERE id = ${employeeId}`);
  }
});

test('removing an agent from the workspace clears its open lines', async () => {
  await ask();
  assert.deepEqual(await lines(), [OFF]);
  try {
    const response = await app.request(`/members/${agent}`, { method: 'DELETE' });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(await lines(), []);
  } finally {
    await db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${org} AND user_id = ${agent}`);
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${agent}) ON CONFLICT DO NOTHING`);
  }
});

test('deleting an employee removes outstanding lines', async () => {
  await ask();
  const result = await app.request(`/employees/${employeeId}`, { method: 'DELETE' });
  assert.equal(result.status, 200, await result.text());
  assert.deepEqual(await lines(), []);
});
