/**
 * Agent bridge document-edit work-item binding across DM, room mention,
 * task assignment, task comment, and document comment routes.
 *
 * Exercises the real Agent Channel v2 bridge path (DeftAgentBridgeClient
 * connect -> pollEvents -> ackEvent -> MCP tools/call with X-Deft-Channel-Event
 * -> replyEvent) against real Postgres and a live collab server with two human
 * editors typing concurrently in the same paragraph.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-bridge-doc-edit-work-item-db.test.ts
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToText, yDocToJson } from '@deft/doc-schema';
import {
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  buildCliEventPrompt,
  DeftAgentBridgeClient,
  PERSONAL_PROGRAM_CAPABILITY,
  type AgentChannelEvent,
} from '../../../packages/agent-bridge/src/index.js';
import { closeDb, db } from '../src/lib/db.js';
import { getCollabServer, readCurrentDocument } from '../src/collab/server.js';
import { setAgentEditMode } from '../src/lib/document-edit-landing.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { REQUEST_HEADER } from '../src/lib/mcp-tools/room-reads.js';
import { closeStoppedAgentWorkInTx, finishStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { dispatchMentionedAgentsOnDocumentComment } from '../src/lib/agent-document-comment-dispatch.js';
import { publishTaskCommentMentionsForEmployees } from '../src/lib/dispatch-agent-task.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { handleAgentEmployeeTask } from '../src/workers/handlers/agent-employee-task.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { documentRoutes } from '../src/routes/documents.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { SUGGESTION_WORK_ITEM_CANCELLED_REASON } from '../src/lib/document-suggestions.js';
import { _setDirectEditRecheckHookForTest } from '../src/lib/agent-document-write-tools.js';
import {
  employeeDocumentEdit,
  employeeSheetWriteCells,
  employeeWorkItemClose,
  humanDocumentCreate,
} from '../src/lib/mcp-tools/documents.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';
import { toolSchemas } from '../src/lib/mcp-tools/index.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const tok = (label: string) => `${label}${run}`;

type JSONContent = Parameters<typeof jsonToText>[0];
const paragraph = (id: string, text: string): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  content: [{ type: 'text', text }],
});

let fx!: DrivesFixture;
let srv: CollabTestServer | null = null;
let personalEmployeeId = '';
let personalChannelToken = '';
let personalMcpToken = '';
let sharedEmployeeId = '';
let sharedAgentUserId = '';
let sharedChannelToken = '';
let sharedMcpToken = '';
let otherEmployeeId = '';
let otherAgentUserId = '';
let otherChannelToken = '';
let otherMcpToken = '';
const extraSpaces: string[] = [];
const extraProjects: string[] = [];
let rpcSeq = 0;

const outside = new Hono();
outside.route('/api/agent-channel/v1', agentChannelRoutes);
outside.route('/api/mcp/v1', mcpServerV1Routes);

const bridgeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const path = raw.replace(/^https?:\/\/[^/]+/, '');
  return outside.request(path, init);
}) as typeof fetch;

function makeBridgeClient(channelToken: string, workerId: string, personal: boolean): DeftAgentBridgeClient {
  return new DeftAgentBridgeClient({
    channelUrl: 'http://deft.test/api/agent-channel/v1',
    channelToken,
    workerId,
    capabilities: personal
      ? [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, PERSONAL_PROGRAM_CAPABILITY]
      : [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
    fetchImpl: bridgeFetch,
  });
}

async function mintChannelToken(employeeId: string, createdBy: string): Promise<string> {
  const raw = `deft_ch_br_${randomUUID()}`;
  await fx.client.query(
    `INSERT INTO agent_channel_tokens (id, org_id, agent_employee_id, name, token_hash, token_prefix, created_by)
     VALUES ($1, $2, $3, 'bridge-test', $4, $5, $6)`,
    [randomUUID(), fx.orgId, employeeId, await bcrypt.hash(raw, 4), raw.slice(0, 18), createdBy],
  );
  return raw;
}

async function mintMcpToken(employeeId: string, createdBy: string): Promise<string> {
  const issued = await issueScopedEmployeeMcpToken({
    orgId: fx.orgId,
    employeeId,
    createdBy,
    resourceScopes: ['read:workspace', 'write:workspace'],
    bcryptRounds: 4,
  });
  return issued.raw;
}

type McpAnswer = { status: number; isError: boolean; text: string; content: any };

async function callMcp(
  bearer: string,
  name: string,
  args: Record<string, unknown>,
  opts: { eventId?: string } = {},
): Promise<McpAnswer> {
  const res = await outside.request('/api/mcp/v1', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      ...(opts.eventId ? { [REQUEST_HEADER]: opts.eventId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = await res.json() as any;
  const text = Array.isArray(body?.result?.content)
    ? String(body.result.content[0]?.text ?? '')
    : JSON.stringify(body);
  let content: any = text;
  try {
    content = JSON.parse(text);
  } catch {
    // Plain text tool response
  }
  return {
    status: res.status,
    isError: res.status >= 400 || body?.result?.isError === true || Boolean(body?.error),
    text,
    content,
  };
}

async function createSpace(type: 'dm' | 'private', name: string, members: string[]): Promise<string> {
  const id = randomUUID();
  extraSpaces.push(id);
  await fx.client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)`,
    [id, fx.orgId, name, type, fx.people.owner],
  );
  for (const userId of members) {
    await fx.client.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
      [randomUUID(), id, userId],
    );
  }
  return id;
}

async function postMessage(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)`,
    [id, fx.orgId, spaceId, userId, content],
  );
  return id;
}

async function createSharedDoc(label: string, text: string, editors: string[]): Promise<{ id: string; p1: string }> {
  const p1 = `${tok(label)}-p1`;
  const id = await fx.insertDocument({
    driveId: fx.workspaceDriveId,
    title: `Brief ${tok(label)}`,
    json: { type: 'doc', content: [paragraph(p1, text)] },
  });
  for (const userId of editors) {
    await fx.share(id, { user: userId }, 'edit');
  }
  return { id, p1 };
}

async function openCollab(t: { after(fn: () => void): void }, documentId: string, userId: string): Promise<CollabTestClient> {
  const client = connectCollab({ url: srv!.url, documentId, token: await tokenFor(userId, fx.orgId) });
  t.after(() => client.destroy());
  await client.waitSynced();
  await pollUntil(
    () => getCollabServer().connectedUserIds(documentId).includes(userId),
    `user ${userId} connected to document ${documentId}`,
  );
  return client;
}

function typeIntoParagraph(doc: Y.Doc, blockId: string, text: string, at?: number): void {
  const element = doc.getXmlFragment('default').toArray()
    .find((child): child is Y.XmlElement => child instanceof Y.XmlElement && child.getAttribute('id') === blockId);
  assert.ok(element, `paragraph ${blockId} present in live editor`);
  const runText = element.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText);
  assert.ok(runText, `paragraph ${blockId} holds text`);
  doc.transact(() => runText.insert(at ?? runText.length, text));
}

async function liveBlocks(documentId: string): Promise<Array<[string, string]>> {
  const state = await readCurrentDocument(documentId, fx.orgId);
  assert.ok(state, 'document state exists');
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, state);
    return (ensureBlockIds(yDocToJson(ydoc)).content ?? []).map((node) => [
      String(node.attrs?.id ?? ''),
      jsonToText({ type: 'doc', content: [node] }),
    ]);
  } finally {
    ydoc.destroy();
  }
}

async function claimAndAckEvent(
  bridge: DeftAgentBridgeClient,
  opts: { expectedEventId?: string; expectedKind?: string; withRuntimeKey?: boolean } = {},
): Promise<AgentChannelEvent> {
  const polled = await bridge.pollEvents({ limit: 20, leaseMs: 120_000 });
  // Acknowledge skipped approval.resolved events, matching packages/agent-bridge/src/runners.ts.
  for (const row of polled.events) {
    if (row.kind === 'approval.resolved' && row.claim_token && row.id !== opts.expectedEventId) {
      await bridge.ackEvent({ eventId: row.id, claimToken: row.claim_token, state: 'completed' });
    }
  }
  const event = opts.expectedEventId
    ? polled.events.find((row) => row.id === opts.expectedEventId)
    : opts.expectedKind
      ? polled.events.find((row) => row.kind === opts.expectedKind)
      : polled.events.find((row) => row.kind !== 'approval.resolved');
  assert.ok(event && event.claim_token, `bridge claimed event: ${JSON.stringify(polled.events.map((e) => ({ id: e.id, kind: e.kind })))}`);
  await bridge.ackEvent({
    eventId: event.id,
    claimToken: event.claim_token,
    state: 'received',
    ...(opts.withRuntimeKey === false ? {} : { runtimeRequestKey: `bridge-run:${event.id}` }),
    detail: 'Handling request',
  });
  return event;
}

async function reviewAndApplySuggestion(
  askerId: string,
  documentId: string,
  suggestionId: string,
): Promise<Response> {
  // Retry once on 409 REVISION_CHANGED if the collab server's background debounce
  // persisted live keystrokes between GET review and POST apply.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const review = await fx.request(askerId, 'GET', `/api/documents/${documentId}/suggestions/${suggestionId}`);
    assert.equal(review.status, 200, await review.clone().text());
    const revision = ((await review.json()) as any).suggestion.revision;
    const applied = await fx.request(askerId, 'POST', `/api/documents/${documentId}/suggestions/${suggestionId}/apply`, {
      block_ids: 'all',
      revision,
    });
    if (applied.status !== 409) return applied;
    const cloneText = await applied.clone().text();
    if (!cloneText.includes('REVISION_CHANGED') || attempt === 2) return applied;
  }
  throw new Error('unreachable');
}

async function pendingSuggestionFor(documentId: string) {
  const { rows } = await fx.client.query(
    `SELECT id, action_id, asker_user_id, agent_user_id, status
     FROM document_suggestions
     WHERE org_id = $1 AND document_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [fx.orgId, documentId],
  );
  return rows[0] as { id: string; action_id: string; asker_user_id: string; agent_user_id: string; status: string } | undefined;
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('bridge-doc-edit', {
    routes: [{ path: '/api/documents', app: documentRoutes }],
  });
  srv = await startCollabTestServer(fx);

  await fx.client.query(`UPDATE orgs SET trust_level = 'standard' WHERE id = $1`, [fx.orgId]);
  const { rows: [empRow] } = await fx.client.query(
    `SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2`,
    [fx.orgId, fx.people.agentUser],
  );
  personalEmployeeId = empRow.id;
  await fx.client.query(
    `UPDATE agent_employees SET trust_level = 'standard', created_by = $2, max_daily_actions = 500 WHERE id = $1`,
    [personalEmployeeId, fx.people.owner],
  );
  personalChannelToken = await mintChannelToken(personalEmployeeId, fx.people.owner);
  personalMcpToken = await mintMcpToken(personalEmployeeId, fx.people.owner);

  // Shared workspace employee (can answer both Rose and Ben).
  sharedEmployeeId = randomUUID();
  sharedAgentUserId = await fx.addPerson({ kind: 'agent', agentEmployeeId: sharedEmployeeId });
  await fx.client.query(
    `UPDATE agent_employees SET trust_level = 'standard', created_by = $2, max_daily_actions = 500 WHERE id = $1`,
    [sharedEmployeeId, fx.people.owner],
  );
  sharedChannelToken = await mintChannelToken(sharedEmployeeId, fx.people.owner);
  sharedMcpToken = await mintMcpToken(sharedEmployeeId, fx.people.owner);

  // Second employee for cross-agent isolation checks.
  otherEmployeeId = randomUUID();
  otherAgentUserId = await fx.addPerson({ kind: 'agent', agentEmployeeId: otherEmployeeId });
  await fx.client.query(
    `UPDATE agent_employees SET trust_level = 'standard', created_by = $2, max_daily_actions = 500 WHERE id = $1`,
    [otherEmployeeId, fx.people.owner],
  );
  otherChannelToken = await mintChannelToken(otherEmployeeId, fx.people.owner);
  otherMcpToken = await mintMcpToken(otherEmployeeId, fx.people.owner);
});

beforeEach(async () => {
  if (skip) return;
  for (const table of [
    'action_receipts',
    'document_suggestions',
    'agent_channel_delivery_attempts',
    'agent_channel_events',
    'agent_channel_connections',
    'agent_actions',
  ]) {
    await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
});

after(async () => {
  try {
    if (srv) await srv.close();
    if (fx) {
      for (const table of [
        'action_receipts',
        'document_suggestions',
        'document_user_settings',
        'agent_channel_delivery_attempts',
        'agent_channel_events',
        'agent_channel_connections',
        'agent_channel_tokens',
        'agent_actions',
        'mcp_tokens',
        'task_activity',
        'task_comments',
        'tasks',
        'projects',
        'messages',
      ]) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
      }
      await fx.teardown();
    }
  } finally {
    await closeDb();
  }
});

test('1. DM route via bridge: agent gets work item while two humans type in same paragraph -> suggestion then direct edit', { skip }, async (t) => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'suggest_when_open' });

  const dmSpace = await createSpace('dm', `dm-${tok('1')}`, [rose, fx.people.agentUser]);
  const doc = await createSharedDoc('dm', 'Beacon launches Tuesday with full checklist.', [fx.people.agentUser]);

  const roseEditor = await openCollab(t, doc.id, rose);
  const benEditor = await openCollab(t, doc.id, ben);
  typeIntoParagraph(roseEditor.ydoc, doc.p1, '[Rose start] ', 0);
  typeIntoParagraph(benEditor.ydoc, doc.p1, ' [Ben end]');
  await pollUntil(
    () => roseEditor.text().includes('[Ben end]') && benEditor.text().includes('[Rose start]'),
    'both human edits synced in paragraph 1',
  );

  const bridge = makeBridgeClient(personalChannelToken, `personal-dm-${run}`, true);
  await bridge.connect({ programState: 'ready' });

  // Step A: Rose asks in DM -> bridge claims & acks -> program calls fetch_unread then document_edit.
  const msg1 = await postMessage(dmSpace, rose, 'Please add a rollout note sentence to the launch brief.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: msg1, spaceId: dmSpace, orgId: fx.orgId, employeeId: personalEmployeeId },
  } as any);

  const event1 = await claimAndAckEvent(bridge);
  const unread1 = await callMcp(personalMcpToken, 'fetch_unread', {}, { eventId: event1.id });
  assert.equal(unread1.isError, false, unread1.text);
  assert.equal(unread1.content.skipped_active_leases, 0, unread1.text);
  assert.equal(unread1.content.pending_actions.length, 1, `expected own work item in fetch_unread: ${unread1.text}`);
  const workItemId1 = unread1.content.pending_actions[0].id as string;
  assert.ok(workItemId1, unread1.text);

  const sentence1 = `Rollout owners confirm readiness ${tok('dm1')}.`;
  const edit1 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: sentence1 }],
      summary: 'Add rollout readiness sentence',
      work_item_id: workItemId1,
    },
    { eventId: event1.id },
  );
  assert.equal(edit1.isError, false, edit1.text);
  assert.equal(edit1.content.landing, 'suggest', edit1.text);
  assert.equal(edit1.content.reason, 'others_open', edit1.text);

  const sug1 = await pendingSuggestionFor(doc.id);
  assert.ok(sug1, 'reviewable suggestion persisted');
  assert.equal(sug1.asker_user_id, rose);
  assert.equal(sug1.status, 'pending');

  // Ben cannot review Rose's suggestion.
  const benReview = await fx.request(ben, 'GET', `/api/documents/${doc.id}/suggestions/${sug1.id}`);
  assert.notEqual(benReview.status, 200, 'another human cannot review the asker suggestion');

  // Complete event1 via bridge reply before Rose applies; Rose's approval still applies it.
  await bridge.replyEvent({
    eventId: event1.id,
    claimToken: event1.claim_token!,
    content: 'Suggested the rollout readiness sentence for your review.',
    idempotencyKey: `reply:${event1.id}`,
  });

  const applied1 = await reviewAndApplySuggestion(rose, doc.id, sug1.id);
  assert.equal(applied1.status, 200, await applied1.clone().text());
  await pollUntil(
    () => roseEditor.text().includes(sentence1) && benEditor.text().includes(sentence1),
    'applied suggestion synced to both live editors',
  );
  assert.ok(roseEditor.text().includes('[Rose start]'), 'Rose live edit preserved');
  assert.ok(roseEditor.text().includes('[Ben end]'), 'Ben live edit preserved');

  // Step B: Direct edit phrase ("just do it") with omitted work_item_id (older bridge prompt compatibility).
  const msg2 = await postMessage(dmSpace, rose, 'Add a sign-off sentence to the launch brief, just do it.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: msg2, spaceId: dmSpace, orgId: fx.orgId, employeeId: personalEmployeeId },
  } as any);

  const event2 = await claimAndAckEvent(bridge);
  const sentence2 = `Sign-off complete ${tok('dm2')}.`;
  const edit2 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: sentence2 }],
      summary: 'Add sign-off sentence directly',
    },
    { eventId: event2.id },
  );
  assert.equal(edit2.isError, false, edit2.text);
  assert.equal(edit2.content.landing, 'direct', edit2.text);
  assert.equal(edit2.content.reason, 'request_direct', edit2.text);
  assert.ok(edit2.content.undo?.action_id, edit2.text);

  await pollUntil(
    () => roseEditor.text().includes(sentence2) && benEditor.text().includes(sentence2),
    'direct edit synced to both live editors',
  );
  assert.ok(benEditor.text().includes('[Rose start]') && benEditor.text().includes('[Ben end]'), 'human typing intact');

  // Step C: Once bridge replies and closes event2, it no longer authorizes edits.
  await bridge.replyEvent({
    eventId: event2.id,
    claimToken: event2.claim_token!,
    content: 'Added the sign-off sentence.',
    idempotencyKey: `reply:${event2.id}`,
  });
  const afterClose = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: 'Should not land after completion.' }],
      summary: 'After completion',
    },
    { eventId: event2.id },
  );
  assert.equal(afterClose.isError, true, afterClose.text);
  assert.equal(afterClose.content.code, 'WORK_ITEM_UNAVAILABLE', afterClose.text);
});

test('2. Private room mention route via bridge: two humans typing in same paragraph -> suggestion reviewed & applied', { skip }, async (t) => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'suggest_when_open' });

  const privateRoom = await createSpace('private', `room-${tok('2')}`, [rose, ben, fx.people.agentUser]);
  const doc = await createSharedDoc('room', 'Launch checklist paragraph shared by team.', [fx.people.agentUser]);

  const roseEditor = await openCollab(t, doc.id, rose);
  const benEditor = await openCollab(t, doc.id, ben);
  typeIntoParagraph(roseEditor.ydoc, doc.p1, '[Rose room edit] ', 0);
  typeIntoParagraph(benEditor.ydoc, doc.p1, ' [Ben room edit]');
  await pollUntil(
    () => roseEditor.text().includes('[Ben room edit]') && benEditor.text().includes('[Rose room edit]'),
    'both room editors synced',
  );

  const bridge = makeBridgeClient(personalChannelToken, `personal-room-${run}`, true);
  await bridge.connect({ programState: 'ready' });

  const msg = await postMessage(privateRoom, rose, '@agent please add one sentence noting staging sign-off.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: msg, spaceId: privateRoom, orgId: fx.orgId, employeeId: personalEmployeeId },
  } as any);

  const event = await claimAndAckEvent(bridge);
  // Both fetch_unread and poll_pending_work return this request's work item.
  const unread = await callMcp(personalMcpToken, 'fetch_unread', {}, { eventId: event.id });
  assert.equal(unread.isError, false, unread.text);
  assert.equal(unread.content.pending_actions.length, 1, unread.text);
  const polled = await callMcp(personalMcpToken, 'poll_pending_work', {}, { eventId: event.id });
  assert.equal(polled.isError, false, polled.text);
  assert.equal(polled.content.pending_actions.length, 1, polled.text);
  const workItemId = unread.content.pending_actions[0].id as string;
  assert.equal(polled.content.pending_actions[0].id, workItemId);

  const added = `Staging sign-off complete ${tok('room1')}.`;
  const edited = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: added }],
      summary: 'Add staging sign-off sentence',
      work_item_id: workItemId,
    },
    { eventId: event.id },
  );
  assert.equal(edited.isError, false, edited.text);
  assert.equal(edited.content.landing, 'suggest', edited.text);
  assert.equal(edited.content.reason, 'others_open', edited.text);

  const sug = await pendingSuggestionFor(doc.id);
  assert.ok(sug, 'room mention produced suggestion');
  const applied = await reviewAndApplySuggestion(rose, doc.id, sug.id);
  assert.equal(applied.status, 200, await applied.clone().text());
  await pollUntil(
    () => roseEditor.text().includes(added) && benEditor.text().includes(added),
    'room suggestion applied live',
  );
  assert.ok(roseEditor.text().includes('[Rose room edit]') && roseEditor.text().includes('[Ben room edit]'));

  await bridge.replyEvent({
    eventId: event.id,
    claimToken: event.claim_token!,
    content: 'Suggested the staging sign-off sentence.',
    idempotencyKey: `reply:${event.id}`,
  });
});

test('3. Document comment route via bridge: reviewable suggestion, direct edit phrase, and cancelled event refusal', { skip }, async (t) => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'suggest_when_open' });

  const doc = await createSharedDoc('doccom', 'Draft rollout plan paragraph.', [fx.people.agentUser]);
  const roseEditor = await openCollab(t, doc.id, rose);
  const benEditor = await openCollab(t, doc.id, ben);
  typeIntoParagraph(roseEditor.ydoc, doc.p1, '[Rose comment edit] ', 0);
  typeIntoParagraph(benEditor.ydoc, doc.p1, ' [Ben comment edit]');
  await pollUntil(
    () => roseEditor.text().includes('[Ben comment edit]') && benEditor.text().includes('[Rose comment edit]'),
    'both editors synced for document comment test',
  );

  const bridge = makeBridgeClient(personalChannelToken, `personal-doc-${run}`, true);
  await bridge.connect({ programState: 'ready' });

  // 3a. Document comment mentioning agent -> fetch_unread returns work item -> suggestion while Ben is open -> applies cleanly.
  const commentId1 = randomUUID();
  const commentText1 = 'Please add one sentence about rollback criteria.';
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [commentId1, fx.orgId, doc.id, doc.p1, JSON.stringify({ type: 'doc', content: [] }), commentText1, rose],
  );
  const dispatched1 = await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: doc.id,
    commentId: commentId1,
    actorUserId: rose,
    text: commentText1,
    blockId: doc.p1,
    mentionedUserIds: [fx.people.agentUser],
  });
  assert.equal(dispatched1.dispatched.length, 1, JSON.stringify(dispatched1));

  const docEvent1 = await claimAndAckEvent(bridge);
  assert.equal(docEvent1.kind, 'document.commented');

  const unread = await callMcp(personalMcpToken, 'fetch_unread', {}, { eventId: docEvent1.id });
  assert.equal(unread.isError, false, unread.text);
  assert.equal(unread.content.pending_actions.length, 1, unread.text);
  assert.equal(unread.content.pending_actions[0].id, docEvent1.id);
  assert.equal(unread.content.pending_actions[0].action, 'document.commented');

  const sentence1 = `Rollback triggers if error rate exceeds 1% ${tok('dc1')}.`;
  const edit1 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: sentence1 }],
      summary: 'Add rollback criteria sentence',
      work_item_id: docEvent1.id,
    },
    { eventId: docEvent1.id },
  );
  assert.equal(edit1.isError, false, edit1.text);
  assert.equal(edit1.content.landing, 'suggest', edit1.text);
  assert.equal(edit1.content.reason, 'others_open', edit1.text);

  // Complete docEvent1 through the bridge (turn ended) and verify Rose can still apply the suggestion.
  await bridge.ackEvent({
    eventId: docEvent1.id,
    claimToken: docEvent1.claim_token!,
    state: 'completed',
    runtimeRequestKey: `bridge-run:${docEvent1.id}`,
  });
  const sug1 = await pendingSuggestionFor(doc.id);
  assert.ok(sug1, 'document comment suggestion exists');
  const applied1 = await reviewAndApplySuggestion(rose, doc.id, sug1.id);
  assert.equal(applied1.status, 200, await applied1.clone().text());
  await pollUntil(
    () => roseEditor.text().includes(sentence1) && benEditor.text().includes(sentence1),
    'document comment suggestion applied live',
  );
  assert.ok(roseEditor.text().includes('[Rose comment edit]') && roseEditor.text().includes('[Ben comment edit]'));

  // 3b. Document comment with "just do it" + omitted work_item_id -> direct edit.
  const commentId2 = randomUUID();
  const commentText2 = 'Add an on-call contact line, just do it.';
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [commentId2, fx.orgId, doc.id, doc.p1, JSON.stringify({ type: 'doc', content: [] }), commentText2, rose],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: doc.id,
    commentId: commentId2,
    actorUserId: rose,
    text: commentText2,
    blockId: doc.p1,
    mentionedUserIds: [fx.people.agentUser],
  });
  const docEvent2 = await claimAndAckEvent(bridge);
  const sentence2 = `On-call contact: launch-ops ${tok('dc2')}.`;
  const edit2 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: sentence2 }],
      summary: 'Add on-call contact directly',
    },
    { eventId: docEvent2.id },
  );
  assert.equal(edit2.isError, false, edit2.text);
  assert.equal(edit2.content.landing, 'direct', edit2.text);
  assert.equal(edit2.content.reason, 'request_direct', edit2.text);
  await bridge.ackEvent({
    eventId: docEvent2.id,
    claimToken: docEvent2.claim_token!,
    state: 'completed',
    runtimeRequestKey: `bridge-run:${docEvent2.id}`,
  });

  // 3c. Suggestion whose document.commented event is explicitly cancelled cannot be applied.
  const doc3 = await createSharedDoc('doccancel', 'Cancel check paragraph.', [fx.people.agentUser]);
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'suggest' });
  const commentId3 = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [commentId3, fx.orgId, doc3.id, doc3.p1, JSON.stringify({ type: 'doc', content: [] }), 'Suggest a tweak.', rose],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: doc3.id,
    commentId: commentId3,
    actorUserId: rose,
    text: 'Suggest a tweak.',
    blockId: doc3.p1,
    mentionedUserIds: [fx.people.agentUser],
  });
  const docEvent3 = await claimAndAckEvent(bridge);
  const edit3 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc3.id,
      ops: [{ op: 'append', markdown: 'Cancelled edit should never apply.' }],
      summary: 'Cancelled tweak',
      work_item_id: docEvent3.id,
    },
    { eventId: docEvent3.id },
  );
  assert.equal(edit3.content.landing, 'suggest', edit3.text);
  const sug3 = await pendingSuggestionFor(doc3.id);
  assert.ok(sug3);
  await fx.client.query(
    `UPDATE agent_channel_events SET status = 'cancelled', work_outcome = 'cancelled', completed_at = now() WHERE id = $1`,
    [docEvent3.id],
  );
  const refusedApply = await reviewAndApplySuggestion(rose, doc3.id, sug3.id);
  assert.notEqual(refusedApply.status, 200, await refusedApply.clone().text());
  const { rows: [cancelledAction] } = await fx.client.query(
    `SELECT error FROM agent_actions WHERE id = $1`,
    [sug3.action_id],
  );
  assert.equal(JSON.parse(cancelledAction.error).error, SUGGESTION_WORK_ITEM_CANCELLED_REASON);
  assert.deepEqual(await liveBlocks(doc3.id), [[doc3.p1, 'Cancel check paragraph.']]);
});

test('4. Task assignment and task comment routes via bridge authorize document_edit', { skip }, async (t) => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'suggest_when_open' });

  const projectId = randomUUID();
  extraProjects.push(projectId);
  await fx.client.query(
    `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, NULL)`,
    [projectId, fx.orgId, `TaskRoute ${run}`, `TR${run.slice(0, 3)}`.toUpperCase()],
  );

  // 4a. task.assigned via bridge.
  const taskId1 = randomUUID();
  await fx.client.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, 1, 'Update launch doc', 'todo', $4, $5)`,
    [taskId1, fx.orgId, projectId, rose, fx.people.agentUser],
  );
  await handleAgentEmployeeTask({
    id: randomUUID(),
    name: 'agent-employee-task',
    attempts: 1,
    data: { taskId: taskId1, orgId: fx.orgId, employeeId: personalEmployeeId, assignedBy: rose },
  } as any);

  const bridge = makeBridgeClient(personalChannelToken, `personal-task-${run}`, true);
  await bridge.connect({ programState: 'ready' });
  const taskEvent = await claimAndAckEvent(bridge);
  assert.equal(taskEvent.kind, 'task.assigned');

  const doc1 = await createSharedDoc('task1', 'Initial task doc body.', [fx.people.agentUser]);
  const unread1 = await callMcp(personalMcpToken, 'fetch_unread', {}, { eventId: taskEvent.id });
  assert.equal(unread1.isError, false, unread1.text);
  assert.equal(unread1.content.pending_actions.length, 1, unread1.text);
  const taskWorkItemId = unread1.content.pending_actions[0].id as string;

  const taskLine = `Task update applied ${tok('t1')}.`;
  const edit1 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc1.id,
      ops: [{ op: 'append', markdown: taskLine }],
      summary: 'Update doc from assigned task',
      work_item_id: taskWorkItemId,
    },
    { eventId: taskEvent.id },
  );
  assert.equal(edit1.isError, false, edit1.text);
  assert.equal(edit1.content.landing, 'direct', edit1.text);
  assert.equal(edit1.content.reason, 'nobody_else_open', edit1.text);
  assert.ok((await liveBlocks(doc1.id)).some(([, body]) => body === taskLine));
  await bridge.ackEvent({
    eventId: taskEvent.id,
    claimToken: taskEvent.claim_token!,
    state: 'completed',
    runtimeRequestKey: `bridge-run:${taskEvent.id}`,
  });

  // 4b. task.commented (non-assignee agent mentioned in task comment) -> suggestion while Ben has doc open -> Rose applies.
  const taskId2 = randomUUID();
  await fx.client.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, 2, 'Review launch doc', 'in_progress', $4, $5)`,
    [taskId2, fx.orgId, projectId, rose, ben],
  );
  const taskCommentId = randomUUID();
  const commentContent = 'Please add the Q4 metric to the brief.';
  await fx.client.query(
    `INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, $5)`,
    [taskCommentId, fx.orgId, taskId2, rose, commentContent],
  );
  const published = await publishTaskCommentMentionsForEmployees({
    orgId: fx.orgId,
    task: {
      id: taskId2,
      project_id: projectId,
      number: 2,
      title: 'Review launch doc',
      description: null,
      status: 'in_progress',
      priority: 'p2',
      assignee_id: ben,
    },
    commentId: taskCommentId,
    content: commentContent,
    actorUserId: rose,
    mentionedUserIds: [fx.people.agentUser],
  });
  assert.deepEqual(published.publishedEmployeeIds, [personalEmployeeId]);

  const commentEvent = await claimAndAckEvent(bridge);
  assert.equal(commentEvent.kind, 'task.commented');

  const doc2 = await createSharedDoc('task2', 'Metrics paragraph.', [fx.people.agentUser]);
  await openCollab(t, doc2.id, ben);

  const unread2 = await callMcp(personalMcpToken, 'fetch_unread', {}, { eventId: commentEvent.id });
  assert.equal(unread2.isError, false, unread2.text);
  assert.equal(unread2.content.pending_actions.length, 1, unread2.text);
  assert.equal(unread2.content.pending_actions[0].id, commentEvent.id);
  assert.equal(unread2.content.pending_actions[0].action, 'task.commented');

  const metricLine = `Q4 metric target: 99.9% ${tok('t2')}.`;
  const edit2 = await callMcp(
    personalMcpToken,
    'document_edit',
    {
      document_id: doc2.id,
      ops: [{ op: 'append', markdown: metricLine }],
      summary: 'Add Q4 metric',
      work_item_id: commentEvent.id,
    },
    { eventId: commentEvent.id },
  );
  assert.equal(edit2.isError, false, edit2.text);
  assert.equal(edit2.content.landing, 'suggest', edit2.text);
  assert.equal(edit2.content.reason, 'others_open', edit2.text);

  const sug2 = await pendingSuggestionFor(doc2.id);
  assert.ok(sug2, 'task comment suggestion created');
  const applied2 = await reviewAndApplySuggestion(rose, doc2.id, sug2.id);
  assert.equal(applied2.status, 200, await applied2.clone().text());
  assert.ok((await liveBlocks(doc2.id)).some(([, body]) => body === metricLine));
});

test('5. Lease isolation and security: only own request, never another run, another person, another agent, stopped or closed', { skip }, async () => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'direct' });
  await setAgentEditMode({ orgId: fx.orgId, userId: ben, mode: 'direct' });

  const room = await createSpace('private', `iso-${tok('5')}`, [rose, ben, sharedAgentUserId, otherAgentUserId]);
  const doc = await createSharedDoc('iso', 'Protected brief paragraph.', [sharedAgentUserId, otherAgentUserId]);

  const sharedBridge1 = makeBridgeClient(sharedChannelToken, `shared-run-1-${run}`, false);
  const otherBridge = makeBridgeClient(otherChannelToken, `other-run-1-${run}`, false);
  await sharedBridge1.connect();
  await otherBridge.connect();

  // Rose asks sharedEmp -> Bridge Run 1 claims & acks roseEvent.
  const roseMsg = await postMessage(room, rose, 'Please update the brief for Rose.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: roseMsg, spaceId: room, orgId: fx.orgId, employeeId: sharedEmployeeId },
  } as any);
  const roseEvent = await claimAndAckEvent(sharedBridge1);
  const roseWorkItemId = String(roseEvent.payload.pending_action_id);
  assert.ok(roseWorkItemId);

  // 5a. Another run WITHOUT X-Deft-Channel-Event MUST NOT see or use roseEvent's leased work item.
  const unheaderedUnread = await callMcp(sharedMcpToken, 'fetch_unread', {});
  assert.equal(unheaderedUnread.isError, false, unheaderedUnread.text);
  assert.equal(unheaderedUnread.content.pending_actions.length, 0, unheaderedUnread.text);
  assert.ok(unheaderedUnread.content.skipped_active_leases >= 1, unheaderedUnread.text);

  const unheaderedPoll = await callMcp(sharedMcpToken, 'poll_pending_work', {});
  assert.equal(unheaderedPoll.isError, false, unheaderedPoll.text);
  assert.equal(unheaderedPoll.content.pending_actions.length, 0, unheaderedPoll.text);
  assert.ok(unheaderedPoll.content.skipped_active_leases >= 1, unheaderedPoll.text);

  const unheaderedEdit = await callMcp(sharedMcpToken, 'document_edit', {
    document_id: doc.id,
    ops: [{ op: 'append', markdown: 'Leased item stolen without header.' }],
    summary: 'Should be refused',
    work_item_id: roseWorkItemId,
  });
  assert.equal(unheaderedEdit.isError, true, unheaderedEdit.text);
  assert.equal(unheaderedEdit.content.code, 'WORK_ITEM_UNAVAILABLE', unheaderedEdit.text);

  // 5b. Ben posts an unclaimed mention in the SAME room -> Rose's run MUST NOT see, lease-steal, or use Ben's work item.
  const benMsg = await postMessage(room, ben, 'Please update the brief for Ben.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: benMsg, spaceId: room, orgId: fx.orgId, employeeId: sharedEmployeeId },
  } as any);
  const { rows: [benEventRow] } = await fx.client.query(
    `SELECT id, status, claim_owner, payload->>'pending_action_id' AS work_item_id
     FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2 AND source_id = $3`,
    [fx.orgId, sharedEmployeeId, benMsg],
  );
  assert.ok(benEventRow?.work_item_id, 'Ben work item queued');

  const roseRunUnread = await callMcp(sharedMcpToken, 'fetch_unread', {}, { eventId: roseEvent.id });
  assert.equal(roseRunUnread.isError, false, roseRunUnread.text);
  assert.deepEqual(
    roseRunUnread.content.pending_actions.map((row: any) => row.id),
    [roseWorkItemId],
    `Rose's run sees ONLY Rose's work item, never Ben's: ${roseRunUnread.text}`,
  );
  // Ben's event remains unclaimed (pending) for the bridge queue to claim.
  const { rows: [benEventAfter] } = await fx.client.query(
    `SELECT status, claim_owner FROM agent_channel_events WHERE id = $1`,
    [benEventRow.id],
  );
  assert.equal(benEventAfter.status, 'pending', 'Rose run must not steal lease on Ben event');
  assert.equal(benEventAfter.claim_owner, null);

  // Rose's run cannot use Ben's work item in document_edit.
  const crossPersonEdit = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: 'Cross-person edit should fail.' }],
      summary: 'Cross-person attempt',
      work_item_id: benEventRow.work_item_id,
    },
    { eventId: roseEvent.id },
  );
  assert.equal(crossPersonEdit.isError, true, crossPersonEdit.text);
  assert.equal(crossPersonEdit.content.code, 'WORK_ITEM_UNAVAILABLE', crossPersonEdit.text);

  // Bridge Run 2 claims Ben's event -> Ben's run sees ONLY Ben's work item, and Rose's stays hidden & skipped.
  const sharedBridge2 = makeBridgeClient(sharedChannelToken, `shared-run-2-${run}`, false);
  const benEvent = await claimAndAckEvent(sharedBridge2, { expectedEventId: benEventRow.id, withRuntimeKey: false });
  const benRunUnread = await callMcp(sharedMcpToken, 'fetch_unread', {}, { eventId: benEvent.id });
  assert.equal(benRunUnread.isError, false, benRunUnread.text);
  assert.deepEqual(benRunUnread.content.pending_actions.map((row: any) => row.id), [benEventRow.work_item_id]);
  assert.ok(benRunUnread.content.skipped_active_leases >= 1, 'Rose leased item remains counted as skipped for Ben run');

  // 5c. Another agent's event/work item cannot be read or used by sharedEmp.
  const otherMsg = await postMessage(room, rose, 'Mention for other agent.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: otherMsg, spaceId: room, orgId: fx.orgId, employeeId: otherEmployeeId },
  } as any);
  const otherEvent = await claimAndAckEvent(otherBridge);
  const otherWorkItemId = String(otherEvent.payload.pending_action_id);

  const crossAgentUnread = await callMcp(sharedMcpToken, 'fetch_unread', {}, { eventId: otherEvent.id });
  assert.ok(!crossAgentUnread.text.includes(otherWorkItemId), 'cannot see another agent work item');
  const crossAgentEdit1 = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: 'Cross-agent 1.' }],
      summary: 'Cross-agent 1',
      work_item_id: otherWorkItemId,
    },
    { eventId: roseEvent.id },
  );
  assert.equal(crossAgentEdit1.isError, true, crossAgentEdit1.text);
  assert.equal(crossAgentEdit1.content.code, 'WORK_ITEM_UNAVAILABLE', crossAgentEdit1.text);
  const crossAgentEdit2 = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: 'Cross-agent 2.' }],
      summary: 'Cross-agent 2',
    },
    { eventId: otherEvent.id },
  );
  assert.equal(crossAgentEdit2.isError, true, crossAgentEdit2.text);
  assert.equal(crossAgentEdit2.content.code, 'WORK_ITEM_UNAVAILABLE', crossAgentEdit2.text);

  // 5d. Stopped request (Ben removed from private room): 403 on fetch_unread and document_edit with header; refused without header.
  const stopped = await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${ben}`);
    return closeStoppedAgentWorkInTx(tx, { orgId: fx.orgId, askerId: ben, removedFromSpaceId: room });
  });
  await finishStoppedAgentWork(stopped);

  const stoppedUnread = await callMcp(sharedMcpToken, 'fetch_unread', {}, { eventId: benEvent.id });
  assert.equal(stoppedUnread.status, 403, stoppedUnread.text);
  const stoppedEditWithHeader = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: 'Stopped edit with header.' }],
      summary: 'Stopped edit',
      work_item_id: benEventRow.work_item_id,
    },
    { eventId: benEvent.id },
  );
  assert.equal(stoppedEditWithHeader.status, 403, stoppedEditWithHeader.text);
  const stoppedEditNoHeader = await callMcp(sharedMcpToken, 'document_edit', {
    document_id: doc.id,
    ops: [{ op: 'append', markdown: 'Stopped edit without header.' }],
    summary: 'Stopped edit no header',
    work_item_id: benEventRow.work_item_id,
  });
  assert.equal(stoppedEditNoHeader.isError, true, stoppedEditNoHeader.text);
  assert.equal(stoppedEditNoHeader.content.code, 'WORK_ITEM_UNAVAILABLE', stoppedEditNoHeader.text);

  // 5e. Closing Rose's work item via work_item_close prevents reusing either work_item_id or event id.
  const closedRes = await callMcp(sharedMcpToken, 'work_item_close', { work_item_id: roseWorkItemId }, { eventId: roseEvent.id });
  assert.equal(closedRes.isError, false, closedRes.text);
  const afterCloseUnread = await callMcp(sharedMcpToken, 'fetch_unread', {}, { eventId: roseEvent.id });
  assert.equal(afterCloseUnread.isError, false, afterCloseUnread.text);
  assert.deepEqual(afterCloseUnread.content.pending_actions, [], 'closed work item must not resurface as event fallback');
  for (const args of [
    { document_id: doc.id, ops: [{ op: 'append', markdown: 'Closed 1.' }], summary: 'Closed 1', work_item_id: roseWorkItemId },
    { document_id: doc.id, ops: [{ op: 'append', markdown: 'Closed 2.' }], summary: 'Closed 2', work_item_id: roseEvent.id },
    { document_id: doc.id, ops: [{ op: 'append', markdown: 'Closed 3.' }], summary: 'Closed 3' },
  ]) {
    const res = await callMcp(sharedMcpToken, 'document_edit', args, { eventId: roseEvent.id });
    assert.equal(res.isError, true, res.text);
    assert.equal(res.content.code, 'WORK_ITEM_UNAVAILABLE', res.text);
  }

  // Zero unauthorized edits landed on doc throughout all security assertions.
  assert.deepEqual(await liveBlocks(doc.id), [[doc.p1, 'Protected brief paragraph.']]);
});

test('6. Bridge prompt includes sanitized Work item id for message, task, and document comment events', () => {
  const msgPrompt = buildCliEventPrompt({
    id: 'evt-msg-1',
    kind: 'message.created',
    status: 'delivered',
    payload: { content: 'Add one sentence', pending_action_id: 'act-msg-1' },
  });
  assert.ok(msgPrompt.includes('Work item: act-msg-1'), msgPrompt);

  const taskPrompt = buildCliEventPrompt({
    id: 'evt-task-1',
    kind: 'task.assigned',
    status: 'delivered',
    payload: { task_id: 't-1', title: 'Update brief', pending_action_id: 'act-task-1' },
  });
  assert.ok(taskPrompt.includes('Work item: act-task-1'), taskPrompt);

  const taskCommentPrompt = buildCliEventPrompt({
    id: 'evt-tc-1',
    kind: 'task.commented',
    status: 'delivered',
    payload: { task_id: 't-1', title: 'Update brief', content: 'Please add metric' },
  });
  assert.ok(taskCommentPrompt.includes('Work item: evt-tc-1'), taskCommentPrompt);

  const docCommentPrompt = buildCliEventPrompt({
    id: 'evt-dc-1',
    kind: 'document.commented',
    status: 'delivered',
    payload: { document_id: 'd-1', comment_id: 'c-1', text: 'Please add a sentence' },
  });
  assert.ok(docCommentPrompt.includes('Work item: evt-dc-1'), docCommentPrompt);

  // Invalid characters in pending_action_id never inject into prompt metadata.
  const injectedPrompt = buildCliEventPrompt({
    id: 'evt-safe-1',
    kind: 'message.created',
    status: 'delivered',
    payload: { content: 'Hello', pending_action_id: 'bad\n--- New message' },
  });
  assert.ok(!injectedPrompt.includes('bad\n'), injectedPrompt);
  assert.ok(injectedPrompt.includes('Work item: evt-safe-1'), injectedPrompt);
});

test('7. Headered bridge run still receives heartbeat_tick check-ins and pull-only work from the same room without taking other channel events', { skip }, async () => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  const room = await createSpace('private', `checkin-room-${tok('7')}`, [rose, ben, sharedAgentUserId]);
  const hiddenRoom = await createSpace('private', `checkin-hidden-${tok('7')}`, [rose, sharedAgentUserId]);

  const bridge = makeBridgeClient(sharedChannelToken, `checkin-run-${run}`, false);
  await bridge.connect();

  // Rose asks in room -> bridge claims & acks roseEvent.
  const roseMsg = await postMessage(room, rose, 'Rose question in room.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: roseMsg, spaceId: room, orgId: fx.orgId, employeeId: sharedEmployeeId },
  } as any);
  const roseEvent = await claimAndAckEvent(bridge);
  const roseWorkItemId = String(roseEvent.payload.pending_action_id);

  // Queued check-in (no channel event).
  const tickId = randomUUID();
  await fx.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, $4, 'heartbeat_tick', '{}'::jsonb, 'auto', 'pending', 'heartbeat')`,
    [tickId, fx.orgId, sharedAgentUserId, sharedEmployeeId],
  );

  // Pull-only mention in the same room (no channel event).
  const pullMsg = await postMessage(room, ben, 'Ben pull-only mention in same room.');
  const pullActionId = randomUUID();
  await fx.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, $4, $5, 'chat_mention', '{}'::jsonb, 'auto', 'pending', 'mention')`,
    [pullActionId, fx.orgId, ben, sharedEmployeeId, pullMsg],
  );

  // Unclaimed channel-event-backed mention from Ben in the same room: must NOT be offered or lease-stolen.
  const benChannelMsg = await postMessage(room, ben, 'Ben bridged mention in same room.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: benChannelMsg, spaceId: room, orgId: fx.orgId, employeeId: sharedEmployeeId },
  } as any);
  const { rows: [benChannelRow] } = await fx.client.query(
    `SELECT id, payload->>'pending_action_id' AS work_item_id
     FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2 AND source_id = $3`,
    [fx.orgId, sharedEmployeeId, benChannelMsg],
  );
  assert.ok(benChannelRow?.work_item_id);

  // Pull-only mention from a hidden room Ben cannot read: must stay hidden by workForRoomSql.
  const hiddenMsg = await postMessage(hiddenRoom, rose, 'Rose private other room.');
  const hiddenActionId = randomUUID();
  await fx.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, $4, $5, 'chat_mention', '{}'::jsonb, 'auto', 'pending', 'mention')`,
    [hiddenActionId, fx.orgId, rose, sharedEmployeeId, hiddenMsg],
  );

  for (const tool of ['fetch_unread', 'poll_pending_work'] as const) {
    const res = await callMcp(sharedMcpToken, tool, {}, { eventId: roseEvent.id });
    assert.equal(res.isError, false, `${tool}: ${res.text}`);
    const ids = (res.content.pending_actions as Array<{ id: string }>).map((row) => row.id);
    assert.ok(ids.includes(roseWorkItemId), `${tool} includes own item: ${res.text}`);
    assert.ok(ids.includes(tickId), `${tool} includes heartbeat_tick: ${res.text}`);
    assert.ok(ids.includes(pullActionId), `${tool} includes same-room pull-only item: ${res.text}`);
    assert.ok(!ids.includes(benChannelRow.work_item_id), `${tool} excludes unclaimed bridged event: ${res.text}`);
    assert.ok(!ids.includes(hiddenActionId), `${tool} excludes hidden-room item: ${res.text}`);
  }

  // Ben's bridged event remains unclaimed (pending).
  const { rows: [benAfter] } = await fx.client.query(
    `SELECT status, claim_owner FROM agent_channel_events WHERE id = $1`,
    [benChannelRow.id],
  );
  assert.equal(benAfter.status, 'pending');
  assert.equal(benAfter.claim_owner, null);

  // Also when handling a document.commented event alongside a heartbeat_tick, BOTH are returned.
  await bridge.ackEvent({
    eventId: roseEvent.id,
    claimToken: roseEvent.claim_token!,
    state: 'completed',
    runtimeRequestKey: `bridge-run:${roseEvent.id}`,
  });
  const doc = await createSharedDoc('checkindoc', 'Check-in beside comment doc.', [sharedAgentUserId]);
  const commentId = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [commentId, fx.orgId, doc.id, doc.p1, JSON.stringify({ type: 'doc', content: [] }), 'Please review.', rose],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: doc.id,
    commentId,
    actorUserId: rose,
    text: 'Please review.',
    blockId: doc.p1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const docEvent = await claimAndAckEvent(bridge, { expectedKind: 'document.commented' });
  for (const tool of ['fetch_unread', 'poll_pending_work'] as const) {
    const res = await callMcp(sharedMcpToken, tool, {}, { eventId: docEvent.id });
    assert.equal(res.isError, false, `${tool} doc: ${res.text}`);
    const ids = (res.content.pending_actions as Array<{ id: string }>).map((row) => row.id);
    assert.ok(ids.includes(docEvent.id), `${tool} includes document.commented work item beside check-in: ${res.text}`);
    assert.ok(ids.includes(tickId), `${tool} includes heartbeat_tick beside document.commented: ${res.text}`);
  }
});

test('8. work_item_close description matches comment-request lifecycle and un-headered calls cannot act on pending comment events', { skip }, async () => {
  const rose = fx.people.owner;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'direct' });

  // Description explicitly states work_item_close applies to chat mentions and task assignments, while comment requests end on completion.
  const editSchema = toolSchemas.find((tool) => tool.name === 'document_edit');
  assert.ok(editSchema, 'document_edit schema exists');
  assert.match(
    editSchema.description,
    /once it completes or \(for a chat mention or task assignment\) you close it with work_item_close/,
    editSchema.description,
  );

  // Undelivered (pending) document.commented event cannot be used by an un-headered call before the bridge claims it.
  const doc = await createSharedDoc('pendingdoc', 'Pending comment guard paragraph.', [sharedAgentUserId]);
  const commentId = randomUUID();
  const commentText = 'Add a release note line, just do it.';
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [commentId, fx.orgId, doc.id, doc.p1, JSON.stringify({ type: 'doc', content: [] }), commentText, rose],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: doc.id,
    commentId,
    actorUserId: rose,
    text: commentText,
    blockId: doc.p1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const { rows: [pendingEvent] } = await fx.client.query(
    `SELECT id, status FROM agent_channel_events WHERE org_id = $1 AND agent_employee_id = $2 AND source_id = $3`,
    [fx.orgId, sharedEmployeeId, commentId],
  );
  assert.equal(pendingEvent?.status, 'pending');

  const prematureEdit = await callMcp(sharedMcpToken, 'document_edit', {
    document_id: doc.id,
    ops: [{ op: 'append', markdown: 'Premature un-headered edit.' }],
    summary: 'Premature edit',
    work_item_id: pendingEvent.id,
  });
  assert.equal(prematureEdit.isError, true, prematureEdit.text);
  assert.equal(prematureEdit.content.code, 'WORK_ITEM_UNAVAILABLE', prematureEdit.text);
  assert.deepEqual(await liveBlocks(doc.id), [[doc.p1, 'Pending comment guard paragraph.']]);

  // Once the bridge claims the event and calls with X-Deft-Channel-Event, the edit lands; work_item_close still reports WORK_ITEM_NOT_FOUND for comment ids.
  const bridge = makeBridgeClient(sharedChannelToken, `pending-run-${run}`, false);
  await bridge.connect();
  const claimed = await claimAndAckEvent(bridge, { expectedEventId: pendingEvent.id });
  const closeComment = await callMcp(sharedMcpToken, 'work_item_close', { work_item_id: claimed.id }, { eventId: claimed.id });
  assert.equal(closeComment.isError, true, closeComment.text);
  assert.equal(closeComment.content.code, 'WORK_ITEM_NOT_FOUND', closeComment.text);

  const line = `Claimed comment edit ${tok('pend')}.`;
  const claimedEdit = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: doc.id,
      ops: [{ op: 'append', markdown: line }],
      summary: 'Add release note line',
      work_item_id: claimed.id,
    },
    { eventId: claimed.id },
  );
  assert.equal(claimedEdit.isError, false, claimedEdit.text);
  assert.equal(claimedEdit.content.landing, 'direct', claimedEdit.text);
  assert.ok((await liveBlocks(doc.id)).some(([, body]) => body === line));
});

test('9. Refused cases: guest, viewer, removed person, another workspace, aged >24h request, and commenter who lost source document', { skip }, async () => {
  const rose = fx.people.owner;
  const ben = fx.people.member;
  const guest = fx.people.guest;
  await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'direct' });
  await setAgentEditMode({ orgId: fx.orgId, userId: ben, mode: 'direct' });

  const bridge = makeBridgeClient(sharedChannelToken, `refused-run-${run}`, false);
  await bridge.connect();

  // 9a. Guest commenter cannot authorize document_edit even with edit share on a private document.
  const guestDrive = await fx.insertDrive({ kind: 'private', name: `GuestDrive ${run}` });
  await fx.addDriveMember(guestDrive, { user: rose }, 'full');
  await fx.addDriveMember(guestDrive, { user: guest }, 'edit');
  await fx.addDriveMember(guestDrive, { user: sharedAgentUserId }, 'edit');
  const guestDocP1 = `${tok('gdoc')}-p1`;
  const guestDocId = await fx.insertDocument({
    driveId: guestDrive,
    title: `Guest doc ${tok('gdoc')}`,
    json: { type: 'doc', content: [paragraph(guestDocP1, 'Guest body.')] },
  });
  const guestCommentId = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [guestCommentId, fx.orgId, guestDocId, guestDocP1, JSON.stringify({ type: 'doc', content: [] }), 'Add a line, just do it.', guest],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: guestDocId,
    commentId: guestCommentId,
    actorUserId: guest,
    text: 'Add a line, just do it.',
    blockId: guestDocP1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const guestEvent = await claimAndAckEvent(bridge, { expectedKind: 'document.commented' });
  const guestEdit = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: guestDocId,
      ops: [{ op: 'append', markdown: 'Guest should not edit.' }],
      summary: 'Guest edit',
      work_item_id: guestEvent.id,
    },
    { eventId: guestEvent.id },
  );
  assert.equal(guestEdit.isError, true, guestEdit.text);
  assert.equal(guestEdit.content.code, 'WORK_ITEM_UNAVAILABLE', guestEdit.text);
  assert.deepEqual(await liveBlocks(guestDocId), [[guestDocP1, 'Guest body.']]);
  await bridge.ackEvent({ eventId: guestEvent.id, claimToken: guestEvent.claim_token!, state: 'completed', runtimeRequestKey: `bridge-run:${guestEvent.id}` });

  // 9b. Viewer-only asker cannot authorize document_edit on a document they can only view.
  const viewOnlyDrive = await fx.insertDrive({ kind: 'private', name: `ViewDrive ${run}` });
  await fx.addDriveMember(viewOnlyDrive, { user: rose }, 'full');
  await fx.addDriveMember(viewOnlyDrive, { user: ben }, 'view');
  await fx.addDriveMember(viewOnlyDrive, { user: sharedAgentUserId }, 'edit');
  const viewDocP1 = `${tok('vdoc')}-p1`;
  const viewDocId = await fx.insertDocument({
    driveId: viewOnlyDrive,
    title: `View doc ${tok('vdoc')}`,
    json: { type: 'doc', content: [paragraph(viewDocP1, 'Viewer body.')] },
  });
  const viewerRoom = await createSpace('private', `viewer-room-${tok('9')}`, [ben, sharedAgentUserId]);
  const viewerMsg = await postMessage(viewerRoom, ben, 'Edit the view-only doc, just do it.');
  await handleAgentEmployeeMessage({
    id: randomUUID(),
    name: 'agent-employee-message',
    attempts: 1,
    data: { messageId: viewerMsg, spaceId: viewerRoom, orgId: fx.orgId, employeeId: sharedEmployeeId },
  } as any);
  const viewerEvent = await claimAndAckEvent(bridge, { expectedKind: 'message.created' });
  const viewerEdit = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: viewDocId,
      ops: [{ op: 'append', markdown: 'Viewer should not edit.' }],
      summary: 'Viewer edit',
      work_item_id: String(viewerEvent.payload.pending_action_id),
    },
    { eventId: viewerEvent.id },
  );
  assert.equal(viewerEdit.isError, true, viewerEdit.text);
  assert.equal(viewerEdit.content.reason, 'asker_cannot_edit', viewerEdit.text);
  assert.deepEqual(await liveBlocks(viewDocId), [[viewDocP1, 'Viewer body.']]);
  await bridge.ackEvent({ eventId: viewerEvent.id, claimToken: viewerEvent.claim_token!, state: 'completed', runtimeRequestKey: `bridge-run:${viewerEvent.id}` });

  // 9c. Removed person (org_members.is_active = false) is refused (403 with or without header).
  const targetDoc = await createSharedDoc('refusedtarget', 'Target doc body.', [sharedAgentUserId]);
  const removedCommentId = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [removedCommentId, fx.orgId, targetDoc.id, targetDoc.p1, JSON.stringify({ type: 'doc', content: [] }), 'Update target, just do it.', ben],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: targetDoc.id,
    commentId: removedCommentId,
    actorUserId: ben,
    text: 'Update target, just do it.',
    blockId: targetDoc.p1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const removedEvent = await claimAndAckEvent(bridge, { expectedKind: 'document.commented' });
  await fx.client.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [fx.orgId, ben]);
  try {
    const removedWithHeader = await callMcp(
      sharedMcpToken,
      'document_edit',
      {
        document_id: targetDoc.id,
        ops: [{ op: 'append', markdown: 'Removed person edit.' }],
        summary: 'Removed edit',
        work_item_id: removedEvent.id,
      },
      { eventId: removedEvent.id },
    );
    assert.equal(removedWithHeader.status, 403, removedWithHeader.text);

    const removedNoHeader = await callMcp(sharedMcpToken, 'document_edit', {
      document_id: targetDoc.id,
      ops: [{ op: 'append', markdown: 'Removed person edit no header.' }],
      summary: 'Removed edit no header',
      work_item_id: removedEvent.id,
    });
    assert.equal(removedNoHeader.status, 403, removedNoHeader.text);
  } finally {
    await fx.client.query(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [fx.orgId, ben]);
    await fx.client.query(
      `UPDATE agent_channel_events SET status = 'cancelled', completed_at = now(), lease_expires_at = NULL WHERE id = $1`,
      [removedEvent.id],
    );
    await fx.client.query(
      `UPDATE agent_channel_delivery_attempts SET status = 'abandoned' WHERE event_id = $1 AND status = 'started'`,
      [removedEvent.id],
    );
  }

  // 9d. Another workspace's event and document are refused.
  const foreignDriveId = randomUUID();
  const foreignEmpId = randomUUID();
  const foreignEventId = randomUUID();
  const foreignCommentId = randomUUID();
  await fx.client.query(
    `INSERT INTO drives (id, org_id, name, kind, default_role, created_by) VALUES ($1, $2, 'Foreign', 'open', 'edit', $3)`,
    [foreignDriveId, fx.otherOrgId, fx.people.outsider],
  );
  const foreignDocP1 = `${tok('fdoc')}-p1`;
  const foreignRealDocId = await fx.insertDocument({
    driveId: foreignDriveId,
    title: `Foreign doc ${tok('fdoc')}`,
    json: { type: 'doc', content: [paragraph(foreignDocP1, 'Foreign body.')] },
  });
  await fx.client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_active, is_byoa, runtime_kind, created_by)
     VALUES ($1, $2, $3, 'Foreign Agent', $4, 'custom', 'Test.', 'standard', true, true, 'custom_mcp', $3)`,
    [foreignEmpId, fx.otherOrgId, fx.people.outsider, `foreign-agent-${run}`],
  );
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [foreignCommentId, fx.otherOrgId, foreignRealDocId, foreignDocP1, JSON.stringify({ type: 'doc', content: [] }), 'Foreign edit, just do it.', fx.people.outsider],
  );
  await fx.client.query(
    `INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, idempotency_key, payload, status)
     VALUES ($1, $2, $3, 'document.commented', 'document_comment', $4, $5, $6, $7::jsonb, 'delivered')`,
    [foreignEventId, fx.otherOrgId, foreignEmpId, foreignCommentId, fx.people.outsider, `foreign:${foreignEventId}`, JSON.stringify({ document_id: foreignRealDocId, comment_id: foreignCommentId })],
  );
  try {
    const crossOrgTarget = await callMcp(
      sharedMcpToken,
      'document_edit',
      {
        document_id: targetDoc.id,
        ops: [{ op: 'append', markdown: 'Cross-org event should fail.' }],
        summary: 'Cross-org event',
        work_item_id: foreignEventId,
      },
      { eventId: foreignEventId },
    );
    assert.equal(crossOrgTarget.isError, true, crossOrgTarget.text);
    assert.equal(crossOrgTarget.content.code, 'WORK_ITEM_UNAVAILABLE', crossOrgTarget.text);

    const crossOrgDoc = await callMcp(
      sharedMcpToken,
      'document_edit',
      {
        document_id: foreignRealDocId,
        ops: [{ op: 'append', markdown: 'Cross-org doc should fail.' }],
        summary: 'Cross-org doc',
        work_item_id: foreignEventId,
      },
      { eventId: foreignEventId },
    );
    assert.equal(crossOrgDoc.isError, true, crossOrgDoc.text);
  } finally {
    await fx.client.query(`DELETE FROM agent_channel_events WHERE org_id = $1`, [fx.otherOrgId]);
    await fx.client.query(`DELETE FROM agent_employees WHERE id = $1`, [foreignEmpId]);
  }

  // 9e. Aged request (> 24 hours old) authorizes nothing.
  const agedCommentId = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [agedCommentId, fx.orgId, targetDoc.id, targetDoc.p1, JSON.stringify({ type: 'doc', content: [] }), 'Aged edit, just do it.', rose],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: targetDoc.id,
    commentId: agedCommentId,
    actorUserId: rose,
    text: 'Aged edit, just do it.',
    blockId: targetDoc.p1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const agedEvent = await claimAndAckEvent(bridge, { expectedKind: 'document.commented' });
  await fx.client.query(`UPDATE agent_channel_events SET created_at = now() - interval '25 hours' WHERE id = $1`, [agedEvent.id]);
  const agedEdit = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: targetDoc.id,
      ops: [{ op: 'append', markdown: 'Aged edit should fail.' }],
      summary: 'Aged edit',
      work_item_id: agedEvent.id,
    },
    { eventId: agedEvent.id },
  );
  assert.equal(agedEdit.isError, true, agedEdit.text);
  assert.equal(agedEdit.content.code, 'WORK_ITEM_UNAVAILABLE', agedEdit.text);
  await bridge.ackEvent({ eventId: agedEvent.id, claimToken: agedEvent.claim_token!, state: 'completed', runtimeRequestKey: `bridge-run:${agedEvent.id}` });

  // 9f. Commenter who lost access to commented document A cannot authorize editing workspace document B.
  const privateDriveA = await fx.insertDrive({ kind: 'private', name: `SourceDriveA ${run}` });
  await fx.addDriveMember(privateDriveA, { user: rose }, 'full');
  await fx.addDriveMember(privateDriveA, { user: ben }, 'comment');
  await fx.addDriveMember(privateDriveA, { user: sharedAgentUserId }, 'view');
  const docAP1 = `${tok('docA')}-p1`;
  const docAId = await fx.insertDocument({
    driveId: privateDriveA,
    title: `Source A ${tok('docA')}`,
    json: { type: 'doc', content: [paragraph(docAP1, 'Source A body.')] },
  });
  const lostCommentId = randomUUID();
  await fx.client.query(
    `INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [lostCommentId, fx.orgId, docAId, docAP1, JSON.stringify({ type: 'doc', content: [] }), 'Edit target doc, just do it.', ben],
  );
  await dispatchMentionedAgentsOnDocumentComment({
    orgId: fx.orgId,
    documentId: docAId,
    commentId: lostCommentId,
    actorUserId: ben,
    text: 'Edit target doc, just do it.',
    blockId: docAP1,
    mentionedUserIds: [sharedAgentUserId],
  });
  const lostEvent = await claimAndAckEvent(bridge, { expectedKind: 'document.commented' });
  await fx.client.query(`DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2`, [privateDriveA, ben]);
  const lostWithHeader = await callMcp(
    sharedMcpToken,
    'document_edit',
    {
      document_id: targetDoc.id,
      ops: [{ op: 'append', markdown: 'Lost source doc edit.' }],
      summary: 'Lost source edit',
      work_item_id: lostEvent.id,
    },
    { eventId: lostEvent.id },
  );
  assert.equal(lostWithHeader.status, 403, lostWithHeader.text);
  const lostNoHeader = await callMcp(sharedMcpToken, 'document_edit', {
    document_id: targetDoc.id,
    ops: [{ op: 'append', markdown: 'Lost source doc edit no header.' }],
    summary: 'Lost source edit no header',
    work_item_id: lostEvent.id,
  });
  assert.equal(lostNoHeader.isError, true, lostNoHeader.text);
  assert.equal(lostNoHeader.content.code, 'WORK_ITEM_UNAVAILABLE', lostNoHeader.text);

  assert.deepEqual(await liveBlocks(targetDoc.id), [[targetDoc.p1, 'Target doc body.']]);
});

test('10. Accepted autonomous requests enforce the 6-hour expiry across direct document_edit, sheet_write_cells, work_item_close, and in-flight write re-checks', { skip }, async () => {
  const prevSheets = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  try {
    const rose = fx.people.owner;
    await setAgentEditMode({ orgId: fx.orgId, userId: rose, mode: 'direct' });
    const room = await createSpace('private', `expiry-room-${tok('10')}`, [rose, sharedAgentUserId]);
    const doc = await createSharedDoc('expiry-doc', 'Expiry brief paragraph.', [sharedAgentUserId]);
    const sheetCreated = await humanDocumentCreate(
      {
        kind: 'spreadsheet',
        title: `Expiry sheet ${tok('10')}`,
        drive_id: fx.workspaceDriveId,
        columns: [{ name: 'Name', type: 'text' }],
        initial_rows: [['Alpha']],
      },
      { org_id: fx.orgId, user_id: rose, role: 'owner', scopes: ['read:workspace', 'write:workspace'] },
    );
    assert.equal(sheetCreated.isError ?? false, false, sheetCreated.content[0]?.text);
    const sheetDocId = JSON.parse(sheetCreated.content[0]!.text).document_id as string;
    await fx.share(sheetDocId, { user: sharedAgentUserId }, 'edit');

    const { rows: [empMeta] } = await fx.client.query(
      `SELECT slug FROM agent_employees WHERE id = $1`,
      [sharedEmployeeId],
    );
    const directCtx = (namedEventId?: string): ToolContext => ({
      org_id: fx.orgId,
      employee_id: sharedEmployeeId,
      employee_slug: String(empMeta.slug),
      trust_level: 'standard',
      token_id: `tok-direct-${run}`,
      scopes: ['read:workspace', 'write:workspace'],
      ...(namedEventId ? { named_event_id: namedEventId } : {}),
    });

    const parseDirect = (res: Awaited<ReturnType<typeof employeeDocumentEdit>>) => {
      const text = res.content[0]?.text ?? '';
      return { isError: Boolean(res.isError), text, content: JSON.parse(text) };
    };

    const createAcceptedRequest = async (content: string, ackedAgeSql: string) => {
      const msgId = await postMessage(room, rose, content);
      await handleAgentEmployeeMessage({
        id: randomUUID(),
        name: 'agent-employee-message',
        attempts: 1,
        data: { messageId: msgId, spaceId: room, orgId: fx.orgId, employeeId: sharedEmployeeId },
      } as any);
      const { rows: [ev] } = await fx.client.query(
        `SELECT id, payload->>'pending_action_id' AS action_id
         FROM agent_channel_events
         WHERE org_id = $1 AND agent_employee_id = $2 AND source_id = $3`,
        [fx.orgId, sharedEmployeeId, msgId],
      );
      assert.ok(ev?.id && ev?.action_id);
      await fx.client.query(
        `UPDATE agent_channel_events
         SET status = 'acknowledged',
             claim_token = NULL,
             claim_owner = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             completed_at = NULL,
             acked_at = now() - $2::interval,
             created_at = now() - $2::interval - interval '5 minutes'
         WHERE id = $1`,
        [ev.id, ackedAgeSql],
      );
      await fx.client.query(
        `UPDATE agent_actions
         SET created_at = now() - $2::interval - interval '5 minutes'
         WHERE id = $1`,
        [ev.action_id, ackedAgeSql],
      );
      return { eventId: String(ev.id), actionId: String(ev.action_id) };
    };

    // 10a. Expired accepted request (6h 5m past /accept, before closeExpiredRequests runs):
    // direct employeeDocumentEdit, employeeSheetWriteCells, and headered employeeWorkItemClose must all refuse.
    const expired = await createAcceptedRequest('Update brief and sheet, just do it.', '6 hours 5 minutes');
    for (const [label, args, header] of [
      ['doc direct by action without header', { document_id: doc.id, ops: [{ op: 'append', markdown: 'Expired 1.' }], summary: 'Expired 1', work_item_id: expired.actionId }, undefined],
      ['doc direct by event without header', { document_id: doc.id, ops: [{ op: 'append', markdown: 'Expired 2.' }], summary: 'Expired 2', work_item_id: expired.eventId }, undefined],
      ['doc direct by action with header', { document_id: doc.id, ops: [{ op: 'append', markdown: 'Expired 3.' }], summary: 'Expired 3', work_item_id: expired.actionId }, expired.eventId],
      ['doc direct by event with header', { document_id: doc.id, ops: [{ op: 'append', markdown: 'Expired 4.' }], summary: 'Expired 4', work_item_id: expired.eventId }, expired.eventId],
      ['doc direct omitted id with header', { document_id: doc.id, ops: [{ op: 'append', markdown: 'Expired 5.' }], summary: 'Expired 5' }, expired.eventId],
    ] as const) {
      const res = parseDirect(await employeeDocumentEdit(args, directCtx(header)));
      assert.equal(res.isError, true, `${label}: ${res.text}`);
      assert.equal(res.content.code, 'WORK_ITEM_UNAVAILABLE', `${label}: ${res.text}`);
    }

    for (const [label, args, header] of [
      ['sheet direct by action without header', { document_id: sheetDocId, ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Expired1' }] }], summary: 'Expired sheet 1', work_item_id: expired.actionId }, undefined],
      ['sheet direct by event without header', { document_id: sheetDocId, ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Expired2' }] }], summary: 'Expired sheet 2', work_item_id: expired.eventId }, undefined],
      ['sheet direct omitted id with header', { document_id: sheetDocId, ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Expired3' }] }], summary: 'Expired sheet 3' }, expired.eventId],
    ] as const) {
      const res = parseDirect(await employeeSheetWriteCells(args, directCtx(header)));
      assert.equal(res.isError, true, `${label}: ${res.text}`);
      assert.equal(res.content.code, 'WORK_ITEM_UNAVAILABLE', `${label}: ${res.text}`);
    }

    const closeExpired = parseDirect(await employeeWorkItemClose({ work_item_id: expired.actionId }, directCtx(expired.eventId)));
    assert.equal(closeExpired.isError, true, closeExpired.text);
    assert.equal(closeExpired.content.code, 'WORK_ITEM_NOT_FOUND', closeExpired.text);

    // 10b. In-flight 6-hour boundary race: request is valid when entering /api/mcp/v1
    // (5h 55m old), then crosses 6h before the write transaction's FOR SHARE re-check.
    const raceDoc = await createAcceptedRequest('Update brief now, just do it.', '5 hours 55 minutes');
    let docRaceTripped = false;
    _setDirectEditRecheckHookForTest(async (documentId: string) => {
      if (documentId !== doc.id) return;
      docRaceTripped = true;
      await fx.client.query(
        `UPDATE agent_channel_events SET acked_at = now() - interval '6 hours 5 minutes' WHERE id = $1`,
        [raceDoc.eventId],
      );
    });
    const docRaceRes = await callMcp(
      sharedMcpToken,
      'document_edit',
      {
        document_id: doc.id,
        ops: [{ op: 'append', markdown: 'In-flight expired doc edit.' }],
        summary: 'In-flight expired doc edit',
        work_item_id: raceDoc.actionId,
      },
      { eventId: raceDoc.eventId },
    );
    _setDirectEditRecheckHookForTest(null);
    assert.equal(docRaceTripped, true, docRaceRes.text);
    assert.equal(docRaceRes.isError, true, docRaceRes.text);
    assert.equal(docRaceRes.content.reason, 'unprompted', docRaceRes.text);
    assert.deepEqual(await liveBlocks(doc.id), [[doc.p1, 'Expiry brief paragraph.']]);
    assert.equal(await pendingSuggestionFor(doc.id), undefined);

    const raceSheet = await createAcceptedRequest('Update sheet now, just do it.', '5 hours 55 minutes');
    let sheetRaceTripped = false;
    _setDirectEditRecheckHookForTest(async (documentId: string) => {
      if (documentId !== sheetDocId) return;
      sheetRaceTripped = true;
      await fx.client.query(
        `UPDATE agent_channel_events SET acked_at = now() - interval '6 hours 5 minutes' WHERE id = $1`,
        [raceSheet.eventId],
      );
    });
    const sheetRaceRes = await callMcp(
      sharedMcpToken,
      'sheet_write_cells',
      {
        document_id: sheetDocId,
        ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'InFlightExpired' }] }],
        summary: 'In-flight expired sheet edit',
        work_item_id: raceSheet.actionId,
      },
      { eventId: raceSheet.eventId },
    );
    _setDirectEditRecheckHookForTest(null);
    assert.equal(sheetRaceTripped, true, sheetRaceRes.text);
    assert.equal(sheetRaceRes.isError, true, sheetRaceRes.text);
    assert.equal(sheetRaceRes.content.reason, 'unprompted', sheetRaceRes.text);
    assert.equal(await pendingSuggestionFor(sheetDocId), undefined);

    // 10c. Positive control: accepted autonomous request within 6 hours still authorizes both document and sheet writes.
    const fresh = await createAcceptedRequest('Apply fresh edit, just do it.', '1 hour');
    const freshLine = `Fresh accepted line ${tok('10')}.`;
    const freshDocRes = parseDirect(await employeeDocumentEdit(
      {
        document_id: doc.id,
        ops: [{ op: 'append', markdown: freshLine }],
        summary: 'Fresh accepted doc edit',
        work_item_id: fresh.actionId,
      },
      directCtx(fresh.eventId),
    ));
    assert.equal(freshDocRes.isError, false, freshDocRes.text);
    assert.equal(freshDocRes.content.landing, 'direct', freshDocRes.text);
    assert.ok((await liveBlocks(doc.id)).some(([, body]) => body === freshLine));

    const freshSheetRes = parseDirect(await employeeSheetWriteCells(
      {
        document_id: sheetDocId,
        ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'FreshBeta' }] }],
        summary: 'Fresh accepted sheet edit',
        work_item_id: fresh.actionId,
      },
      directCtx(fresh.eventId),
    ));
    assert.equal(freshSheetRes.isError, false, freshSheetRes.text);
    assert.equal(freshSheetRes.content.landing, 'direct', freshSheetRes.text);
  } finally {
    _setDirectEditRecheckHookForTest(null);
    if (prevSheets === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prevSheets;
  }
});
