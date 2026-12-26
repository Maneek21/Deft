/**
 * The notice of a plain "@Name" in a task or a comment on one follows the
 * task: whoever cannot open the task now has no entry of it and none of its
 * words, in the lists, the numbers, live and after "Later".
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-mention-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { attentionItems, notifications, orgMembers, projects, projectSpaces, spaceMembers, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { attentionItemStillVisible } from '../src/lib/attention.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupSocket } from '../src/socket.js';
import { handleAttentionWake } from '../src/workers/handlers/attention-wake.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const guest = randomUUID();
const app = new Hono();
const emitted: Array<{ user: string; event: string; payload: any }> = [];
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let io: any;
const roleOf = (id: string) => (id === guest ? 'guest' : id === f.ownerId ? 'owner' : 'member');

before(async () => {
  if (skip) return;
  f = await createNativeMentionFixture();
  await db.insert(users).values({ id: guest, name: 'Gus', email: `gus-${guest}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: guest, role: 'guest' });
  await db.insert(spaceMembers).values({ space_id: f.publicSpaceId, user_id: guest });
  await db.insert(projectSpaces).values({ project_id: f.projectId, space_id: f.publicSpaceId } as never);
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user')!;
    c.set('user', { id, org_id: f.orgId, email: `${id}@example.test`, sid: id, role: roleOf(id) } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/attention', attentionRoutes);
  app.route('/api/notifications', notificationRoutes);
  io = setupSocket(createServer());
  const to = io.to.bind(io);
  io.to = (target: string) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator);
    operator.emit = (event: string, ...args: unknown[]) => { emitted.push({ user: String(target).split(':').at(-1)!, event, payload: args[0] }); return emit(event, ...args); };
    return operator;
  };
});

beforeEach(async () => {
  if (skip) return;
  await db.delete(attentionItems).where(eq(attentionItems.org_id, f.orgId));
  await db.delete(notifications).where(eq(notifications.org_id, f.orgId));
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${f.orgId}`);
  await db.update(tasks).set({ is_deleted: false, metadata: {}, project_id: f.projectId }).where(eq(tasks.id, f.taskId));
  await db.update(projects).set({ is_deleted: false }).where(eq(projects.id, f.projectId));
  await db.update(orgMembers).set({ is_active: true }).where(eq(orgMembers.org_id, f.orgId));
  emitted.length = 0;
});

after(async () => {
  try {
    if (!f) return;
    await io?.close();
    await db.execute(sql`DELETE FROM project_spaces WHERE project_id = ${f.projectId}`);
    await db.execute(sql`DELETE FROM space_members WHERE user_id = ${guest}`);
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(eq(users.id, guest));
  } finally { await closeDb(); }
});

async function call(who: string, method: string, path: string, body?: unknown, expected = 200) {
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-user': who }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}
const WORDS = 'the budget is short';
const item = async (who: string) => (await db.select().from(attentionItems).where(and(eq(attentionItems.org_id, f.orgId), eq(attentionItems.user_id, who))))[0]!;
/** What the person is given: the Inbox, its numbers, and the older list of notices. */
async function given(who: string) {
  const inbox = await call(who, 'GET', '/api/attention?lane=needs_you');
  const badge = await call(who, 'GET', '/api/attention?count_only=1');
  const list = await call(who, 'GET', '/api/notifications');
  return { entries: inbox.items.length, count: inbox.counts.needs_you.count, badge: badge.counts.needs_you.count, notices: list.notifications?.length ?? list.items?.length, unread: list.unread_count,
    words: JSON.stringify([inbox, list]).includes(WORDS) };
}
const NOTHING = { entries: 0, count: 0, badge: 0, notices: 0, unread: 0, words: false };

const lost: Array<[string, () => Promise<unknown>]> = [
  ['the task is deleted', () => db.update(tasks).set({ is_deleted: true }).where(eq(tasks.id, f.taskId))],
  ['its project is deleted', () => db.update(projects).set({ is_deleted: true }).where(eq(projects.id, f.projectId))],
  ['the task is restricted to others', () => db.update(tasks).set({ metadata: { visibility: 'restricted' } }).where(eq(tasks.id, f.taskId))],
];
for (const role of ['member', 'guest'] as const) {
  const cases = role === 'member' ? lost : [...lost, ['they left the room of its project', () => db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, f.publicSpaceId), eq(spaceMembers.user_id, guest)))] as const];
  for (const [what, lose] of cases) {
    test(`a ${role} named in a comment has the entry until ${what}`, { skip }, async () => {
      const who = role === 'member' ? f.samId : guest;
      if (role === 'guest') await db.insert(spaceMembers).values({ space_id: f.publicSpaceId, user_id: guest }).onConflictDoNothing();
      await call(f.ownerId, 'POST', `/api/tasks/${f.taskId}/comments`, { content: `@${role === 'member' ? 'Sam' : 'Gus'} ${WORDS}` }, 201);
      const had = await given(who);
      assert.deepEqual({ ...had, words: true }, { entries: 1, count: 1, badge: 1, notices: 1, unread: 1, words: true });
      const entry = await item(who);
      assert.equal(entry.body, null, 'the entry keeps no words of the comment');
      assert.ok(emitted.some((one) => one.user === who && one.event === 'attention:new'));

      const wakeAt = new Date(Date.now() + 100).toISOString();
      await call(who, 'POST', `/api/attention/${entry.id}/snooze`, { until: wakeAt });
      await lose();
      await new Promise((resolve) => setTimeout(resolve, 150));
      emitted.length = 0;
      await handleAttentionWake({ name: 'attention-wake', data: { orgId: f.orgId, userId: who, itemId: entry.id, until: wakeAt }, attempts: 1 } as never);
      assert.equal((await item(who)).state, 'open_unseen');
      assert.deepEqual(await given(who), NOTHING);
      assert.deepEqual(emitted.filter((one) => one.user === who), []);
      // The check of a phone alert, right before it leaves.
      assert.equal(await attentionItemStillVisible(await item(who)), false);
    });
  }
}

test('a mention in the description follows the task too, and comes back with it', { skip }, async () => {
  await call(f.ownerId, 'PATCH', `/api/tasks/${f.taskId}`, { description: `@Sam ${WORDS}` });
  assert.deepEqual([(await given(f.samId)).entries, (await item(f.samId)).body], [1, null]);
  await db.update(tasks).set({ is_deleted: true }).where(eq(tasks.id, f.taskId));
  assert.deepEqual(await given(f.samId), NOTHING);
  await db.update(tasks).set({ is_deleted: false }).where(eq(tasks.id, f.taskId));
  assert.equal((await given(f.samId)).entries, 1);
});
