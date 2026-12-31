/**
 * DB-backed regression tests for AG BUGFIX clips/attention/user-status batch:
 * - H-5: Private space context_id leak on clip upload/read/summarize + DELETE /api/clips/:id soft-deleting backing message
 * - M-19: Thread clips default parent_id from context_id, enqueue message-alerts, and emit thread:updated
 * - M-14: GET /api/attention microsecond + timezone-invariant cursor pagination
 * - L-1.7: PATCH /api/users/dnd DB round-trip & unchanged state on invalid payload
 * - L-1.8: POST /api/attention/mark-all-seen rejects invalid lane without mutating unseen items
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { clipRoutes } from '../src/routes/clips.js';
import { messageRoutes } from '../src/routes/messages.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { userStatusRoutes } from '../src/routes/user-status.js';
import { loadShareableClipContext } from '../src/workers/handlers/clip-process.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const CLIP_DIR = join(process.cwd(), 'uploads', 'clips');
const orgId = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const privSpace = randomUUID();
const pubSpace = randomUUID();
const privMsg = randomUUID();
const threadRoot1 = randomUUID();
const threadRoot2 = randomUUID();
const fileKeys = new Set<string>();
let seeded = false;

function makeApp(actorId: string, role: 'owner' | 'admin' | 'member' = 'member') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actorId, org_id: orgId, email: `${actorId}@ag-bugfix.test`, role, sid: `sid-${actorId}` } as never);
    await next();
  });
  app.route('/api/clips', clipRoutes);
  app.route('/api/messages', messageRoutes);
  app.route('/api/attention', attentionRoutes);
  app.route('/api/users', userStatusRoutes);
  return app;
}

function clipForm(fields: Record<string, string>) {
  const form = new FormData();
  form.append('file', new File([Buffer.from('test-audio-bytes')], 'clip.webm', { type: 'audio/webm' }));
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

before(async () => {
  if (unavailable) return;
  await db.execute(sql`INSERT INTO orgs(id, name, slug) VALUES(${orgId}, 'AG Bugfix Clips Attention', ${`ag-bugfix-ca-${orgId}`})`);
  seeded = true;
  for (const [id, name, role] of [
    [alice, 'Alice Tester', 'owner'],
    [bob, 'Bob Tester', 'member'],
  ] as const) {
    await db.execute(sql`INSERT INTO users(id, email, name, kind, is_agent) VALUES(${id}, ${`${id}@ag-bugfix.test`}, ${name}, 'human', false)`);
    await db.execute(sql`INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES(${randomUUID()}, ${orgId}, ${id}, ${role}, true)`);
  }
  await db.execute(sql`INSERT INTO spaces(id, org_id, name, description, type, created_by)
    VALUES(${privSpace}, ${orgId}, 'Private Secret Room', 'SECRET_PRIV_DESC_DO_NOT_LEAK', 'private', ${alice})`);
  await db.execute(sql`INSERT INTO spaces(id, org_id, name, description, type, created_by)
    VALUES(${pubSpace}, ${orgId}, 'Public Shared Room', 'Public room description', 'public', ${alice})`);

  // Alice is in both spaces; Bob is ONLY in pubSpace.
  await db.execute(sql`INSERT INTO space_members(id, space_id, user_id) VALUES(${randomUUID()}, ${privSpace}, ${alice})`);
  await db.execute(sql`INSERT INTO space_members(id, space_id, user_id) VALUES(${randomUUID()}, ${pubSpace}, ${alice})`);
  await db.execute(sql`INSERT INTO space_members(id, space_id, user_id) VALUES(${randomUUID()}, ${pubSpace}, ${bob})`);

  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content)
    VALUES(${privMsg}, ${orgId}, ${privSpace}, ${alice}, 'SECRET_PRIV_THREAD_CONTENT')`);
  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content)
    VALUES(${threadRoot1}, ${orgId}, ${pubSpace}, ${bob}, 'Thread root one')`);
  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content)
    VALUES(${threadRoot2}, ${orgId}, ${pubSpace}, ${bob}, 'Thread root two')`);
});

after(async () => {
  if (seeded) {
    const rows = (await db.execute(sql`SELECT file_key FROM clips WHERE org_id = ${orgId}`)).rows as Array<{ file_key: string }>;
    for (const row of rows) fileKeys.add(row.file_key);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'job_queue', 'clips', 'messages'] as const) {
      await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
    }
    await db.execute(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${orgId})`);
    await db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
    await db.execute(sql`DELETE FROM users WHERE id IN (${alice}, ${bob})`);
    for (const key of fileKeys) await rm(join(CLIP_DIR, key), { force: true });
  }
  await closeDb();
});

test('H-5: rejects mismatched space_id/context_id, redacts legacy private context_id, blocks cross-space summary context, and soft-deletes clip message on DELETE', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const aliceApp = makeApp(alice, 'owner');
  const bobApp = makeApp(bob, 'member');

  // 1. Mismatched context_type='space' with context_id=privSpace and space_id=pubSpace must fail with 400.
  const mismatchRes = await aliceApp.request('/api/clips', {
    method: 'POST',
    body: clipForm({ context_type: 'space', context_id: privSpace, space_id: pubSpace, duration: '4' }),
  });
  assert.equal(mismatchRes.status, 400);
  const mismatchJson = await mismatchRes.json() as { code: string };
  assert.equal(mismatchJson.code, 'VALIDATION_ERROR');

  // 2. loadShareableClipContext must refuse private space/thread context when destination spaceId differs.
  const leakedSpaceCtx = await loadShareableClipContext({
    contextType: 'space',
    contextId: privSpace,
    orgId,
    userId: alice,
    spaceId: pubSpace,
  });
  assert.deepEqual(leakedSpaceCtx, { title: '', description: '' });

  const leakedThreadCtx = await loadShareableClipContext({
    contextType: 'thread',
    contextId: privMsg,
    orgId,
    userId: alice,
    spaceId: pubSpace,
  });
  assert.deepEqual(leakedThreadCtx, { title: '', description: '' });

  // Matching spaceId still loads context normally.
  const allowedSpaceCtx = await loadShareableClipContext({
    contextType: 'space',
    contextId: privSpace,
    orgId,
    userId: alice,
    spaceId: privSpace,
  });
  assert.equal(allowedSpaceCtx.title, 'Private Secret Room');
  assert.equal(allowedSpaceCtx.description, 'SECRET_PRIV_DESC_DO_NOT_LEAK');

  // 3. Defense-in-depth redaction for legacy rows with cross-space context_id.
  const legacyClipId = randomUUID();
  const legacyMsgId = randomUUID();
  const legacyThreadClipId = randomUUID();
  const legacyThreadMsgId = randomUUID();
  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content)
    VALUES(${legacyMsgId}, ${orgId}, ${pubSpace}, ${alice}, ${`[[clip:${legacyClipId}:ready]]`})`);
  await db.execute(sql`INSERT INTO clips(id, org_id, space_id, message_id, context_type, context_id, created_by, file_key, file_size, mime_type, status)
    VALUES(${legacyClipId}, ${orgId}, ${pubSpace}, ${legacyMsgId}, 'space', ${privSpace}, ${alice}, ${`legacy-${legacyClipId}.webm`}, 10, 'audio/webm', 'ready')`);
  await db.execute(sql`INSERT INTO messages(id, org_id, space_id, user_id, content)
    VALUES(${legacyThreadMsgId}, ${orgId}, ${pubSpace}, ${alice}, ${`[[clip:${legacyThreadClipId}:ready]]`})`);
  await db.execute(sql`INSERT INTO clips(id, org_id, space_id, message_id, context_type, context_id, created_by, file_key, file_size, mime_type, status)
    VALUES(${legacyThreadClipId}, ${orgId}, ${pubSpace}, ${legacyThreadMsgId}, 'thread', ${privMsg}, ${alice}, ${`legacy-${legacyThreadClipId}.webm`}, 10, 'audio/webm', 'ready')`);

  const bobGetLegacy = await bobApp.request(`/api/clips/${legacyClipId}`);
  assert.equal(bobGetLegacy.status, 200);
  assert.equal((await bobGetLegacy.json() as { context_id: string | null }).context_id, null);

  const bobGetLegacyThread = await bobApp.request(`/api/clips/${legacyThreadClipId}`);
  assert.equal(bobGetLegacyThread.status, 200);
  assert.equal((await bobGetLegacyThread.json() as { context_id: string | null }).context_id, null);

  const bobListRes = await bobApp.request(`/api/clips/space/${pubSpace}`);
  assert.equal(bobListRes.status, 200);
  const bobList = await bobListRes.json() as Array<{ id: string; context_id: string | null }>;
  assert.equal(bobList.find((c) => c.id === legacyClipId)?.context_id, null);
  assert.equal(bobList.find((c) => c.id === legacyThreadClipId)?.context_id, null);

  // Alice (member of privSpace) still sees context_id.
  const aliceGetLegacy = await aliceApp.request(`/api/clips/${legacyClipId}`);
  assert.equal((await aliceGetLegacy.json() as { context_id: string | null }).context_id, privSpace);

  // 4. Upload a valid clip, simulate ready summary on its message, then DELETE /api/clips/:id.
  const uploadRes = await aliceApp.request('/api/clips', {
    method: 'POST',
    body: clipForm({ context_type: 'space', context_id: pubSpace, space_id: pubSpace, duration: '5' }),
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = await uploadRes.json() as { id: string; message_id: string };

  await db.execute(sql`UPDATE messages
    SET content = ${`[[clip:${uploaded.id}:ready]]`},
        metadata = ${JSON.stringify({ clip_id: uploaded.id, clip_status: 'ready', clip_summary: { tldr: 'SENSITIVE_CLIP_SUMMARY', decisions: [], actions: [], blockers: [] } })}::jsonb
    WHERE id = ${uploaded.message_id}`);

  const delRes = await aliceApp.request(`/api/clips/${uploaded.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  // Backing message must be soft-deleted and scrubbed in GET /api/messages/:spaceId.
  const msgCheck = await db.execute(sql`SELECT is_deleted FROM messages WHERE id = ${uploaded.message_id}`);
  assert.equal(msgCheck.rows[0]?.is_deleted, true);

  const msgsRes = await bobApp.request(`/api/messages/${pubSpace}`);
  assert.equal(msgsRes.status, 200);
  const msgsJson = await msgsRes.json() as { messages: Array<{ id: string; is_deleted: boolean; content: string; metadata: unknown }> };
  const deletedClipMsg = msgsJson.messages.find((m) => m.id === uploaded.message_id);
  assert.ok(deletedClipMsg, 'deleted clip placeholder message exists in history');
  assert.equal(deletedClipMsg!.is_deleted, true);
  assert.equal(deletedClipMsg!.content, '');
  assert.equal(deletedClipMsg!.metadata, null);
});

test('M-19: thread clips default parent_id to thread root, reject mismatched parent_id, enqueue message-alerts, and emit thread:updated', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const aliceApp = makeApp(alice, 'owner');

  // Stand up an in-process Socket.IO server so announceChatMessage emits to Bob in pubSpace.
  const httpServer = createServer();
  const bobToken = randomUUID();
  const sockets = setupSocket(httpServer, {
    verifyAccess: async (token) => (token === bobToken
      ? { id: bob, email: `${bob}@ag-bugfix.test`, org_id: orgId, sid: bobToken, exp: Math.floor(Date.now() / 1000) + 300 } as any
      : Promise.reject(new Error('bad token'))),
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async (spaceId) => ({ space_id: spaceId, space_name: 'Public Shared Room', user_name: 'Bob Tester' }),
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as { port: number }).port;
  const bobSocket = connectSocket(`http://127.0.0.1:${port}`, {
    auth: { token: bobToken },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });

  const threadUpdates: Array<{ parent_id: string; reply_count: number }> = [];
  const deletedEvents: Array<{ id: string; space_id: string }> = [];

  try {
    await new Promise<void>((resolve) => bobSocket.once('presence:init', () => resolve()));
    await new Promise<void>((resolve) => bobSocket.emit('space:join', pubSpace, () => resolve()));
    bobSocket.on('thread:updated', (payload: { parent_id: string; reply_count: number }) => threadUpdates.push(payload));
    bobSocket.on('message:deleted', (payload: { id: string; space_id: string }) => deletedEvents.push(payload));

    // 1. Mismatched context_id and parent_id (different threads) -> 400 VALIDATION_ERROR.
    const badRes = await aliceApp.request('/api/clips', {
      method: 'POST',
      body: clipForm({
        context_type: 'thread',
        context_id: threadRoot1,
        space_id: pubSpace,
        parent_id: threadRoot2,
      }),
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json() as { code: string }).code, 'VALIDATION_ERROR');

    // 2. context_type='thread' WITHOUT parent_id must attach to threadRoot1.
    const clipARes = await aliceApp.request('/api/clips', {
      method: 'POST',
      body: clipForm({
        context_type: 'thread',
        context_id: threadRoot1,
        space_id: pubSpace,
      }),
    });
    assert.equal(clipARes.status, 201);
    const clipA = await clipARes.json() as { id: string; message_id: string };

    const msgARow = (await db.execute(sql`SELECT parent_id FROM messages WHERE id = ${clipA.message_id}`)).rows[0] as { parent_id: string | null };
    assert.equal(msgARow.parent_id, threadRoot1, 'thread clip without parent_id must set messages.parent_id to thread root');

    const alertA = await db.execute(sql`SELECT count(*)::int AS n FROM job_queue
      WHERE org_id = ${orgId} AND name = 'message-alerts' AND data->>'messageId' = ${clipA.message_id}`);
    assert.equal(Number(alertA.rows[0]?.n), 1, 'message-alerts job must be enqueued for clip A');

    // Wait briefly for socket delivery.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(threadUpdates.some((e) => e.parent_id === threadRoot1 && e.reply_count === 1), `expected thread:updated with reply_count=1, got ${JSON.stringify(threadUpdates)}`);

    // 3. context_type='thread' WITH explicit parent_id=threadRoot1 -> reply_count=2 + message-alerts.
    const clipBRes = await aliceApp.request('/api/clips', {
      method: 'POST',
      body: clipForm({
        context_type: 'thread',
        context_id: threadRoot1,
        space_id: pubSpace,
        parent_id: threadRoot1,
      }),
    });
    assert.equal(clipBRes.status, 201);
    const clipB = await clipBRes.json() as { id: string; message_id: string };
    const alertB = await db.execute(sql`SELECT count(*)::int AS n FROM job_queue
      WHERE org_id = ${orgId} AND name = 'message-alerts' AND data->>'messageId' = ${clipB.message_id}`);
    assert.equal(Number(alertB.rows[0]?.n), 1, 'message-alerts job must be enqueued for clip B');

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(threadUpdates.some((e) => e.parent_id === threadRoot1 && e.reply_count === 2), `expected thread:updated with reply_count=2, got ${JSON.stringify(threadUpdates)}`);

    // 4. Deleting clip B broadcasts message:deleted and thread:updated with reply_count=1.
    const delBRes = await aliceApp.request(`/api/clips/${clipB.id}`, { method: 'DELETE' });
    assert.equal(delBRes.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(deletedEvents.some((e) => e.id === clipB.message_id && e.space_id === pubSpace), 'DELETE /api/clips/:id must emit message:deleted');
    assert.equal(threadUpdates.at(-1)?.reply_count, 1, 'DELETE /api/clips/:id on thread reply must emit decremented thread:updated');
  } finally {
    bobSocket.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

test('M-14: GET /api/attention preserves same-millisecond microsecond ordering and is invariant under non-UTC TZ', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const prevTz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    // Verify JS runtime actually reflects non-UTC offset for June date (PDT = +420 min).
    assert.equal(new Date('2027-06-15T18:00:00.000Z').getTimezoneOffset(), 420);

    const item0 = randomUUID();
    const item1 = randomUUID();
    const item2 = randomUUID();
    for (const [id, ts] of [
      [item0, '2027-06-15 18:00:00.500900'],
      [item1, '2027-06-15 18:00:00.500200'],
      [item2, '2027-06-15 16:00:00.000000'],
    ] as const) {
      await db.execute(sql`INSERT INTO attention_items(
          id, org_id, user_id, kind, lane, state, dedupe_key, source_type, source_id, title, metadata, last_event_at
        ) VALUES(
          ${id}, ${orgId}, ${bob}, 'chat_mention', 'needs_you', 'open_unseen', ${`m14:${id}`},
          'calendar', ${randomUUID()}, ${`Item ${ts}`}, '{}'::jsonb, ${ts}::timestamp
        )`);
    }

    const bobApp = makeApp(bob, 'member');
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const path = `/api/attention?lane=needs_you&limit=1${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await bobApp.request(path);
      assert.equal(res.status, 200, await res.clone().text());
      const body = await res.json() as { items: Array<{ id: string }>; next_cursor: string | null };
      seen.push(...body.items.map((row) => row.id));
      cursor = body.next_cursor;
      if (!cursor) break;
    }

    assert.deepEqual(seen, [item0, item1, item2], 'all 3 items must paginate in exact microsecond order under America/Los_Angeles TZ');

    // Also test fallback when the cursor row itself is deleted before page 2:
    // item2 (2h earlier) must STILL be returned without any 7-hour TZ shift.
    const page1Res = await bobApp.request('/api/attention?lane=needs_you&limit=1');
    const page1 = await page1Res.json() as { items: Array<{ id: string }>; next_cursor: string | null };
    assert.equal(page1.items[0]?.id, item0);
    assert.ok(page1.next_cursor);
    await db.execute(sql`DELETE FROM attention_items WHERE id = ${item0}`);

    const page2AfterDeleteRes = await bobApp.request(`/api/attention?lane=needs_you&limit=10&cursor=${page1.next_cursor}`);
    assert.equal(page2AfterDeleteRes.status, 200);
    const page2AfterDelete = await page2AfterDeleteRes.json() as { items: Array<{ id: string }> };
    assert.ok(page2AfterDelete.items.some((row) => row.id === item2), 'fallback cursor comparison must stay in UTC and include 2h-older item');
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
    await db.execute(sql`DELETE FROM attention_items WHERE org_id = ${orgId} AND user_id = ${bob} AND dedupe_key LIKE 'm14:%'`);
  }
});

test('L-1.7: PATCH /api/users/dnd leaves DB status untouched on invalid input and toggles cleanly on booleans', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bobApp = makeApp(bob, 'member');

  // Invalid string "false" must return 400 and NOT enable DND.
  const badRes = await bobApp.request('/api/users/dnd', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: 'false' }),
  });
  assert.equal(badRes.status, 400);
  const afterBad = (await db.execute(sql`SELECT status_emoji, status_text FROM users WHERE id = ${bob}`)).rows[0] as {
    status_emoji: string | null;
    status_text: string | null;
  };
  assert.equal(afterBad.status_emoji, null);
  assert.equal(afterBad.status_text, null);

  // Boolean true enables DND.
  const onRes = await bobApp.request('/api/users/dnd', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(onRes.status, 200);
  assert.deepEqual(await onRes.json(), { success: true, dnd: true });
  const afterOn = (await db.execute(sql`SELECT status_emoji, status_text FROM users WHERE id = ${bob}`)).rows[0] as {
    status_emoji: string | null;
    status_text: string | null;
  };
  assert.equal(afterOn.status_emoji, '🌙');
  assert.equal(afterOn.status_text, 'Do Not Disturb');

  // Boolean false disables DND.
  const offRes = await bobApp.request('/api/users/dnd', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  assert.deepEqual(await offRes.json(), { success: true, dnd: false });
  const afterOff = (await db.execute(sql`SELECT status_emoji, status_text FROM users WHERE id = ${bob}`)).rows[0] as {
    status_emoji: string | null;
    status_text: string | null;
  };
  assert.equal(afterOff.status_emoji, null);
  assert.equal(afterOff.status_text, null);
});

test('L-1.8: POST /api/attention/mark-all-seen rejects invalid lane without mutating either lane, and supports valid lanes + empty body', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bobApp = makeApp(bob, 'member');
  const needsYouId = randomUUID();
  const updatesId = randomUUID();

  try {
    await db.execute(sql`INSERT INTO attention_items(
        id, org_id, user_id, kind, lane, state, dedupe_key, source_type, source_id, title, metadata
      ) VALUES
      (${needsYouId}, ${orgId}, ${bob}, 'chat_mention', 'needs_you', 'open_unseen', ${`l18:${needsYouId}`}, 'calendar', ${randomUUID()}, 'Needs you item', '{}'::jsonb),
      (${updatesId}, ${orgId}, ${bob}, 'chat_mention', 'updates', 'open_unseen', ${`l18:${updatesId}`}, 'calendar', ${randomUUID()}, 'Updates item', '{}'::jsonb)`);

    // Invalid lane -> 400 VALIDATION_ERROR and BOTH rows stay open_unseen.
    const invalidRes = await bobApp.request('/api/attention/mark-all-seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'bogus-lane' }),
    });
    assert.equal(invalidRes.status, 400);
    assert.equal((await invalidRes.json() as { code: string }).code, 'VALIDATION_ERROR');

    const statesAfterInvalid = (await db.execute(sql`SELECT id, state FROM attention_items WHERE id IN (${needsYouId}, ${updatesId})`)).rows as Array<{ id: string; state: string }>;
    assert.deepEqual(new Map(statesAfterInvalid.map((r) => [r.id, r.state])), new Map([[needsYouId, 'open_unseen'], [updatesId, 'open_unseen']]));

    // Valid lane -> marks only needs_you.
    const needsRes = await bobApp.request('/api/attention/mark-all-seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'needs_you' }),
    });
    assert.equal(needsRes.status, 200);
    assert.equal((await needsRes.json() as { updated: number }).updated, 1);

    const statesAfterNeeds = (await db.execute(sql`SELECT id, state FROM attention_items WHERE id IN (${needsYouId}, ${updatesId})`)).rows as Array<{ id: string; state: string }>;
    assert.deepEqual(new Map(statesAfterNeeds.map((r) => [r.id, r.state])), new Map([[needsYouId, 'open_seen'], [updatesId, 'open_unseen']]));

    // Empty body -> marks remaining lane seen.
    const emptyBodyRes = await bobApp.request('/api/attention/mark-all-seen', { method: 'POST' });
    assert.equal(emptyBodyRes.status, 200);
    assert.equal((await emptyBodyRes.json() as { updated: number }).updated, 1);
  } finally {
    await db.execute(sql`DELETE FROM attention_items WHERE id IN (${needsYouId}, ${updatesId})`);
  }
});
