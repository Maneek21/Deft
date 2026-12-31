/**
 * A runtime that starts fresh on each event gets the conversation with it
 * (lib/agent-channel-conversation.ts): the chat thread or direct message, or
 * the comments so far and the title, under the event's own access rule. The
 * bridge answers in the same place when its run fails or a stranger asks.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-channel-conversation-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { agentChannelEvents } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION, AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  getAgentChannelPrincipal, issueAgentChannelToken, publishAgentChannelEvent, type AgentChannelPrincipal,
} from '../src/lib/agent-channel.js';
import {
  keepNewest, loadAgentEventConversation, MAX_EARLIER_CHARS, MAX_EARLIER_ITEMS, type AgentEventConversation,
} from '../src/lib/agent-channel-conversation.js';
import {
  createPersonalCliHandler, DeftAgentBridgeClient, DeftAgentBridgeWorker, OWNER_ONLY_REPLY, type SpawnLike,
} from '../../../packages/agent-bridge/src/index.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';

const orgId = randomUUID();
const maya = randomUUID(), sam = randomUUID(), agent = randomUUID();
const employeeId = randomUUID();
const room = randomUUID(), dm = randomUUID();
const projectId = randomUUID(), taskId = randomUUID();
const driveId = randomUUID(), documentId = randomUUID();
let clock = Date.now() - 3_600_000;
let bearer = '';
let principal: AgentChannelPrincipal;
const app = new Hono();
app.route('/channel', agentChannelRoutes);

const nextTime = () => new Date(clock += 1000).toISOString().replace('Z', '');

async function say(spaceId: string, userId: string, content: string, extra: { parent?: string; metadata?: object; deleted?: boolean } = {}) {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, metadata, is_deleted, created_at)
    VALUES (${id}, ${orgId}, ${spaceId}, ${userId}, ${content}, ${extra.parent ?? null},
      ${JSON.stringify(extra.metadata ?? {})}::jsonb, ${extra.deleted ?? false}, ${nextTime()}::timestamp)`);
  return id;
}

/** What the runtime is handed for this source when it asks for its next work. */
async function claimEvent(sourceId: string) {
  const query = new URLSearchParams({
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION, adapter_version: 'conversation-test', worker_id: 'conversation-test',
    capabilities: AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.join(','), limit: '100',
  });
  const response = await app.request(`/channel/events?${query}`, { headers: { authorization: `Bearer ${bearer}` } });
  const body = await response.json() as { events: Array<{ source_id: string; payload: Record<string, unknown>; conversation: AgentEventConversation | null }> };
  assert.equal(response.status, 200, JSON.stringify(body));
  const event = body.events.find((item) => item.source_id === sourceId);
  assert.ok(event, 'the event is delivered');
  await db.update(agentChannelEvents).set({ status: 'completed' }).where(eq(agentChannelEvents.org_id, orgId));
  return event;
}

async function claim(sourceId: string) {
  return (await claimEvent(sourceId)).conversation;
}

before(async () => {
  await db.execute(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${orgId}, 'Conversation test', ${`conversation-${orgId}`}, 'UTC')`);
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
    (${maya}, ${`${maya}@test.invalid`}, 'Maya', 'human', false, true),
    (${sam}, ${`${sam}@test.invalid`}, 'Sam', 'human', false, true),
    (${agent}, ${`${agent}@test.invalid`}, 'Claude', 'agent', true, true)`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
    (${randomUUID()}, ${orgId}, ${maya}, 'owner', true), (${randomUUID()}, ${orgId}, ${sam}, 'member', true),
    (${randomUUID()}, ${orgId}, ${agent}, 'member', true)`);
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by)
    VALUES (${employeeId}, ${orgId}, ${agent}, 'Claude', ${`claude-${employeeId}`}, 'custom', 'test', true, true, ${maya})`);
  await db.execute(sql`UPDATE users SET agent_employee_id = ${employeeId} WHERE id = ${agent}`);
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES
    (${room}, ${orgId}, 'names', 'private', ${maya}), (${dm}, ${orgId}, 'dm', 'dm', ${maya})`);
  for (const [space, user] of [[room, maya], [room, sam], [room, agent], [dm, maya], [dm, agent]]) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${space}, ${user})`);
  }
  await db.execute(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${projectId}, ${orgId}, 'Shop', 'SHOP')`);
  await db.execute(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by)
    VALUES (${taskId}, ${orgId}, ${projectId}, 1, 'Pick a name', ${maya})`);
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${driveId}, ${orgId}, 'Drive', 'private', ${maya})`);
  await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${orgId}, ${driveId}, 'user', ${agent}, 'full'), (${randomUUID()}, ${orgId}, ${driveId}, 'user', ${maya}, 'full')`);
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    VALUES (${documentId}, ${orgId}, ${driveId}, 'Name ideas', '{"type":"doc","content":[{"type":"paragraph"}]}', ${maya})`);
  bearer = (await issueAgentChannelToken({ orgId, employeeId, employeeName: 'Claude', createdBy: maya })).raw;
  principal = (await getAgentChannelPrincipal(employeeId, orgId))!;
});

after(async () => {
  for (const table of [
    'notifications', 'agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections', 'agent_channel_tokens', 'mcp_tokens',
    'action_receipts', 'agent_cooperative_log', 'agent_actions', 'agent_channel_events', 'message_attachments', 'files', 'document_comment_replies', 'document_comments', 'documents',
    'drive_members', 'drives', 'task_comments', 'tasks', 'projects', 'messages',
  ]) await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id IN (${room}, ${dm})`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`);
  await db.execute(sql`UPDATE users SET agent_employee_id = NULL WHERE id = ${agent}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${maya}, ${sam}, ${agent})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
});

test('a follow-up in a thread arrives with the thread so far', async () => {
  await say(room, sam, 'something else in the same room');
  const root = await say(room, maya, '<p>Three names for a <b>fruit</b> shop?</p><p>Keep them short.</p>');
  const fileId = randomUUID();
  await db.execute(sql`INSERT INTO files (id, org_id, uploaded_by, message_id, filename, mime_type, size_bytes, storage_key)
    VALUES (${fileId}, ${orgId}, ${maya}, ${root}, 'logo.png', 'image/png', 10, ${`test/${fileId}`})`);
  await say(room, agent, '1. Apple\n2. The Berry Corner\n3. Citrus', { parent: root });
  await say(room, sam, 'taken back', { parent: root, deleted: true });
  await say(room, sam, 'Sent to Claude.', { parent: root, metadata: { kind: 'system_note' } });
  const ask = await say(room, maya, 'make the second one shorter', { parent: root });
  await say(room, sam, 'said after the question', { parent: root });
  await say(room, agent, 'an answer that came in after it', { parent: root });
  await handleAgentEmployeeMessage({ data: { messageId: ask, spaceId: room, orgId, employeeId, isDM: false } } as never);

  assert.deepEqual(await claim(ask), {
    title: null,
    author: 'Maya',
    author_is_agent: false,
    earlier: [
      { author: 'Maya', from_you: false, text: 'Three names for a fruit shop?\nKeep them short.', attachments: ['logo.png'] },
      { author: 'Claude', from_you: true, text: '1. Apple\n2. The Berry Corner\n3. Citrus', attachments: [] },
      { author: 'Claude', from_you: true, text: 'an answer that came in after it', attachments: [] },
    ],
    shortened: false,
  });
});

test('a first mention in a room has nothing before it, and a direct message has its own history', async () => {
  const mention = await say(room, maya, '@claude hello');
  await handleAgentEmployeeMessage({ data: { messageId: mention, spaceId: room, orgId, employeeId, isDM: false } } as never);
  assert.deepEqual((await claim(mention))?.earlier, []);

  const first = await say(dm, maya, 'Name a fruit');
  await say(dm, agent, 'Mango');
  await say(dm, maya, 'inside a thread, not the conversation itself', { parent: first });
  const ask = await say(dm, maya, 'Another one');
  await handleAgentEmployeeMessage({ data: { messageId: ask, spaceId: dm, orgId, employeeId, isDM: true } } as never);
  assert.deepEqual((await claim(ask))?.earlier.map((item) => item.text), ['Name a fruit', 'Mango']);
});

test('only the room the question came from is read, whatever another room\'s message points at', async () => {
  const root = await say(room, maya, 'Which name?');
  // The agent reads this one too, but not everyone in the room does.
  await say(dm, maya, 'the budget is 90k', { parent: root });
  const ask = await say(room, maya, '@claude which one?', { parent: root });
  await handleAgentEmployeeMessage({ data: { messageId: ask, spaceId: room, orgId, employeeId, isDM: false } } as never);
  assert.deepEqual((await claim(ask))?.earlier.map((item) => item.text), ['Which name?']);
});

test('nothing earlier is read once the agent has lost the room', async () => {
  const root = await say(room, maya, 'private plans');
  const ask = await say(room, maya, '@claude thoughts?', { parent: root });
  await handleAgentEmployeeMessage({ data: { messageId: ask, spaceId: room, orgId, employeeId, isDM: false } } as never);
  const [event] = await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.source_id, ask));
  assert.equal((await loadAgentEventConversation(event!, principal))?.earlier[0]?.text, 'private plans');
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent}`);
  try {
    assert.equal(await loadAgentEventConversation(event!, principal), null);
  } finally {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${room}, ${agent})`);
    await db.update(agentChannelEvents).set({ status: 'completed' }).where(eq(agentChannelEvents.org_id, orgId));
  }
});

test('a task comment arrives with the title and the comments before it', async () => {
  const comment = async (userId: string, content: string, deleted = false) => {
    const id = randomUUID();
    await db.execute(sql`INSERT INTO task_comments (id, org_id, task_id, user_id, content, is_deleted, created_at)
      VALUES (${id}, ${orgId}, ${taskId}, ${userId}, ${content}, ${deleted}, ${nextTime()}::timestamp)`);
    return id;
  };
  await comment(sam, 'I like Mango');
  await comment(sam, 'taken back', true);
  await comment(agent, 'Mango it is');
  const ask = await comment(maya, '@claude why?');
  await comment(sam, 'said after the question');
  await publishAgentChannelEvent({
    orgId, employeeId, kind: 'task.commented', sourceKind: 'task', sourceId: taskId, actorUserId: maya,
    idempotencyKey: `test:${ask}`, payload: { task_id: taskId, comment_id: ask, title: 'An older title', content: '@claude why?' },
  });
  assert.deepEqual(await claim(taskId), {
    title: 'Pick a name',
    author: 'Maya',
    author_is_agent: false,
    earlier: [
      { author: 'Sam', from_you: false, text: 'I like Mango', attachments: [] },
      { author: 'Claude', from_you: true, text: 'Mango it is', attachments: [] },
    ],
    shortened: false,
  });
});

test('a document comment arrives with the title and its own thread only', async () => {
  const thread = async (text: string) => {
    const id = randomUUID();
    await db.execute(sql`INSERT INTO document_comments (id, org_id, document_id, body_json, body_text, author_user_id, created_at)
      VALUES (${id}, ${orgId}, ${documentId}, '{}', ${text}, ${sam}, ${nextTime()}::timestamp)`);
    return id;
  };
  const reply = async (commentId: string, userId: string, text: string) => {
    const id = randomUUID();
    await db.execute(sql`INSERT INTO document_comment_replies (id, org_id, comment_id, body_json, body_text, author_user_id, created_at)
      VALUES (${id}, ${orgId}, ${commentId}, '{}', ${text}, ${userId}, ${nextTime()}::timestamp)`);
    return id;
  };
  await thread('another thread');
  const root = await thread('Is this the final list?');
  await reply(root, agent, 'Yes, five names.');
  const ask = await reply(root, maya, '@claude which is shortest?');
  const publish = (replyId: string | null) => publishAgentChannelEvent({
    orgId, employeeId, kind: 'document.commented', sourceKind: 'document_comment', sourceId: root, actorUserId: maya,
    idempotencyKey: `test:${root}:${replyId}`, payload: { document_id: documentId, comment_id: root, reply_id: replyId, text: 'x', anchor_quote: 'Quoted words' },
  });
  const allow = randomUUID(), limited = randomUUID();
  await db.execute(sql`INSERT INTO mcp_tokens(id, org_id, agent_employee_id, principal_kind, name, token_hash, token_prefix, scopes, created_by)
    VALUES (${allow}, ${orgId}, ${employeeId}, 'agent', 'Test', ${allow}, 'allows', ARRAY['read:workspace'], ${maya})`);
  await publish(ask);
  const open = await claimEvent(root);
  assert.equal(open.payload.anchor_quote, 'Quoted words');
  assert.deepEqual(open.conversation, {
    title: 'Name ideas',
    author: 'Maya',
    author_is_agent: false,
    earlier: [
      { author: 'Sam', from_you: false, text: 'Is this the final list?', attachments: [] },
      { author: 'Claude', from_you: true, text: 'Yes, five names.', attachments: [] },
    ],
    shortened: false,
  });
  await publish(null);
  assert.equal((await claim(root))?.author, 'Sam');
  const followUp = await reply(root, maya, 'Please confirm.');
  await publish(followUp);
  await db.execute(sql`INSERT INTO mcp_tokens(id, org_id, agent_employee_id, principal_kind, name, token_hash, token_prefix, scopes, created_by)
    VALUES (${limited}, ${orgId}, ${employeeId}, 'agent', 'Test', ${limited}, 'limited', '{}'::text[], ${maya})`);
  const restricted = await claimEvent(root);
  assert.equal(restricted.conversation?.author, 'Maya');
  assert.equal(restricted.payload.document_id, documentId);
  assert.equal(restricted.payload.comment_id, root);
  assert.equal(restricted.payload.reply_id, followUp);
  assert.equal(restricted.payload.text, 'x');
  assert.doesNotMatch(JSON.stringify(restricted), /Name ideas|Quoted words/);
  assert.match(JSON.stringify(restricted), /no access to documents/i);
  await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${orgId} AND id IN (${allow}, ${limited})`);
});

test('a failed run and a stranger are both answered in the thread, and nothing answers back', async () => {
  const root = await say(room, maya, 'Three names?');
  const mention = async (userId: string, extra: { followed?: boolean } = {}) => {
    const id = await say(room, userId, '@claude shorter please', { parent: root });
    await handleAgentEmployeeMessage({ data: { messageId: id, spaceId: room, orgId, employeeId, isDM: false, ...extra } } as never);
    const worker = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://127.0.0.1/channel', channelToken: bearer,
        fetchImpl: ((url: string, init: RequestInit) => app.request(new URL(url).pathname + new URL(url).search, init)) as typeof fetch,
      }),
      handler: createPersonalCliHandler({
        kind: 'claude-code', ownerUserId: maya, onNotice: () => {},
        spawnImpl: ((_command, _args, options) => spawn(process.execPath, ['-e', 'process.exit(1)'], options)) as SpawnLike,
      }),
    });
    assert.equal(await worker.runOnce(), 1);
    const [event] = await db.select().from(agentChannelEvents).where(eq(agentChannelEvents.source_id, id));
    return event!;
  };
  const answers = async () => (await db.execute(sql`SELECT content FROM messages
    WHERE parent_id = ${root} AND user_id = ${agent} ORDER BY created_at`)).rows.map((row) => row.content);
  const failure = 'I could not finish this: Claude Code stopped with an error. Mention me again to retry.';

  const failed = await mention(maya);
  assert.deepEqual([failed.status, failed.work_outcome, failed.outcome_detail], ['failed', 'failed', failure]);
  assert.deepEqual(await answers(), [failure]);

  assert.equal((await mention(sam, { followed: true })).status, 'cancelled');
  assert.deepEqual(await answers(), [failure], 'a reply that did not mention it is left alone');
  const refused = await mention(sam);
  assert.deepEqual([refused.status, refused.work_outcome], ['cancelled', 'cancelled']);
  assert.deepEqual(await answers(), [failure, OWNER_ONLY_REPLY]);
  assert.equal((await mention(sam)).status, 'cancelled');
  assert.deepEqual(await answers(), [failure, OWNER_ONLY_REPLY], 'told once');

  const jobs = await db.execute(sql`SELECT count(*)::int AS n FROM job_queue WHERE org_id = ${orgId} AND name = 'agent-employee-message'`);
  assert.equal(jobs.rows[0]!.n, 0, 'its own answers wake no agent');
});

test('a long conversation keeps the newest part', () => {
  const item = (text: string) => ({ author: 'Maya', from_you: false, text, attachments: [] });
  const many = keepNewest(Array.from({ length: MAX_EARLIER_ITEMS + 1 }, (_, index) => item(`message ${index}`)));
  assert.equal(many.earlier.length, MAX_EARLIER_ITEMS);
  assert.equal(many.earlier.at(-1)?.text, 'message 0');
  assert.equal(many.shortened, true);

  const long = keepNewest([item('newest'), item('x'.repeat(MAX_EARLIER_CHARS)), item('oldest')]);
  assert.deepEqual(long.earlier.map((entry) => entry.text.length), [MAX_EARLIER_CHARS - 'newest'.length, 'newest'.length]);
  assert.equal(long.shortened, true);
  assert.equal(keepNewest([item('one'), item('two')]).shortened, false);
});
