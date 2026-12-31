import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import pg from 'pg';
import { messages, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';

const orgId = randomUUID();
const humanId = randomUUID();
const otherId = randomUUID();
const sourceId = randomUUID();
const targetId = randomUUID();
let app: Hono;

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Forward deleted', slug: `fwd-${orgId}` });
  await db.insert(users).values({ id: humanId, name: 'Forwarder', email: `fwd-${humanId}@test.local`, kind: 'human', is_agent: false, email_verified: true });
  await db.insert(users).values({ id: otherId, name: 'Second', email: `fwd-${otherId}@test.local`, kind: 'human', is_agent: false, email_verified: true });
  await db.insert(orgMembers).values([{ org_id: orgId, user_id: humanId, role: 'owner' }, { org_id: orgId, user_id: otherId, role: 'member' }]);
  await db.insert(spaces).values([
    { id: sourceId, org_id: orgId, name: 'fwd-source', type: 'public', created_by: humanId },
    { id: targetId, org_id: orgId, name: 'fwd-target', type: 'public', created_by: humanId },
  ]);
  await db.insert(spaceMembers).values([{ space_id: sourceId, user_id: humanId }, { space_id: targetId, user_id: humanId },
    { space_id: sourceId, user_id: otherId }]);
  const { messageRoutes } = await import('../src/routes/messages.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  app = new Hono();
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user') ?? humanId;
    c.set('user', { id, org_id: orgId, email: `fwd-${id}@test.local`, role: id === humanId ? 'owner' : 'member' } as any);
    await next();
  });
  app.route('/messages', messageRoutes);
  app.route('/spaces', spaceRoutes);
});

after(async () => {
  await db.delete(messages).where(inArray(messages.space_id, [sourceId, targetId]));
  await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, [sourceId, targetId]));
  await db.delete(spaces).where(inArray(spaces.id, [sourceId, targetId]));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, [humanId, otherId]));
  await db.delete(orgs).where(eq(orgs.id, orgId));
});

async function forward(messageId: string, userId = humanId) {
  const response = await app.request('/messages/forward', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': userId },
    body: JSON.stringify({ message_id: messageId, target_space_id: targetId }),
  });
  return { status: response.status, body: await response.json() as { code?: string } };
}

test('forward: a soft-deleted source message answers like a missing one', async () => {
  const [deleted] = await db.insert(messages).values({
    org_id: orgId, space_id: sourceId, user_id: humanId, content: 'DELETED-CANARY', is_deleted: true,
  }).returning();
  const result = await forward(deleted!.id);
  const missing = await forward(randomUUID());
  assert.equal(result.status, 404);
  assert.deepEqual(result.body, missing.body);
  const copies = await db.select({ id: messages.id }).from(messages).where(eq(messages.space_id, targetId));
  assert.equal(copies.length, 0, 'deleted content must not be re-published');
});

test('forward: a live source message is still forwarded', async () => {
  const [live] = await db.insert(messages).values({
    org_id: orgId, space_id: sourceId, user_id: humanId, content: 'live content',
  }).returning();
  const result = await forward(live!.id);
  assert.equal(result.status, 201);
});

const inTarget = async () => (await db.select({ id: messages.id }).from(messages).where(eq(messages.space_id, targetId))).length;

/** Starts each write while the space is held, the next one once the one before waits, then lets them all go. */
async function atOnce<T>(starts: Array<() => Promise<T>>): Promise<T[]> {
  const hand = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await hand.connect();
  // Counts the transactions that PostgreSQL ends because they wait for each other.
  let ended = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const answer = (query as (...all: unknown[]) => unknown).apply(this, args);
    if (answer instanceof Promise) answer.catch((error: { code?: string }) => { if (error.code === '40P01') ended += 1; });
    return answer;
  } as typeof query;
  const started: Array<Promise<T>> = [];
  try {
    await hand.query('BEGIN');
    await hand.query('SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE', [targetId]);
    const until = Date.now() + 10_000;
    for (const start of starts) {
      started.push(start());
      for (let waiting = 0; waiting < started.length; await wait(20)) {
        assert.ok(Date.now() < until, `${waiting} of ${started.length} wait for the space`);
        await hand.query('SELECT pg_stat_clear_snapshot()');
        ({ rows: [{ waiting }] } = await hand.query('SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0') as { rows: [{ waiting: number }] });
      }
    }
    await hand.query('COMMIT');
    const answers = await Promise.all(started);
    assert.equal(ended, 0, 'none waits for one that waits for it');
    return answers;
  } finally {
    await hand.end();
    await Promise.allSettled(started);
    pg.Client.prototype.query = query;
  }
}

test('forward: several into one space at the same moment go in one after the other', async () => {
  const [source] = await db.insert(messages).values({
    org_id: orgId, space_id: sourceId, user_id: humanId, content: 'for several',
  }).returning();
  const before = await inTarget();
  const answers = await atOnce([1, 2, 3, 4].map(() => () => forward(source!.id)));
  assert.deepEqual(answers.map(({ status }) => status), [201, 201, 201, 201]);
  assert.equal(await inTarget(), before + 4);
});

for (const by of ['the creator', 'the person'] as const) {
  test(`forward: a seat that ${by} gives up at the same moment is given up, before or after the message`, async () => {
    const [source] = await db.insert(messages).values({
      org_id: orgId, space_id: sourceId, user_id: humanId, content: 'for a leaver',
    }).returning();
    const giveUp = async () => ({ status: (await app.request(`/spaces/${targetId}/members/${by === 'the person' ? 'me' : otherId}`, {
      method: 'DELETE', headers: { 'x-user': by === 'the person' ? otherId : humanId },
    })).status });
    const write = () => forward(source!.id, otherId);
    for (const [first, second, expected, added] of [[write, giveUp, [201, 200], 1], [giveUp, write, [200, 403], 0]] as const) {
      await db.insert(spaceMembers).values({ space_id: targetId, user_id: otherId });
      const before = await inTarget();
      const answers = await atOnce<{ status: number }>([first, second]);
      assert.deepEqual(answers.map(({ status }) => status), expected);
      assert.equal(await inTarget(), before + added);
      assert.equal((await db.select({ id: spaceMembers.id }).from(spaceMembers)
        .where(and(eq(spaceMembers.space_id, targetId), eq(spaceMembers.user_id, otherId)))).length, 0);
    }
  });
}
