/**
 * Follow-up stopped-request rules for outside agents:
 * - Unnamed proposals link to an open request only when citing its message or
 *   writing to the place of exactly one open request; unrelated proposals stay
 *   unlinked so admins review them.
 * - Only the stopped request's own thread, direct message, task or document is
 *   blocked for an hour; top-level messages in the same room are blocked only
 *   when no other open request exists in that room; other threads stay free;
 *   open requests count even after their two-minute lease expires.
 * - Room removal and role changes close stopped agent work before room actions
 *   and document suggestions, preventing deadlocks with concurrent access-preset
 *   updates even when an open document suggestion exists.
 * - Taken requests whose asker lost access count as stopped immediately even
 *   before any closing sweep runs and after their lease expires.
 * - Calls naming request B store request B without borrowing run A's
 *   runtime_request_key.
 * - record_progress on a task succeeds when another open authorized request
 *   exists on that task.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-stopped-requests-round2-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { jsonToYDoc } from '@deft/doc-schema';
import * as Y from 'yjs';
import { db, closeDb } from '../src/lib/db.js';
import { loadActionReviewers } from '../src/lib/agent-action-requester.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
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
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `sr2-${userId}` } as never);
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
  const bearer = `deft_ch_sr2-${randomUUID()}`;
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
  return { status: res.status, text };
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
  return res.body.events as Array<{ id: string; source_id: string; claim_token: string }>;
}

async function queueMessage(employeeId: string, spaceId: string, messageId: string) {
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 0,
    data: { messageId, spaceId, orgId: ws.orgId, employeeId, isDM: false, followed: false },
  });
}

async function createSuggestionForSam(robin: { id: string; userId: string }, sam: string, room: string, mcpKey: string) {
  const driveId = randomUUID();
  const docId = randomUUID();
  const blockId = randomUUID();
  const contentJson = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text: 'Original' }] }],
  };
  const yjsState = Buffer.from(Y.encodeStateAsUpdate(jsonToYDoc(contentJson as any)));
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${driveId}, ${ws.orgId}, 'Team', 'private', ${maya})`);
  for (const userId of [maya, sam, robin.userId]) {
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
      VALUES (${randomUUID()}, ${ws.orgId}, ${driveId}, 'user', ${userId}, 'full')`);
  }
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, ydoc_state, revision, created_by)
    VALUES (${docId}, ${ws.orgId}, ${driveId}, 'Spec', ${JSON.stringify(contentJson)}::jsonb, ${yjsState}, 1, ${maya})`);
  const ask = await ws.say(room, sam, 'please edit the spec');
  await queueMessage(robin.id, room, ask);
  const [workItem] = await rowsOf<{ id: string }>(sql`
    SELECT id FROM agent_actions
    WHERE org_id = ${ws.orgId} AND agent_employee_id = ${robin.id} AND action = 'chat_mention' AND message_id = ${ask}
  `);
  assert.ok(workItem, 'chat_mention work item created');
  await callMcp(mcpKey, 'document_get', { document_id: docId });
  const res = await callMcp(mcpKey, 'document_edit', {
    document_id: docId,
    work_item_id: workItem.id,
    summary: 'Update line',
    ops: [{ op: 'replace', block_id: blockId, markdown: 'Changed' }],
  });
  assert.equal(res.status, 200, res.text);
  const parsed = JSON.parse(res.text);
  assert.ok(!parsed.isError, res.text);
  const suggestions = await rowsOf<{ id: string }>(sql`
    SELECT id FROM document_suggestions WHERE org_id = ${ws.orgId} AND document_id = ${docId} AND status = 'pending'
  `);
  assert.equal(suggestions.length, 1, 'pending document suggestion created');
  return { docId, workItemId: workItem.id, ask };
}

before(async () => {
  ws = await createAgentAccessWorkspace('Stopped requests follow-up');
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

test('1. Unnamed proposals link only when the place or cited message matches an open request', async () => {
  const sam = await ws.person('SamLink');
  const robin = await ws.agent('RobinLink', maya, { preset: 'private', allowed_user_ids: [sam] });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const samRoom = await ws.room('private', [sam, robin.userId]);
  const otherRoom = await ws.room('private', [maya, owner, sam, robin.userId]);
  await ws.task(maya);
  const project = (await rowsOf<{ id: string }>(sql`SELECT id FROM projects WHERE org_id = ${ws.orgId} LIMIT 1`))[0]!.id;
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  assert.equal((await callChannel(chKey, `connect?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=auto1&capabilities=${AUTONOMOUS_CAPS.join(',')}`)).status, 200);
  const samMsg = await ws.say(samRoom, sam, 'Robin, what is for lunch?');
  await queueMessage(robin.id, samRoom, samMsg);
  const samEv = (await claimEvents(chKey, AUTONOMOUS_CAPS, 'auto1')).find((e) => e.source_id === samMsg);
  assert.ok(samEv, 'claimed Sam event');
  assert.equal((await callChannel(chKey, 'accept', { event_id: samEv.id, claim_token: samEv.claim_token })).status, 200);
  await db.execute(sql`UPDATE agent_channel_events SET acked_at = now() - interval '5 hours' WHERE id = ${samEv.id}`);

  // Unrelated unnamed task proposal must NOT link to Sam
  const unrelatedTaskRes = await callMcp(mcpKey, 'task_create', { title: 'Board budget review', project_id: project });
  assert.equal(unrelatedTaskRes.status, 200, unrelatedTaskRes.text);
  const [unrelatedTask] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Board budget review'`);
  assert.ok(unrelatedTask);
  assert.equal(unrelatedTask.channel_event_id, null, 'unrelated unnamed task must not link to Sam');
  const unrelatedReviewers = (await loadActionReviewers([unrelatedTask])).get(unrelatedTask.id) ?? [];
  assert.ok(!unrelatedReviewers.includes(sam), 'Sam must not review an unrelated proposal');
  assert.ok(unrelatedReviewers.includes(maya) || unrelatedReviewers.includes(owner), 'admins review unrelated proposals');

  // Unrelated unnamed proposal to another room must NOT link to Sam or be approvable by Sam
  const otherRoomRes = await callMcp(mcpKey, 'request_human_approval', {
    action: 'send_message',
    summary: 'Post update in other room',
    params: { target: { space_id: otherRoom }, content: 'Other-room update' },
  });
  assert.equal(otherRoomRes.status, 200, otherRoomRes.text);
  assert.ok(!JSON.parse(otherRoomRes.text).isError, otherRoomRes.text);
  const [boardPost] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'content' = 'Other-room update'`);
  assert.ok(boardPost);
  assert.equal(boardPost.approval_status, 'pending', 'other-room proposal starts pending');
  assert.equal(boardPost.channel_event_id, null, 'proposal to another room must not link to Sam');
  const samPending = await asUser(sam, 'GET', '/api/agent/actions/pending');
  assert.equal(samPending.status, 200);
  assert.ok(!(samPending.body?.actions ?? []).some((a: any) => a.id === unrelatedTask.id || a.id === boardPost.id), 'Sam sees neither unrelated proposal');
  const samApproveBoard = await asUser(sam, 'POST', `/api/agent/actions/${boardPost.id}/approve`, {});
  assert.notEqual(samApproveBoard.status, 200, 'Sam cannot approve an unrelated room proposal');

  // Unnamed proposal directly into Sam's thread DOES link to Sam
  const samThreadRes = await callMcp(mcpKey, 'request_human_approval', {
    action: 'send_message',
    summary: 'Reply to Sam',
    params: { target: { thread_id: samMsg }, content: 'Lunch is pasta' },
  });
  assert.equal(samThreadRes.status, 200, samThreadRes.text);
  const [samThreadAction] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'content' = 'Lunch is pasta'`);
  assert.ok(samThreadAction);
  assert.equal(samThreadAction.approval_status, 'pending', 'thread proposal starts pending');
  assert.equal(samThreadAction.channel_event_id, samEv.id, 'unnamed proposal in Sam thread links to Sam request');
  const threadReviewers = (await loadActionReviewers([samThreadAction])).get(samThreadAction.id) ?? [];
  assert.deepEqual(threadReviewers, [sam], 'Sam is the reviewer for a proposal into Sam thread');

  // Unnamed task citing Sam's message DOES link to Sam
  const citedTaskRes = await callMcp(mcpKey, 'task_create', { title: 'Order lunch', project_id: project, source_message_id: samMsg });
  assert.equal(citedTaskRes.status, 200, citedTaskRes.text);
  const [citedTask] = await rowsOf<any>(sql`SELECT * FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Order lunch'`);
  assert.ok(citedTask);
  assert.equal(citedTask.channel_event_id, samEv.id, 'unnamed proposal citing Sam message links to Sam request');

  // When Sam loses access, Sam's linked proposals expire while unrelated proposals remain pending
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);
  const afterStates = await rowsOf<{ id: string; approval_status: string }>(sql`
    SELECT id, approval_status FROM agent_actions WHERE id IN (${unrelatedTask.id}, ${samThreadAction.id}, ${citedTask.id})
  `);
  const byId = new Map(afterStates.map((r) => [r.id, r.approval_status]));
  assert.equal(byId.get(unrelatedTask.id), 'pending', 'unrelated proposal stays pending when Sam loses access');
  assert.equal(byId.get(samThreadAction.id), 'expired', 'thread-linked proposal expires when Sam loses access');
  assert.equal(byId.get(citedTask.id), 'expired', 'message-cited proposal expires when Sam loses access');
});

test('2. Only the stopped thread/place is blocked; other threads stay free and expired-lease open requests still count as open', async () => {
  const sam = await ws.person('SamRoom');
  const robin = await ws.agent('RobinRoom', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const mcpKey = await mintMcpKey(robin.id);

  const samMsg = await ws.say(room, sam, 'Sam asks in room');
  await queueMessage(robin.id, room, samMsg);
  const mayaMsg = await ws.say(room, maya, 'Maya asks in room');
  await queueMessage(robin.id, room, mayaMsg);
  const unrelatedThreadMsg = await ws.say(room, maya, 'Separate discussion thread');

  const pulled = await callMcp(mcpKey, 'poll_pending_work', { limit: 10 });
  assert.equal(pulled.status, 200, pulled.text);

  // Sam loses access
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);

  // Simulate three minutes passing without renewing Maya's 2-minute lease
  await db.execute(sql`UPDATE agent_channel_events SET lease_expires_at = now() - interval '1 minute' WHERE agent_employee_id = ${robin.id} AND source_id = ${mayaMsg}`);
  const mayaEv = (await rowsOf<{ id: string }>(sql`SELECT id FROM agent_channel_events WHERE agent_employee_id = ${robin.id} AND source_id = ${mayaMsg}`))[0]!;

  // Maya's answer arrives after 3 minutes (both unnamed and naming Maya's request)
  const lateUnnamed = await callMcp(mcpKey, 'send_message', { target: { thread_id: mayaMsg }, content: 'Answer for Maya after 3m' });
  assert.equal(lateUnnamed.status, 200, lateUnnamed.text);
  const lateNamed = await callMcp(mcpKey, 'send_message', { target: { thread_id: mayaMsg }, content: 'Named answer for Maya after 3m' }, mayaEv.id);
  assert.equal(lateNamed.status, 200, lateNamed.text);

  // Top-level message in the same room succeeds while Maya's request is still open (despite expired lease)
  const topWithMayaOpen = await callMcp(mcpKey, 'send_message', { target: { space_id: room }, content: 'Top-level while Maya open' });
  assert.equal(topWithMayaOpen.status, 200, topWithMayaOpen.text);

  // Sam's stopped thread stays blocked
  const samThreadBlocked = await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'Must stay blocked' });
  assert.equal(samThreadBlocked.status, 403, samThreadBlocked.text);

  // Once Maya's request finishes, a new top-level message in the room is blocked,
  // while another thread of the room remains free
  await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = ${mayaEv.id}`);
  const topBlocked = await callMcp(mcpKey, 'send_message', { target: { space_id: room }, content: 'Top-level blocked with no open req' });
  assert.equal(topBlocked.status, 403, topBlocked.text);
  const otherThreadFree = await callMcp(mcpKey, 'send_message', { target: { thread_id: unrelatedThreadMsg }, content: 'Other thread stays free' });
  assert.equal(otherThreadFree.status, 200, otherThreadFree.text);
  const [otherThreadRow] = await rowsOf<{ space_id: string; parent_id: string | null }>(sql`
    SELECT space_id, parent_id FROM messages WHERE org_id = ${ws.orgId} AND content = 'Other thread stays free'
  `);
  assert.equal(otherThreadRow?.space_id, room, 'other-thread reply lands in the same room');
  assert.equal(otherThreadRow?.parent_id, unrelatedThreadMsg, 'other-thread reply lands in the unrelated thread, not at room top');

  const mayaReplies = await rowsOf<{ content: string }>(sql`SELECT content FROM messages WHERE parent_id = ${mayaMsg}`);
  assert.ok(mayaReplies.some((r) => r.content === 'Answer for Maya after 3m'));
  assert.ok(mayaReplies.some((r) => r.content === 'Named answer for Maya after 3m'));
});

for (const kind of ['room', 'role'] as const) {
  test(`3${kind}. Concurrent access-preset update and ${kind} access change with an open document suggestion follow one lock order without deadlocking`, async () => {
    const sam = await ws.person(`SamLock_${kind}`, kind === 'role' ? 'admin' : 'member');
    const robin = await ws.agent(`RobinLock_${kind}`, maya, { preset: 'private', allowed_user_ids: [sam] });
    await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
    const room = await ws.room('private', [owner, maya, sam, robin.userId]);
    const mcpKey = await mintMcpKey(robin.id);

    await createSuggestionForSam(robin, sam, room, mcpKey);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM agent_channel_events WHERE agent_employee_id = ${robin.id} ORDER BY id FOR UPDATE`);
      await gate;
    });

    await pause(250);
    const presetReq = asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] });
    await pause(500);
    const otherReq = kind === 'room'
      ? asUser(owner, 'DELETE', `/api/spaces/${room}/members/${sam}`)
      : asUser(owner, 'PATCH', `/api/members/${sam}`, { role: 'member' });
    await pause(800);
    release();
    await holder;

    const [presetRes, otherRes] = await Promise.all([presetReq, otherReq]);
    assert.equal(presetRes.status, 200, JSON.stringify(presetRes.body));
    assert.equal(otherRes.status, 200, JSON.stringify(otherRes.body));
  });
}

test('4. Taken request whose asker lost access counts as stopped immediately even unclosed and after lease expiry', async () => {
  const sam = await ws.person('SamUnclosed');
  const robin = await ws.agent('RobinUnclosed', maya, { preset: 'workspace' });
  const mcpKey = await mintMcpKey(robin.id);
  const task = await ws.task(maya, { assigneeId: robin.userId });
  const evId = randomUUID();

  await db.execute(sql`
    INSERT INTO agent_channel_events
      (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, delivered_at, claimed_at, claim_token, claim_owner, lease_expires_at, payload)
    VALUES
      (${evId}, ${ws.orgId}, ${robin.id}, 'task.assigned', 'task', ${task}, ${sam}, ${`t-${evId}`}, 'delivered', now(), now(), 'tok', ${`mcp-manual:${robin.id}`}, now() - interval '1 minute', '{}'::jsonb)
  `);

  // Restrict task directly so no closing step runs yet
  await db.execute(sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: [maya, robin.userId] })}::jsonb WHERE id = ${task}`);

  const writeRes = await callMcp(mcpKey, 'task_update', { task_id: task, patch: { comment: 'late for Sam' } });
  assert.equal(writeRes.status, 403, writeRes.text);
});

test('5. Naming request B while run A is active stores request B without borrowing run A key', async () => {
  const sam = await ws.person('SamNamed');
  const robin = await ws.agent('RobinNamed', maya, { preset: 'workspace' });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const room = await ws.room('private', [maya, sam, robin.userId]);
  await ws.task(maya);
  const project = (await rowsOf<{ id: string }>(sql`SELECT id FROM projects WHERE org_id = ${ws.orgId} LIMIT 1`))[0]!.id;
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  const msgA = await ws.say(room, sam, 'Request A');
  await queueMessage(robin.id, room, msgA);
  const msgB = await ws.say(room, maya, 'Request B');
  await queueMessage(robin.id, room, msgB);

  const events = await claimEvents(chKey);
  const evA = events.find((e) => e.source_id === msgA)!;
  const evB = events.find((e) => e.source_id === msgB)!;
  assert.ok(evA && evB);

  assert.equal(
    (await callChannel(chKey, 'ack', { event_id: evA.id, state: 'received', claim_token: evA.claim_token, runtime_request_key: 'run-of-A' })).status,
    200,
  );

  // Naming B while A is running must record B with NO run-of-A key
  const callB = await callMcp(mcpKey, 'task_create', { title: 'Task for B only', project_id: project }, evB.id);
  assert.equal(callB.status, 200, callB.text);
  const [rowB] = await rowsOf<{ channel_event_id: string | null; runtime_request_key: string | null }>(sql`
    SELECT channel_event_id, runtime_request_key FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Task for B only'
  `);
  assert.equal(rowB?.channel_event_id, evB.id);
  assert.equal(rowB?.runtime_request_key, null);

  // Naming A while A is running keeps A's run key
  const callA = await callMcp(mcpKey, 'task_create', { title: 'Task for A with key', project_id: project }, evA.id);
  assert.equal(callA.status, 200, callA.text);
  const [rowA] = await rowsOf<{ channel_event_id: string | null; runtime_request_key: string | null }>(sql`
    SELECT channel_event_id, runtime_request_key FROM agent_actions WHERE org_id = ${ws.orgId} AND params->>'title' = 'Task for A with key'
  `);
  assert.equal(rowA?.channel_event_id, evA.id);
  assert.equal(rowA?.runtime_request_key, 'run-of-A');
});

test('6. record_progress on a task succeeds when another open authorized request exists on that task', async () => {
  const sam = await ws.person('SamProgress');
  const robin = await ws.agent('RobinProgress', maya, { preset: 'private', allowed_user_ids: [sam] });
  const mcpKey = await mintMcpKey(robin.id);
  const task = await ws.task(maya, { assigneeId: robin.userId });

  // Sam's accepted assignment on task was stopped
  const stoppedEvId = randomUUID();
  await db.execute(sql`
    INSERT INTO agent_channel_events
      (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, delivered_at, acked_at, outcome_at, error, payload)
    VALUES
      (${stoppedEvId}, ${ws.orgId}, ${robin.id}, 'task.assigned', 'task', ${task}, ${sam}, ${`ta-${stoppedEvId}`}, 'cancelled', now(), now(), now(), 'Stopped: the person who asked no longer has access', '{}'::jsonb)
  `);

  // With no other open request on the task, record_progress is blocked (403)
  const blocked = await callMcp(mcpKey, 'record_progress', {
    task_id: task,
    summary: 'Working on task',
    status: 'working',
    idempotency_key: `prog-blocked-${randomUUID()}`,
  });
  assert.equal(blocked.status, 403, blocked.text);

  // Maya has an open accepted task.commented request on the same task -> record_progress succeeds
  const mayaEvId = randomUUID();
  await db.execute(sql`
    INSERT INTO agent_channel_events
      (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, delivered_at, acked_at, created_at, payload)
    VALUES
      (${mayaEvId}, ${ws.orgId}, ${robin.id}, 'task.commented', 'task', ${task}, ${maya}, ${`tc-${mayaEvId}`}, 'acknowledged', now(), now(), now() - interval '1 minute', '{}'::jsonb)
  `);

  const allowed = await callMcp(mcpKey, 'record_progress', {
    task_id: task,
    summary: 'Working on task for Maya',
    status: 'working',
    idempotency_key: `prog-ok-${randomUUID()}`,
  });
  assert.equal(allowed.status, 200, allowed.text);
  assert.ok(!JSON.parse(allowed.text).isError, allowed.text);
});
