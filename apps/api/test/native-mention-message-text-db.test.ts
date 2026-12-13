/**
 * A person @mentioned in chat through native mentions (DEFT_NATIVE_MENTIONS_ENABLED)
 * sees what an ordinary chat mention shows: the message's text in the Inbox
 * row, and in the phone or browser alert under the alert rules
 * (PUSH_MESSAGE_PREVIEWS_ENABLED, their own "Show message text in alerts",
 * the same length cut), only while they can still read that message.
 * A task, task comment, wiki or document mention keeps its fixed body.
 *
 * Made-up people (fixtures/native-mentions.ts): Jordan writes, Sam is mentioned.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import webpush from 'web-push';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import {
  attentionDeliveries, attentionItems, messages, nativeMentionDeliveries, nativeReferenceStates, notifications,
  spaceMembers, spaces, taskComments, tasks, users, webPushSubscriptions, wikiPages,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions } from '../src/lib/native-mentions.js';
import { createNativeMentionFixture, cleanupNativeMentionFixture, recordOwnerTags } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
const GENERIC = 'Open Deft to review.';
const HIDDEN = 'New message';
const TEXT = 'the launch numbers are in: 42 signups.';
let fixture: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let dmSpaceId = '';
const sends: Array<{ title: string; body: string }> = [];
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
  PUSH_MESSAGE_PREVIEWS_ENABLED: env.PUSH_MESSAGE_PREVIEWS_ENABLED,
};
const originalNative = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
const originalHosted = process.env.DEFT_HOSTED;
const originalSend = webpush.sendNotification;
let restoreLookup = () => {};

const samToken = () => nativeMentionToken(nativeMentionRef('person', fixture.samId));
const jordan = () => ({ orgId: fixture.orgId, userId: fixture.ownerId });

/** Publishes and delivers the mention of `recipient` in `source`, as the publish and delivery jobs do. */
async function mentionPerson(recipient: string, source: NativeMentionSource, content: string) {
  await publishNativeMentions(jordan(), source, nativeContentHash(content));
  const [delivery] = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, fixture.orgId), eq(nativeReferenceStates.source_id, source.id),
      eq(nativeMentionDeliveries.recipient_user_id, recipient)));
  assert(delivery, 'the mention was published');
  await deliverNativeMention(fixture.orgId, delivery.id);
  const [item] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, delivery.id)));
  assert(item, 'the mention reached the recipient\'s attention');
  return { deliveryId: delivery.id, item };
}

const mentionSam = (source: NativeMentionSource, content: string) => mentionPerson(fixture.samId, source, content);

async function chatMention(space: string, words = TEXT, parentId: string | null = null) {
  const content = `${samToken()} ${words}`;
  const [message] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: space, user_id: fixture.ownerId, content, parent_id: parentId,
  }).returning();
  return { messageId: message!.id, ...await mentionSam({ kind: 'message', id: message!.id }, content) };
}

async function pushPayload(item: typeof attentionItems.$inferSelect, messageText = true) {
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  return JSON.parse(await attentionPushPayload(item, { messageText })) as { title: string; body: string };
}

async function setSamText(value: boolean | null) {
  const push = value === null ? { enabled: true, chat: true } : { enabled: true, chat: true, message_previews: value };
  await db.update(users).set({ notification_preferences: { push } }).where(eq(users.id, fixture.samId));
}

function appFor(routes: Hono, base: string) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: fixture.samId, org_id: fixture.orgId, role: 'member', email: 'sam@example.test' } as never); await next(); });
  app.route(base, routes);
  return app;
}

/** Sam's Inbox row for `deliveryId`, as GET /api/attention serves it, or undefined when it is not shown. */
async function inboxRow(deliveryId: string) {
  const { attentionRoutes } = await import('../src/routes/attention.js');
  const response = await appFor(attentionRoutes, '/api/attention').request('/api/attention?lane=needs_you');
  assert.equal(response.status, 200);
  const data = await response.json() as { items: Array<{ source_id: string; title: string; body: string | null }> };
  return data.items.find(item => item.source_id === deliveryId);
}

/** Sam's notification-list row for `deliveryId`, as GET /api/inbox serves it. */
async function notificationRow(deliveryId: string) {
  const { inboxRoutes } = await import('../src/routes/inbox.js');
  const response = await appFor(inboxRoutes, '/api/inbox').request('/api/inbox?include_read=1');
  assert.equal(response.status, 200);
  const data = await response.json() as { items: Array<{ id: string; body: string | null }> };
  return data.items.find(item => item.id === `notif:${deliveryId}`);
}

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, {
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:push-test@example.test', PUSH_MESSAGE_PREVIEWS_ENABLED: true,
  });
  fixture = await createNativeMentionFixture();
  dmSpaceId = randomUUID();
  await db.insert(spaces).values({ id: dmSpaceId, org_id: fixture.orgId, name: 'jordan-sam', type: 'dm', created_by: fixture.ownerId });
  await db.insert(spaceMembers).values([{ space_id: dmSpaceId, user_id: fixture.ownerId }, { space_id: dmSpaceId, user_id: fixture.samId }]);
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/native-mention-text', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await db.insert(webPushSubscriptions).values({
    org_id: fixture.orgId, user_id: fixture.samId, endpoint: subscription.endpoint, endpoint_hash: subscription.endpoint_hash,
    p256dh: subscription.p256dh, auth: subscription.auth,
  });
  await setSamText(null);
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const originalLookup = publicFetchDeps.lookup;
  restoreLookup = () => { publicFetchDeps.lookup = originalLookup; };
  publicFetchDeps.lookup = (async () => [{ address: '142.250.1.1', family: 4 }]) as typeof publicFetchDeps.lookup;
  (webpush as { sendNotification: unknown }).sendNotification = async (_subscription: unknown, body: unknown) => {
    sends.push(JSON.parse(String(body)));
    return { statusCode: 201, body: '', headers: {} };
  };
});

after(async () => {
  Object.assign(env, originalSettings);
  (webpush as { sendNotification: unknown }).sendNotification = originalSend;
  restoreLookup();
  if (originalNative === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = originalNative;
  if (originalHosted === undefined) delete process.env.DEFT_HOSTED;
  else process.env.DEFT_HOSTED = originalHosted;
  try {
    if (!fixture) return;
    const org = fixture.orgId;
    await db.execute(sql`DELETE FROM job_queue WHERE name = 'attention-delivery' AND data->>'delivery_id' IN
      (SELECT id FROM attention_deliveries WHERE org_id = ${org})`);
    for (const table of ['attention_deliveries', 'attention_events', 'web_push_subscriptions', 'native_mention_deliveries']) {
      await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
    }
    await cleanupNativeMentionFixture(fixture);
  } finally { await closeDb(); }
});

test('a chat mention shows the message in the Inbox row and the alert, as an ordinary chat mention does', { skip: !enabled }, async () => {
  const { deliveryId, item } = await chatMention(fixture.publicSpaceId);
  const row = await inboxRow(deliveryId);
  assert(row, 'Sam sees the mention in his Inbox');
  assert.match(row.body ?? '', /the launch numbers are in: 42 signups\./, 'the Inbox row carries the message');
  assert.equal((row.body ?? '').includes('[[deft:'), false, 'a mention inside it reads as a name, never as a token');
  assert.match((await notificationRow(deliveryId))?.body ?? '', /42 signups/, 'the notification list shows it too');
  const alert = await pushPayload(item);
  assert.equal(alert.title, 'Jordan in #Launch room');
  assert.equal(alert.body, `@Sam ${TEXT}`, 'the alert names Sam, as the Inbox row does');
});

test('a mention in a direct message or a thread reply shows its text too', { skip: !enabled }, async () => {
  const dm = await chatMention(dmSpaceId, 'can you check the invoice?');
  assert.deepEqual(await pushPayload(dm.item).then(({ title, body }) => ({ title, body })), { title: 'Jordan', body: '@Sam can you check the invoice?' });
  assert.match((await inboxRow(dm.deliveryId))?.body ?? '', /can you check the invoice\?/);
  const [parent] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content: 'Release plan',
  }).returning();
  const reply = await chatMention(fixture.publicSpaceId, 'the reply goes here.', parent!.id);
  assert.equal((await pushPayload(reply.item)).body, '@Sam the reply goes here.');
  assert.match((await inboxRow(reply.deliveryId))?.body ?? '', /the reply goes here\./);
});

test('message text off for Sam: the alert names who and where and carries none of the text', { skip: !enabled }, async () => {
  const { item, deliveryId } = await chatMention(fixture.publicSpaceId);
  await setSamText(false);
  try {
    const alert = await pushPayload(item);
    assert.equal(alert.title, 'Jordan in #Launch room');
    assert.equal(alert.body, HIDDEN);
    assert.equal(JSON.stringify(alert).includes('42 signups'), false);
    assert.match((await inboxRow(deliveryId))?.body ?? '', /42 signups/, 'the setting covers alerts only: the Inbox row keeps the text');
  } finally { await setSamText(null); }
  assert.equal((await pushPayload(item)).body, `@Sam ${TEXT}`, 'back on, the text returns');
  assert.equal((await pushPayload(item, false)).body, HIDDEN, 'a caller can only hide it');
});

test('the workspace switch comes first: off, every mention alert is the fixed one', { skip: !enabled }, async () => {
  const { item } = await chatMention(fixture.publicSpaceId);
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = false;
  try {
    const alert = await pushPayload(item);
    assert.equal(alert.body, GENERIC);
    assert.equal(alert.title, item.title);
  } finally { env.PUSH_MESSAGE_PREVIEWS_ENABLED = true; }
});

test('only while Sam can still read the message: removed from the room, or the message deleted, the text is gone', { skip: !enabled }, async () => {
  await db.insert(spaceMembers).values({ space_id: fixture.privateSpaceId, user_id: fixture.samId });
  const left = await chatMention(fixture.privateSpaceId, 'private budget is 12k.');
  assert.equal((await pushPayload(left.item)).body, '@Sam private budget is 12k.');
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, fixture.privateSpaceId), eq(spaceMembers.user_id, fixture.samId)));
  const gone = await pushPayload(left.item);
  assert.equal(gone.body, GENERIC);
  assert.equal(JSON.stringify(gone).includes('12k'), false);
  assert.equal(await inboxRow(left.deliveryId), undefined, 'nor is the row shown');
  assert.equal(await notificationRow(left.deliveryId), undefined);

  const deleted = await chatMention(fixture.publicSpaceId, 'this one will be deleted.');
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, deleted.messageId));
  assert.equal((await pushPayload(deleted.item)).body, GENERIC);
  assert.equal(await inboxRow(deleted.deliveryId), undefined);
});

test('the same length cut: the Inbox keeps 200 characters and says it was cut, the alert 100', { skip: !enabled }, async () => {
  const words = 'x'.repeat(400);
  const { item, deliveryId } = await chatMention(fixture.publicSpaceId, words);
  const content = `${samToken()} ${words}`;
  const [stored] = await db.select({ body: notifications.body }).from(notifications).where(eq(notifications.id, deliveryId));
  const cut = `${content.slice(0, 199)}…`;
  assert.equal(stored?.body, cut, 'stored as a chat mention stores it, its mention a token named when read');
  assert.equal(item.body, cut);
  assert.equal((await inboxRow(deliveryId))?.body, `${`@Sam ${words}`.slice(0, 199 - samToken().length + '@Sam'.length)}…`, 'read with Sam named');
  const alert = await pushPayload(item);
  assert.equal(Array.from(alert.body).length, 100);
  assert.equal(alert.body.endsWith('…'), true);
});

test('a mention typed in the chat composer (stored as a chip) reads as the name in the Inbox row and the alert', { skip: !enabled }, async () => {
  const chip = `<span data-deft-ref-kind="person" data-deft-ref-id="${fixture.samId}">@Person</span>`;
  const content = `<p>Hi ${chip} the launch numbers are in.</p>`;
  const [message] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content,
  }).returning();
  const { item, deliveryId } = await mentionSam({ kind: 'message', id: message!.id }, content);
  assert.equal(item.body, `Hi ${samToken()} the launch numbers are in.`, 'stored as plain text, the chip as its token');
  for (const shown of [(await inboxRow(deliveryId))?.body, (await notificationRow(deliveryId))?.body]) {
    assert.equal(shown, 'Hi @Sam the launch numbers are in.');
  }
  assert.equal((await pushPayload(item)).body, 'Hi @Sam the launch numbers are in.');
});

test('a chip at the 200-character cut leaves no markup, and no reader is served a raw token', { skip: !enabled }, async () => {
  const chip = `<span data-deft-ref-kind="person" data-deft-ref-id="${fixture.samId}">@Person</span>`;
  const content = `<p>${'a'.repeat(196)} ${chip} rest</p>`;
  const [message] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content,
  }).returning();
  const cut = await mentionSam({ kind: 'message', id: message!.id }, content);
  assert.equal(cut.item.body, `${'a'.repeat(196)}…`, 'no markup and no half token');
  const { deliveryId } = await chatMention(fixture.publicSpaceId, 'tokens stay inside.');
  const { notificationRoutes } = await import('../src/routes/notifications.js');
  const response = await appFor(notificationRoutes, '/api/notifications').request('/api/notifications');
  assert.equal(response.status, 200);
  const data = await response.json() as { notifications: Array<{ id: string; body: string | null }> };
  const row = data.notifications.find(n => n.id === deliveryId);
  assert(row, 'Sam sees the notification');
  assert.equal(row.body, '@Sam tokens stay inside.', 'the notification list names Sam, never a token');
  const { humanInboxList, humanInboxGet } = await import('../src/lib/mcp-tools/human.js');
  const ctx = { org_id: fixture.orgId, user_id: fixture.samId, role: 'member', scopes: ['read:workspace'] } as never;
  const listed = JSON.stringify(await humanInboxList({ unread_only: false }, ctx));
  assert.equal(listed.includes('[[deft:'), false, 'the assistant\'s inbox list never serves a token');
  assert.equal(listed.includes('@Sam tokens stay inside.'), true, JSON.stringify(listed).slice(0, 300));
  assert.equal(JSON.stringify(await humanInboxGet({ notification_id: deliveryId }, ctx)).includes('[[deft:'), false);
});

test('what was typed reads exactly as typed in every reader and the alert: the text read once, a name like <Sam> too', { skip: !enabled }, async () => {
  const { htmlToText } = await import('@deft/shared/rich-text');
  const typed = 'use <br>, ask <Ann> & AT&T &lt;x&gt;';
  const chip = `<span data-deft-ref-kind="person" data-deft-ref-id="${fixture.samId}">@Person</span>`;
  const content = `<p>${chip} use &lt;br&gt;, ask &lt;Ann&gt; &amp; AT&amp;T &amp;lt;x&amp;gt;</p>`;
  const [message] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content,
  }).returning();
  const { item, deliveryId } = await mentionSam({ kind: 'message', id: message!.id }, content);
  // A notification body is HTML (an ordinary chat mention stores the message's HTML): the
  // web Inbox row reads it as HTML once (attentionPreview), and so must anything else.
  const asRead = (body: string | null | undefined) => htmlToText(body ?? '').replace(/\s+/g, ' ').trim();
  await db.update(users).set({ name: '<Sam>' }).where(eq(users.id, fixture.samId));
  try {
    const want = `@<Sam> ${typed}`;
    assert.equal(asRead((await inboxRow(deliveryId))?.body), want, 'the Inbox row (GET /api/attention)');
    assert.equal(asRead((await notificationRow(deliveryId))?.body), want, 'the notification list (GET /api/inbox)');
    const { notificationRoutes } = await import('../src/routes/notifications.js');
    const listed = await (await appFor(notificationRoutes, '/api/notifications').request('/api/notifications')).json() as { notifications: Array<{ id: string; body: string | null }> };
    assert.equal(asRead(listed.notifications.find(n => n.id === deliveryId)?.body), want, 'GET /api/notifications');
    const { humanInboxGet } = await import('../src/lib/mcp-tools/human.js');
    const ctx = { org_id: fixture.orgId, user_id: fixture.samId, role: 'member', scopes: ['read:workspace'] } as never;
    const got = JSON.parse((await humanInboxGet({ notification_id: deliveryId }, ctx)).content[0]!.text) as { body: string | null };
    assert.equal(asRead(got.body), want, 'the assistant\'s inbox');
    assert.equal((await pushPayload(item)).body, want, 'the alert is plain text: exactly as typed, not read again');
  } finally {
    await db.update(users).set({ name: 'Sam' }).where(eq(users.id, fixture.samId));
  }
});

test('a person renamed after the mention is read by the new name, as every other preview reads it', { skip: !enabled }, async () => {
  const jordanToken = nativeMentionToken(nativeMentionRef('person', fixture.ownerId));
  const { deliveryId } = await chatMention(fixture.publicSpaceId, `ask ${jordanToken} about it`);
  assert.equal((await inboxRow(deliveryId))?.body, '@Sam ask @Jordan about it');
  await db.update(users).set({ name: 'Jordan Lee' }).where(eq(users.id, fixture.ownerId));
  try {
    assert.equal((await inboxRow(deliveryId))?.body, '@Sam ask @Jordan Lee about it', 'the Inbox row names Jordan as the chat now does');
    assert.equal((await notificationRow(deliveryId))?.body, '@Sam ask @Jordan Lee about it', 'and so does the notification list');
  } finally {
    await db.update(users).set({ name: 'Jordan' }).where(eq(users.id, fixture.ownerId));
  }
});

test('a task mention keeps its fixed body: no task text in the Inbox row or the alert', { skip: !enabled }, async () => {
  const content = `${samToken()} the secret roadmap is attached.`;
  await db.update(tasks).set({ description: content }).where(eq(tasks.id, fixture.taskId));
  await recordOwnerTags(fixture, 'task', fixture.taskId);
  const { item, deliveryId } = await mentionSam({ kind: 'task', id: fixture.taskId }, content);
  assert.equal(item.body, null);
  assert.equal((await inboxRow(deliveryId))?.body ?? null, null);
  const alert = await pushPayload(item);
  assert.equal(alert.body, GENERIC);
  assert.equal(JSON.stringify(alert).includes('roadmap'), false);
});

test('a task comment or wiki mention keeps its fixed body too', { skip: !enabled }, async () => {
  const commentContent = `${samToken()} the comment budget is 9k.`;
  const [comment] = await db.insert(taskComments).values({
    org_id: fixture.orgId, task_id: fixture.taskId, user_id: fixture.ownerId, content: commentContent,
  }).returning();
  const inComment = await mentionSam({ kind: 'task_comment', id: comment!.id }, commentContent);
  assert.equal(inComment.item.body, null);
  assert.equal((await pushPayload(inComment.item)).body, GENERIC);
  const wikiContent = `${samToken()} the wiki secret is 7k.`;
  await db.update(wikiPages).set({ content: wikiContent }).where(eq(wikiPages.id, fixture.wikiId));
  await recordOwnerTags(fixture, 'wiki_page', fixture.wikiId, 'Launch checklist');
  const inWiki = await mentionSam({ kind: 'wiki_page', id: fixture.wikiId }, wikiContent);
  assert.equal(inWiki.item.body, null);
  assert.equal((await pushPayload(inWiki.item)).body, GENERIC);
  for (const { deliveryId } of [inComment, inWiki]) {
    const [stored] = await db.select({ body: notifications.body }).from(notifications).where(eq(notifications.id, deliveryId));
    assert.equal(stored?.body ?? null, null);
  }
});

test('an agent mentioned in chat keeps its passive feed as it was: no stored text, no notification', { skip: !enabled }, async () => {
  const content = `${nativeMentionToken(nativeMentionRef('person', fixture.agentId))} please summarise the launch numbers.`;
  const [message] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content,
  }).returning();
  const { item, deliveryId } = await mentionPerson(fixture.agentId, { kind: 'message', id: message!.id }, content);
  assert.equal(item.user_id, fixture.agentId);
  assert.equal(item.body, null);
  assert.equal((await db.select().from(notifications).where(eq(notifications.id, deliveryId))).length, 0);
});

test('a sent alert carries the text, and a mention already read on a computer sends nothing', { skip: !enabled }, async () => {
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const queued = async (itemId: string) => {
    const [delivery] = await db.select({ id: attentionDeliveries.id }).from(attentionDeliveries)
      .where(and(eq(attentionDeliveries.attention_item_id, itemId), eq(attentionDeliveries.channel, 'web_push')));
    assert(delivery, 'the mention queued an alert for Sam\'s phone');
    return delivery.id;
  };
  const unread = await chatMention(fixture.publicSpaceId, 'are you free at 3?');
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(await queued(unread.item.id)), { sent: 1, failed: 0 });
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1)!.title, 'Jordan in #Launch room');
  assert.equal(sends.at(-1)!.body, '@Sam are you free at 3?');

  const read = await chatMention(fixture.publicSpaceId, 'never mind, sorted.');
  await db.update(spaceMembers).set({ last_read_at: sql`now() + interval '1 minute'` })
    .where(and(eq(spaceMembers.space_id, fixture.publicSpaceId), eq(spaceMembers.user_id, fixture.samId)));
  const result = await sendAttentionDelivery(await queued(read.item.id));
  assert.deepEqual(result, { skipped: true, reason: 'read_in_chat' });
  assert.equal(sends.length, before + 1, 'no alert left');
});
