/**
 * One comment gives a person one notice: being named in it counts more than
 * having the task. Real database, comment route, mention jobs and Inbox route.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/comment-one-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import webpush from 'web-push';
import { attentionDeliveries, attentionItems, notifications, orgMembers, projects, spaceMembers, tasks, taskWatchers, users, webPushSubscriptions } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { createNotificationsIfAllowed } from '../src/lib/notification-policy.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const saved = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
const app = new Hono();
const guest = randomUUID();
const settings = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;

before(async () => {
  if (skip) return;
  f = await createNativeMentionFixture();
  await db.insert(users).values({ id: guest, name: 'Gus', email: `gus-${guest}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: guest, role: 'guest' });
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test' });
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  await db.insert(webPushSubscriptions).values({ org_id: f.orgId, user_id: f.samId,
    ...protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${f.orgId}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' }) });
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user')!;
    c.set('user', { id, org_id: f.orgId, email: `${id}@example.test`, role: id === guest ? 'guest' : id === f.ownerId ? 'owner' : 'member' } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/attention', attentionRoutes);
});

beforeEach(async () => {
  if (skip) return;
  await db.delete(attentionItems).where(eq(attentionItems.org_id, f.orgId));
  await db.delete(notifications).where(eq(notifications.org_id, f.orgId));
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${f.orgId}`);
  await db.update(users).set({ notification_preferences: { push: { enabled: true, tasks: true } } as never }).where(eq(users.id, f.samId));
  await db.update(tasks).set({ assignee_id: f.samId, created_by: f.ownerId }).where(eq(tasks.id, f.taskId));
});

after(async () => {
  try {
    Object.assign(env, settings);
    if (saved === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = saved;
    if (!f) return;
    await db.execute(sql`DELETE FROM notifications WHERE org_id = ${f.orgId}`);
    await db.execute(sql`DELETE FROM task_comments WHERE org_id = ${f.orgId}`);
    await db.execute(sql`DELETE FROM task_activity WHERE org_id = ${f.orgId}`);
    await db.execute(sql`DELETE FROM task_watchers WHERE user_id = ${f.samId}`);
    await db.execute(sql`DELETE FROM web_push_subscriptions WHERE org_id = ${f.orgId}`);
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(eq(users.id, guest));
  } finally { await closeDb(); }
});

/** `who` comments on the task, and the mention jobs run. */
async function comment(who: string, content: string, task = f.taskId, key?: string) {
  const response = await app.request(`/api/tasks/${task}/comments`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-user': who, ...(key && { 'idempotency-key': key }) }, body: JSON.stringify({ content }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const jobs = async (name: string) => (await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${f.orgId} AND name = ${name} RETURNING data`)).rows.map((row) => row.data as any);
  for (const data of await jobs('native-mention-publish')) await handleNativeMentionPublication(data);
  for (const data of await jobs('native-mention-deliver')) await deliverNativeMention(data.orgId, data.deliveryId);
}
/** What Sam has: the notices, and the rows of the Inbox. */
async function sam() {
  const told = await db.select({ type: notifications.type, title: notifications.title }).from(notifications).where(eq(notifications.user_id, f.samId));
  const response = await app.request('/api/attention', { headers: { 'x-user': f.samId } });
  return { told: told.map((row) => row.title), inbox: ((await response.json()) as any).items.map((item: any) => [item.title, item.lane, item.link]) };
}
/** The phone alerts that wait to leave for Sam. */
const alerts = async () => (await db.select({ id: attentionDeliveries.id }).from(attentionDeliveries).where(eq(attentionDeliveries.user_id, f.samId))).length;
const tag = (id: string) => nativeMentionToken(nativeMentionRef('person', id));
const TASK = '/tasks?task=DEFT-42';

test('somebody who was removed is still on a task: nothing is stored for them, one by one or for several', { skip }, async () => {
  const seat = (is_active: boolean) => db.update(orgMembers).set({ is_active }).where(and(eq(orgMembers.org_id, f.orgId), eq(orgMembers.user_id, f.samId)));
  const notice = (title: string) => ({ org_id: f.orgId, user_id: f.samId, type: 'task_updated' as const, title });
  await seat(false);
  try {
    await comment(f.ownerId, 'please check');
    assert.deepEqual(await createNotificationsIfAllowed([notice('For Sam'), { ...notice('For Jordan'), user_id: f.ownerId }]).then((rows) => rows.map((row) => row.title)), ['For Jordan']);
    assert.deepEqual((await sam()).told, []);
  } finally { await seat(true); }
  await comment(f.ownerId, 'please check again');
  assert.deepEqual((await sam()).told, ['Jordan commented on DEFT-42']);
});

for (const [how, native] of [['picked from the list', 'true'], ['typed as plain text', 'true'], ['typed as plain text', 'false']] as const) {
  test(`named, ${how} (mentions ${native === 'true' ? 'on' : 'off'}): the mention alone`, { skip }, async () => {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = native;
    await comment(f.ownerId, how === 'typed as plain text' ? '<p>@Sam please check</p>' : `${tag(f.samId)} please check`);
    const has = await sam();
    assert.deepEqual(has.told, ['Jordan mentioned you in a comment on DEFT-42']);
    assert.deepEqual(has.inbox.map(([title, lane]: string[]) => [title, lane]), [['Jordan mentioned you in a comment on DEFT-42', 'needs_you']]);
    assert.equal(await alerts(), 1);
    assert.ok(has.inbox[0][2].startsWith(native === 'true' && how !== 'typed as plain text' ? `/tasks?task=${f.taskId}&comment=` : TASK), has.inbox[0][2]);
  });
}

for (const assigned of [true, false]) {
  test(`picked from the list and typed as plain text in one comment, ${assigned ? 'with' : 'without'} the task: the picked name alone`, { skip }, async () => {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    if (!assigned) await db.update(tasks).set({ assignee_id: null }).where(eq(tasks.id, f.taskId));
    await comment(f.ownerId, `${tag(f.samId)} please check, @Sam`);
    const has = await sam();
    assert.deepEqual(has.told, ['Jordan mentioned you in a comment on DEFT-42']);
    assert.equal(has.inbox.length, 1);
    assert.ok(has.inbox[0][2].startsWith(`/tasks?task=${f.taskId}&comment=`), has.inbox[0][2]);
    assert.equal(await alerts(), 1);
  });
}

for (const native of ['true', 'false']) {
  test(`a comment that is sent again tells nothing more (mentions ${native === 'true' ? 'on' : 'off'})`, { skip }, async () => {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = native;
    const contents = ['please check', '<p>@Sam please check</p>', ...(native === 'true' ? [`${tag(f.samId)} please check`, `${tag(f.samId)} please check, @Sam`] : [])];
    for (const [at, content] of contents.entries()) {
      const key = randomUUID();
      for (let sending = 0; sending < 3; sending += 1) {
        await comment(f.ownerId, content, f.taskId, key);
        const { told } = await sam();
        assert.equal(told.length, at + 1, `${content}, sending ${sending + 1}: ${told.join(', ')}`);
        assert.equal(told.filter((title) => title.includes('mentioned')).length, at);
      }
    }
  });
}

test('a picked name that does not reach them leaves the plain one', { skip }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  // Watching a restricted task shows it to Sam; a picked name asks for more.
  await db.insert(taskWatchers).values({ task_id: f.restrictedId, user_id: f.samId });
  await comment(f.ownerId, `${tag(f.samId)} please check, @Sam`, f.restrictedId);
  const has = await sam();
  assert.deepEqual(has.told, ['Jordan mentioned you in a comment on DEFT-43']);
  assert.deepEqual(has.inbox.map(([title, lane, link]: string[]) => [title, lane, link]), [['Jordan mentioned you in a comment on DEFT-43', 'needs_you', '/tasks?task=DEFT-43']]);
  assert.equal(await alerts(), 1);
});

for (const [how, plain, title] of [['picked from the list', '', 'Jordan commented on DEFT-43'], ['picked from the list and typed as plain text', ', @Sam', 'Jordan mentioned you in a comment on DEFT-43']] as const) {
  test(`named by somebody who only watches a restricted task, ${how}: one notice`, { skip }, async () => {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    await db.update(tasks).set({ assignee_id: f.samId, created_by: f.samId }).where(eq(tasks.id, f.restrictedId));
    await db.update(projects).set({ lead_id: f.samId }).where(eq(projects.id, f.projectId));
    await db.insert(taskWatchers).values({ task_id: f.restrictedId, user_id: f.ownerId });
    try {
      await comment(f.ownerId, `${tag(f.samId)} please check${plain}`, f.restrictedId);
      const has = await sam();
      assert.deepEqual(has.told, [title]);
      assert.deepEqual(has.inbox.map(([named, lane]: string[]) => [named, lane]), [[title, plain ? 'needs_you' : 'updates']]);
      assert.equal(await alerts(), 1);
    } finally {
      await db.delete(taskWatchers).where(eq(taskWatchers.user_id, f.ownerId));
      await db.update(projects).set({ lead_id: f.ownerId }).where(eq(projects.id, f.projectId));
      await db.update(tasks).set({ assignee_id: null, created_by: f.ownerId }).where(eq(tasks.id, f.restrictedId));
    }
  });
}

test('not named, or somebody else is: the notice of the comment', { skip }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  await comment(f.ownerId, 'please check');
  await comment(f.ownerId, `${tag(f.ownerId)} later`);
  const has = await sam();
  assert.deepEqual(has.told, Array(2).fill('Jordan commented on DEFT-42'));
  assert.deepEqual(has.inbox, [['Jordan commented on DEFT-42', 'updates', TASK]]);
});

test('a mention that does not reach them leaves the notice of the comment', { skip }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  // A guest who shares no room with Sam names nobody they cannot see.
  await db.insert(spaceMembers).values({ space_id: f.privateSpaceId, user_id: guest });
  await db.update(tasks).set({ created_by: guest }).where(eq(tasks.id, f.taskId));
  await comment(guest, `${tag(f.samId)} please check`);
  const has = await sam();
  assert.equal(has.told.length, 1);
  assert.match(has.told[0]!, / commented on DEFT-42$/);
});

test('a comment of their own tells them nothing', { skip }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  await comment(f.samId, `${tag(f.samId)} note to self`);
  assert.deepEqual(await sam(), { told: [], inbox: [] });
});
