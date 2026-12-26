/**
 * Stopped-request rules for outside agents:
 * - Only the stopped request's place (room/thread, task, document) is blocked
 *   from writes for an hour, unless the agent holds another open request there;
 *   reads, other rooms/tasks/documents, check-ins, webhooks and certification go on.
 * - The same rule holds for supervised runs, autonomous /accept requests and
 *   requests fetched via poll_pending_work / fetch_unread, across all write tools;
 *   X-Deft-Channel-Event judges the call by that named request.
 * - document_create and document_comment proposals carry channel_event_id and
 *   close when the asker loses access.
 * - Approved document edits (beforeWrite) and document comment replies check
 *   the asker's access inside the write itself.
 * - Concurrent access-preset changes, member removals and /ack settlements
 *   follow one lock order without deadlocking.
 * - Large access changes close at most one batch and hand the rest to an
 *   immediate sweep job; notices are written after commit.
 * - Edge cases: archived public rooms wait instead of cancelling; stopped
 *   requests cannot be manually retried (409); pre-version requests with no
 *   recorded asker close quietly.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-stopped-requests-db.test.ts
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { jsonToYDoc } from '@deft/doc-schema';
import * as Y from 'yjs';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, closeDb } from '../src/lib/db.js';
import { closeStoppedAgentWorkInTx, finishStoppedAgentWork, sweepStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { applySuggestion, _setSuggestionApplyInWriteHookForTest } from '../src/lib/document-suggestions.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { REQUEST_HEADER } from '../src/lib/mcp-tools/room-reads.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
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
outside.route('/api/mcp/hermes/v1', mcpServerV1Routes);

const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
const one = async <T>(query: SQL) => (await rowsOf<T>(query))[0];

const SUPERVISED_CAPS = [
  'single_flight_claims',
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'identity_bound_mcp',
  'wiki_memory_sync_v1',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
].join(',');

const AUTONOMOUS_CAPS = [
  SUPERVISED_CAPS,
  'autonomous_platform_adapter_v1',
  'accepted_event_rehydration_v1',
].join(',');

async function asUser(userId: string, method: string, path: string, body?: unknown) {
  const role = (await one<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `stopped-req-${userId}` } as never);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  app.route('/api/members', memberRoutes);
  app.route('/api/spaces', spaceRoutes);
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> | null };
}

async function mintChannelKey(employeeId: string) {
  const bearer = `deft_ch_sr-${randomUUID()}`;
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

async function callMcp(
  bearer: string,
  name: string,
  args: Record<string, unknown>,
  opts: { basePath?: string; headers?: Record<string, string>; jsonRpc?: boolean } = {},
) {
  const basePath = opts.basePath ?? '/api/mcp/v1';
  const url = opts.jsonRpc ? basePath : `${basePath}/tools/call`;
  const payload = opts.jsonRpc
    ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
    : { name, arguments: args };
  const res = await outside.request(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) as Record<string, any> : null };
}

async function pollChannel(chKey: string, caps = SUPERVISED_CAPS, workerId = 'w1') {
  const res = await outside.request(
    `/api/agent-channel/v1/events?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=${workerId}&lease_ms=60000&limit=50&capabilities=${caps}`,
    { headers: { authorization: `Bearer ${chKey}` } },
  );
  assert.equal(res.status, 200);
  return ((await res.json()) as { events: Array<{ id: string; source_id: string; claim_token: string }> }).events;
}

async function queueMessageForAgent(employeeId: string, spaceId: string, messageId: string) {
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 0,
    data: { messageId, spaceId, orgId: ws.orgId, employeeId, isDM: false, followed: false },
  });
}

async function makeEditableDoc(author: string, editors: string[], text = 'Original line') {
  const driveId = randomUUID();
  const docId = randomUUID();
  const blockId = randomUUID();
  const contentJson = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text }] }],
  };
  const ydoc = jsonToYDoc(contentJson as any);
  const yjsState = Buffer.from(Y.encodeStateAsUpdate(ydoc));
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by)
    VALUES (${driveId}, ${ws.orgId}, 'Team Drive', 'private', ${author})`);
  for (const userId of editors) {
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
      VALUES (${randomUUID()}, ${ws.orgId}, ${driveId}, 'user', ${userId}, 'full')`);
  }
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, ydoc_state, revision, created_by)
    VALUES (${docId}, ${ws.orgId}, ${driveId}, 'Spec', ${JSON.stringify(contentJson)}::jsonb, ${yjsState}, 1, ${author})`);
  return { driveId, docId, blockId };
}

before(async () => {
  ws = await createAgentAccessWorkspace('Stopped request rules');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});

beforeEach(() => {
  _setSuggestionApplyInWriteHookForTest(null);
});

after(async () => {
  _setSuggestionApplyInWriteHookForTest(null);
  for (const table of ['document_versions', 'document_user_settings', 'work_intents', 'org_member_privilege_history']) {
    await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`).catch(() => undefined);
  }
  await ws.drop();
  await closeDb();
});

test('1. Only the stopped request place is blocked for 1h; reads, other rooms/tasks/docs, other open requests and system work keep going', async () => {
  const sam = await ws.person('Sam1');
  const robin = await ws.agent('Robin1', maya, { preset: 'private', allowed_user_ids: [sam] });
  const roomA = await ws.room('private', [maya, sam, owner, robin.userId]);
  const roomB = await ws.room('private', [maya, owner, robin.userId]);
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  // Sam starts a supervised run in roomA
  const samMsg = await ws.say(roomA, sam, 'Sam asks Robin in roomA');
  await queueMessageForAgent(robin.id, roomA, samMsg);
  const polled = await pollChannel(chKey);
  const samEv = polled.find((e) => e.source_id === samMsg);
  assert.ok(samEv, 'claimed Sam event');

  const ackRes = await outside.request('/api/agent-channel/v1/ack', {
    method: 'POST',
    headers: { authorization: `Bearer ${chKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: samEv.id, state: 'received', claim_token: samEv.claim_token, runtime_request_key: `run-${randomUUID()}` }),
  });
  assert.equal(ackRes.status, 200);

  // Sam loses access to Robin
  const preset = await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] });
  assert.equal(preset.status, 200);

  // Reads keep working
  const queryRes = await callMcp(mcpKey, 'task_query', {});
  assert.equal(queryRes.status, 200, queryRes.text);
  const pollWorkRes = await callMcp(mcpKey, 'poll_pending_work', {});
  assert.equal(pollWorkRes.status, 200, pollWorkRes.text);

  // Writing into Sam's stopped room/thread is refused (403)
  const roomWrite = await callMcp(mcpKey, 'send_message', { target: { space_id: roomA }, content: 'late to roomA' });
  assert.equal(roomWrite.status, 403, roomWrite.text);
  const threadWrite = await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'late to Sam thread' });
  assert.equal(threadWrite.status, 403, threadWrite.text);
  const postWrite = await callMcp(mcpKey, 'message_post', { space_id: roomA, content: 'late message_post' });
  assert.equal(postWrite.status, 403, postWrite.text);

  // Writing into a DIFFERENT room succeeds (heartbeats / other rooms keep working)
  const otherRoomWrite = await callMcp(mcpKey, 'send_message', { target: { space_id: roomB }, content: 'update for roomB' });
  assert.equal(otherRoomWrite.status, 200, otherRoomWrite.text);
  assert.ok(!otherRoomWrite.json?.isError, otherRoomWrite.text);

  // Maya asks Robin in roomA (new thread): Robin holds an open request from roomA
  const mayaMsg = await ws.say(roomA, maya, 'Maya asks Robin in roomA');
  await queueMessageForAgent(robin.id, roomA, mayaMsg);
  const mayaPolled = await pollChannel(chKey);
  const mayaEv = mayaPolled.find((e) => e.source_id === mayaMsg);
  assert.ok(mayaEv, 'claimed Maya event');

  // Writing into Maya's thread and top-level roomA is now allowed; Sam's stopped thread stays blocked!
  const mayaThreadWrite = await callMcp(mcpKey, 'send_message', { target: { thread_id: mayaMsg }, content: 'reply to Maya' });
  assert.equal(mayaThreadWrite.status, 200, mayaThreadWrite.text);
  assert.ok(!mayaThreadWrite.json?.isError, mayaThreadWrite.text);
  const stillBlockedSamThread = await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'must still not write to Sam thread' });
  assert.equal(stillBlockedSamThread.status, 403, stillBlockedSamThread.text);

  // Complete Maya's request, then age Sam's stopped request past 1 hour: roomA unblocks
  await db.execute(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now(), claim_token = NULL, claim_owner = NULL, claimed_at = NULL, lease_expires_at = NULL WHERE id = ${mayaEv.id}`);
  await db.execute(sql`UPDATE agent_channel_events SET outcome_at = now() - interval '61 minutes' WHERE id = ${samEv.id}`);
  const afterHourWrite = await callMcp(mcpKey, 'send_message', { target: { space_id: roomA }, content: 'heartbeat after 1h' });
  assert.equal(afterHourWrite.status, 200, afterHourWrite.text);
  assert.ok(!afterHourWrite.json?.isError, afterHourWrite.text);
});

test('2. Autonomous /accept, pull-mode fetch_unread/poll_pending_work, task/doc targets, and X-Deft-Channel-Event all obey the same rule', async () => {
  const sam = await ws.person('Sam2');
  const robin = await ws.agent('Robin2', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, owner, robin.userId]);
  const otherRoom = await ws.room('private', [maya, owner, robin.userId]);
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  // 2a: Autonomous /accept
  const connectRes = await outside.request(
    `/api/agent-channel/v1/connect?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=auto2&capabilities=${AUTONOMOUS_CAPS}`,
    { headers: { authorization: `Bearer ${chKey}` } },
  );
  assert.equal(connectRes.status, 200);

  const samMsg = await ws.say(room, sam, 'Autonomous request');
  await queueMessageForAgent(robin.id, room, samMsg);
  const ev = (await pollChannel(chKey, AUTONOMOUS_CAPS, 'auto2')).find((e) => e.source_id === samMsg);
  assert.ok(ev);
  const acceptRes = await outside.request('/api/agent-channel/v1/accept', {
    method: 'POST',
    headers: { authorization: `Bearer ${chKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: ev.id, claim_token: ev.claim_token }),
  });
  assert.equal(acceptRes.status, 200);

  // Sam loses access
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);

  // Both /api/mcp/v1 send_message and /api/mcp/hermes/v1 message_post into Sam's thread/room are 403
  assert.equal((await callMcp(mcpKey, 'send_message', { target: { thread_id: samMsg }, content: 'blocked auto v1' }, { basePath: '/api/mcp/v1' })).status, 403);
  assert.equal((await callMcp(mcpKey, 'message_post', { space_id: room, parent_id: samMsg, content: 'blocked auto hermes' }, { basePath: '/api/mcp/hermes/v1' })).status, 403);
  assert.equal((await callMcp(mcpKey, 'send_message', { target: { space_id: room }, content: 'blocked jsonrpc' }, { jsonRpc: true })).status, 403);
  // Another room still succeeds
  const okOther = await callMcp(mcpKey, 'send_message', { target: { space_id: otherRoom }, content: 'ok other room' });
  assert.equal(okOther.status, 200, okOther.text);

  // X-Deft-Channel-Event naming the stopped event refuses even reads and writes to another room
  assert.equal((await callMcp(mcpKey, 'task_query', {}, { headers: { [REQUEST_HEADER]: ev.id } })).status, 403);
  assert.equal((await callMcp(mcpKey, 'send_message', { target: { space_id: otherRoom }, content: 'for stopped ev' }, { headers: { [REQUEST_HEADER]: ev.id } })).status, 403);

  // X-Deft-Channel-Event naming an open authorized request from Maya in the SAME room allows writing there
  const mayaMsg = await ws.say(room, maya, 'Maya open request');
  await queueMessageForAgent(robin.id, room, mayaMsg);
  const mayaEv = (await pollChannel(chKey, AUTONOMOUS_CAPS, 'auto2')).find((e) => e.source_id === mayaMsg);
  assert.ok(mayaEv);
  const namedOk = await callMcp(
    mcpKey,
    'send_message',
    { target: { space_id: room }, content: 'for Maya named' },
    { headers: { [REQUEST_HEADER]: mayaEv.id } },
  );
  assert.equal(namedOk.status, 200, namedOk.text);
  assert.ok(!namedOk.json?.isError, namedOk.text);

  // 2b: Manual pull (fetch_unread / poll_pending_work) + task & document targets
  const sam2 = await ws.person('Sam2b');
  const robin2 = await ws.agent('Robin2b', maya, { preset: 'private', allowed_user_ids: [sam2] });
  const pullRoom = await ws.room('private', [maya, sam2, robin2.userId]);
  const mcpKey2 = await mintMcpKey(robin2.id);
  const pullMsg = await ws.say(pullRoom, sam2, 'Please help via pull');
  await queueMessageForAgent(robin2.id, pullRoom, pullMsg);
  const fetched = await callMcp(mcpKey2, 'poll_pending_work', { limit: 10 });
  assert.equal(fetched.status, 200, fetched.text);
  // Sam2 loses access
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin2.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);
  // Writing to pullRoom is blocked (403); reads still pass
  assert.equal((await callMcp(mcpKey2, 'send_message', { target: { space_id: pullRoom }, content: 'blocked pull' })).status, 403);
  assert.equal((await callMcp(mcpKey2, 'task_query', {})).status, 200);

  // Task target & document target
  const task1 = await ws.task(sam2, { assigneeId: robin2.userId });
  const task2 = await ws.task(maya, { assigneeId: robin2.userId });
  const doc1 = await ws.commentedDocument(sam2, [maya, sam2, robin2.userId]);
  const doc2 = await ws.commentedDocument(maya, [maya, robin2.userId]);
  await db.execute(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, delivered_at, outcome_at, error)
    VALUES
      (${randomUUID()}, ${ws.orgId}, ${robin2.id}, 'task.assigned', 'task', ${task1}, ${sam2}, ${`t1-${randomUUID()}`}, 'cancelled', now(), now(), 'Stopped: the person who asked no longer has access'),
      (${randomUUID()}, ${ws.orgId}, ${robin2.id}, 'document.commented', 'document_comment', ${doc1.commentId}, ${sam2}, ${`d1-${randomUUID()}`}, 'cancelled', now(), now(), 'Stopped: the person who asked no longer has access')`);

  assert.equal((await callMcp(mcpKey2, 'task_update', { task_id: task1, patch: { comment: 'late on task1' } })).status, 403);
  const task2Res = await callMcp(mcpKey2, 'task_update', { task_id: task2, patch: { comment: 'ok on task2' } });
  assert.equal(task2Res.status, 200, task2Res.text);
  assert.equal((await callMcp(mcpKey2, 'document_comment', { document_id: doc1.documentId, body_markdown: 'late on doc1', idempotency_key: `c1-${randomUUID()}` })).status, 403);
  const doc2Res = await callMcp(mcpKey2, 'document_comment', { document_id: doc2.documentId, body_markdown: 'ok on doc2', idempotency_key: `c2-${randomUUID()}` });
  assert.equal(doc2Res.status, 200, doc2Res.text);
});

test('3. document_create and document_comment proposals carry channel_event_id and expire when the asker loses access', async () => {
  const sam = await ws.person('Sam3');
  const robin = await ws.agent('Robin3', maya, { preset: 'private', allowed_user_ids: [sam] });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const { driveId, documentId } = await ws.commentedDocument(maya, [maya, sam, robin.userId]);
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const chKey = await mintChannelKey(robin.id);
  const mcpKey = await mintMcpKey(robin.id);

  // Supervised run
  const msg1 = await ws.say(room, sam, 'create doc and comment');
  await queueMessageForAgent(robin.id, room, msg1);
  const ev1 = (await pollChannel(chKey)).find((e) => e.source_id === msg1);
  assert.ok(ev1);
  assert.equal((await outside.request('/api/agent-channel/v1/ack', {
    method: 'POST',
    headers: { authorization: `Bearer ${chKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: ev1.id, state: 'received', claim_token: ev1.claim_token, runtime_request_key: `run-${randomUUID()}` }),
  })).status, 200);

  const created = await callMcp(mcpKey, 'document_create', { drive_id: driveId, title: 'Proposal doc', markdown: 'draft body', idempotency_key: `dc-${randomUUID()}` });
  assert.equal(created.status, 200, created.text);
  const createApprovalId = JSON.parse(created.json!.content[0].text).approval_id as string;
  assert.ok(createApprovalId);

  const commented = await callMcp(mcpKey, 'document_comment', { document_id: documentId, body_markdown: 'secret comment draft', idempotency_key: `dm-${randomUUID()}` });
  assert.equal(commented.status, 200, commented.text);
  const commentApprovalId = JSON.parse(commented.json!.content[0].text).approval_id as string;
  assert.ok(commentApprovalId);

  // Both actions carry channel_event_id = ev1.id
  const beforeRows = await rowsOf<{ id: string; channel_event_id: string | null }>(
    sql`SELECT id, channel_event_id FROM agent_actions WHERE id IN (${createApprovalId}, ${commentApprovalId})`,
  );
  assert.equal(beforeRows.length, 2);
  for (const row of beforeRows) assert.equal(row.channel_event_id, ev1.id);

  // Sam loses access: both proposals expire with the request
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);
  const afterRows = await rowsOf<{ id: string; approval_status: string }>(
    sql`SELECT id, approval_status FROM agent_actions WHERE id IN (${createApprovalId}, ${commentApprovalId})`,
  );
  for (const row of afterRows) assert.equal(row.approval_status, 'expired', `action ${row.id} should expire`);
});

test('4. Approved document edit (beforeWrite) and document comment reply re-check asker access inside the write', async () => {
  // 4a: Approved document edit — Sam loses access to Robin right inside beforeWrite
  const sam = await ws.person('Sam4');
  const robin = await ws.agent('Robin4', maya, { preset: 'private', allowed_user_ids: [sam] });
  await db.execute(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${robin.id}`);
  const { docId, blockId } = await makeEditableDoc(maya, [maya, sam, robin.userId], 'Keep this original');
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const mcpKey = await mintMcpKey(robin.id);

  const askMsg = await ws.say(room, sam, 'please edit the spec');
  await queueMessageForAgent(robin.id, room, askMsg);
  const [workItem] = await rowsOf<{ id: string }>(sql`SELECT id FROM agent_actions WHERE org_id = ${ws.orgId} AND agent_employee_id = ${robin.id} AND action = 'chat_mention' AND message_id = ${askMsg}`);
  assert.ok(workItem, 'work item queued');

  await callMcp(mcpKey, 'document_get', { document_id: docId });
  const editRes = await callMcp(mcpKey, 'document_edit', {
    document_id: docId,
    work_item_id: workItem.id,
    summary: 'Update line',
    ops: [{ op: 'replace', block_id: blockId, markdown: 'Changed after loss' }],
  });
  assert.equal(editRes.status, 200, editRes.text);
  const editBody = JSON.parse(editRes.json!.content[0].text) as { landing: string };
  assert.equal(editBody.landing, 'suggest', editRes.text);
  // The review id belongs to the asker's document, not the employee's tool response.
  const suggestions = await rowsOf<{ id: string }>(sql`SELECT id FROM document_suggestions
    WHERE org_id = ${ws.orgId} AND document_id = ${docId} AND asker_user_id = ${sam} AND status = 'pending'`);
  assert.equal(suggestions.length, 1, 'Sam has one pending suggestion for this document');

  let hooked = 0;
  _setSuggestionApplyInWriteHookForTest(async () => {
    hooked += 1;
    // Asker loses access to the agent right before the write transaction commits
    await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}'::jsonb WHERE id = ${robin.id}`);
  });

  await assert.rejects(
    applySuggestion({ orgId: ws.orgId, suggestionId: suggestions[0]!.id, userId: sam, blockIds: 'all' }),
    (err: any) => err?.status === 409,
  );
  _setSuggestionApplyInWriteHookForTest(null);
  assert.equal(hooked, 1, 'beforeWrite hook ran');
  const [docAfter] = await rowsOf<{ content_json: any; revision: number }>(sql`SELECT content_json, revision::int AS revision FROM documents WHERE org_id = ${ws.orgId} AND id = ${docId}`);
  assert.equal(docAfter!.revision, 1, 'document revision must remain unchanged');
  assert.ok(JSON.stringify(docAfter!.content_json).includes('Keep this original'));
  assert.ok(!JSON.stringify(docAfter!.content_json).includes('Changed after loss'));

  // 4b: Document comment reply — asker loses access right before INSERT INTO document_comment_replies
  const sam4b = await ws.person('Sam4b');
  const robin4b = await ws.agent('Robin4b', maya, { preset: 'private', allowed_user_ids: [sam4b] });
  const chKey4b = await mintChannelKey(robin4b.id);
  const doc4b = await ws.commentedDocument(sam4b, [maya, sam4b, robin4b.userId]);
  const commentEvId = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, status, payload)
    VALUES (${commentEvId}, ${ws.orgId}, ${robin4b.id}, 'document.commented', 'document_comment', ${doc4b.commentId}, ${sam4b}, ${`dc-${randomUUID()}`}, 'pending',
      ${JSON.stringify({ document_id: doc4b.documentId, comment_id: doc4b.commentId })}::jsonb)`);

  const claimed = (await pollChannel(chKey4b)).find((e) => e.id === commentEvId);
  assert.ok(claimed, 'claimed document.commented event');
  const runKey = `run-${randomUUID()}`;
  assert.equal((await outside.request('/api/agent-channel/v1/ack', {
    method: 'POST',
    headers: { authorization: `Bearer ${chKey4b}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_id: commentEvId, claim_token: claimed.claim_token, state: 'received', runtime_request_key: runKey }),
  })).status, 200);

  // Intercept tx.execute / tx.insert inside db.transaction right before document_comment_replies write
  const origTx = db.transaction.bind(db);
  let intercepted = 0;
  (db as any).transaction = async (cb: any, ...rest: any[]) => origTx(async (tx: any) => {
    const origExec = tx.execute.bind(tx);
    const origInsert = tx.insert.bind(tx);
    tx.execute = async (query: any, ...qrest: any[]) => {
      const sqlText = new PgDialect().sqlToQuery(query).sql;
      if (/insert into document_comment_replies/i.test(sqlText) && intercepted === 0) {
        intercepted += 1;
        await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}'::jsonb WHERE id = ${robin4b.id}`);
      }
      return origExec(query, ...qrest);
    };
    tx.insert = (table: any) => {
      const builder = origInsert(table);
      if (table === (builder as any)?.table || String(table?.[Symbol.for('drizzle:Name')] ?? '') === 'document_comment_replies') {
        const origValues = builder.values.bind(builder);
        builder.values = (vals: any) => {
          if (intercepted === 0) {
            intercepted += 1;
            const inner = origValues(vals);
            const origThen = inner.then.bind(inner);
            inner.then = (resolve: any, reject: any) =>
              db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}'::jsonb WHERE id = ${robin4b.id}`)
                .then(() => origThen(resolve, reject), reject);
            return inner;
          }
          return origValues(vals);
        };
      }
      return builder;
    };
    return cb(tx);
  }, ...rest);

  try {
    const replyRes = await outside.request('/api/agent-channel/v1/reply', {
      method: 'POST',
      headers: { authorization: `Bearer ${chKey4b}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        event_id: commentEvId,
        claim_token: claimed.claim_token,
        runtime_request_key: runKey,
        content: 'must not land after asker lost access',
        idempotency_key: randomUUID(),
      }),
    });
    assert.equal(intercepted, 1, 'revoked access right before document_comment_replies write');
    assert.notEqual(replyRes.status, 200, await replyRes.text());
    const replies = await rowsOf<{ id: string }>(sql`SELECT id FROM document_comment_replies WHERE comment_id = ${doc4b.commentId}`);
    assert.equal(replies.length, 0, 'no reply row written');
  } finally {
    (db as any).transaction = origTx;
  }
});

test('5. Concurrent member removal, access-preset change and /ack settlement follow one lock order with zero deadlocks', async () => {
  for (let round = 0; round < 10; round += 1) {
    const lena = await ws.person(`LenaLock-${round}`, 'member');
    const robin = await ws.agent(`RobinLock-${round}`, lena, { preset: 'workspace' });
    const room = await ws.room('public', [owner, maya, lena, robin.userId]);
    const chKey = await mintChannelKey(robin.id);

    // Mix of claimed and unclaimed open requests
    const claimedIds: Array<{ id: string; claim: string; runKey: string }> = [];
    for (let j = 0; j < 6; j += 1) {
      const msgId = await ws.say(room, lena, `lock-${round}-${j}`);
      const evId = randomUUID();
      const isClaimed = j < 3;
      const claim = isClaimed ? `ct-${round}-${j}` : null;
      await db.execute(sql`INSERT INTO agent_channel_events
        (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, claim_token, claim_owner, claimed_at, lease_expires_at, payload)
        VALUES (${evId}, ${ws.orgId}, ${robin.id}, 'message.created', 'message', ${msgId}, ${room}, ${lena}, ${`message:${msgId}:employee:${robin.id}`},
          ${isClaimed ? 'acknowledged' : 'pending'}, ${claim}, ${isClaimed ? 'w' : null}, ${isClaimed ? sql`now()` : null}, ${isClaimed ? sql`now() + interval '5 minutes'` : null}, '{}'::jsonb)`);
      if (isClaimed) claimedIds.push({ id: evId, claim: claim!, runKey: `rk-${round}-${j}` });
    }

    const ackCall = outside.request('/api/agent-channel/v1/ack', {
      method: 'POST',
      headers: { authorization: `Bearer ${chKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        event_id: claimedIds[0]!.id,
        claim_token: claimedIds[0]!.claim,
        runtime_request_key: claimedIds[0]!.runKey,
        state: 'completed',
      }),
    });

    const [delRes, presetRes, ackRes] = await Promise.all([
      asUser(owner, 'DELETE', `/api/members/${lena}`, {}),
      asUser(maya, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] }),
      ackCall,
    ]);

    assert.equal(delRes.status, 200, `round ${round} DELETE: ${JSON.stringify(delRes.body)}`);
    assert.ok(presetRes.status < 500, `round ${round} PUT access-preset returned ${presetRes.status}: ${JSON.stringify(presetRes.body)}`);
    assert.ok(ackRes.status < 500, `round ${round} POST /ack returned ${ackRes.status}`);
  }
});

test('6. Access change closes at most one batch (500) and hands the rest to an immediate sweep job; notices stay out of the transaction', async () => {
  const sam = await ws.person('SamBatch');
  const robin = await ws.agent('RobinBatch', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, robin.userId]);

  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content)
    SELECT 'bmsg-' || ${robin.id} || '-' || n, ${ws.orgId}, ${room}, ${sam}, 'batch request'
    FROM generate_series(1, 520) n`);
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key)
    SELECT 'bev-' || m.id, m.org_id, ${robin.id}, 'message.created', 'message', m.id, m.space_id, m.user_id, m.id
    FROM messages m WHERE m.org_id = ${ws.orgId} AND m.space_id = ${room}`);

  const saved = await asUser(owner, 'PUT', `/api/agent-employees/${robin.id}/access-preset`, { preset: 'private', allowed_user_ids: [] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body!.preview.requests_stopped, 500, 'bounded to one batch of 500 in the HTTP request');

  const [remaining] = await rowsOf<{ n: string }>(sql`SELECT count(*) AS n FROM agent_channel_events WHERE agent_employee_id = ${robin.id} AND status = 'pending'`);
  assert.equal(Number(remaining!.n), 20, '20 left for the immediate sweep');

  const jobs = await rowsOf<{ name: string; status: string; run_at: Date }>(
    sql`SELECT name, status, run_at FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'stopped-agent-work-sweep' AND status = 'pending'`,
  );
  assert.ok(jobs.length >= 1, 'an immediate stopped-agent-work-sweep job was enqueued');

  // Running the sweep drains the remaining 20
  const drained = await sweepStoppedAgentWork({ orgId: ws.orgId });
  assert.ok(drained >= 20);
  const [afterSweep] = await rowsOf<{ n: string }>(sql`SELECT count(*) AS n FROM agent_channel_events WHERE agent_employee_id = ${robin.id} AND status = 'pending'`);
  assert.equal(Number(afterSweep!.n), 0);

  // Also verify closeStoppedAgentWorkInTx writes zero notification rows inside the tx (only finishStoppedAgentWork writes them)
  const pat = await ws.person('PatNotice');
  const robin2 = await ws.agent('RobinNotice', maya, { preset: 'private' });
  const room2 = await ws.room('private', [maya, pat, robin2.userId]);
  const msg2 = await ws.say(room2, pat, 'notice timing');
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key)
    VALUES (${randomUUID()}, ${ws.orgId}, ${robin2.id}, 'message.created', 'message', ${msg2}, ${room2}, ${pat}, ${`nt-${randomUUID()}`})`);
  const work = await db.transaction(async (tx) => {
    const w = await closeStoppedAgentWorkInTx(tx, { orgId: ws.orgId, employeeId: robin2.id });
    const [inTxNotices] = (await tx.execute(sql`SELECT count(*) AS n FROM notifications WHERE org_id = ${ws.orgId} AND user_id = ${pat}`)).rows as Array<{ n: string }>;
    assert.equal(Number(inTxNotices!.n), 0, 'notifications must not be written inside the transaction');
    return w;
  });
  await finishStoppedAgentWork(work);
  const [afterCommitNotices] = await rowsOf<{ n: string }>(sql`SELECT count(*) AS n FROM notifications WHERE org_id = ${ws.orgId} AND user_id = ${pat}`);
  assert.equal(Number(afterCommitNotices!.n), 1, 'notification written after commit');
});

test('7. Archived public room waits, stopped request cannot be retried manually (409), and pre-version unknown-asker request closes quietly', async () => {
  // 7a: Archived public room waits (does NOT cancel on sweep) and resumes on unarchive
  const sam = await ws.person('Sam7', 'member');
  const robin = await ws.agent('Robin7', maya, { preset: 'workspace' });
  const chKey = await mintChannelKey(robin.id);
  const pubRoom = await ws.room('public', [owner, robin.userId]); // Sam is an unjoined workspace member
  const pubMsg = await ws.say(pubRoom, sam, 'question in public room');
  const pubEvId = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, payload)
    VALUES (${pubEvId}, ${ws.orgId}, ${robin.id}, 'message.created', 'message', ${pubMsg}, ${pubRoom}, ${sam}, ${`pub-${randomUUID()}`}, 'pending', '{}'::jsonb)`);

  assert.equal((await asUser(owner, 'DELETE', `/api/spaces/${pubRoom}`)).status, 200);
  await sweepStoppedAgentWork({ orgId: ws.orgId });
  const [duringArchive] = await rowsOf<{ status: string }>(sql`SELECT status FROM agent_channel_events WHERE id = ${pubEvId}`);
  assert.equal(duringArchive!.status, 'pending', 'archived public room request waits instead of cancelling');
  assert.deepEqual(await pollChannel(chKey), [], 'cannot be claimed while archived');

  await db.execute(sql`UPDATE spaces SET is_archived = false WHERE id = ${pubRoom}`);
  const claimedAfterUnarchive = await pollChannel(chKey);
  assert.ok(claimedAfterUnarchive.some((e) => e.id === pubEvId), 'claimed once public room is unarchived');

  // 7b: Stopped request cannot be sent again by hand (409), even after access is restored
  const robin7b = await ws.agent('Robin7b', maya, { preset: 'private', allowed_user_ids: [sam] });
  const privRoom = await ws.room('private', [maya, sam, robin7b.userId]);
  const privMsg = await ws.say(privRoom, sam, 'stopped then retried');
  const stoppedEvId = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, payload)
    VALUES (${stoppedEvId}, ${ws.orgId}, ${robin7b.id}, 'message.created', 'message', ${privMsg}, ${privRoom}, ${sam}, ${`st-${randomUUID()}`}, 'pending', '{}'::jsonb)`);
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin7b.id}/access-preset`, { preset: 'private', allowed_user_ids: [] })).status, 200);

  const retryWhileLost = await asUser(owner, 'POST', `/api/agent-employees/${robin7b.id}/channel-events/${stoppedEvId}/retry`);
  assert.equal(retryWhileLost.status, 409, JSON.stringify(retryWhileLost.body));
  // Even after restoring Sam's access, a stopped request cannot be sent again
  assert.equal((await asUser(owner, 'PUT', `/api/agent-employees/${robin7b.id}/access-preset`, { preset: 'workspace' })).status, 200);
  const retryAfterRestore = await asUser(owner, 'POST', `/api/agent-employees/${robin7b.id}/channel-events/${stoppedEvId}/retry`);
  assert.equal(retryAfterRestore.status, 409, JSON.stringify(retryAfterRestore.body));
  const [stillCancelled] = await rowsOf<{ status: string }>(sql`SELECT status FROM agent_channel_events WHERE id = ${stoppedEvId}`);
  assert.equal(stillCancelled!.status, 'cancelled');

  // 7c: Pre-version request with actor_user_id IS NULL closes quietly
  const robin7c = await ws.agent('Robin7c', maya, { preset: 'workspace' });
  const legacyRoom = await ws.room('private', [maya, sam, robin7c.userId]);
  const legacyMsg = await ws.say(legacyRoom, sam, 'pre-version request');
  const legacyEvId = randomUUID();
  const legacyActionId = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events
    (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, payload)
    VALUES (${legacyEvId}, ${ws.orgId}, ${robin7c.id}, 'message.created', 'message', ${legacyMsg}, ${legacyRoom}, NULL, ${`leg-${randomUUID()}`}, 'pending', '{}'::jsonb)`);
  await db.execute(sql`INSERT INTO agent_actions
    (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id)
    VALUES (${legacyActionId}, ${ws.orgId}, ${maya}, ${robin7c.id}, 'mcp', 'message_post', '{}'::jsonb, 'full', 'pending', ${legacyEvId})`);

  const preview = await asUser(owner, 'PUT', `/api/agent-employees/${robin7c.id}/access-preset`, { preset: 'private', allowed_user_ids: [], dry_run: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.body!.preview.requests_stopped, 0, 'legacy unknown-asker request is not counted as stopped by access change');

  const work = await db.transaction((tx) => closeStoppedAgentWorkInTx(tx, { orgId: ws.orgId, employeeId: robin7c.id }));
  await finishStoppedAgentWork(work);
  assert.equal(work.requests, 0, 'not counted in stopped requests');
  assert.equal(work.notices.length, 0, 'no notifications queued');
  const [legEv] = await rowsOf<{ status: string; outcome_detail: string | null; error: string | null }>(
    sql`SELECT status, outcome_detail, error FROM agent_channel_events WHERE id = ${legacyEvId}`,
  );
  assert.deepEqual(legEv, { status: 'cancelled', outcome_detail: null, error: null });
  const [legAct] = await rowsOf<{ approval_status: string }>(sql`SELECT approval_status FROM agent_actions WHERE id = ${legacyActionId}`);
  assert.equal(legAct!.approval_status, 'expired');
});
