/**
 * One comment gives a person one notice: being named in it counts more than
 * having the task. Real database, comment route, mention jobs and Inbox route.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/comment-one-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { attentionItems, notifications, orgMembers, spaceMembers, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const saved = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
const app = new Hono();
const guest = randomUUID();
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;

before(async () => {
  if (skip) return;
  f = await createNativeMentionFixture();
  await db.insert(users).values({ id: guest, name: 'Gus', email: `gus-${guest}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: guest, role: 'guest' });
  await db.update(tasks).set({ assignee_id: f.samId }).where(eq(tasks.id, f.taskId));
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
  await db.update(users).set({ notification_preferences: {} as never }).where(eq(users.id, f.samId));
});

after(async () => {
  try {
    if (saved === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = saved;
    if (!f) return;
    await db.execute(sql`DELETE FROM notifications WHERE org_id = ${f.orgId}`);
    await db.execute(sql`DELETE FROM task_comments WHERE org_id = ${f.orgId}`);
    await db.execute(sql`DELETE FROM task_activity WHERE org_id = ${f.orgId}`);
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(eq(users.id, guest));
  } finally { await closeDb(); }
});

/** `who` comments on the task, and the mention jobs run. */
async function comment(who: string, content: string) {
  const response = await app.request(`/api/tasks/${f.taskId}/comments`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-user': who }, body: JSON.stringify({ content }),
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
const tag = (id: string) => nativeMentionToken(nativeMentionRef('person', id));
const TASK = '/tasks?task=DEFT-42';

for (const [how, native] of [['picked from the list', 'true'], ['typed as plain text', 'true'], ['typed as plain text', 'false']] as const) {
  test(`named, ${how} (mentions ${native === 'true' ? 'on' : 'off'}): the mention alone`, { skip }, async () => {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = native;
    await comment(f.ownerId, how === 'typed as plain text' ? '<p>@Sam please check</p>' : `${tag(f.samId)} please check`);
    const has = await sam();
    assert.deepEqual(has.told, ['Jordan mentioned you in a comment on DEFT-42']);
    assert.deepEqual(has.inbox.map(([title, lane]: string[]) => [title, lane]), [['Jordan mentioned you in a comment on DEFT-42', 'needs_you']]);
    assert.ok(has.inbox[0][2].startsWith(native === 'true' && how !== 'typed as plain text' ? `/tasks?task=${f.taskId}&comment=` : TASK), has.inbox[0][2]);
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
