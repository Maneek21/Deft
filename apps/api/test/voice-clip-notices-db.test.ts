/**
 * Voice messages notify the same people as typed messages in the same place
 * (direct message, room, thread), with the neutral preview "Voice message"
 * before and after clip processing, across retries and neighbour deletions,
 * without matching keywords, with unread counts matching room notices, and with
 * both jobs queued in the clip's transaction.
 *
 * Run: pnpm --filter @deft/api test test/voice-clip-notices-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  attentionItems,
  clips,
  messages,
  notifications,
  spaceMembers,
  users,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { MESSAGE_ALERTS_JOB, sendMessageAlerts } from '../src/lib/message-alerts.js';
import { storedMessagePreview } from '../src/lib/preview-cut.js';
import { clipFiles } from '../src/lib/uploaded-media.js';
import { clipRoutes } from '../src/routes/clips.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { setupSocket } from '../src/socket.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let io: ReturnType<typeof setupSocket> | null = null;
const emitted: Array<{ target: string; event: string; payload: any }> = [];
const storedFiles = new Set<string>();

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Voice clip notices');
  io = setupSocket(createServer());
  const to = io.to.bind(io);
  io.to = ((target: string) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator);
    operator.emit = ((event: string, ...args: unknown[]) => {
      emitted.push({ target: String(target), event, payload: args[0] });
      return emit(event, ...args);
    }) as typeof operator.emit;
    return operator;
  }) as typeof io.to;
});

beforeEach(async () => {
  emitted.length = 0;
  if (!ws) return;
  await ws.run(sql`DELETE FROM job_queue WHERE org_id = ${ws.orgId}`);
});

after(async () => {
  try {
    if (ws) {
      const rows = (await ws.run(sql`SELECT file_key FROM clips WHERE org_id = ${ws.orgId}`)).rows as Array<{ file_key: string }>;
      for (const row of rows) storedFiles.add(row.file_key);
      await ws.run(sql`DELETE FROM clips WHERE org_id = ${ws.orgId}`);
      await ws.drop();
    }
    for (const key of storedFiles) {
      await clipFiles.delete(key).catch(() => undefined);
    }
  } finally {
    await io?.close();
    await closeDb();
  }
});

function appFor(actor: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: actor,
      email: `${actor}@test.invalid`,
      sid: randomUUID(),
      org_id: ws.orgId,
      role: 'member',
    } as never);
    await next();
  });
  app.route('/api/clips', clipRoutes);
  app.route('/api/messages', messageRoutes);
  app.route('/api/spaces', spaceRoutes);
  return app;
}

async function postClip(
  actor: string,
  fields: { spaceId: string; contextType?: string; contextId?: string; parentId?: string },
) {
  const form = new FormData();
  form.append('file', new File([Buffer.from('voice-bytes')], 'note.webm', { type: 'audio/webm' }));
  form.append('space_id', fields.spaceId);
  form.append('context_type', fields.contextType ?? 'space');
  form.append('context_id', fields.contextId ?? fields.spaceId);
  if (fields.parentId !== undefined) form.append('parent_id', fields.parentId);
  form.append('duration', '6');

  const res = await appFor(actor).request('/api/clips', { method: 'POST', body: form });
  const body = await res.json() as Record<string, unknown>;
  if (res.status === 201 && typeof body.id === 'string') {
    const [row] = await db.select({ file_key: clips.file_key }).from(clips).where(eq(clips.id, body.id)).limit(1);
    if (row) storedFiles.add(row.file_key);
  }
  return { status: res.status, body };
}

async function postText(actor: string, spaceId: string, content: string, parentId?: string): Promise<string> {
  const res = await appFor(actor).request(`/api/messages/${spaceId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, ...(parentId ? { parent_id: parentId } : {}) }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as { id: string }).id;
}

async function deleteMessage(actor: string, messageId: string): Promise<void> {
  const res = await appFor(actor).request(`/api/messages/${messageId}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
}

async function markRead(actor: string, spaceId: string, through?: string): Promise<void> {
  const res = await appFor(actor).request(`/api/spaces/${spaceId}/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(through ? { through } : {}),
  });
  assert.equal(res.status, 200);
}

async function unreadCountFor(actor: string, spaceId: string): Promise<number> {
  const res = await appFor(actor).request('/api/spaces/unread');
  assert.equal(res.status, 200);
  const rows = await res.json() as Array<{ space_id: string; unread: number }>;
  return rows.find((row) => row.space_id === spaceId)?.unread ?? 0;
}

async function noticesForMessage(messageId: string) {
  return db.select({
    userId: notifications.user_id,
    type: notifications.type,
    title: notifications.title,
    body: notifications.body,
  })
    .from(notifications)
    .where(and(
      eq(notifications.org_id, ws.orgId),
      sql`${notifications.link} LIKE ${`%message=${messageId}%`}`,
    ));
}

async function roomEntry(userId: string, spaceId: string) {
  const [row] = await db.select({
    sourceId: attentionItems.source_id,
    eventCount: attentionItems.event_count,
    body: attentionItems.body,
    state: attentionItems.state,
  })
    .from(attentionItems)
    .where(and(
      eq(attentionItems.org_id, ws.orgId),
      eq(attentionItems.user_id, userId),
      eq(attentionItems.dedupe_key, `room:${spaceId}`),
    ))
    .limit(1);
  return row ?? null;
}

async function markClipReady(clipId: string, messageId: string, spaceId: string) {
  await db.update(clips)
    .set({
      status: 'ready',
      transcript: 'Confidential transcript words about lanterns',
      summary: { tldr: 'Confidential summary text', decisions: [], actions: [], blockers: [] },
    })
    .where(and(eq(clips.id, clipId), eq(clips.org_id, ws.orgId)));
  await db.update(messages)
    .set({
      content: `[[clip:${clipId}:ready]]`,
      metadata: {
        clip_id: clipId,
        clip_status: 'ready',
        clip_summary: { tldr: 'Confidential summary text', decisions: [], actions: [], blockers: [] },
        clip_duration_s: 6,
        clip_user_name: 'Ada',
        clip_has_transcript: true,
      },
    })
    .where(and(eq(messages.id, messageId), eq(messages.org_id, ws.orgId), eq(messages.space_id, spaceId)));
}

test('storedMessagePreview turns whole voice clip markers into "Voice message" and leaves prose alone', () => {
  for (const state of ['uploading', 'processing', 'transcribing', 'summarizing', 'ready', 'failed']) {
    assert.equal(storedMessagePreview(`[[clip:clip-42:${state}]]`), 'Voice message', state);
  }
  assert.equal(storedMessagePreview('[[clip:clip-42]]'), 'Voice message');
  assert.equal(storedMessagePreview('See [[clip:clip-42:ready]] later'), 'See [[clip:clip-42:ready]] later');
  assert.equal(storedMessagePreview('<p>[[clip:clip-42:ready]]</p>'), '[[clip:clip-42:ready]]');
});

test('voice clip in a direct message and a room tells the right people with "Voice message", honoring mute, mentions-only and no keyword match', options, async () => {
  const [ada, ben, cara, dev] = [
    await ws.person('Ada'),
    await ws.person('Ben'),
    await ws.person('Cara'),
    await ws.person('Dev'),
  ];
  const dm = await ws.room('dm', [ada, ben]);
  const room = await ws.room('private', [ada, ben, cara, dev]);

  await db.update(spaceMembers).set({ is_muted: true })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, cara)));
  await db.update(spaceMembers).set({ notification_level: 'mentions' })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, dev)));
  await db.update(users).set({ notification_preferences: { keywords: ['clip', 'uploading', 'ready', 'voice'] } as never })
    .where(eq(users.id, dev));

  const dmRes = await postClip(ada, { spaceId: dm });
  assert.equal(dmRes.status, 201);
  const dmMsgId = String(dmRes.body.message_id);

  const roomRes = await postClip(ada, { spaceId: room });
  assert.equal(roomRes.status, 201);
  const roomMsgId = String(roomRes.body.message_id);

  assert.equal(await settleMessageAlerts(ws.orgId), 2);

  assert.deepEqual(await noticesForMessage(dmMsgId), [{
    userId: ben,
    type: 'message',
    title: 'Ada sent you a message',
    body: 'Voice message',
  }]);
  assert.deepEqual(await roomEntry(ben, dm), {
    sourceId: dmMsgId,
    eventCount: 1,
    body: 'Voice message',
    state: 'open_unseen',
  });

  const roomNotices = await noticesForMessage(roomMsgId);
  assert.equal(roomNotices.length, 1, 'muted and mentions-only members get no notice and no keyword match');
  assert.equal(roomNotices[0]!.userId, ben);
  assert.equal(roomNotices[0]!.type, 'message');
  assert.equal(roomNotices[0]!.body, 'Voice message');
  assert.equal(await roomEntry(cara, room), null);
  assert.equal(await roomEntry(dev, room), null);
});

test('voice clip thread reply emits message:new then thread:updated and notifies parent author and earlier repliers', options, async () => {
  const [ada, ben, cara, dev, eli] = [
    await ws.person('Ada'),
    await ws.person('Ben'),
    await ws.person('Cara'),
    await ws.person('Dev'),
    await ws.person('Eli'),
  ];
  const room = await ws.room('private', [ada, ben, cara, dev, eli]);
  await db.update(spaceMembers).set({ is_muted: true })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, eli)));

  const rootId = await ws.say(room, ben, 'Thread root');
  await ws.say(room, cara, 'Earlier reply', rootId);
  await ws.say(room, eli, 'Muted replier', rootId);
  emitted.length = 0;

  const replyRes = await postClip(ada, {
    spaceId: room,
    contextType: 'thread',
    contextId: rootId,
    parentId: rootId,
  });
  assert.equal(replyRes.status, 201);
  const replyMsgId = String(replyRes.body.message_id);

  const spaceEvents = emitted.filter((e) => e.target === `space:${room}` && (e.event === 'message:new' || e.event === 'thread:updated'));
  assert.deepEqual(spaceEvents.map((e) => e.event), ['message:new', 'thread:updated']);
  assert.equal(spaceEvents[0]!.payload.id, replyMsgId);
  assert.equal(spaceEvents[1]!.payload.parent_id, rootId);
  assert.equal(spaceEvents[1]!.payload.reply_count, 3);

  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const notices = await noticesForMessage(replyMsgId);
  assert.deepEqual(
    notices.map((row) => [row.userId, row.type, row.body]).sort(),
    [
      [ben, 'mention', 'Voice message'],
      [cara, 'message', 'Voice message'],
    ].sort(),
  );
  assert.equal(notices.some((row) => row.userId === dev), false, 'non-participant in room is not notified for a reply');
  assert.equal(notices.some((row) => row.userId === eli), false, 'muted earlier replier is not notified');
});

test('who left before delivery or joined after posting gets no notice for a voice clip', options, async () => {
  const [ada, leaver, stayer, joiner] = [
    await ws.person('Ada'),
    await ws.person('Leaver'),
    await ws.person('Stayer'),
    await ws.person('Joiner'),
  ];
  const room = await ws.room('private', [ada, leaver, stayer]);

  const res = await postClip(ada, { spaceId: room });
  assert.equal(res.status, 201);
  const clipMsgId = String(res.body.message_id);

  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, leaver)));
  await ws.join(room, joiner);

  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const notices = await noticesForMessage(clipMsgId);
  assert.deepEqual(notices.map((row) => [row.userId, row.body]), [[stayer, 'Voice message']]);
});

test('voice clip keeps "Voice message" after processing, on retry and after deleting a neighbour message, with matching unread counts', options, async () => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const room = await ws.room('private', [ada, ben]);

  const firstId = await postText(ada, room, 'First note');
  const clipRes = await postClip(ada, { spaceId: room });
  assert.equal(clipRes.status, 201);
  const clipId = String(clipRes.body.id);
  const clipMsgId = String(clipRes.body.message_id);
  const laterId = await postText(ada, room, 'Later note');

  const { rows: [clipJob] } = await db.execute(
    sql`SELECT data FROM job_queue WHERE org_id = ${ws.orgId} AND name = ${MESSAGE_ALERTS_JOB} AND data->>'messageId' = ${clipMsgId}`,
  );
  assert.ok(clipJob);

  assert.equal(await settleMessageAlerts(ws.orgId), 3);

  assert.equal(await unreadCountFor(ben, room), 3);
  assert.deepEqual(await roomEntry(ben, room), {
    sourceId: laterId,
    eventCount: 3,
    body: 'Later note',
    state: 'open_unseen',
  });

  // Rewrite the clip message as clip-process does when transcription and summary finish.
  await markClipReady(clipId, clipMsgId, room);

  // Marking the first text message read recounts the room; the processed voice clip stays counted.
  await markRead(ben, room, firstId);
  assert.equal(await unreadCountFor(ben, room), 2);
  assert.deepEqual(await roomEntry(ben, room), {
    sourceId: laterId,
    eventCount: 2,
    body: 'Later note',
    state: 'open_unseen',
  });

  // Deleting the later neighbour falls back to the processed voice message with "Voice message", never marker/summary/transcript.
  await deleteMessage(ada, laterId);
  assert.equal(await unreadCountFor(ben, room), 1);
  assert.deepEqual(await roomEntry(ben, room), {
    sourceId: clipMsgId,
    eventCount: 1,
    body: 'Voice message',
    state: 'open_unseen',
  });

  // Retrying message-alerts after processing keeps "Voice message".
  await sendMessageAlerts(clipJob.data as Parameters<typeof sendMessageAlerts>[0], { retry: true });
  assert.deepEqual(await roomEntry(ben, room), {
    sourceId: clipMsgId,
    eventCount: 1,
    body: 'Voice message',
    state: 'open_unseen',
  });

  // A voice clip processed before message-alerts runs still alerts with "Voice message".
  const dm = await ws.room('dm', [ada, ben]);
  const earlyRes = await postClip(ada, { spaceId: dm });
  assert.equal(earlyRes.status, 201);
  await markClipReady(String(earlyRes.body.id), String(earlyRes.body.message_id), dm);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  assert.deepEqual(await noticesForMessage(String(earlyRes.body.message_id)), [{
    userId: ben,
    type: 'message',
    title: 'Ada sent you a message',
    body: 'Voice message',
  }]);
});

test('clip-process and message-alerts commit in the clip transaction: rollback leaves no jobs, lost commit answer keeps the file and releases the wait', options, async (t) => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const room = await ws.room('private', [ada, ben]);
  const put = t.mock.method(clipFiles, 'put');
  const realTransaction = db.transaction.bind(db);

  // 1) A rolled-back commit leaves no clip, no message, and neither job in job_queue.
  const rollbackAtCommit = t.mock.method(db, 'transaction', (async (run: any) =>
    realTransaction(async (tx: any) => {
      await run(tx);
      throw new Error('forced rollback at commit');
    })) as typeof db.transaction);
  const rolledBack = await postClip(ada, { spaceId: room });
  rollbackAtCommit.mock.restore();
  assert.equal(rolledBack.status, 500);

  const rolledBackKey = put.mock.calls[0]!.arguments[0];
  storedFiles.add(rolledBackKey);
  const { rows: jobsAfterRollback } = await db.execute(
    sql`SELECT name FROM job_queue WHERE org_id = ${ws.orgId} AND name IN ('clip-process', ${MESSAGE_ALERTS_JOB})`,
  );
  assert.deepEqual(jobsAfterRollback, [], 'a failed commit leaves neither clip-process nor message-alerts');

  // 2) A failure before all writes finish removes the stored file and leaves no jobs.
  const failBeforeWrite = t.mock.method(db, 'transaction', async () => {
    throw new Error('database unavailable');
  });
  const failed = await postClip(ada, { spaceId: room });
  failBeforeWrite.mock.restore();
  assert.equal(failed.status, 500);
  const failedKey = put.mock.calls[1]!.arguments[0];
  assert.equal(await clipFiles.stat(failedKey), null, 'stored file is deleted when nothing was saved');

  // 3) When commit succeeds but the answer is lost, the stored file stays, both jobs exist, and the alert wait is released.
  const unheardCommit = t.mock.method(db, 'transaction', (async (run: any) => {
    await realTransaction(run);
    throw new Error('commit answer lost');
  }) as typeof db.transaction);
  const unheard = await postClip(ada, { spaceId: room });
  unheardCommit.mock.restore();
  assert.equal(unheard.status, 500);

  const keptKey = put.mock.calls[2]!.arguments[0];
  storedFiles.add(keptKey);
  assert.notEqual(await clipFiles.stat(keptKey), null, 'stored file stays when commit may have worked');

  const { rows: queuedJobs } = await db.execute(
    sql`SELECT name FROM job_queue WHERE org_id = ${ws.orgId} AND name IN ('clip-process', ${MESSAGE_ALERTS_JOB}) ORDER BY name`,
  );
  assert.deepEqual(queuedJobs.map((row) => row.name), ['clip-process', MESSAGE_ALERTS_JOB]);

  const startedAt = performance.now();
  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  assert.ok(performance.now() - startedAt < 2_000, 'announcement wait was released in finally instead of timing out');
});

test('a voice message deleted before its alerts go out tells nobody', options, async () => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const dm = await ws.room('dm', [ada, ben]);
  const res = await postClip(ada, { spaceId: dm });
  assert.equal(res.status, 201);
  const removed = await appFor(ada).request(`/api/clips/${res.body.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  assert.deepEqual(await noticesForMessage(String(res.body.message_id)), []);
  assert.equal(await roomEntry(ben, dm), null);
});
