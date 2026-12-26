import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { messages, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { roomReadMarker } from '../src/lib/room-read-marker.js';
import { isConversationMessageSql } from '../src/lib/thread-turns.js';

type Badge = { space_id: string; unread: number };
const byRoom = (a: Badge, b: Badge) => a.space_id.localeCompare(b.space_id);

test('unread badges match per-room counts in one statement', { skip: !safeTestDatabaseUrl() }, async t => {
  const { db, closeDb } = await import('../src/lib/db.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const org = randomUUID(), otherOrg = randomUUID(), viewer = randomUUID(), sender = randomUUID();
  const rooms = Array.from({ length: 50 }, () => randomUUID());
  const mixed = rooms[0]!, neverOpened = rooms[1]!, read = rooms[2]!;
  const archived = randomUUID(), outside = randomUUID(), privateRoom = randomUUID();
  const allRooms = [...rooms, archived, outside, privateRoom];
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: org, role: 'guest', email: `${viewer}@example.invalid`, sid: randomUUID() });
    await next();
  });
  app.route('/api/spaces', spaceRoutes);
  t.after(async () => {
    try {
      await db.delete(messages).where(inArray(messages.space_id, allRooms));
      await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, allRooms));
      await db.delete(spaces).where(inArray(spaces.id, allRooms));
      await db.delete(orgMembers).where(inArray(orgMembers.org_id, [org, otherOrg]));
      await db.delete(orgs).where(inArray(orgs.id, [org, otherOrg]));
      await db.delete(users).where(inArray(users.id, [viewer, sender]));
    } finally {
      await closeDb();
    }
  });

  await db.insert(orgs).values([org, otherOrg].map(id => ({ id, name: id, slug: id })));
  await db.insert(users).values([viewer, sender].map(id => ({ id, name: id, email: `${id}@example.invalid` })));
  await db.insert(orgMembers).values([org, otherOrg].flatMap(org_id => [
    { org_id, user_id: viewer, role: 'guest' as const }, { org_id, user_id: sender, role: 'member' as const },
  ]));
  await db.insert(spaces).values(allRooms.map(id => ({
    id, org_id: id === outside ? otherOrg : org, name: id, type: 'private' as const, is_archived: id === archived,
  })));
  const marker = sql`timestamp '2026-01-01 12:00:00.123456'`;
  const later = sql`${marker} + interval '1 microsecond'`;
  await db.insert(spaceMembers).values([
    { space_id: mixed, user_id: viewer, last_read_at: marker },
    { space_id: archived, user_id: viewer }, { space_id: outside, user_id: viewer },
    ...allRooms.map(space_id => ({ space_id, user_id: sender })),
  ]);
  const message = (space_id: string) => ({
    org_id: space_id === outside ? otherOrg : org, space_id, user_id: sender, content: 'Hello', created_at: later,
  });
  const root = randomUUID();
  await db.insert(messages).values([
    { ...message(mixed), id: root, created_at: marker }, message(mixed),
    { ...message(mixed), parent_id: root }, { ...message(mixed), metadata: { kind: 'system_note' } },
    { ...message(mixed), is_deleted: true }, { ...message(mixed), user_id: viewer },
    { ...message(read), created_at: marker }, message(neverOpened), message(neverOpened),
    message(archived), message(outside), message(privateRoom), ...rooms.slice(3).map(message),
  ]);

  // Original route, including its full-precision read of each room's marker.
  async function perRoomCounts() {
    const joined = await db.select({ space_id: spaceMembers.space_id, last_read_at: spaceMembers.last_read_at })
      .from(spaceMembers).innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
      .where(and(eq(spaceMembers.user_id, viewer), eq(spaces.org_id, org), eq(spaces.is_archived, false)));
    const counts: Badge[] = [];
    for (const { space_id } of joined) {
      const [result] = await db.select({ count: sql<number>`count(*)::int` }).from(messages).where(and(
        eq(messages.space_id, space_id), sql`${messages.created_at} > ${roomReadMarker(viewer)}`,
        eq(messages.is_deleted, false), isConversationMessageSql(messages.metadata),
        sql`${messages.user_id} != ${viewer}`, sql`${messages.parent_id} IS NULL`,
      ));
      if (result && result.count > 0) counts.push({ space_id, unread: result.count });
    }
    return counts.sort(byRoom);
  }

  const queries = t.mock.method(pg.Pool.prototype, 'query');
  for (const size of [1, 50]) {
    await t.test(`${size} joined rooms`, async t => {
      if (size === 50) {
        await db.insert(spaceMembers).values(rooms.slice(1).map(space_id => ({
          space_id, user_id: viewer, last_read_at: space_id === read ? marker : null,
        })));
      }
      queries.mock.resetCalls();
      const previous = await perRoomCounts();
      assert.equal(queries.mock.callCount(), size + 1);
      assert.deepEqual(previous, rooms.slice(0, size).filter(id => id !== read)
        .map(space_id => ({ space_id, unread: space_id === neverOpened ? 2 : 1 })).sort(byRoom));
      queries.mock.resetCalls();
      const res = await app.request('/api/spaces/unread');
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json() as Badge[]).sort(byRoom), previous);
      t.diagnostic(`statements: per-room ${size + 1}, route ${queries.mock.callCount()}`);
      assert.equal(queries.mock.callCount(), 1);
    });
  }
});
