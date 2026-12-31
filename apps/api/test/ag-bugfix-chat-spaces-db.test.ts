/**
 * Regression DB integration tests for chat/spaces AG bugfix batch:
 * - H-1: DM / agent_conversation membership/rename invariants, archived-space mutations, DM member counts.
 * - H-17: Soft-deleted thread root /thread, /thread-read, and consistent reply posting.
 * - M-1: Archived spaces read-only across forward, edit, delete, reactions, pins, scheduled-message creation.
 * - M-2: Delivered scheduled messages run full mention/alert/announce pipeline and standard message:new fields.
 * - M-13: Hidden tool_result rows excluded from unread counts, thread stats/unreads, Inbox DM previews, and recaps.
 * - L-1.6: Malformed percent-encoded emoji on DELETE reaction returns 400 VALIDATION_ERROR.
 * - L-1.9: Pinning soft-deleted message returns 404; deleting pinned message clears pin row and is_pinned.
 * - L-1.10: POST /api/spaces/:id/read without through sets last_read_message_id to top-level conversation message.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api exec tsx --test test/ag-bugfix-chat-spaces-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { jobQueue, messages, pinnedMessages, scheduledMessages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { setupSocket } from '../src/socket.js';
import { sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const carol = randomUUID();
const bot = randomUUID();
const allUsers = [alice, bob, carol, bot];

let client: pg.Client | undefined;
let seeded = false;
let app: Hono;

async function call(actor: string, method: string, path: string, body?: unknown) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user' as never, {
      id: actor,
      org_id: orgId,
      email: `${actor}@ag-chat-spaces.test`,
      sid: `sid-${run}-${actor}`,
      role: actor === alice ? 'owner' : 'member',
    } as never);
    await next();
  });
  hono.route('/', app);
  const res = await hono.request(
    path,
    body === undefined
      ? { method }
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, json, text };
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url!, connectionTimeoutMillis: 5000 });
  await client.connect();
  const q = (text: string, values: unknown[] = []) => client!.query(text, values);

  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [orgId, `AG Chat Spaces ${run}`, `ag-chat-spaces-${run}`]);
  for (const [id, name, isAgent] of [
    [alice, 'Alice', false],
    [bob, 'Bob', false],
    [carol, 'Carol', false],
    [bot, 'AgentBot', true],
  ] as const) {
    await q(
      'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)',
      [id, `${name.toLowerCase()}-${run}@ag-chat-spaces.test`, name, isAgent ? 'agent' : 'human', isAgent],
    );
    await q(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), orgId, id, id === alice ? 'owner' : 'member'],
    );
  }

  app = new Hono()
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes)
    .route('/api/spaces', (await import('../src/routes/pins.js')).pinRoutes)
    .route('/api/spaces', (await import('../src/routes/recap.js')).recapRoutes)
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/scheduled-messages', (await import('../src/routes/scheduled.js')).scheduledRoutes)
    .route('/api/inbox', (await import('../src/routes/inbox.js')).inboxRoutes);

  seeded = true;
});

after(async () => {
  if (seeded && client) {
    const q = (text: string, values: unknown[] = []) => client!.query(text, values).catch(() => undefined);
    await q('DELETE FROM job_queue WHERE org_id = $1', [orgId]);
    await q('DELETE FROM attention_deliveries WHERE org_id = $1', [orgId]);
    await q('DELETE FROM attention_events WHERE org_id = $1', [orgId]);
    await q('DELETE FROM attention_items WHERE org_id = $1', [orgId]);
    await q('DELETE FROM notifications WHERE org_id = $1', [orgId]);
    await q('DELETE FROM scheduled_messages WHERE org_id = $1', [orgId]);
    await q('DELETE FROM message_attachments WHERE org_id = $1', [orgId]);
    await q('DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id = $1)', [orgId]);
    await q('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE org_id = $1)', [orgId]);
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = $1)', [orgId]);
    await q('DELETE FROM pinned_messages WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [orgId]);
    await q('UPDATE messages SET parent_id = NULL WHERE org_id = $1', [orgId]);
    await q('DELETE FROM messages WHERE org_id = $1', [orgId]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [orgId]);
    await q('DELETE FROM spaces WHERE org_id = $1', [orgId]);
    await q('DELETE FROM org_members WHERE org_id = $1', [orgId]);
    await q('DELETE FROM orgs WHERE id = $1', [orgId]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [allUsers]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('H-1: DM/group_dm member-count invariants, fixed DM & agent_conversation membership/rename, and archived-space mutations', { skip }, async () => {
  // 1) POST /api/spaces DM and group_dm member count enforcement
  assert.equal((await call(alice, 'POST', '/api/spaces', { name: 'bad-dm-none', type: 'dm' })).status, 400);
  assert.equal((await call(alice, 'POST', '/api/spaces', { name: 'bad-dm-self', type: 'dm', user_ids: [alice] })).status, 400);
  assert.equal((await call(alice, 'POST', '/api/spaces', { name: 'bad-dm-three', type: 'dm', user_ids: [bob, carol] })).status, 400);
  assert.equal((await call(alice, 'POST', '/api/spaces', { name: 'bad-gdm-two', type: 'group_dm', user_ids: [bob] })).status, 400);

  // Valid 1:1 DM (2 members) and valid group_dm (3 members)
  const dmRes = await call(alice, 'POST', '/api/spaces', { name: 'dm-ab', type: 'dm', user_ids: [bob] });
  assert.equal(dmRes.status, 201, dmRes.text);
  const dmId = dmRes.json.id as string;

  const gdmRes = await call(alice, 'POST', '/api/spaces', { name: 'gdm-abc', type: 'group_dm', user_ids: [bob, carol] });
  assert.equal(gdmRes.status, 201, gdmRes.text);
  const gdmId = gdmRes.json.id as string;

  // Seed an agent_conversation
  const agentConvoId = randomUUID();
  await client!.query(
    "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'agent-convo', 'agent_conversation', $3)",
    [agentConvoId, orgId, alice],
  );
  await client!.query(
    'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)',
    [randomUUID(), agentConvoId, alice, randomUUID(), bot],
  );

  // 2) Cannot add/remove/leave/rename on 1:1 dm or agent_conversation
  for (const convId of [dmId, agentConvoId]) {
    assert.equal((await call(alice, 'POST', `/api/spaces/${convId}/members`, { user_id: carol })).status, 403);
    assert.equal((await call(alice, 'PATCH', `/api/spaces/${convId}`, { name: 'hijacked' })).status, 403);
    assert.equal((await call(alice, 'DELETE', `/api/spaces/${convId}/members/me`)).status, 403);
    const targetMember = convId === dmId ? bob : bot;
    assert.equal((await call(alice, 'DELETE', `/api/spaces/${convId}/members/${targetMember}`)).status, 403);
  }
  // group_dm cannot be renamed (matches can_rename: false)
  assert.equal((await call(alice, 'PATCH', `/api/spaces/${gdmId}`, { name: 'renamed-gdm' })).status, 403);
  // group_dm still allows creator removing a member and re-adding them
  assert.equal((await call(alice, 'DELETE', `/api/spaces/${gdmId}/members/${carol}`)).status, 200);
  assert.equal((await call(alice, 'POST', `/api/spaces/${gdmId}/members`, { user_id: carol })).status, 201);

  // 3) Archived space rejects rename, add member, remove member, and leave with 409 SPACE_ARCHIVED
  const privRes = await call(alice, 'POST', '/api/spaces', { name: `arc-h1-${run}`, type: 'private' });
  assert.equal(privRes.status, 201);
  const privId = privRes.json.id as string;
  assert.equal((await call(alice, 'POST', `/api/spaces/${privId}/members`, { user_id: bob })).status, 201);
  assert.equal((await call(alice, 'DELETE', `/api/spaces/${privId}`)).status, 200);

  const patchArc = await call(alice, 'PATCH', `/api/spaces/${privId}`, { name: 'after-archive' });
  assert.deepEqual([patchArc.status, patchArc.json.code], [409, 'SPACE_ARCHIVED']);
  const addArc = await call(alice, 'POST', `/api/spaces/${privId}/members`, { user_id: carol });
  assert.deepEqual([addArc.status, addArc.json.code], [409, 'SPACE_ARCHIVED']);
  const remArc = await call(alice, 'DELETE', `/api/spaces/${privId}/members/${bob}`);
  assert.deepEqual([remArc.status, remArc.json.code], [409, 'SPACE_ARCHIVED']);
  const leaveArc = await call(bob, 'DELETE', `/api/spaces/${privId}/members/me`);
  assert.deepEqual([leaveArc.status, leaveArc.json.code], [409, 'SPACE_ARCHIVED']);
});

test('H-17: Soft-deleted thread root with live replies stays openable via /thread, markable read via /thread-read, and consistent for replies', { skip }, async () => {
  const spRes = await call(alice, 'POST', '/api/spaces', { name: `h17-${run}`, type: 'private' });
  assert.equal(spRes.status, 201);
  const spaceId = spRes.json.id as string;
  assert.equal((await call(alice, 'POST', `/api/spaces/${spaceId}/members`, { user_id: bob })).status, 201);

  const m1Res = await call(alice, 'POST', `/api/messages/${spaceId}`, { content: 'SECRET_ROOT_TEXT_H17' });
  assert.equal(m1Res.status, 201);
  const m1 = m1Res.json.id as string;

  const m2Res = await call(bob, 'POST', `/api/messages/${spaceId}`, { content: 'First reply M2', parent_id: m1 });
  assert.equal(m2Res.status, 201);
  const m2 = m2Res.json.id as string;

  // Also create a standalone message with no replies and delete it
  const soloRes = await call(alice, 'POST', `/api/messages/${spaceId}`, { content: 'SOLO_DELETED_H17' });
  assert.equal(soloRes.status, 201);
  const soloId = soloRes.json.id as string;
  assert.equal((await call(alice, 'DELETE', `/api/messages/${soloId}`)).status, 200);
  assert.equal((await call(alice, 'GET', `/api/messages/${soloId}/thread`)).status, 404);
  assert.equal((await call(alice, 'POST', `/api/messages/${soloId}/thread-read`)).status, 404);
  assert.equal((await call(bob, 'POST', `/api/messages/${spaceId}`, { content: 'nope', parent_id: soloId })).status, 404);

  // Now soft-delete root M1 which has live reply M2
  assert.equal((await call(alice, 'DELETE', `/api/messages/${m1}`)).status, 200);

  // Channel list shows deleted placeholder with unread reply
  const listBefore = await call(alice, 'GET', `/api/messages/${spaceId}`);
  assert.equal(listBefore.status, 200);
  const placeholderBefore = listBefore.json.messages.find((m: any) => m.id === m1);
  assert.equal(placeholderBefore.is_deleted, true);
  assert.equal(placeholderBefore.content, '');
  assert.equal(placeholderBefore.reply_count, 1);
  assert.equal(placeholderBefore.has_unread_thread_replies, true);

  // GET /thread succeeds with scrubbed root and surviving reply
  const threadRes = await call(alice, 'GET', `/api/messages/${m1}/thread`);
  assert.equal(threadRes.status, 200, threadRes.text);
  assert.equal(threadRes.json.parent.is_deleted, true);
  assert.equal(threadRes.json.parent.content, '');
  assert.ok(!threadRes.text.includes('SECRET_ROOT_TEXT_H17'));
  assert.deepEqual(threadRes.json.replies.map((r: any) => r.id), [m2]);

  // POST /thread-read succeeds and clears has_unread_thread_replies
  const readRes = await call(alice, 'POST', `/api/messages/${m1}/thread-read`);
  assert.equal(readRes.status, 200, readRes.text);
  const listAfter = await call(alice, 'GET', `/api/messages/${spaceId}`);
  const placeholderAfter = listAfter.json.messages.find((m: any) => m.id === m1);
  assert.equal(placeholderAfter.has_unread_thread_replies, false);

  // Replying via child M2 OR directly via deleted root M1 works consistently and shows up in /thread
  const m3Res = await call(bob, 'POST', `/api/messages/${spaceId}`, { content: 'Reply via child', parent_id: m2 });
  assert.equal(m3Res.status, 201, m3Res.text);
  assert.equal(m3Res.json.parent_id, m1);

  const m4Res = await call(alice, 'POST', `/api/messages/${spaceId}`, { content: 'Reply via root', parent_id: m1 });
  assert.equal(m4Res.status, 201, m4Res.text);
  assert.equal(m4Res.json.parent_id, m1);

  const threadAfter = await call(alice, 'GET', `/api/messages/${m1}/thread`);
  assert.equal(threadAfter.status, 200);
  assert.deepEqual(threadAfter.json.replies.map((r: any) => r.id), [m2, m3Res.json.id, m4Res.json.id]);
});

test('M-1, L-1.6, L-1.9: Archived space blocks forward/edit/delete/reactions/pins/schedule; malformed emoji returns 400; deleted messages cannot be pinned and delete unpins', { skip }, async () => {
  const srcRes = await call(alice, 'POST', '/api/spaces', { name: `m1-src-${run}`, type: 'private' });
  const dstRes = await call(alice, 'POST', '/api/spaces', { name: `m1-dst-${run}`, type: 'private' });
  const srcId = srcRes.json.id as string;
  const dstId = dstRes.json.id as string;

  const srcMsg = (await call(alice, 'POST', `/api/messages/${srcId}`, { content: 'Source msg' })).json.id as string;
  const a1 = (await call(alice, 'POST', `/api/messages/${dstId}`, { content: 'Msg A1' })).json.id as string;
  const a2 = (await call(alice, 'POST', `/api/messages/${dstId}`, { content: 'Msg A2' })).json.id as string;
  const a3 = (await call(alice, 'POST', `/api/messages/${dstId}`, { content: 'Msg A3 pinned then deleted' })).json.id as string;

  // L-1.6: malformed percent-encoded emoji returns 400 VALIDATION_ERROR (never 500)
  const badEmoji = await call(alice, 'DELETE', `/api/messages/${a1}/reactions/%E0%A4%A`);
  assert.deepEqual([badEmoji.status, badEmoji.json.code], [400, 'VALIDATION_ERROR']);

  // L-1.9: pin live message A3, then soft-delete A3 -> pin row cleared and is_pinned=false; pinning deleted A3 -> 404
  assert.equal((await call(alice, 'POST', `/api/spaces/${dstId}/pins`, { message_id: a3 })).status, 201);
  assert.equal((await call(alice, 'DELETE', `/api/messages/${a3}`)).status, 200);
  const pinsAfterDelete = await db.select().from(pinnedMessages).where(eq(pinnedMessages.message_id, a3));
  assert.equal(pinsAfterDelete.length, 0);
  const [a3Row] = await db.select({ is_pinned: messages.is_pinned }).from(messages).where(eq(messages.id, a3));
  assert.equal(a3Row?.is_pinned, false);
  const pinDeleted = await call(alice, 'POST', `/api/spaces/${dstId}/pins`, { message_id: a3 });
  assert.deepEqual([pinDeleted.status, pinDeleted.json.code], [404, 'NOT_FOUND']);

  // Add reaction and pin to A1 while live, then archive dstId
  assert.equal((await call(alice, 'POST', `/api/messages/${a1}/reactions`, { emoji: '👍' })).status, 201);
  assert.equal((await call(alice, 'POST', `/api/spaces/${dstId}/pins`, { message_id: a1 })).status, 201);
  assert.equal((await call(alice, 'DELETE', `/api/spaces/${dstId}`)).status, 200);

  // M-1: every mutation against the archived space must return 409 SPACE_ARCHIVED
  const checks = [
    await call(alice, 'POST', '/api/messages/forward', { message_id: srcMsg, target_space_id: dstId }),
    await call(alice, 'PATCH', `/api/messages/${a1}`, { content: 'Edited in archive' }),
    await call(alice, 'DELETE', `/api/messages/${a2}`),
    await call(alice, 'POST', `/api/messages/${a1}/reactions`, { emoji: '🔥' }),
    await call(alice, 'DELETE', `/api/messages/${a1}/reactions/${encodeURIComponent('👍')}`),
    await call(alice, 'POST', `/api/spaces/${dstId}/pins`, { message_id: a2 }),
    await call(alice, 'DELETE', `/api/spaces/${dstId}/pins/${a1}`),
    await call(alice, 'POST', '/api/scheduled-messages', {
      space_id: dstId,
      content: 'Scheduled in archive',
      scheduled_for: new Date(Date.now() + 60_000).toISOString(),
    }),
  ];
  for (const res of checks) {
    assert.deepEqual([res.status, res.json.code], [409, 'SPACE_ARCHIVED'], res.text);
  }
});

test('M-2: Delivered scheduled message enqueues message-alerts for @mentions and emits standard message:new fields', { skip }, async (t) => {
  const spRes = await call(alice, 'POST', '/api/spaces', { name: `m2-${run}`, type: 'private' });
  const spaceId = spRes.json.id as string;
  assert.equal((await call(alice, 'POST', `/api/spaces/${spaceId}/members`, { user_id: bob })).status, 201);

  const content = `Heads up <@${bob}|Bob> scheduled check`;
  const [sched] = await db.insert(scheduledMessages).values({
    org_id: orgId,
    user_id: alice,
    space_id: spaceId,
    content,
    scheduled_for: new Date(Date.now() - 1_000),
  }).returning();

  const emitted: Array<Record<string, unknown>> = [];
  const io = setupSocket(createServer());
  t.mock.method(io, 'to', () => ({
    emit: (event: string, payload: Record<string, unknown>) => {
      if (event === 'message:new') emitted.push(payload);
      return true;
    },
  }));

  try {
    assert.equal(await sendScheduledMessage(sched!.id), true);
    assert.equal(emitted.length, 1);
    const payload = emitted[0]!;
    assert.deepEqual(payload.reactions, []);
    assert.equal(payload.reply_count, 0);
    assert.equal(payload.latest_reply_at, null);
    assert.equal(payload.user_kind, 'human');

    const alertJobs = await db.select()
      .from(jobQueue)
      .where(and(
        eq(jobQueue.org_id, orgId),
        eq(jobQueue.name, 'message-alerts'),
        eq(jobQueue.dedupe_key, `message-alerts:${payload.id}`),
      ));
    assert.equal(alertJobs.length, 1, 'expected a message-alerts job for the delivered scheduled message');
    const data = alertJobs[0]!.data as { mentionedUserIds?: string[] };
    assert.ok(data.mentionedUserIds?.includes(bob), `expected bob in mentionedUserIds, got ${JSON.stringify(data)}`);
  } finally {
    await io.close();
  }
});

test('M-13 & L-1.10: Hidden tool_result rows do not corrupt unread counts, threads, Inbox DM previews, or recaps; whole-room read ignores replies/deleted/hidden', { skip }, async () => {
  const chanId = (await call(alice, 'POST', '/api/spaces', { name: `m13-chan-${run}`, type: 'private' })).json.id as string;
  assert.equal((await call(alice, 'POST', `/api/spaces/${chanId}/members`, { user_id: bob })).status, 201);

  const dmUnreadId = (await call(alice, 'POST', '/api/spaces', { name: `m13-dm-unread-${run}`, type: 'group_dm', user_ids: [bob, carol] })).json.id as string;
  const dmCleanId = (await call(alice, 'POST', '/api/spaces', { name: `m13-dm-clean-${run}`, type: 'dm', user_ids: [bob] })).json.id as string;

  // Post a thread root in chan, mark chan & thread & dmClean read as Bob
  const rootId = (await call(alice, 'POST', `/api/messages/${chanId}`, { content: 'Real channel root' })).json.id as string;
  assert.equal((await call(bob, 'POST', `/api/spaces/${chanId}/read`, {})).status, 200);
  assert.equal((await call(bob, 'POST', `/api/messages/${rootId}/thread-read`, {})).status, 200);
  assert.equal((await call(bob, 'POST', `/api/spaces/${dmCleanId}/read`, {})).status, 200);

  // Post a real unread message in dmUnread
  const dmMsgText = `Real unread DM text ${run}`;
  assert.equal((await call(alice, 'POST', `/api/messages/${dmUnreadId}`, { content: dmMsgText })).status, 201);

  // Insert hidden tool_result rows in chan (top-level + thread reply), dmUnread, and dmClean
  const hiddenMeta = JSON.stringify({ kind: 'tool_result', hidden: true, agent_blocks: [{ type: 'text', text: 'internal' }] });
  const insertHidden = (spaceId: string, parentId: string | null) => client!.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, metadata, created_at)
     VALUES ($1, $2, $3, $4, '', $5, $6::jsonb, now() + interval '1 second')`,
    [randomUUID(), orgId, spaceId, alice, parentId, hiddenMeta],
  );
  await insertHidden(chanId, null);
  await insertHidden(chanId, rootId);
  await insertHidden(dmUnreadId, null);
  await insertHidden(dmCleanId, null);

  // 1) GET /api/spaces/unread
  const unreadRes = await call(bob, 'GET', '/api/spaces/unread');
  assert.equal(unreadRes.status, 200);
  const unreadBySpace = new Map((unreadRes.json as Array<{ space_id: string; unread: number }>).map((r) => [r.space_id, r.unread]));
  assert.equal(unreadBySpace.get(chanId) ?? 0, 0);
  assert.equal(unreadBySpace.get(dmCleanId) ?? 0, 0);
  assert.equal(unreadBySpace.get(dmUnreadId), 1);

  // 2) GET /api/messages/:chanId thread stats
  const chanMsgs = await call(bob, 'GET', `/api/messages/${chanId}`);
  const rootRow = chanMsgs.json.messages.find((m: any) => m.id === rootId);
  assert.equal(rootRow.reply_count, 0);
  assert.equal(rootRow.has_unread_thread_replies, false);

  // 3) GET /api/inbox DM unread counts & previews
  const inboxRes = await call(bob, 'GET', '/api/inbox?kind=dm_unread');
  assert.equal(inboxRes.status, 200);
  const dmUnreadItem = inboxRes.json.items.find((item: any) => item.id === `dm:${dmUnreadId}`);
  const dmCleanItem = inboxRes.json.items.find((item: any) => item.id === `dm:${dmCleanId}`);
  assert.ok(dmUnreadItem, 'expected real unread DM in inbox');
  assert.equal(dmUnreadItem.dm.unread_count, 1);
  assert.equal(dmUnreadItem.dm.last_message_preview, dmMsgText);
  assert.equal(dmCleanItem, undefined, 'dmClean with only hidden tool_result must not appear in inbox');

  // 4) POST /api/spaces/:chanId/recap (falls back to latest 50 because 0 visible unread; sees only the 1 real root)
  const { env } = await import('../src/lib/env.js');
  const savedKeys = {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: env.OPENAI_API_KEY,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
  };
  env.ANTHROPIC_API_KEY = '';
  env.OPENAI_API_KEY = '';
  env.OPENROUTER_API_KEY = '';
  let recapRes: Awaited<ReturnType<typeof call>>;
  try {
    recapRes = await call(bob, 'POST', `/api/spaces/${chanId}/recap`);
  } finally {
    env.ANTHROPIC_API_KEY = savedKeys.ANTHROPIC_API_KEY;
    env.OPENAI_API_KEY = savedKeys.OPENAI_API_KEY;
    env.OPENROUTER_API_KEY = savedKeys.OPENROUTER_API_KEY;
  }
  assert.equal(recapRes.status, 200, recapRes.text);
  assert.equal(recapRes.json.message_count, 1);

  // 5) L-1.10: POST /api/spaces/:id/read without through picks R1 (top-level), NOT a newer thread reply or deleted/hidden row
  const r2Res = await call(alice, 'POST', `/api/messages/${chanId}`, { content: 'Newer reply R2', parent_id: rootId });
  assert.equal(r2Res.status, 201);
  const r3Res = await call(alice, 'POST', `/api/messages/${chanId}`, { content: 'Deleted top-level R3' });
  assert.equal(r3Res.status, 201);
  assert.equal((await call(alice, 'DELETE', `/api/messages/${r3Res.json.id}`)).status, 200);

  assert.equal((await call(bob, 'POST', `/api/spaces/${chanId}/read`, {})).status, 200);
  const { rows: [memberRow] } = await client!.query(
    'SELECT last_read_message_id FROM space_members WHERE space_id = $1 AND user_id = $2',
    [chanId, bob],
  );
  assert.equal(memberRow.last_read_message_id, rootId);
});
