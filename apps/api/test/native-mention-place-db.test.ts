/**
 * A mention's Inbox item says where it was made, goes when the tag is taken
 * out, and is seen once its message is read in chat (168 M1).
 *
 * - Titles name the place the reader can open: "Jordan mentioned you in
 *   #Launch room", "… in a direct message", "… in DEFT-42 Review release",
 *   "… in a comment on DEFT-42", "… in Launch checklist" (a wiki page). The
 *   notification carries the same title.
 * - A mention taken out of the message or the task comment (the source's
 *   current references no longer name the person) hides the Inbox item and
 *   the notification. A change that keeps the mention keeps them.
 * - Reading the room (or, for a thread reply, the thread) marks the mention's
 *   item seen; reading the room does not count for a reply in one of its
 *   threads.
 *
 *   pnpm --filter @deft/api test test/native-mention-place-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import { attentionItems, messages, nativeMentionDeliveries, nativeReferenceStates, notifications, spaceMembers, spaces,
  taskComments, tasks, wikiPages } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions, reconcileNativeMentions } from '../src/lib/native-mentions.js';
import { visibleAttentionCondition } from '../src/lib/attention.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { messageRoutes } from '../src/routes/messages.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture, recordOwnerTags } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
let fixture: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let dmId: string;

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fixture = await createNativeMentionFixture();
  dmId = randomUUID();
  await db.insert(spaces).values({ id: dmId, org_id: fixture.orgId, name: 'dm', type: 'dm', created_by: fixture.ownerId });
  await db.insert(spaceMembers).values([{ space_id: dmId, user_id: fixture.ownerId }, { space_id: dmId, user_id: fixture.samId }]);
});
after(async () => {
  try {
    if (!fixture) return;
    await db.execute(sql`DELETE FROM attention_events WHERE org_id = ${fixture.orgId}`);
    await db.execute(sql`DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id = ${fixture.orgId})`);
    await cleanupNativeMentionFixture(fixture);
  } finally { await closeDb(); }
});

const samToken = () => nativeMentionToken(nativeMentionRef('person', fixture.samId));
const owner = () => ({ orgId: fixture.orgId, userId: fixture.ownerId });
const appFor = (userId: string) => {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: fixture.orgId, email: 'synthetic@example.test', role: 'member' } as never); await next(); });
  app.route('/api/notifications', notificationRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/messages', messageRoutes);
  return app;
};

/** Publishes `source`'s current content as its author and delivers Sam's mention; Sam's delivery id. */
async function mentionSam(source: NativeMentionSource, content: string, author = owner()): Promise<string> {
  await reconcileNativeMentions(fixture.orgId, source);
  await publishNativeMentions(author, source, nativeContentHash(content));
  const [delivery] = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeMentionDeliveries.org_id, fixture.orgId), eq(nativeMentionDeliveries.recipient_user_id, fixture.samId),
      eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id)));
  assert.ok(delivery, `a delivery to Sam for ${source.kind}`);
  await deliverNativeMention(fixture.orgId, delivery.id);
  return delivery.id;
}

async function message(spaceId: string, content: string, parentId?: string) {
  const [row] = await db.insert(messages).values({ org_id: fixture.orgId, space_id: spaceId, user_id: fixture.ownerId, content,
    ...(parentId ? { parent_id: parentId } : {}) }).returning();
  return row!;
}

/** Sam's Inbox item for the delivery, as Sam's Inbox may show it (null when it may not). */
async function samItem(deliveryId: string) {
  const [item] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.user_id, fixture.samId),
    eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, deliveryId),
    visibleAttentionCondition(fixture.samId, ['native_mention']),
  ));
  return item ?? null;
}

async function samNotificationIds(): Promise<string[]> {
  const response = await appFor(fixture.samId).request('/api/notifications');
  assert.equal(response.status, 200);
  return ((await response.json()).notifications as Array<{ id: string }>).map((n) => n.id);
}

async function titles(deliveryId: string) {
  const [item] = await db.select({ title: attentionItems.title }).from(attentionItems)
    .where(and(eq(attentionItems.source_id, deliveryId), eq(attentionItems.user_id, fixture.samId)));
  const [notice] = await db.select({ title: notifications.title }).from(notifications).where(eq(notifications.id, deliveryId));
  return { inbox: item?.title, notification: notice?.title };
}

test('the title names the place: a channel, a direct message, a task, a task comment, a wiki page', { skip: !enabled }, async () => {
  const inRoom = await message(fixture.publicSpaceId, `Please check ${samToken()}`);
  const roomDelivery = await mentionSam({ kind: 'message', id: inRoom.id }, inRoom.content);
  assert.deepEqual(await titles(roomDelivery), { inbox: 'Jordan mentioned you in #Launch room', notification: 'Jordan mentioned you in #Launch room' });

  const reply = await message(fixture.publicSpaceId, `Also ${samToken()}`, inRoom.id);
  const replyDelivery = await mentionSam({ kind: 'message', id: reply.id }, reply.content);
  assert.equal((await titles(replyDelivery)).inbox, 'Jordan mentioned you in #Launch room', 'a thread reply names its room');

  const inDm = await message(dmId, `Quick one ${samToken()}`);
  const dmDelivery = await mentionSam({ kind: 'message', id: inDm.id }, inDm.content);
  assert.deepEqual(await titles(dmDelivery), { inbox: 'Jordan mentioned you in a direct message', notification: 'Jordan mentioned you in a direct message' });

  const description = `Owner ${samToken()}`;
  await db.update(tasks).set({ description }).where(eq(tasks.id, fixture.taskId));
  await recordOwnerTags(fixture, 'task', fixture.taskId);
  const taskDelivery = await mentionSam({ kind: 'task', id: fixture.taskId }, description);
  assert.deepEqual(await titles(taskDelivery), { inbox: 'Jordan mentioned you in DEFT-42 Review release', notification: 'Jordan mentioned you in DEFT-42 Review release' });

  const [comment] = await db.insert(taskComments).values({ org_id: fixture.orgId, task_id: fixture.taskId, user_id: fixture.ownerId,
    content: `Thoughts ${samToken()}` }).returning();
  const commentDelivery = await mentionSam({ kind: 'task_comment', id: comment!.id }, comment!.content);
  assert.deepEqual(await titles(commentDelivery), { inbox: 'Jordan mentioned you in a comment on DEFT-42', notification: 'Jordan mentioned you in a comment on DEFT-42' });

  const page = `Steps ${samToken()}`;
  await db.update(wikiPages).set({ content: page }).where(eq(wikiPages.id, fixture.wikiId));
  await recordOwnerTags(fixture, 'wiki_page', fixture.wikiId, 'Launch checklist');
  const wikiDelivery = await mentionSam({ kind: 'wiki_page', id: fixture.wikiId }, page);
  assert.deepEqual(await titles(wikiDelivery), { inbox: 'Jordan mentioned you in Launch checklist', notification: 'Jordan mentioned you in Launch checklist' });
});

test('a mention taken out of the message or the task comment takes its Inbox item and notification with it', { skip: !enabled }, async () => {
  const kept = await message(fixture.publicSpaceId, `Kept ${samToken()}`);
  const keptDelivery = await mentionSam({ kind: 'message', id: kept.id }, kept.content);
  const removed = await message(fixture.publicSpaceId, `Removed ${samToken()}`);
  const removedDelivery = await mentionSam({ kind: 'message', id: removed.id }, removed.content);
  const [comment] = await db.insert(taskComments).values({ org_id: fixture.orgId, task_id: fixture.taskId, user_id: fixture.ownerId,
    content: `Comment ${samToken()}` }).returning();
  const commentDelivery = await mentionSam({ kind: 'task_comment', id: comment!.id }, comment!.content);
  for (const id of [keptDelivery, removedDelivery, commentDelivery]) {
    assert.ok(await samItem(id), 'listed before the edit');
    assert.ok((await samNotificationIds()).includes(id));
  }

  // An edit that keeps the mention keeps the item; edits that take it out (then the reconcile job runs) hide it.
  await db.update(messages).set({ content: `Kept, reworded ${samToken()}` }).where(eq(messages.id, kept.id));
  await reconcileNativeMentions(fixture.orgId, { kind: 'message', id: kept.id });
  await db.update(messages).set({ content: 'Removed the tag' }).where(eq(messages.id, removed.id));
  await reconcileNativeMentions(fixture.orgId, { kind: 'message', id: removed.id });
  await db.update(taskComments).set({ content: 'No tag now' }).where(eq(taskComments.id, comment!.id));
  await reconcileNativeMentions(fixture.orgId, { kind: 'task_comment', id: comment!.id });

  assert.ok(await samItem(keptDelivery), 'still mentioned: still listed');
  assert.equal(await samItem(removedDelivery), null, 'the message no longer names Sam');
  assert.equal(await samItem(commentDelivery), null, 'the comment no longer names Sam');
  const listed = await samNotificationIds();
  assert.ok(listed.includes(keptDelivery));
  assert.ok(!listed.includes(removedDelivery) && !listed.includes(commentDelivery), 'nor their notifications');

  // Put back: listed again.
  await db.update(messages).set({ content: `Back ${samToken()}` }).where(eq(messages.id, removed.id));
  await reconcileNativeMentions(fixture.orgId, { kind: 'message', id: removed.id });
  assert.ok(await samItem(removedDelivery), 'named again: listed again');
});

test('reading the room marks a mention in it seen; a thread reply is seen once the thread is read', { skip: !enabled }, async () => {
  const space = randomUUID();
  await db.insert(spaces).values({ id: space, org_id: fixture.orgId, name: 'Reading room', type: 'public', created_by: fixture.ownerId });
  await db.insert(spaceMembers).values([{ space_id: space, user_id: fixture.ownerId }, { space_id: space, user_id: fixture.samId }]);
  const top = await message(space, `Top ${samToken()}`);
  const topDelivery = await mentionSam({ kind: 'message', id: top.id }, top.content);
  const parent = await message(space, 'A thread');
  const reply = await message(space, `In the thread ${samToken()}`, parent.id);
  const replyDelivery = await mentionSam({ kind: 'message', id: reply.id }, reply.content);
  assert.equal((await samItem(topDelivery))?.state, 'open_unseen');
  assert.equal((await samItem(replyDelivery))?.state, 'open_unseen');

  const read = await appFor(fixture.samId).request(`/api/spaces/${space}/read`, { method: 'POST' });
  assert.equal(read.status, 200, await read.text());
  assert.equal((await samItem(topDelivery))?.state, 'open_seen', 'read in the room: seen');
  assert.equal((await samItem(replyDelivery))?.state, 'open_unseen', 'reading the room is not reading its threads');

  const threadRead = await appFor(fixture.samId).request(`/api/messages/${parent.id}/thread-read`, { method: 'POST' });
  assert.equal(threadRead.status, 200, await threadRead.text());
  assert.equal((await samItem(replyDelivery))?.state, 'open_seen', 'read in the thread: seen');

  // A mention after the read stays unseen until the room is read again; reading only up to an earlier message leaves it.
  const later = await message(space, `Later ${samToken()}`);
  const laterDelivery = await mentionSam({ kind: 'message', id: later.id }, later.content);
  const throughTop = await appFor(fixture.samId).request(`/api/spaces/${space}/read`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ through: top.id }) });
  assert.equal(throughTop.status, 200);
  assert.equal((await samItem(laterDelivery))?.state, 'open_unseen', 'read only up to an earlier message');
  const throughLater = await appFor(fixture.samId).request(`/api/spaces/${space}/read`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ through: later.id }) });
  assert.equal(throughLater.status, 200);
  assert.equal((await samItem(laterDelivery))?.state, 'open_seen');
});

test('a tag taken out and put back through the edit path: told again (by design), and only the new notice is listed', { skip: !enabled }, async () => {
  const msg = await message(fixture.publicSpaceId, `First ${samToken()}`);
  const source = { kind: 'message' as const, id: msg.id };
  const first = await mentionSam(source, msg.content);
  const edit = async (content: string) => {
    await db.update(messages).set({ content }).where(eq(messages.id, msg.id));
    return publishNativeMentions(owner(), source, nativeContentHash(content));
  };
  await edit('Tag taken out');
  assert.equal(await samItem(first), null, 'taken out: gone');
  assert.equal((await edit(`Put back ${samToken()}`)).queued_count, 1, 'a separately published re-addition tells them again');
  const deliveries = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeMentionDeliveries.recipient_user_id, fixture.samId), eq(nativeReferenceStates.source_id, msg.id)));
  const second = deliveries.map(d => d.id).find(id => id !== first);
  assert.ok(second, 'a second delivery');
  await deliverNativeMention(fixture.orgId, second!);
  assert.equal(await samItem(first), null, 'the old notice stays gone: one item per mention');
  assert.ok(await samItem(second!), 'the new notice is listed');
  const listed = await samNotificationIds();
  assert.ok(listed.includes(second!) && !listed.includes(first), 'and one notification');
});

test('a mention already read in chat before its notice is made is seen from the start', { skip: !enabled }, async () => {
  const space = randomUUID();
  await db.insert(spaces).values({ id: space, org_id: fixture.orgId, name: 'Open room', type: 'public', created_by: fixture.ownerId });
  await db.insert(spaceMembers).values([{ space_id: space, user_id: fixture.ownerId }, { space_id: space, user_id: fixture.samId }]);
  const msg = await message(space, `While you watch ${samToken()}`);
  const read = await appFor(fixture.samId).request(`/api/spaces/${space}/read`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ through: msg.id }) });
  assert.equal(read.status, 200);
  const delivery = await mentionSam({ kind: 'message', id: msg.id }, msg.content);
  assert.equal((await samItem(delivery))?.state, 'open_seen', 'read before the notice: seen');
  // Not read yet: unseen.
  const unread = await message(space, `Later on ${samToken()}`);
  const unreadDelivery = await mentionSam({ kind: 'message', id: unread.id }, unread.content);
  assert.equal((await samItem(unreadDelivery))?.state, 'open_unseen');
});
