/**
 * If someone tags you, you get it, unless you can't see the thing.
 *
 * - Do Not Disturb never throws a native @mention away: its Inbox item and
 *   notification are made, and only its browser alert is held while the
 *   person is on Do Not Disturb when it would leave.
 * - A muted room, or one set to "nothing", still tells a direct native @you;
 *   an ordinary message there stays silent.
 * - A mention in a document (its body or a comment) now has a browser alert,
 *   after the same short wait as a chat mention, with the fixed body.
 * - Not being in the room, and not being able to open the document, still
 *   mean nothing arrives.
 *
 * Made-up people only (fixtures/drives-fixture.ts): `member` writes, `member2`
 * is tagged.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import webpush from 'web-push';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import {
  attentionDeliveries, attentionItems, messages, nativeMentionDeliveries, nativeReferenceStates, notifications,
  spaceMembers, spaces, users, webPushSubscriptions,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions } from '../src/lib/native-mentions.js';
import { createNotificationIfAllowed, explainNotificationPolicy } from '../src/lib/notification-policy.js';
import { asStoredNotificationType } from '../src/lib/notification-types.js';
import { PUSH_WAIT_MS, sendAttentionDelivery } from '../src/lib/web-push.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const GENERIC = 'Open Deft to review.';
let fx: DrivesFixture;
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

const tagged = () => fx.people.member2;

/** `member` @mentions `member2` in `space` through native mentions; the publish and delivery jobs run. */
async function tag(space: string, words = 'can you check the numbers?') {
  const content = `${nativeMentionToken(nativeMentionRef('person', tagged()))} ${words}`;
  const [message] = await db.insert(messages).values({ org_id: fx.orgId, space_id: space, user_id: fx.people.member, content }).returning();
  await publishNativeMentions({ orgId: fx.orgId, userId: fx.people.member }, { kind: 'message', id: message!.id }, nativeContentHash(content));
  const [delivery] = await db.select().from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, fx.orgId), eq(nativeReferenceStates.source_id, message!.id),
      eq(nativeMentionDeliveries.recipient_user_id, tagged())));
  if (delivery) await deliverNativeMention(fx.orgId, delivery.native_mention_deliveries.id);
  const deliveryId = delivery?.native_mention_deliveries.id ?? null;
  const [state] = deliveryId
    ? await db.select().from(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.id, deliveryId))
    : [];
  const [item] = deliveryId
    ? await db.select().from(attentionItems).where(and(eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, deliveryId)))
    : [];
  const [notice] = deliveryId ? await db.select().from(notifications).where(eq(notifications.id, deliveryId)) : [];
  return { messageId: message!.id, deliveryId, delivery: state, item, notice };
}

/** The browser alert queued for `itemId`, sent now (its wait skipped). */
async function sendAlert(itemId: string) {
  const [queued] = await db.select().from(attentionDeliveries)
    .where(and(eq(attentionDeliveries.attention_item_id, itemId), eq(attentionDeliveries.channel, 'web_push')));
  assert(queued, 'an alert was queued');
  const result = await sendAttentionDelivery(queued.id);
  // Alerts sent here do not count against the next test's rate limit.
  await db.update(attentionDeliveries).set({ sent_at: sql`sent_at - interval '2 hours'` })
    .where(and(eq(attentionDeliveries.org_id, fx.orgId), sql`${attentionDeliveries.sent_at} IS NOT NULL`));
  return { queued, result };
}

async function setMember2(fields: { status_text?: string | null }) {
  await db.update(users).set(fields).where(eq(users.id, tagged()));
}
async function setRoom(space: string, fields: { is_muted?: boolean; notification_level?: string }) {
  await db.update(spaceMembers).set(fields).where(and(eq(spaceMembers.space_id, space), eq(spaceMembers.user_id, tagged())));
}

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, {
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:push-test@example.test', PUSH_MESSAGE_PREVIEWS_ENABLED: true,
  });
  fx = await setupDrivesFixture('tags-arrive');
  await db.update(users).set({ notification_preferences: { push: { enabled: true, chat: true } } }).where(eq(users.id, tagged()));
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/tags-arrive', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await db.insert(webPushSubscriptions).values({
    org_id: fx.orgId, user_id: tagged(), endpoint: subscription.endpoint, endpoint_hash: subscription.endpoint_hash,
    p256dh: subscription.p256dh, auth: subscription.auth,
  });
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
    if (!fx) return;
    const org = fx.orgId;
    await db.execute(sql`DELETE FROM job_queue WHERE name = 'attention-delivery' AND data->>'delivery_id' IN
      (SELECT id FROM attention_deliveries WHERE org_id = ${org})`);
    for (const table of ['attention_deliveries', 'web_push_subscriptions', 'native_mention_deliveries', 'native_reference_states', 'messages']) {
      await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
    }
    await fx.teardown();
  } finally { await closeDb(); }
});

test('Do Not Disturb never drops a tag: the Inbox item and notification are made, and no browser alert is sent', { skip }, async () => {
  await setMember2({ status_text: 'Do Not Disturb' });
  let heldItemId = '';
  try {
    const held = await tag(fx.spaces.team, 'the board call moved to 3pm.');
    assert.equal(held.delivery?.status, 'delivered', 'the mention is delivered, not suppressed');
    assert(held.item, 'it is in the Inbox');
    assert.equal(held.item.lane, 'needs_you');
    assert(held.notice, 'the notification row is made');
    heldItemId = held.item.id;
    const before = sends.length;
    const { result } = await sendAlert(held.item.id);
    assert.deepEqual(result, { skipped: true, reason: 'do_not_disturb' });
    assert.equal(sends.length, before, 'no alert left while on Do Not Disturb');
  } finally { await setMember2({ status_text: null }); }
  // An alert not sent during Do Not Disturb is not sent later; the Inbox has the item.
  const [dropped] = await db.select().from(attentionDeliveries).where(eq(attentionDeliveries.attention_item_id, heldItemId));
  assert.equal(dropped?.status, 'suppressed');
  assert.deepEqual(await sendAttentionDelivery(dropped!.id), { skipped: true, reason: 'suppressed' }, 'not sent once Do Not Disturb ends');
  // A new tag after Do Not Disturb ends alerts as usual.
  const after = await tag(fx.spaces.team, 'and the agenda is up.');
  const before = sends.length;
  assert.deepEqual((await sendAlert(after.item!.id)).result, { sent: 1, failed: 0 }, 'a new tag after Do Not Disturb alerts');
  assert.equal(sends.length, before + 1);
});

test('Do Not Disturb set while an alert waits: that alert is not sent, and the Inbox item stays', { skip }, async () => {
  const waiting = await tag(fx.spaces.team, 'quick one before lunch.');
  await setMember2({ status_text: 'Do Not Disturb' });
  try {
    assert.deepEqual((await sendAlert(waiting.item!.id)).result, { skipped: true, reason: 'do_not_disturb' });
  } finally { await setMember2({ status_text: null }); }
  const [item] = await db.select().from(attentionItems).where(eq(attentionItems.id, waiting.item!.id));
  assert.equal(item?.state, 'open_unseen', 'the Inbox item stays');
});

test('a muted room, or one set to "nothing", still tells a direct tag; an ordinary message there stays silent', { skip }, async () => {
  await setRoom(fx.spaces.team, { is_muted: true });
  try {
    const muted = await tag(fx.spaces.team, 'muted room, still for you.');
    assert.equal(muted.delivery?.status, 'delivered');
    assert(muted.item, 'the tag is in the Inbox');
    const ordinary = await explainNotificationPolicy({ org_id: fx.orgId, user_id: tagged(), type: 'message' }, { channel: 'chat', spaceId: fx.spaces.team, isMention: false });
    assert.equal(ordinary.reason, 'space_muted', 'an ordinary message in the muted room stays silent');
  } finally { await setRoom(fx.spaces.team, { is_muted: false }); }
  await setRoom(fx.spaces.team, { notification_level: 'nothing' });
  try {
    const nothing = await tag(fx.spaces.team, 'room set to nothing, still for you.');
    assert.equal(nothing.delivery?.status, 'delivered');
    assert(nothing.item);
    const ordinary = await explainNotificationPolicy({ org_id: fx.orgId, user_id: tagged(), type: 'message' }, { channel: 'chat', spaceId: fx.spaces.team, isMention: false });
    assert.equal(ordinary.allowed, false, 'an ordinary message there stays silent');
  } finally { await setRoom(fx.spaces.team, { notification_level: 'all' }); }
});

test('not being in the room still means nothing arrives', { skip }, async () => {
  const lobby = randomUUID();
  await db.insert(spaces).values({ id: lobby, org_id: fx.orgId, name: 'lobby', type: 'public', created_by: fx.people.member });
  await db.insert(spaceMembers).values({ space_id: lobby, user_id: fx.people.member });
  const outside = await tag(lobby, 'not a member here.');
  // Someone outside the room is not queued at all, and not recorded as told, so joining and an edit later tells
  // them (mention-recipients-db.test.ts). No delivery exists, so nothing can arrive.
  assert.equal(outside.deliveryId, null, `no delivery is queued (${outside.delivery?.status})`);
  assert.equal(outside.item, undefined);
  assert.equal(outside.notice, undefined);
});

async function documentMention(documentId: string, title: string) {
  const notice = await createNotificationIfAllowed({
    id: randomUUID(), org_id: fx.orgId, user_id: tagged(), type: asStoredNotificationType('document_mention'),
    title: `Member mentioned you in ${title}`, body: 'Open the document to read it.', link: `/d/${documentId}`,
    metadata: { document_id: documentId },
  }, { onConflictDoNothing: true });
  assert(notice, 'the document mention notice is made');
  const [item] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, fx.orgId), eq(attentionItems.user_id, tagged()), eq(attentionItems.source_type, 'document'),
    eq(attentionItems.source_id, documentId)));
  return item;
}

test('a document mention gets a browser alert after the same short wait as a chat mention, with the fixed body', { skip }, async () => {
  const documentId = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Q3 plan', json: {
    type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Secret margin is 41 percent.' }] }],
  } as never });
  const startedAt = Date.now();
  const item = await documentMention(documentId, 'Q3 plan');
  const endedAt = Date.now();
  assert(item, 'it is in the Inbox');
  const [queued] = await db.select().from(attentionDeliveries).where(eq(attentionDeliveries.attention_item_id, item.id));
  assert(queued, 'an alert is queued for the document mention');
  // Both ends on the app's clock: the alert leaves PUSH_WAIT_MS after it was queued.
  const leaves = queued.next_attempt_at!.getTime();
  assert(leaves >= startedAt + PUSH_WAIT_MS && leaves <= endedAt + PUSH_WAIT_MS, `it waits about 10 s, not ${leaves - startedAt} ms`);
  const before = sends.length;
  assert.deepEqual((await sendAlert(item.id)).result, { sent: 1, failed: 0 });
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1)!.body, GENERIC, 'the fixed body: no document text in alerts');
  assert.equal(sends.at(-1)!.title, 'Member mentioned you in Q3 plan');
  assert.equal(JSON.stringify(sends.at(-1)).includes('41 percent'), false);
});

test('without access to the document, its mention queues no alert', { skip }, async () => {
  const privateDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member, name: 'Member drive' });
  const documentId = await fx.insertDocument({ driveId: privateDrive, title: 'Private notes' });
  const item = await documentMention(documentId, 'Private notes');
  const [queued] = item ? await db.select().from(attentionDeliveries).where(eq(attentionDeliveries.attention_item_id, item.id)) : [];
  assert.equal(queued, undefined, 'no alert is queued for a document the person cannot open');
});

test('access to the document lost after the alert is queued: it does not leave', { skip }, async () => {
  const sharedDrive = await fx.insertDrive({ kind: 'private', name: 'Board drive' });
  await fx.addDriveMember(sharedDrive, { user: tagged() }, 'view');
  const documentId = await fx.insertDocument({ driveId: sharedDrive, title: 'Board notes' });
  const item = await documentMention(documentId, 'Board notes');
  assert(item, 'it is in the Inbox while the person can open it');
  const [queued] = await db.select().from(attentionDeliveries).where(eq(attentionDeliveries.attention_item_id, item.id));
  assert(queued, 'an alert is queued');
  await db.execute(sql`DELETE FROM drive_members WHERE drive_id = ${sharedDrive} AND principal_type = 'user' AND principal_id = ${tagged()}`);
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(queued.id), { skipped: true, reason: 'source_access_revoked' });
  assert.equal(sends.length, before, 'nothing leaves');
});
