import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import webpush from 'web-push';
import { attentionItems, users, webPushSubscriptions } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { env } from '../../src/lib/env.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Evidence helper for #886: what the product does with the browser alert for one notification's Inbox item when
// it would leave now. Gives this process made-up push keys and the person one made-up browser subscription, queues
// the alert the way the product does (scheduleAttentionDelivery) and sends it at once (sendAttentionDelivery), with
// the network send replaced by a counter: a headless run has no phone. Prints one line, RESULT {...}. Runs only
// against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence helpers require an explicitly disposable test database');
const [orgId, notificationId] = process.argv.slice(2);
if (!orgId || !notificationId) throw new Error('usage: hold-toast-alert.ts <orgId> <notificationId>');

try {
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:evidence@example.test' });
  let sent = 0;
  (webpush as { sendNotification: unknown }).sendNotification = async () => { sent += 1; return { statusCode: 201, body: '', headers: {} }; };
  const [item] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, orgId),
    sql`${attentionItems.metadata}->>'legacy_notification_id' = ${notificationId}`,
  ));
  if (!item) throw new Error('no Inbox item for that notification');
  const { protectPushSubscription } = await import('../../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/evidence-${randomUUID()}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await db.insert(webPushSubscriptions).values({
    org_id: orgId, user_id: item.user_id, endpoint: subscription.endpoint, endpoint_hash: subscription.endpoint_hash,
    p256dh: subscription.p256dh, auth: subscription.auth,
  });
  // Browser alerts on, for chat, as the person would have them with a subscribed browser.
  await db.update(users).set({ notification_preferences: sql`coalesce(${users.notification_preferences}, '{}'::jsonb) || '{"push":{"enabled":true,"chat":true}}'::jsonb` })
    .where(eq(users.id, item.user_id));
  const { scheduleAttentionDelivery, sendAttentionDelivery } = await import('../../src/lib/web-push.js');
  const delivery = await scheduleAttentionDelivery(item);
  if (!delivery) throw new Error(`no browser alert was queued (item state ${item.state}, priority ${item.priority})`);
  const result = await sendAttentionDelivery(delivery.id);
  console.log(`RESULT ${JSON.stringify({ result, sent, state: item.state })}`);
} finally {
  await closeDb();
}
