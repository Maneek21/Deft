/**
 * S1: comments on documents, and the agent's comment tool (spec 5.5, 5.10;
 * plan Task S1).
 *
 * - A thread is started and replied to with comment access or above; a viewer
 *   reads them and gets 403 writing. Resolving and reopening is seen by
 *   everyone who can open the document.
 * - A mention notifies with document_mention; a reply notifies the thread and
 *   the document's creator with document_comment, never the actor.
 * - A thread whose block is gone is listed as orphaned.
 * - comment_on_document from chat waits for the one-click card; in background
 *   mode an employee with access comments directly. The comment's text never
 *   reaches the action or the run (rule C4).
 * - A member's export holds comments only on documents they can open.
 *
 * The model is a stub (agent-llm's createAgentMessage); the reply worker,
 * the runner, the tools and the approvals run for real against a disposable DB:
 *   pnpm --filter @deft/api test test/document-comments-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test, type TestContext } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import * as Y from 'yjs';
import { jsonToYDoc, yDocToJson, type jsonToText } from '@deft/doc-schema';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { planningGrowth, type Growth } from './fixtures/planning-growth.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/** What the model was sent on each call of the run, as JSON. */
const providerCalls: string[] = [];
let nextResponses: Array<{ content: any[]; stop_reason: string }> = [];

const actualLlm = await import('../src/lib/agent-llm.js');
mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, { namedExports: {
  ...actualLlm,
  createAgentMessage: async (params: { messages: unknown }) => {
    providerCalls.push(JSON.stringify(params.messages));
    const next = nextResponses.shift() ?? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' };
    return { ...next, usage: { input_tokens: 5, output_tokens: 5 } };
  },
} });
// No provider is reached: the action compiler and the verifier fail fast.
const actualRouter = await import('../src/lib/llm.js');
mock.module(new URL('../src/lib/llm.ts', import.meta.url).href, { namedExports: {
  ...actualRouter,
  llm: async () => { throw new Error('no provider in this test'); },
} });
const actualDiscovery = await import('../src/lib/app-installed-tool-discovery.js');
mock.module(new URL('../src/lib/app-installed-tool-discovery.ts', import.meta.url).href, { namedExports: {
  ...actualDiscovery,
  installedToolSchemas: async () => [],
} });
const actualMcp = await import('../src/lib/mcp-tools.js');
mock.module(new URL('../src/lib/mcp-tools.ts', import.meta.url).href, { namedExports: {
  ...actualMcp,
  getMCPToolsForAgent: async () => [],
} });
const actualRetrieve = await import('../src/lib/retrieve-context.js');
mock.module(new URL('../src/lib/retrieve-context.ts', import.meta.url).href, { namedExports: {
  ...actualRetrieve,
  retrieveContext: async () => [],
} });
const actualAiConfig = await import('../src/lib/org-ai-config.js');
mock.module(new URL('../src/lib/org-ai-config.ts', import.meta.url).href, { namedExports: {
  ...actualAiConfig,
  resolveReasonProvider: async () => ({ provider: 'anthropic', model: 'test-model', apiKey: 'test-key' }),
  getOrgAIConfig: async () => ({ api_keys: {} }),
} });

/**
 * Owner review (a): set by a test to fail a comment notice's write, through
 * the real createNotificationIfAllowed. `before` runs before the real insert
 * (a write that never happens), `after` after it (so a throw rolls the insert
 * back when it runs in a transaction). Each gets the recipient and the type.
 */
const inject: {
  before?: (userId: string, type: string) => Promise<void>;
  after?: (userId: string, type: string) => Promise<void>;
} = {};
const actualPolicy = await import('../src/lib/notification-policy.js');
mock.module(new URL('../src/lib/notification-policy.ts', import.meta.url).href, { namedExports: {
  ...actualPolicy,
  createNotificationIfAllowed: async (...args: Parameters<typeof actualPolicy.createNotificationIfAllowed>) => {
    const values = args[0];
    const type = String(values.type);
    const comment = type === 'document_mention' || type === 'document_comment';
    if (comment && inject.before) await inject.before(values.user_id, type);
    const row = await actualPolicy.createNotificationIfAllowed(...args);
    if (comment && inject.after) await inject.after(values.user_id, type);
    return row;
  },
} });

const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const { dequeueJob, QUEUE_NAMES } = await import('../src/lib/queues.js');
const { _getScheduledJobHandlerForTest, _processDequeuedJobForTest } = await import('../src/workers/index.js');
const { ensureDeftyDm, ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { handleAgentReply } = await import('../src/workers/handlers/agent-reply.js');
const { agentRoutes } = await import('../src/routes/agent.js');
const { documentRoutes } = await import('../src/routes/documents.js');
/** The comment routes, for RED runs against code that has none yet. */
const commentRoutesModule = await import('../src/routes/document-comments.js').catch(() => null) as Record<string, any> | null;
const { DRIVES_DOCUMENTS } = await import('../src/lib/workspace-export/datasets-documents.js');
const { db, closeDb } = await import('../src/lib/db.js');
const { documentComments, documentCommentReplies } = await import('@deft/db/documents') as Record<string, any>;

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let deftyId: string;

type JSONContent = Parameters<typeof jsonToText>[0];
type Statement = { sql: string; params: unknown[] };
const query = (statement: SQL): Statement => new PgDialect().sqlToQuery(statement);

before(async () => {
  if (skip) return;
  const comments = commentRoutesModule?.documentCommentRoutes;
  fx = await setupDrivesFixture('s1', {
    routes: [
      { path: '/api/agent', app: agentRoutes },
      { path: '/api/documents', app: documentRoutes },
      ...(comments ? [{ path: '/api/documents/:id/comments', app: comments }] : []),
    ],
  });
  deftyId = await ensureDeftyMembership(fx.orgId);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const q = (text: string) => fx.client.query(text, [[fx.orgId, fx.otherOrgId]]);
    // The comments go before the fixture's own teardown: they name the actions removed here.
    for (const table of ['document_comment_replies', 'document_comments', 'attention_events', 'attention_items', 'action_receipts',
      'agent_action_approvers', 'agent_actions', 'agent_plans', 'job_queue', 'messages']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const token = (label: string) => `s1${label}${run}`;
const paragraph = (id: string, body: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });
/** A comment body: one paragraph of `body`, then the people `mentions` names as mention nodes. */
const commentBody = (body: string, mentions: string[] = []) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: body }, ...mentions.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }],
});

/** A document of two paragraphs whose ids are `${prefix}-a` and `${prefix}-b`. */
async function twoBlocks(driveId: string, prefix: string, title: string): Promise<{ id: string; a: string; b: string }> {
  const a = `${prefix}-a`;
  const b = `${prefix}-b`;
  const id = await fx.insertDocument({ driveId, title, json: { type: 'doc', content: [paragraph(a, 'Alpha intro'), paragraph(b, 'Beta body')] } });
  return { id, a, b };
}

/** A private drive the member has full access on. */
async function memberDrive(name: string): Promise<string> {
  const drive = await fx.insertDrive({ kind: 'private', name });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'full');
  return drive;
}

async function json(response: Response): Promise<any> {
  const body = await response.text();
  try { return JSON.parse(body); } catch { return body; }
}

const commentsPath = (documentId: string, rest = '') => `/api/documents/${documentId}/comments${rest}`;

async function startThread(userId: string, documentId: string, blockId: string, body: unknown, anchor?: unknown): Promise<string> {
  const response = await fx.request(userId, 'POST', commentsPath(documentId), { block_id: blockId, ...(anchor ? { anchor } : {}), body_json: body });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).id;
}

async function threads(userId: string, documentId: string, status?: 'open' | 'resolved'): Promise<any[]> {
  const response = await fx.request(userId, 'GET', commentsPath(documentId, status ? `?status=${status}` : ''));
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

/** The notifications a thread sent, as [user, type], sorted. */
async function noticesOf(commentId: string): Promise<Array<[string, string]>> {
  const { rows } = await fx.client.query(`SELECT user_id, type::text AS type FROM notifications WHERE org_id = $1 AND metadata->>'comment_id' = $2
    ORDER BY created_at, id`, [fx.orgId, commentId]);
  return rows.map((row) => [row.user_id, row.type] as [string, string]).sort();
}

async function setTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await fx.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx.orgId]);
}

/** A message from `userId`, as a trigger for Defty. */
async function postMessage(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, spaceId, userId, content]);
  return id;
}

type Call = { id: string; name: string; input: Record<string, unknown> };

/** The reply worker answering `content` from `asker` in `spaceId`, the stubbed model making `call` once. */
async function askDefty(i: { asker: string; spaceId: string; content: string; call: Call }) {
  const triggerId = await postMessage(i.spaceId, i.asker, i.content);
  providerCalls.length = 0;
  nextResponses = [
    { content: [{ type: 'tool_use', id: i.call.id, name: i.call.name, input: i.call.input }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
  ];
  const job = { id: randomUUID(), name: 'agent-reply', attempts: 1,
    data: { orgId: fx.orgId, spaceId: i.spaceId, messageId: triggerId, userId: i.asker, orgName: 'S1 org', content: i.content } };
  await handleAgentReply(job as any, { io: null } as any);
  return { triggerId, results: toolResults() };
}

/** Every tool result the model was given in this run, by tool_use id, parsed. */
function toolResults(): Map<string, { content: any; isError: boolean }> {
  const found = new Map<string, { content: any; isError: boolean }>();
  for (const call of providerCalls) {
    for (const message of JSON.parse(call) as Array<{ role: string; content: unknown }>) {
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;
      for (const block of message.content as Array<Record<string, any>>) {
        if (block.type !== 'tool_result') continue;
        let content: unknown = block.content;
        try { content = JSON.parse(String(block.content)); } catch { /* text */ }
        found.set(block.tool_use_id, { content, isError: block.is_error === true });
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// The brief's tests

test('a commenter can start and reply to a thread; a viewer gets 403', { skip }, async () => {
  const { member, member2, guest, outsider } = fx.people;
  const doc = await twoBlocks(await memberDrive('S1: threads'), token('t1'), 'Thread plan');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: guest }, 'view');

  const question = token('question');
  const threadId = await startThread(member2, doc.id, doc.a, commentBody(`Why ${question}?`), { quote: 'Alpha' });
  const reply = await fx.request(member, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Because.') });
  assert.equal(reply.status, 201, await reply.clone().text());
  const replyId = (await reply.json()).id;
  const secondReply = await fx.request(member2, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Thanks.') });
  assert.equal(secondReply.status, 201);

  // A viewer reads the thread and its replies, oldest first.
  const [thread, ...more] = await threads(guest, doc.id);
  assert.equal(more.length, 0);
  assert.equal(thread.id, threadId);
  assert.equal(thread.block_id, doc.a);
  assert.deepEqual(thread.anchor, { quote: 'Alpha' });
  assert.ok(text(thread.body_json).includes(question));
  assert.equal(thread.resolved_at, null);
  assert.equal(thread.orphaned, false);
  assert.equal(thread.agent, null);
  assert.deepEqual(thread.replies.map((r: any) => r.id)[0], replyId);
  assert.equal(thread.replies.length, 2);

  // A viewer can't write: a thread, a reply, a resolve.
  for (const [method, path, body] of [
    ['POST', commentsPath(doc.id), { block_id: doc.a, body_json: commentBody('Nope') }],
    ['POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Nope') }],
    ['PATCH', commentsPath(doc.id, `/${threadId}`), { resolved: true }],
  ] as const) {
    const refused = await fx.request(guest, method, path, body);
    assert.equal(refused.status, 403, `${method} ${path}`);
    assert.equal((await json(refused)).code, 'FORBIDDEN_ROLE');
  }
  // Someone who can't open the document (another workspace's) gets 404 for the list and the write.
  assert.equal((await fx.request(outsider, 'GET', commentsPath(doc.id))).status, 404);
  assert.equal((await fx.request(outsider, 'POST', commentsPath(doc.id), { block_id: doc.a, body_json: commentBody('x') })).status, 404);

  // A block that isn't in the document; a body edit by someone else; a delete by someone with full access.
  const missing = await fx.request(member2, 'POST', commentsPath(doc.id), { block_id: 'no-such-block', body_json: commentBody('x') });
  assert.equal(missing.status, 400);
  assert.equal((await json(missing)).code, 'BLOCK_NOT_FOUND');
  const notAuthor = await fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: commentBody('Rewritten') });
  assert.equal(notAuthor.status, 403);
  assert.equal((await json(notAuthor)).code, 'NOT_AUTHOR');
  const own = await fx.request(member2, 'PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: commentBody(`Why ${question}, really?`) });
  assert.equal(own.status, 200);
  const other = await startThread(member2, doc.id, doc.b, commentBody('Delete me'));
  assert.equal((await fx.request(guest, 'DELETE', commentsPath(doc.id, `/${other}`))).status, 403);
  assert.equal((await fx.request(member, 'DELETE', commentsPath(doc.id, `/${other}`))).status, 200, 'full access deletes');
  assert.deepEqual((await threads(member2, doc.id)).map((t) => t.id), [threadId], 'a deleted thread is gone');
  const { rows: [deleted] } = await fx.client.query('SELECT is_deleted FROM document_comments WHERE id = $1', [other]);
  assert.equal(deleted.is_deleted, true, 'a soft delete');
});

test('resolving and reopening a thread works and is visible to everyone who can open the document', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  const doc = await twoBlocks(await memberDrive('S1: resolve'), token('t2'), 'Resolve plan');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: guest }, 'view');
  const threadId = await startThread(member2, doc.id, doc.b, commentBody('Is this right?'));

  const resolved = await fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { resolved: true });
  assert.equal(resolved.status, 200, await resolved.clone().text());
  for (const reader of [member, member2, guest]) {
    assert.deepEqual((await threads(reader, doc.id, 'open')).map((t) => t.id), [], 'no open thread');
    const [thread] = await threads(reader, doc.id, 'resolved');
    assert.equal(thread?.id, threadId);
    assert.ok(thread.resolved_at, 'resolved');
  }
  const { rows: [row] } = await fx.client.query('SELECT resolved_by FROM document_comments WHERE id = $1', [threadId]);
  assert.equal(row.resolved_by, member);
  assert.equal((await fx.request(guest, 'PATCH', commentsPath(doc.id, `/${threadId}`), { resolved: false })).status, 403, 'a viewer can\'t reopen');

  const reopened = await fx.request(member2, 'PATCH', commentsPath(doc.id, `/${threadId}`), { resolved: false });
  assert.equal(reopened.status, 200);
  for (const reader of [member, member2, guest]) {
    const [thread] = await threads(reader, doc.id, 'open');
    assert.equal(thread?.id, threadId);
    assert.equal(thread.resolved_at, null);
    assert.equal(thread.resolved_by, null);
    assert.deepEqual(await threads(reader, doc.id, 'resolved'), []);
  }
  assert.equal((await fx.request(member, 'GET', commentsPath(doc.id, '?status=closed'))).status, 400);
});

test('mentioning someone in a comment sends them document_mention; replying sends document_comment to the thread and the creator, not the actor', { skip }, async () => {
  const { owner, member, member2, admin } = fx.people;
  // The Workspace drive: its documents are the owner's, and every member can edit them.
  const doc = await twoBlocks(fx.workspaceDriveId, token('t3'), 'Mention plan');
  const secret = token('secret');

  const threadId = await startThread(member, doc.id, doc.a, commentBody(`Please look ${secret}`, [member2]));
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment']].sort(),
    'the mentioned person, and the creator; never the actor');

  const reply = await fx.request(member2, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Looked.') });
  assert.equal(reply.status, 201);
  assert.deepEqual(await noticesOf(threadId), [
    [member2, 'document_mention'], [owner, 'document_comment'], // the thread
    [member, 'document_comment'], [owner, 'document_comment'], // the reply: the thread's author and the creator, not member2
  ].sort());

  // A reply by the creator reaches the thread's people but not the creator.
  const ownerReply = await fx.request(owner, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('Noted.', [admin]) });
  assert.equal(ownerReply.status, 201);
  const latest = (await fx.client.query(`SELECT user_id, type::text AS type FROM notifications WHERE org_id = $1 AND metadata->>'reply_id' = $2`,
    [fx.orgId, (await ownerReply.json()).id])).rows.map((row) => [row.user_id, row.type]).sort();
  assert.deepEqual(latest, [[admin, 'document_mention'], [member, 'document_comment'], [member2, 'document_comment']].sort());

  // Each carries the document and the thread, names the document, and holds no comment text.
  const { rows } = await fx.client.query(`SELECT title, body, link, metadata FROM notifications WHERE org_id = $1 AND metadata->>'comment_id' = $2`,
    [fx.orgId, threadId]);
  for (const notice of rows) {
    assert.equal(notice.metadata.document_id, doc.id);
    assert.equal(notice.metadata.comment_id, threadId);
    assert.equal(notice.link, `/d/${doc.id}?comment=${threadId}`);
    assert.ok(notice.title.includes('Mention plan'));
    assert.ok(!text(notice).includes(secret), 'no comment text');
  }
});

test('168 M1: a comment mention names who made it ("<name> mentioned you in a comment on <title>"), and "A collaborator" to a guest who can\'t see them', { skip }, async () => {
  const { owner, member, member2, guest } = fx.people;
  const doc = await twoBlocks(fx.workspaceDriveId, token('who'), 'Who plan');
  await fx.share(doc.id, { user: guest }, 'view');
  const { rows: names } = await fx.client.query('SELECT id, name FROM users WHERE id = ANY($1::text[])', [[owner, member]]);
  const nameOf = (id: string) => names.find((row) => row.id === id)!.name as string;
  const titleFor = async (commentId: string, userId: string) => (await fx.client.query(
    `SELECT title FROM notifications WHERE org_id = $1 AND user_id = $2 AND type::text = 'document_mention' AND metadata->>'comment_id' = $3`,
    [fx.orgId, userId, commentId])).rows.map((row) => row.title as string);

  // A member the guest shares a chat with: named, to the guest and to anyone else.
  const byMember = await startThread(member, doc.id, doc.a, commentBody('Have a look', [guest, member2]));
  assert.deepEqual(await titleFor(byMember, guest), [`${nameOf(member)} mentioned you in a comment on Who plan`]);
  assert.deepEqual(await titleFor(byMember, member2), [`${nameOf(member)} mentioned you in a comment on Who plan`]);

  // The owner, whom the guest shares no chat with: the guest reads "A collaborator", with no name of theirs.
  const byOwner = await startThread(owner, doc.id, doc.b, commentBody('And this', [guest]));
  assert.deepEqual(await titleFor(byOwner, guest), ['A collaborator mentioned you in a comment on Who plan']);
});

test('a thread whose block was removed is listed as orphaned', { skip }, async () => {
  const { member } = fx.people;
  const doc = await twoBlocks(await memberDrive('S1: orphans'), token('t4'), 'Orphan plan');
  const kept = await startThread(member, doc.id, doc.a, commentBody('On the intro'));
  const gone = await startThread(member, doc.id, doc.b, commentBody('On the body'));
  assert.deepEqual((await threads(member, doc.id)).map((t) => [t.id, t.orphaned]), [[kept, false], [gone, false]]);

  // The second block is removed (as a restore of an older version would).
  const json = { type: 'doc', content: [paragraph(doc.a, 'Alpha intro')] };
  await fx.client.query('UPDATE documents SET content_json = $1::jsonb, content_text = $2, revision = revision + 1 WHERE id = $3',
    [JSON.stringify(json), 'Alpha intro', doc.id]);
  assert.deepEqual((await threads(member, doc.id)).map((t) => [t.id, t.block_id, t.orphaned]), [[kept, doc.a, false], [gone, doc.b, true]]);
});

test('comment_on_document from chat waits for the approval card; in background mode an employee with access comments directly', { skip }, async () => {
  const { member, agentUser, owner } = fx.people;
  await setTrust('autonomous'); // even Autonomous: Defty's chat writes wait
  const doc = await twoBlocks(fx.workspaceDriveId, token('t5'), 'Agent comment plan');
  const phrase = token('remark');
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const call: Call = { id: `toolu_s1_chat_${run}`, name: 'comment_on_document',
    input: { document_id: doc.id, block_id: doc.b, quote: 'Beta', body_markdown: `Consider ${phrase}` } };
  const { triggerId, results } = await askDefty({ asker: member, spaceId: dm, content: 'Comment on the plan\'s second paragraph', call });

  assert.equal(results.get(call.id)?.content.status, 'skipped', text(results.get(call.id)));
  const { rows: [action, ...more] } = await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'comment_on_document'
    AND tool_use_id = $2`, [fx.orgId, call.id]);
  assert.equal(more.length, 0);
  assert.equal(action.approval_status, 'pending');
  assert.equal(action.approval_tier, 'quick');
  assert.equal(action.user_id, member);
  assert.deepEqual(Object.keys(action.params).sort(), ['block_id', 'comment_id', 'document_id']);
  assert.equal(action.params.document_id, doc.id);
  assert.ok(!text(action).includes(phrase), 'the action keeps no comment text');
  assert.deepEqual(await threads(member, doc.id), [], 'no thread before approval');
  const { rows: [message] } = await fx.client.query(`SELECT metadata FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3
    AND metadata->>'reply_to_message_id' = $4`, [fx.orgId, dm, deftyId, triggerId]);
  assert.deepEqual(message.metadata.pending_actions?.map((p: any) => p.id), [action.id], 'the one-click card');
  assert.ok(!text(message.metadata).includes(phrase), 'the reply keeps no comment text');

  // One click: the thread appears, from the asker, written by Defty.
  const approved = await fx.request(member, 'POST', `/api/agent/actions/${action.id}/approve`);
  assert.equal(approved.status, 200, await approved.clone().text());
  const [thread] = await threads(member, doc.id);
  assert.equal(thread?.id, action.params.comment_id);
  assert.equal(thread.block_id, doc.b);
  assert.deepEqual(thread.anchor, { quote: 'Beta' });
  assert.ok(text(thread.body_json).includes(phrase));
  assert.equal(thread.author?.id, member);
  assert.equal(thread.agent?.id, deftyId);
  const { rows: [afterApproval] } = await fx.client.query('SELECT params, result, executed_at FROM agent_actions WHERE id = $1', [action.id]);
  assert.ok(afterApproval.executed_at);
  assert.ok(!text(afterApproval).includes(phrase), 'nor once it ran');
  assert.deepEqual(await noticesOf(thread.id), [[owner, 'document_comment']], 'the creator is told; the asker is not');

  // Background: an employee with comment access, on Standard trust, comments at once as itself.
  await setTrust('standard');
  const { rows: [employee] } = await fx.client.query('SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2', [fx.orgId, agentUser]);
  await fx.client.query('UPDATE agent_employees SET trust_level = $1 WHERE id = $2', ['standard', employee.id]);
  await fx.share(doc.id, { user: agentUser }, 'comment');
  const background = token('bgremark');
  const bgCall: Call = { id: `toolu_s1_bg_${run}`, name: 'comment_on_document', input: { document_id: doc.id, block_id: doc.a, body_markdown: background } };
  providerCalls.length = 0;
  nextResponses = [
    { content: [{ type: 'tool_use', id: bgCall.id, name: bgCall.name, input: bgCall.input }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Commented.' }], stop_reason: 'end_turn' },
  ];
  const result = await runAgentQuery({
    content: 'Heartbeat: add a comment to the agent comment plan', orgId: fx.orgId, userId: agentUser, orgName: 'S1 org', agentEmployeeId: employee.id,
    mode: 'background', trustLevelOverride: 'standard', skipVerification: true, durableNotes: false, maxIterations: 2,
  } as any);
  const bgReply = toolResults().get(bgCall.id);
  assert.equal(bgReply?.content.status, 'auto_executed', text(bgReply));
  assert.deepEqual(result.pendingActions, []);
  const posted = (await threads(member, doc.id)).find((t) => t.block_id === doc.a);
  assert.ok(posted, 'the employee\'s thread is there');
  assert.ok(text(posted.body_json).includes(background));
  assert.equal(posted.author?.id, agentUser);
  assert.equal(posted.agent?.id, agentUser);
  const { rows: [bgAction] } = await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'comment_on_document'
    AND agent_employee_id = $2`, [fx.orgId, employee.id]);
  assert.equal(bgAction.approval_status, 'approved');
  assert.ok(bgAction.executed_at);
  assert.equal(bgAction.params.comment_id, posted.id);
  assert.ok(!text(bgAction).includes(background), 'the action keeps no comment text');
  assert.ok(!text(result.executedActions).includes(background), 'nor do the run\'s executed actions');
  assert.ok(!providerCalls.slice(1).join('\n').includes(background), 'nor the call the run keeps');

  // Without access the employee is refused, and nothing is stored.
  const closed = await twoBlocks(await memberDrive('S1: closed'), token('t5c'), 'Closed plan');
  providerCalls.length = 0;
  nextResponses = [
    { content: [{ type: 'tool_use', id: `${bgCall.id}_x`, name: bgCall.name, input: { document_id: closed.id, body_markdown: 'x' } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'Could not.' }], stop_reason: 'end_turn' },
  ];
  await runAgentQuery({
    content: 'Heartbeat: add a comment to the closed plan', orgId: fx.orgId, userId: agentUser, orgName: 'S1 org', agentEmployeeId: employee.id,
    mode: 'background', trustLevelOverride: 'standard', skipVerification: true, durableNotes: false, maxIterations: 2,
  } as any).catch(() => undefined);
  assert.equal(toolResults().get(`${bgCall.id}_x`)?.isError, true);
  const { rows: refused } = await fx.client.query('SELECT id FROM document_comments WHERE org_id = $1 AND document_id = $2', [fx.orgId, closed.id]);
  assert.deepEqual(refused, []);
});

test('a member\'s export includes comments only on documents they can open', { skip }, async () => {
  const { member, member2 } = fx.people;
  const open = await twoBlocks(await memberDrive('S1: export open'), token('t6o'), 'Export open');
  const hidden = await fx.insertDrive({ kind: 'private', name: 'S1: export hidden' });
  await fx.addDriveMember(hidden, { user: member2 }, 'full');
  const closed = await twoBlocks(hidden, token('t6h'), 'Export hidden');
  const mine = await startThread(member, open.id, open.a, commentBody('Visible thread'));
  const mineReply = (await (await fx.request(member, 'POST', commentsPath(open.id, `/${mine}/replies`), { body_json: commentBody('Visible reply') })).json()).id;
  const theirs = await startThread(member2, closed.id, closed.a, commentBody(token('hiddenthread')));
  const theirsReply = (await (await fx.request(member2, 'POST', commentsPath(closed.id, `/${theirs}/replies`), { body_json: commentBody('x') })).json()).id;
  const deleted = await startThread(member, open.id, open.b, commentBody('Deleted thread'));
  assert.equal((await fx.request(member, 'DELETE', commentsPath(open.id, `/${deleted}`))).status, 200);

  const dataset = (path: string) => DRIVES_DOCUMENTS.find((entry) => entry.path === path);
  const comments = dataset('data/document_comments.jsonl');
  const replies = dataset('data/document_comment_replies.jsonl');
  assert.ok(comments && replies, 'the comment datasets exist');
  const exportRows = async (entry: NonNullable<typeof comments>, scope: any) => {
    const statement = query(entry.query({ orgId: fx.orgId, scope }));
    return (await fx.client.query(statement.sql, statement.params)).rows;
  };
  const memberScope = { kind: 'member', user_id: member, role: 'member' };
  const threadIds = (await exportRows(comments, memberScope)).map((row) => row.id);
  assert.ok(threadIds.includes(mine), 'the member\'s document\'s thread');
  assert.ok(!threadIds.includes(theirs), 'not a thread on a document they can\'t open');
  assert.ok(!threadIds.includes(deleted), 'not a deleted thread');
  const replyIds = (await exportRows(replies, memberScope)).map((row) => row.id);
  assert.ok(replyIds.includes(mineReply));
  assert.ok(!replyIds.includes(theirsReply));
  // The whole workspace's export has both.
  const workspaceIds = (await exportRows(comments, { kind: 'workspace' })).map((row) => row.id);
  assert.ok(workspaceIds.includes(mine) && workspaceIds.includes(theirs));
  const row = (await exportRows(comments, memberScope)).find((entry) => entry.id === mine);
  assert.equal(row.author_user_id, member);
  assert.equal(row.document_id, open.id);
});

// ---------------------------------------------------------------------------
// Fix round 1

test('fix round 1 (1): malformed comment JSON is refused with 400 on a thread, a reply and an edit, and nothing is stored', { skip }, async () => {
  const { member } = fx.people;
  const doc = await twoBlocks(await memberDrive('S1: malformed'), token('f1'), 'Malformed plan');
  const threadId = await startThread(member, doc.id, doc.a, commentBody('A good one'));
  const malformed: unknown[] = [
    { type: 'doc', content: {} },
    { type: 'doc', content: [{ type: 'no_such_node' }] },
    { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text' }] }] },
    { type: 'doc', content: [{ type: 'paragraph', content: 'text' }] },
  ];
  for (const body of malformed) {
    for (const [method, path, payload] of [
      ['POST', commentsPath(doc.id), { block_id: doc.a, body_json: body }],
      ['POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: body }],
      ['PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: body }],
    ] as const) {
      const refused = await fx.request(member, method, path, payload);
      assert.equal(refused.status, 400, `${method} ${path} ${JSON.stringify(body)}: ${await refused.clone().text()}`);
      assert.equal((await json(refused)).code, 'VALIDATION_ERROR');
    }
  }
  const [thread, ...more] = await threads(member, doc.id);
  assert.equal(more.length, 0, 'no second thread');
  assert.deepEqual(thread.replies, [], 'no reply');
  assert.ok(text(thread.body_json).includes('A good one'), 'the body is unchanged');
});

test('fix round 1 (2): an edit that adds a mention sends document_mention to the newly mentioned person only', { skip }, async () => {
  const { owner, member, member2, admin } = fx.people;
  const doc = await twoBlocks(fx.workspaceDriveId, token('f2'), 'Edited mention plan');
  const threadId = await startThread(member, doc.id, doc.a, commentBody('First draft', [member2]));
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment']].sort());

  // member2 stays mentioned and admin is added: only admin is told, by a mention.
  const edited = await fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: commentBody('Second draft', [member2, admin]) });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment'], [admin, 'document_mention']].sort());

  // The same body again, or a resolve, tells nobody; the actor mentioning themselves isn't told.
  assert.equal((await fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: commentBody('Second draft', [member2, admin, member]) })).status, 200);
  assert.equal((await fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { resolved: true })).status, 200);
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment'], [admin, 'document_mention']].sort());
});

// ---------------------------------------------------------------------------
// Owner review (a): a comment's notices survive a failure after the comment
// committed. The write queues a `document-notice` job in its own transaction;
// the job writes each notice once, under a lock on that notice, and throws so
// the queue runs it again.

const NOTICE_JOB = 'document-notice';

type NoticeJob = { id: string; status: string; data: Record<string, unknown> };

/** The notice jobs queued for a thread (or one reply in it). */
async function noticeJobs(key: 'commentId' | 'replyId', id: string): Promise<NoticeJob[]> {
  const { rows } = await fx.client.query(`SELECT id, status, data FROM job_queue WHERE org_id = $1 AND name = $2 AND data->>'${key}' = $3
    ORDER BY created_at, id`, [fx.orgId, NOTICE_JOB, id]);
  return rows;
}

/** Runs `fn` with the worker's own log lines kept off the test output. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error, warn } = console;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
    console.warn = warn;
  }
}

/** Claims and runs, through the worker, every due notice job of this workspace. Returns how many ran. */
async function runNoticeJobs(): Promise<number> {
  return quietly(async () => {
    let ran = 0;
    for (;;) {
      const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: fx.orgId, jobName: NOTICE_JOB });
      if (!job) return ran;
      await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
      ran++;
    }
  });
}

/** The registered handler, run on a queued job's data as another delivery of that job would be. */
async function deliverAgain(job: NoticeJob): Promise<void> {
  const handler = await _getScheduledJobHandlerForTest(NOTICE_JOB);
  assert.ok(handler, 'the notice job is registered');
  await quietly(() => handler({ id: job.id, name: NOTICE_JOB, data: job.data, attempts: 2, orgId: fx.orgId }));
}

test('owner review (a): a comment whose first delivery fails after it committed still tells each person exactly once, from its queued job', { skip }, async () => {
  const { owner, member, member2 } = fx.people;
  const doc = await twoBlocks(fx.workspaceDriveId, token('ra1'), 'Durable comment plan');
  // The notice jobs earlier tests left queued run first, so only this comment's job is claimed below.
  await runNoticeJobs();
  let failures = 0;
  // The mention's write fails twice, before anything is stored: at the attempt
  // right after the commit, and at the queued job's first attempt (a database
  // that was down for a while).
  inject.before = async (userId, type) => {
    if (userId === member2 && type === 'document_mention' && failures < 2) {
      failures++;
      throw new Error('injected: the notice write failed');
    }
  };
  let threadId: string;
  let job: NoticeJob | undefined;
  try {
    threadId = await quietly(() => startThread(member, doc.id, doc.a, commentBody('Please look', [member2])));
    assert.equal(failures, 1, 'the first attempt failed');
    assert.ok(!(await noticesOf(threadId)).some(([user]) => user === member2), 'the failed notice is not there yet');
    const [queued, ...moreJobs] = await noticeJobs('commentId', threadId);
    job = queued;
    assert.ok(job, 'the comment queued its notice job with it');
    assert.equal(moreJobs.length, 0, 'one job for the comment');
    assert.ok(!text(job.data).includes('Please look'), 'the job carries no comment text');
    assert.ok(!text(job.data).includes('Durable comment plan'), 'nor the document title');

    // Fix round 1 (the review's issue 3): the job's own first attempt, claimed from the queue, fails too, and the queue keeps it for a retry.
    assert.equal(await runNoticeJobs(), 1, 'the job was claimed and run once');
    assert.equal(failures, 2, 'and its attempt failed');
    const { rows: [kept] } = await fx.client.query('SELECT status, attempts, run_at > now() AS later FROM job_queue WHERE id = $1', [job.id]);
    assert.deepEqual(kept, { status: 'pending', attempts: 1, later: true }, 'rescheduled for a later attempt, not dropped');
    assert.ok(!(await noticesOf(threadId)).some(([user]) => user === member2), 'still nothing for the mention');
  } finally {
    delete inject.before;
  }

  // The failure is gone; the retry falls due and runs.
  await fx.client.query('UPDATE job_queue SET run_at = now() - interval \'1 second\' WHERE id = $1', [job!.id]);
  assert.equal(await runNoticeJobs(), 1, 'the retry ran');
  const { rows: [done] } = await fx.client.query('SELECT status FROM job_queue WHERE id = $1', [job!.id]);
  assert.equal(done.status, 'completed');
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment']].sort(), 'each person once');

  // The job delivered again, and two deliveries at once, tell nobody twice.
  await deliverAgain(job!);
  await Promise.all([deliverAgain(job!), deliverAgain(job!)]);
  assert.deepEqual(await noticesOf(threadId), [[member2, 'document_mention'], [owner, 'document_comment']].sort());
});

test('owner review (a): a reply whose notice write is rolled back is delivered once by the job; a recipient who can no longer open the document gets nothing', { skip }, async () => {
  const { owner, member, member2 } = fx.people;
  const drive = await memberDrive('Owner review: durable reply');
  const doc = await twoBlocks(drive, token('ra2'), 'Durable reply plan');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: owner }, 'comment');
  const threadId = await startThread(member2, doc.id, doc.a, commentBody('Thread start'));
  await runNoticeJobs();
  // The thread's author is told of the reply; the write fails after its insert, so it rolls back.
  inject.after = async (userId, type) => {
    if (userId === member2 && type === 'document_comment') throw new Error('injected: failed after the insert');
  };
  let replyId: string;
  try {
    const reply = await quietly(() => fx.request(owner, 'POST', commentsPath(doc.id, `/${threadId}/replies`), { body_json: commentBody('A reply', [member]) }));
    assert.equal(reply.status, 201, await reply.clone().text());
    replyId = (await reply.json()).id;
  } finally {
    delete inject.after;
  }
  const replyNotices = async () => (await fx.client.query(`SELECT user_id, type::text AS type FROM notifications WHERE org_id = $1
    AND metadata->>'reply_id' = $2`, [fx.orgId, replyId])).rows.map((row) => [row.user_id, row.type]).sort();
  assert.ok(!(await replyNotices()).some(([user]) => user === member2), 'the rolled-back notice is not stored');
  assert.equal((await noticeJobs('replyId', replyId)).length, 1, 'the reply queued its notice job');

  // member2 loses the document before the job runs: they are not told; the others are, once.
  await fx.client.query('DELETE FROM document_shares WHERE document_id = $1 AND principal_id = $2', [doc.id, member2]);
  await runNoticeJobs();
  assert.deepEqual(await replyNotices(), [[member, 'document_mention']], 'only the person who can still open it');
});

test('owner review (a): an edit that newly mentions someone queues its notice; the job delivers it once', { skip }, async () => {
  const { member, member2, admin } = fx.people;
  const doc = await twoBlocks(fx.workspaceDriveId, token('ra3'), 'Durable edit plan');
  const threadId = await startThread(member, doc.id, doc.a, commentBody('Draft', [member2]));
  await runNoticeJobs();
  inject.before = async (userId) => { if (userId === admin) throw new Error('injected'); };
  try {
    const edited = await quietly(() => fx.request(member, 'PATCH', commentsPath(doc.id, `/${threadId}`), { body_json: commentBody('Draft two', [member2, admin]) }));
    assert.equal(edited.status, 200);
  } finally {
    delete inject.before;
  }
  assert.ok(!(await noticesOf(threadId)).some(([user]) => user === admin));
  const jobs = await noticeJobs('commentId', threadId);
  assert.equal(jobs.length, 2, 'the thread\'s job and the edit\'s');
  await runNoticeJobs();
  for (const job of jobs) await deliverAgain(job);
  assert.equal((await noticesOf(threadId)).filter(([user]) => user === admin).length, 1, 'the newly mentioned person once');
  assert.equal((await noticesOf(threadId)).filter(([user]) => user === member2).length, 1, 'the person mentioned before, still once');
});

// ---------------------------------------------------------------------------
// 6b final review I1: the person who asked reads Defty's pending comment on
// the approval card before approving it (GET /api/agent/actions/:id/comment-preview).
// Only they do, only while they can open the document, and the text stays on
// the pending thread: never in the action's params.

const previewPath = (actionId: string) => `/api/agent/actions/${actionId}/comment-preview`;

/** Defty's comment_on_document from `member`'s DM, waiting for approval: its action, document and words. */
async function pendingAgentComment(label: string, driveId: string, title: string) {
  const { member } = fx.people;
  await setTrust('autonomous'); // Defty's chat writes wait even here
  const doc = await twoBlocks(driveId, token(label), title);
  const phrase = token(`${label}words`);
  const dm = (await ensureDeftyDm(fx.orgId, member))!;
  const call: Call = { id: `toolu_${label}_${run}`, name: 'comment_on_document',
    input: { document_id: doc.id, block_id: doc.b, quote: 'Beta', body_markdown: `Please tighten ${phrase}` } };
  await askDefty({ asker: member, spaceId: dm, content: `Comment on ${title}`, call });
  const { rows: [action] } = await fx.client.query(`SELECT id, params, approval_status FROM agent_actions WHERE org_id = $1
    AND action = 'comment_on_document' AND tool_use_id = $2`, [fx.orgId, call.id]);
  assert.equal(action?.approval_status, 'pending', 'the comment waits for approval');
  return { action, doc, phrase };
}

/** A refusal that says nothing of the comment or its document. */
async function assertRefused(response: Response, secrets: string[], who: string): Promise<void> {
  const raw = await response.text();
  assert.equal(response.status, 404, `${who}: ${raw}`);
  assert.equal(JSON.parse(raw).code, 'NOT_FOUND', who);
  for (const secret of secrets) assert.ok(!raw.includes(secret), `${who}: nothing of the comment or the document`);
}

test('6b final review I1: the requester reads the pending comment\'s text before approving it', { skip }, async () => {
  const { member } = fx.people;
  const title = `I1 readable plan ${run}`;
  const { action, doc, phrase } = await pendingAgentComment('i1read', fx.workspaceDriveId, title);

  const read = await fx.request(member, 'GET', previewPath(action.id));
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const { comment } = await read.json();
  assert.equal(comment.document.id, doc.id);
  assert.equal(comment.document.title, title);
  assert.equal(comment.quote, 'Beta');
  assert.ok(text(comment.body_json).includes(phrase), 'the words the agent proposes');

  // Reading it changes nothing: still pending, still hidden from the document, and the action keeps references only.
  const { rows: [stored] } = await fx.client.query('SELECT params, approval_status FROM agent_actions WHERE id = $1', [action.id]);
  assert.equal(stored.approval_status, 'pending');
  assert.deepEqual(Object.keys(stored.params).sort(), ['block_id', 'comment_id', 'document_id']);
  assert.ok(!text(stored).includes(phrase), 'the action keeps no comment text');
  assert.deepEqual(await threads(member, doc.id), [], 'no thread before approval');

  // Once approved the preview is over: the thread is in the document.
  assert.equal((await fx.request(member, 'POST', `/api/agent/actions/${action.id}/approve`)).status, 200);
  await assertRefused(await fx.request(member, 'GET', previewPath(action.id)), [phrase, title], 'after approval');
  assert.equal((await threads(member, doc.id))[0]?.id, action.params.comment_id);
});

test('6b final review I1: after the requester loses access to the document, the preview refuses and shows nothing', { skip }, async () => {
  const { member } = fx.people;
  const drive = await memberDrive('I1: losing access');
  const title = `I1 closing plan ${run}`;
  const { action, phrase } = await pendingAgentComment('i1lost', drive, title);
  assert.equal((await fx.request(member, 'GET', previewPath(action.id))).status, 200, 'readable while they can open it');

  await fx.client.query('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [drive, member]);
  await assertRefused(await fx.request(member, 'GET', previewPath(action.id)), [phrase, title], 'the requester without access');
});

test('6b final review I1: another reviewer or an admin who isn\'t the requester gets no text', { skip }, async () => {
  const { owner, admin, member2, guest } = fx.people;
  // On the open Workspace drive, so every one of them can open the document itself.
  const title = `I1 others plan ${run}`;
  const { action, phrase } = await pendingAgentComment('i1others', fx.workspaceDriveId, title);
  for (const [who, id] of [['the owner', owner], ['an admin', admin], ['another member', member2], ['a guest', guest]] as const) {
    await assertRefused(await fx.request(id, 'GET', previewPath(action.id)), [phrase, title], who);
  }
  // Nor from another workspace.
  await assertRefused(await fx.request(fx.people.outsider, 'GET', previewPath(action.id)), [phrase, title], 'an outsider');
});

// ---------------------------------------------------------------------------
// The new list queries plan within F3's budget (document-access-planning-db):
// under 24 MB private, 36 MB at its peak, in workspaces of 10, 50 and 200 documents.
// The export datasets are also measured there with every DRIVES_DOCUMENTS dataset.

const SIZES = [10, 50, 200] as const;

test('the comment list and export queries plan within budget', { skip }, async (t: TestContext) => {
  if (await planningGrowth({ sql: 'SELECT 1', params: [] }) === null) return t.skip('this test database does not let a session read /proc/self/status');
  const measured: Array<[string, number, Growth]> = [];
  for (const size of SIZES) {
    const planning = await setupDrivesFixture(`s1-planning-${size}`, { documents: size });
    try {
      await planning.client.query(`ANALYZE drives, drive_members, doc_folders, documents, document_shares, document_comments, document_comment_replies,
        spaces, space_members, org_members, users, agent_employees`);
      const { member } = planning.people;
      const orgId = planning.orgId;
      const { rows: [some] } = await planning.client.query('SELECT id FROM documents WHERE org_id = $1 LIMIT 1', [orgId]);
      const documentId = some?.id ?? 'none';
      // Fix round 1 (minor a): threads on the document, so the replies list is measured as it runs, an IN list of thread ids.
      const threadIds: string[] = [];
      for (let index = 0; index < 20 && some; index++) {
        const id = randomUUID();
        threadIds.push(id);
        await planning.client.query(`INSERT INTO document_comments (id, org_id, document_id, block_id, body_json, body_text, author_user_id)
          VALUES ($1, $2, $3, NULL, '{"type":"doc","content":[]}'::jsonb, '', $4)`, [id, orgId, documentId, member]);
      }
      await planning.client.query('ANALYZE document_comments');
      const memberExport = { orgId, scope: { kind: 'member', user_id: member, role: 'member' } } as any;
      const forms: Array<[string, Statement]> = [
        ['comment threads of a document', db.select().from(documentComments).where(and(
          eq(documentComments.org_id, orgId), eq(documentComments.document_id, documentId), eq(documentComments.is_deleted, false),
        )).toSQL()],
        ['comment replies of threads', db.select().from(documentCommentReplies).where(and(
          eq(documentCommentReplies.org_id, orgId), inArray(documentCommentReplies.comment_id, threadIds.length ? threadIds : ['none']),
          eq(documentCommentReplies.is_deleted, false),
        )).toSQL()],
        ...DRIVES_DOCUMENTS.filter((entry) => entry.path.startsWith('data/document_comment'))
          .map((entry): [string, Statement] => [`export ${entry.path}`, query(entry.query(memberExport))]),
      ];
      for (const [name, statement] of forms) {
        const growth = await planningGrowth(statement);
        assert.ok(growth, `${name}: measured`);
        measured.push([name, size, growth]);
      }
    } finally {
      await planning.teardown();
    }
  }
  const mb = (kb: number) => Math.round(kb / 1024);
  t.diagnostic(`backend growth planning (private / peak MB): ${measured
    .map(([name, size, growth]) => `${name} at ${size} documents ${mb(growth.anon)} / ${mb(growth.peak)}`).join('; ')}`);
  for (const [name, size, growth] of measured) {
    assert.ok(growth.anon < 24 * 1024, `${name} at ${size} documents, private memory: ${growth.anon} kB`);
    assert.ok(growth.peak < 36 * 1024, `${name} at ${size} documents, peak: ${growth.peak} kB`);
  }
});

/** The document as Yjs keeps it, with a comment's anchor on `words` in block `at`, as the web editor makes one. */
function onWords(doc: Y.Doc, at: number, words: string) {
  const line = (doc.getXmlFragment('default').get(at) as Y.XmlElement).get(0) as Y.XmlText;
  const from = line.toString().indexOf(words);
  assert.ok(from >= 0, words);
  const place = (index: number) => Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(line, index))).toString('base64');
  return { line, from, anchor: { from: place(from), to: place(from + words.length), quote: words } };
}

test('a thread whose words were deleted is listed as orphaned, while its paragraph and other threads stay', { skip }, async () => {
  const { member } = fx.people;
  const blocks = [paragraph(token('w-a'), 'Order the blue lamps today'), paragraph(token('w-b'), 'Call the printer')];
  const id = await fx.insertDocument({ driveId: await memberDrive('S1: words'), title: 'Lamp plan', json: { type: 'doc', content: blocks } });
  const live = jsonToYDoc({ type: 'doc', content: blocks } as never);
  const store = () => fx.client.query('UPDATE documents SET ydoc_state = $1, content_json = $2::jsonb, revision = revision + 1 WHERE id = $3',
    [Buffer.from(Y.encodeStateAsUpdate(live)), JSON.stringify(yDocToJson(live)), id]);
  await store();
  const start = (at: number, words: string) => startThread(member, id, blocks[at]!.attrs!.id as string, commentBody(`On ${words}`), onWords(live, at, words).anchor);
  const lamps = await start(0, 'blue lamps');
  const today = await start(0, 'today');
  const printer = await start(1, 'printer');
  const plain = await startThread(member, id, blocks[0]!.attrs!.id as string, commentBody('On the line'));
  const orphans = async () => (await threads(member, id)).filter((thread) => thread.orphaned).map((thread) => thread.id);
  assert.deepEqual(await orphans(), []);

  const { line, from } = onWords(live, 0, 'blue lamps');
  line.delete(from, 'blue '.length);
  await store();
  assert.deepEqual(await orphans(), [], 'some of the words are left');
  line.delete(from, 'lamps '.length);
  await store();
  assert.deepEqual(await orphans(), [lamps], 'the words are gone, the paragraph is not');
  assert.ok([today, printer, plain].every(Boolean));

  // The words again in the same place, as a restored version writes them.
  line.insert(from, 'blue lamps ');
  await store();
  assert.deepEqual(await orphans(), []);
});

test('U+0000 in a title, a version name or a comment answers 400 with a sentence, and nothing is saved', { skip }, async () => {
  const { member } = fx.people;
  const NUL = String.fromCharCode(0);
  const doc = await twoBlocks(await memberDrive('S1: characters'), token('nul'), 'Character plan');
  const thread = await startThread(member, doc.id, doc.a, commentBody('Fine'));
  const bad = commentBody(`Not${NUL}fine`);
  const path = `/api/documents/${doc.id}`;
  for (const [method, url, body] of [
    ['POST', '/api/documents', { title: `New${NUL}plan` }],
    ['POST', '/api/documents', { title: `New${NUL}sheet`, kind: 'spreadsheet' }],
    ['PATCH', path, { title: `Character${NUL}plan` }],
    ['POST', `${path}/versions`, { name: `First${NUL}draft` }],
    ['POST', `${path}/comments`, { block_id: doc.a, body_json: bad }],
    ['POST', `${path}/comments`, { block_id: doc.a, anchor: { quote: `Al${NUL}pha` }, body_json: commentBody('Fine') }],
    ['POST', `${path}/comments/${thread}/replies`, { body_json: bad }],
    ['PATCH', `${path}/comments/${thread}`, { body_json: bad }],
  ] as const) {
    const answer = await fx.request(member, method, url, body);
    const said = await answer.json() as { error: string; code: string };
    assert.equal(answer.status, 400, `${method} ${url}: ${JSON.stringify(said)}`);
    assert.equal(said.code, 'VALIDATION_ERROR');
    assert.match(said.error, /holds the character U\+0000/);
  }
  const [only] = await threads(member, doc.id);
  assert.deepEqual([only.id, only.replies.length, (await threads(member, doc.id)).length], [thread, 0, 1]);
});
