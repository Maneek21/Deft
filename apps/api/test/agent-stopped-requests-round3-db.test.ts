/**
 * Follow-up stopped-request rules for outside agents (round 3):
 * - send_message refuses calls that name more than one place, and the
 *   stopped-request guard inspects every named place so multi-target calls
 *   cannot bypass a blocked room, thread, or direct message.
 * - record_progress resolves across multiple accepted notices on the same task:
 *   a named request wins, otherwise the task assignment, otherwise the newest
 *   accepted notice.
 * - The cited-message mismatch refusal applies only to a named request or an
 *   active supervised run, never to a request inferred from the target place.
 * - Multiple open requests matching a write place link to the newest when they
 *   all come from the same person, and stay unlinked when different people asked.
 * - Group direct messages follow the per-thread room rule: a colleague's open
 *   request does not reopen another person's stopped thread, and a follow-up in
 *   an unstopped thread stays allowed after that request finishes.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-stopped-requests-round3-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { db, closeDb } from '../src/lib/db.js';
import { loadActionReviewers } from '../src/lib/agent-action-requester.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { CITED_MESSAGE_MISMATCH_ERROR } from '../src/lib/mcp-tools/cited-message.js';
import { REQUEST_HEADER } from '../src/lib/mcp-tools/room-reads.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '';
let maya = '';

const outside = new Hono();
outside.route('/api/agent-channel/v1', agentChannelRoutes);
outside.route('/api/mcp/v1', mcpServerV1Routes);

const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];

const SUPERVISED_CAPS = [
  'single_flight_claims',
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'identity_bound_mcp',
  'wiki_memory_sync_v1',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
];

const AUTONOMOUS_CAPS = [
  ...SUPERVISED_CAPS,
  'autonomous_platform_adapter_v1',
  'accepted_event_rehydration_v1',
];

async function asUser(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rowsOf<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `sr3-${userId}` } as never);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  app.route('/api/members', memberRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/agent', agentRoutes);
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

async function mintChannelKey(employeeId: string) {
  const bearer = `deft_ch_sr3-${randomUUID()}`;
  await db.execute(sql`INSERT INTO agent_channel_tokens (id, org_id, agent_employee_id, name, token_hash, token_prefix, created_by)
    VALUES (${randomUUID()}, ${ws.orgId}, ${employeeId}, 'key', ${await bcrypt.hash(bearer, 4)}, ${bearer.slice(0, 18)}, ${maya})`);
  return bearer;
}

async function mintMcpKey(employeeId: string) {
  const issued = await issueScopedEmployeeMcpToken({
    orgId: ws.orgId,
    employeeId,
    createdBy: maya,
    resourceScopes: ['read:workspace', 'write:workspace', 'read:messages', 'read:wiki', 'read:tasks', 'write:tasks'],
    bcryptRounds: 4,
  });
  return issued.raw;
}

async function callMcp(key: string, name: string, args: Record<string, unknown>, namedEventId?: string) {
  const res = await outside.request('/api/mcp/v1/tools/call', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      ...(namedEventId ? { [REQUEST_HEADER]: namedEventId } : {}),
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function callChannel(key: string, path: string, body?: unknown) {
  const res = await outside.request(`/api/agent-channel/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function claimEvents(key: string, caps = SUPERVISED_CAPS, workerId = 'w1', limit = 50) {
  const res = await callChannel(
    key,
    `events?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=${workerId}&lease_ms=60000&limit=${limit}&capabilities=${caps.join(',')}`,
  );
  assert.equal(res.status, 200);
  return res.body.events as Array<{ id: string; kind: string; source_id: string; claim_token: string }>;
}

async function queueMessage(employeeId: string, spaceId: string, messageId: string) {
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 0,
    data: { messageId, spaceId, orgId: ws.orgId, employeeId, isDM: false, followed: false },
  });
}

async function firstProjectId() {
  await ws.task(maya);
  return (await rowsOf<{ id: string }>(sql`SELECT id FROM projects WHERE org_id = ${ws.orgId} LIMIT 1`))[0]!.id;
}

before(async () => {
  ws = await createAgentAccessWorkspace('Stopped requests round 3');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});

after(async () => {
  for (const table of ['document_versions', 'document_user_settings', 'work_intents', 'org_member_privilege_history']) {
    await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`).catch(() => undefined);
  }
  await ws.drop();
  await closeDb();
});

test('1. send_message refuses multi-target calls and checks every named place against stopped requests', async () => {
  const sam = await ws.person('SamMulti');
  const robin = await ws.agent('RobinMulti', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const other = await ws.room('private', [maya, robin.userId]);
  const dm = await ws.room('dm', [sam, robin.userId]);
  const mcpKey = await mintMcpKey(robin.id);

  const elsewhere = await ws.say(room, maya, 'Unrelated thread in room');
  const far = await ws.say(other, maya, 'Thread in another room');
  for (const place of [room, dm]) {
    const ask = await ws.say(place, sam, 'Sam asks');
    await queueMessage(robin.id, place, ask);
  }
  assert.equal((await callMcp(mcpKey, 'poll_pending_work', { limit: 10 })).status, 200);
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);

  const blockedTargets: Array<[string, Record<string, unknown>, string]> = [
    ['stopped room only', { space_id: room }, 'multi-a'],
    ['stopped room + another thread in it', { space_id: room, thread_id: elsewhere }, 'multi-b'],
    ['stopped room + thread of another room', { space_id: room, thread_id: far }, 'multi-c'],
    ['stopped DM only', { space_id: dm }, 'multi-d'],
    ['stopped DM + thread of another room', { space_id: dm, thread_id: far }, 'multi-e'],
    ['stopped DM user + thread of another room', { user_id: sam, thread_id: far }, 'multi-f'],
  ];
  for (const [label, target, content] of blockedTargets) {
    const res = await callMcp(mcpKey, 'send_message', { target, content });
    assert.equal(res.status, 403, `${label}: ${res.text}`);
    const landed = await rowsOf<{ id: string }>(sql`SELECT id FROM messages WHERE org_id = ${ws.orgId} AND content = ${content}`);
    assert.equal(landed.length, 0, `${label}: must not post anywhere`);
  }

  // Even when neither place is stopped, naming two places at once is refused with a plain sentence
  for (const [label, target, content] of [
    ['unblocked room + thread', { space_id: other, thread_id: far }, 'multi-g'],
    ['unblocked person + thread', { user_id: maya, thread_id: far }, 'multi-h'],
  ] as const) {
    const res = await callMcp(mcpKey, 'send_message', { target, content });
    assert.equal(res.status, 200, `${label}: ${res.text}`);
    assert.equal(res.json?.isError, true, `${label}: must be refused as an error`);
    const text = String(res.json?.content?.[0]?.text ?? '');
    assert.match(text, /only one/i, `${label}: plain error should say to name only one place: ${text}`);
    const landed = await rowsOf<{ id: string }>(sql`SELECT id FROM messages WHERE org_id = ${ws.orgId} AND content = ${content}`);
    assert.equal(landed.length, 0, `${label}: refused call must not post`);
  }

  // Naming the unrelated thread alone succeeds and lands in that thread
  const ok = await callMcp(mcpKey, 'send_message', { target: { thread_id: elsewhere }, content: 'multi-ok' });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(!ok.json?.isError, ok.text);
  const [landed] = await rowsOf<{ space_id: string; parent_id: string | null }>(sql`
    SELECT space_id, parent_id FROM messages WHERE org_id = ${ws.orgId} AND content = 'multi-ok'
  `);
  assert.equal(landed?.space_id, room);
  assert.equal(landed?.parent_id, elsewhere);
});

for (const colleagueKind of ['task.commented', 'task.status_changed'] as const) {
  test(`2${colleagueKind.slice(5, 6)}. record_progress succeeds with accepted assignment and colleague ${colleagueKind}`, async () => {
    const sam = await ws.person(`SamProg_${colleagueKind.slice(5, 6)}`);
    const robin = await ws.agent(`RobinProg_${colleagueKind.slice(5, 6)}`, maya, { preset: 'workspace' });
    const chKey = await mintChannelKey(robin.id);
    const mcpKey = await mintMcpKey(robin.id);
    const task = await ws.task(maya, { assigneeId: robin.userId });

    assert.equal((await callChannel(chKey, `connect?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=p1&capabilities=${AUTONOMOUS_CAPS.join(',')}`)).status, 200);

    const insertNotice = async (kind: string, actor: string) => {
      const id = randomUUID();
      await db.execute(sql`
        INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, payload)
        VALUES (${id}, ${ws.orgId}, ${robin.id}, ${kind}, 'task', ${task}, ${actor}, ${`${kind}:${id}`}, ${JSON.stringify({ task_id: task })}::jsonb)
      `);
      return id;
    };
    const acceptNotice = async (kind: string, eventId: string) => {
      const claimed = (await claimEvents(chKey, AUTONOMOUS_CAPS, 'p1')).find((e) => e.id === eventId);
      if (claimed) {
        assert.equal((await callChannel(chKey, 'accept', { event_id: claimed.id, claim_token: claimed.claim_token })).status, 200);
        return;
      }
      await db.execute(sql`
        UPDATE agent_channel_events
        SET status = 'acknowledged', delivered_at = now(), acked_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL
        WHERE id = ${eventId} AND kind = ${kind}
      `);
    };

    const assignId = await insertNotice('task.assigned', maya);
    await acceptNotice('task.assigned', assignId);

    const beforeColleague = await callMcp(mcpKey, 'record_progress', {
      task_id: task,
      summary: 'Started work',
      status: 'working',
      idempotency_key: `prog-before-${randomUUID()}`,
    });
    assert.equal(beforeColleague.status, 200, beforeColleague.text);
    assert.ok(!beforeColleague.json?.isError, beforeColleague.text);

    const colleagueId = await insertNotice(colleagueKind, sam);
    await acceptNotice(colleagueKind, colleagueId);

    // Unnamed record_progress picks the task assignment over the colleague notice
    const afterUnnamed = await callMcp(mcpKey, 'record_progress', {
      task_id: task,
      summary: 'Continued after colleague notice',
      status: 'working',
      idempotency_key: `prog-unnamed-${randomUUID()}`,
    });
    assert.equal(afterUnnamed.status, 200, afterUnnamed.text);
    assert.ok(!afterUnnamed.json?.isError, afterUnnamed.text);
    const unnamedLogId = JSON.parse(afterUnnamed.json.content[0].text).log_id as string;
    const [unnamedLog] = await rowsOf<{ event_id: string | null }>(sql`
      SELECT metadata->>'channel_event_id' AS event_id FROM agent_cooperative_log WHERE id = ${unnamedLogId}
    `);
    assert.equal(unnamedLog?.event_id, assignId, 'unnamed record_progress prefers the task assignment');

    // Naming the assignment records against the assignment
    const afterNamedAssign = await callMcp(mcpKey, 'record_progress', {
      task_id: task,
      summary: 'Named assignment update',
      status: 'working',
      idempotency_key: `prog-named-assign-${randomUUID()}`,
    }, assignId);
    assert.equal(afterNamedAssign.status, 200, afterNamedAssign.text);
    assert.ok(!afterNamedAssign.json?.isError, afterNamedAssign.text);

    // Naming the colleague notice decides in favor of that notice
    const afterNamedColleague = await callMcp(mcpKey, 'record_progress', {
      task_id: task,
      summary: 'Named colleague notice update',
      status: 'working',
      idempotency_key: `prog-named-colleague-${randomUUID()}`,
    }, colleagueId);
    assert.equal(afterNamedColleague.status, 200, afterNamedColleague.text);
    assert.ok(!afterNamedColleague.json?.isError, afterNamedColleague.text);
    const namedColleagueLogId = JSON.parse(afterNamedColleague.json.content[0].text).log_id as string;
    const [namedColleagueLog] = await rowsOf<{ event_id: string | null }>(sql`
      SELECT metadata->>'channel_event_id' AS event_id FROM agent_cooperative_log WHERE id = ${namedColleagueLogId}
    `);
    assert.equal(namedColleagueLog?.event_id, colleagueId, 'named request overrides default assignment preference');
  });
}

test('2n. record_progress picks the newest accepted colleague notice when no assignment is open', async () => {
  const sam = await ws.person('SamNewest');
  const robin = await ws.agent('RobinNewest', maya, { preset: 'workspace' });
  const mcpKey = await mintMcpKey(robin.id);
  const task = await ws.task(maya, { assigneeId: robin.userId });

  const olderId = randomUUID();
  const newerId = randomUUID();
  await db.execute(sql`
    INSERT INTO agent_channel_events
      (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, delivered_at, acked_at, created_at, payload)
    VALUES
      (${olderId}, ${ws.orgId}, ${robin.id}, 'task.commented', 'task', ${task}, ${maya}, ${`tc-${olderId}`}, 'acknowledged', now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', '{}'::jsonb),
      (${newerId}, ${ws.orgId}, ${robin.id}, 'task.status_changed', 'task', ${task}, ${sam}, ${`ts-${newerId}`}, 'acknowledged', now() - interval '10 seconds', now() - interval '10 seconds', now() - interval '10 seconds', '{}'::jsonb)
  `);

  const res = await callMcp(mcpKey, 'record_progress', {
    task_id: task,
    summary: 'Update without assignment',
    status: 'working',
    idempotency_key: `prog-newest-${randomUUID()}`,
  });
  assert.equal(res.status, 200, res.text);
  assert.ok(!res.json?.isError, res.text);
  const logId = JSON.parse(res.json.content[0].text).log_id as string;
  const [log] = await rowsOf<{ event_id: string | null }>(sql`
    SELECT metadata->>'channel_event_id' AS event_id FROM agent_cooperative_log WHERE id = ${logId}
  `);
  assert.equal(log?.event_id, newerId, 'newest accepted notice wins when no task.assigned is open');
});

test('3. Citing another message of the same conversation succeeds for inferred requests, while named and supervised runs still refuse mismatches', async () => {
  const sam = await ws.person('SamCite');
  const robin = await ws.agent('RobinCite', maya, { preset: 'workspace' });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const project = await firstProjectId();
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  // Thread case: Maya reports bug, Sam asks Robin in thread, Robin cites Maya's root message
  const root = await ws.say(room, maya, 'The invoice page is broken');
  const ask = await ws.say(room, sam, '@Robin make a task of this', root);
  await queueMessage(robin.id, room, ask);
  assert.equal((await callMcp(mcpKey, 'poll_pending_work', { limit: 10 })).status, 200);
  const [askEv] = await rowsOf<{ id: string }>(sql`
    SELECT id FROM agent_channel_events WHERE agent_employee_id = ${robin.id} AND source_id = ${ask}
  `);
  assert.ok(askEv);

  const inferredTask = await callMcp(mcpKey, 'task_create', {
    title: 'Fix invoice page',
    project_id: project,
    source_message_id: root,
  });
  assert.equal(inferredTask.status, 200, inferredTask.text);
  assert.ok(!inferredTask.json?.isError, inferredTask.text);
  const [stored] = await rowsOf<{ id: string }>(sql`
    SELECT id FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Fix invoice page'
  `);
  assert.ok(stored, 'unnamed task citing root message must be stored');

  // Explicitly naming Sam's ask event still enforces the mismatch check
  const namedMismatch = await callMcp(mcpKey, 'task_create', {
    title: 'Named mismatch task',
    project_id: project,
    source_message_id: root,
  }, askEv.id);
  assert.equal(namedMismatch.status, 200, namedMismatch.text);
  assert.equal(namedMismatch.json?.isError, true, namedMismatch.text);
  assert.ok(String(namedMismatch.json?.content?.[0]?.text ?? '').includes(CITED_MESSAGE_MISMATCH_ERROR), namedMismatch.text);

  // Close the room request before the DM sub-case so room readers do not carry into the DM
  await db.execute(sql`
    UPDATE agent_channel_events
    SET status = 'completed', completed_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL
    WHERE id = ${askEv.id}
  `);

  // DM case: citing an earlier DM message while a later DM message is open
  const dm = await ws.room('dm', [sam, robin.userId]);
  const first = await ws.say(dm, sam, 'The logo is wrong on the invoice');
  const second = await ws.say(dm, sam, 'please post what you know about it');
  await queueMessage(robin.id, dm, second);
  assert.equal((await callMcp(mcpKey, 'poll_pending_work', { limit: 10 })).status, 200);

  const dmAnswer = await callMcp(mcpKey, 'send_message', {
    target: { user_id: sam },
    content: 'Here is what I know',
    source_message_id: first,
  });
  assert.equal(dmAnswer.status, 200, dmAnswer.text);
  assert.ok(!dmAnswer.json?.isError, dmAnswer.text);

  // Supervised run still enforces the mismatch check
  const third = await ws.say(dm, sam, 'supervised follow-up');
  await queueMessage(robin.id, dm, third);
  const thirdClaim = (await claimEvents(chKey)).find((e) => e.source_id === third);
  assert.ok(thirdClaim);
  assert.equal(
    (await callChannel(chKey, 'ack', { event_id: thirdClaim.id, state: 'received', claim_token: thirdClaim.claim_token, runtime_request_key: 'run-cite' })).status,
    200,
  );
  const supervisedMismatch = await callMcp(mcpKey, 'send_message', {
    target: { user_id: sam },
    content: 'Supervised mismatch reply',
    source_message_id: first,
  });
  assert.equal(supervisedMismatch.status, 200, supervisedMismatch.text);
  assert.equal(supervisedMismatch.json?.isError, true, supervisedMismatch.text);
  assert.ok(String(supervisedMismatch.json?.content?.[0]?.text ?? '').includes(CITED_MESSAGE_MISMATCH_ERROR), supervisedMismatch.text);
});

test('4. Multiple fitting open requests link to the newest when one person asked, and stay unlinked when different people asked', async () => {
  const sam = await ws.person('SamTwo');
  const robin = await ws.agent('RobinTwo', maya, { preset: 'private', allowed_user_ids: [sam] });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const dm = await ws.room('dm', [sam, robin.userId]);
  const sharedRoom = await ws.room('private', [maya, sam, robin.userId]);
  const project = await firstProjectId();
  const mcpKey = await mintMcpKey(robin.id);

  // Same person: two open requests from Sam in DM (first expired lease, second newer)
  const m1 = await ws.say(dm, sam, 'first question');
  await queueMessage(robin.id, dm, m1);
  assert.equal((await callMcp(mcpKey, 'poll_pending_work', { limit: 10 })).status, 200);
  await db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 minute', created_at = now() - interval '2 minutes' WHERE agent_employee_id = ${robin.id} AND source_id = ${m1}`);

  const m2 = await ws.say(dm, sam, 'second question');
  await queueMessage(robin.id, dm, m2);
  await db.execute(sql`UPDATE agent_channel_events SET status = 'delivered', delivered_at = now(), claimed_at = now(), claim_token = 't', claim_owner = 'w', lease_expires_at = now() + interval '2 minutes' WHERE agent_employee_id = ${robin.id} AND source_id = ${m2}`);
  const [ev2] = await rowsOf<{ id: string }>(sql`SELECT id FROM agent_channel_events WHERE agent_employee_id = ${robin.id} AND source_id = ${m2}`);
  assert.ok(ev2);

  const sameAskerRes = await callMcp(mcpKey, 'task_create', { title: 'Private matter', project_id: project, space_id: dm });
  assert.equal(sameAskerRes.status, 200, sameAskerRes.text);
  const [sameAskerRow] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Private matter'`);
  assert.equal(sameAskerRow?.channel_event_id, ev2.id, 'links to the newest open request when all matching requests share one asker');
  assert.deepEqual((await loadActionReviewers([sameAskerRow])).get(sameAskerRow.id), [sam], 'Sam reviews the linked proposal');

  // Different people: Sam and Maya both have open requests in the same thread -> stays unlinked
  const threadRoot = await ws.say(sharedRoom, maya, 'Thread start');
  const samAsk = await ws.say(sharedRoom, sam, 'Sam asks in thread', threadRoot);
  const mayaAsk = await ws.say(sharedRoom, maya, 'Maya asks in thread', threadRoot);
  await queueMessage(robin.id, sharedRoom, samAsk);
  await queueMessage(robin.id, sharedRoom, mayaAsk);

  const diffAskerRes = await callMcp(mcpKey, 'task_create', { title: 'Shared thread matter', project_id: project, source_message_id: threadRoot });
  assert.equal(diffAskerRes.status, 200, diffAskerRes.text);
  const [diffAskerRow] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Shared thread matter'`);
  assert.equal(diffAskerRow?.channel_event_id, null, 'requests from different askers remain unlinked');

  // When Sam loses access, Sam's linked proposal expires while the unlinked one stays pending
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);
  const states = await rowsOf<{ id: string; approval_status: string }>(sql`
    SELECT id, approval_status FROM agent_actions WHERE id IN (${sameAskerRow.id}, ${diffAskerRow.id})
  `);
  const byId = new Map(states.map((r) => [r.id, r.approval_status]));
  assert.equal(byId.get(sameAskerRow.id), 'expired', 'same-asker linked proposal expires when Sam loses access');
  assert.equal(byId.get(diffAskerRow.id), 'pending', 'unlinked proposal stays pending');
});

test('5. Group direct messages follow the room thread rule, keeping Sam stopped thread closed and Maya own thread open after completion', async () => {
  const sam = await ws.person('SamGroupDm');
  const robin = await ws.agent('RobinGroupDm', maya, { preset: 'private', allowed_user_ids: [sam] });
  const groupDm = await ws.room('group_dm', [maya, sam, robin.userId]);
  const mcpKey = await mintMcpKey(robin.id);

  const samMsg = await ws.say(groupDm, sam, 'Sam asks in group DM');
  await queueMessage(robin.id, groupDm, samMsg);
  const mayaMsg = await ws.say(groupDm, maya, 'Maya asks in group DM');
  await queueMessage(robin.id, groupDm, mayaMsg);

  assert.equal((await callMcp(mcpKey, 'poll_pending_work', { limit: 10 })).status, 200);
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);

  // While Maya's request is still open, Sam's stopped thread stays blocked
  const samStoppedRes = await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'answer to stopped Sam' });
  assert.equal(samStoppedRes.status, 403, samStoppedRes.text);

  // Once Maya's request finishes, a second part of Maya's answer in Maya's own thread is allowed
  await db.execute(sql`
    UPDATE agent_channel_events
    SET status = 'completed', completed_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL
    WHERE agent_employee_id = ${robin.id} AND source_id = ${mayaMsg}
  `);
  const mayaSecondPart = await callMcp(mcpKey, 'send_message', { target: { thread_id: mayaMsg }, content: 'second part for Maya' });
  assert.equal(mayaSecondPart.status, 200, mayaSecondPart.text);
  assert.ok(!mayaSecondPart.json?.isError, mayaSecondPart.text);
  const [mayaRow] = await rowsOf<{ space_id: string; parent_id: string | null }>(sql`
    SELECT space_id, parent_id FROM messages WHERE org_id = ${ws.orgId} AND content = 'second part for Maya'
  `);
  assert.equal(mayaRow?.space_id, groupDm);
  assert.equal(mayaRow?.parent_id, mayaMsg);

  // Top-level message in the group DM is blocked with no open request, and Sam's thread stays blocked
  assert.equal((await callMcp(mcpKey, 'send_message', { target: { space_id: groupDm }, content: 'top blocked' })).status, 403);
  assert.equal((await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'still blocked' })).status, 403);
});
