import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import {
  agentActions,
  messages,
  notifications,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
} from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { inboxRoutes, type InboxItem } from '../src/routes/inbox.js';

type InboxPage = {
  items: InboxItem[];
  unread_count: number;
  has_more: boolean;
  next_cursor: string | null;
};

const ALLOWED_ITEM_KEYS = new Set([
  'id', 'kind', 'title', 'body', 'link', 'created_at', 'read', 'source', 'approval', 'dm',
]);

async function createFixture() {
  const orgId = randomUUID();
  const userId = randomUUID();
  const partnerId = randomUUID();

  await db.insert(orgs).values({ id: orgId, name: 'Inbox cursor', slug: `inbox-cur-${orgId}` });
  await db.insert(users).values([
    { id: userId, name: 'Inbox Reader', email: `ir-${userId}@test.local`, kind: 'human', is_agent: false, email_verified: true },
    { id: partnerId, name: 'Inbox Partner', email: `ip-${partnerId}@test.local`, kind: 'human', is_agent: false, email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: userId, role: 'owner' },
    { org_id: orgId, user_id: partnerId, role: 'member' },
  ]);

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, role: 'owner' } as never);
    await next();
  });
  app.route('/api/inbox', inboxRoutes);

  async function addNotification(type: 'mention' | 'system', title: string, at: string, id?: string) {
    const [row] = await db.insert(notifications).values({
      ...(id ? { id } : {}),
      org_id: orgId,
      user_id: userId,
      type,
      title,
      body: title,
      is_read: false,
      created_at: sql`${at}::timestamp`,
    }).returning({ id: notifications.id });
    return `notif:${row!.id}`;
  }

  const addMention = (title: string, at: string, id?: string) => addNotification('mention', title, at, id);

  async function addUnreadDm(name: string, at: string) {
    const spaceId = randomUUID();
    await db.insert(spaces).values({ id: spaceId, org_id: orgId, name, type: 'dm', created_by: userId });
    await db.insert(spaceMembers).values([
      { space_id: spaceId, user_id: userId, last_read_at: sql`'2020-01-01 00:00:00'::timestamp` },
      { space_id: spaceId, user_id: partnerId },
    ]);
    await db.insert(messages).values({
      org_id: orgId,
      space_id: spaceId,
      user_id: partnerId,
      content: `dm:${name}`,
      created_at: sql`${at}::timestamp`,
    });
    return `dm:${spaceId}`;
  }

  async function addApproval(title: string, at: string) {
    const [row] = await db.insert(agentActions).values({
      org_id: orgId,
      user_id: userId,
      action: 'create_task',
      params: { title },
      approval_status: 'pending',
      approval_tier: 'quick',
      source: 'mention',
      created_at: sql`${at}::timestamp`,
    }).returning({ id: agentActions.id });
    return `approval:${row!.id}`;
  }

  async function fetchPage(params: Record<string, string | number>): Promise<{ status: number; body: InboxPage }> {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) query.set(k, String(v));
    const res = await app.request(`/api/inbox?${query.toString()}`);
    return { status: res.status, body: await res.json() as InboxPage };
  }

  async function collectAll(limit: number, extra: Record<string, string | number> = {}): Promise<{ items: InboxItem[]; counts: number[] }> {
    const items: InboxItem[] = [];
    const counts: number[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 25; guard++) {
      const { status, body } = await fetchPage(cursor ? { ...extra, limit, cursor } : { ...extra, limit });
      assert.equal(status, 200);
      counts.push(body.unread_count);
      items.push(...body.items);
      assert.equal(body.has_more, body.next_cursor !== null);
      if (!body.next_cursor) break;
      cursor = body.next_cursor;
    }
    return { items, counts };
  }

  async function cleanup() {
    await db.delete(agentActions).where(eq(agentActions.org_id, orgId));
    await db.delete(notifications).where(eq(notifications.org_id, orgId));
    await db.delete(messages).where(eq(messages.org_id, orgId));
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, userId));
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, partnerId));
    await db.delete(spaces).where(eq(spaces.org_id, orgId));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(users).where(eq(users.id, partnerId));
    await db.delete(orgs).where(eq(orgs.id, orgId));
  }

  return { app, addNotification, addMention, addUnreadDm, addApproval, fetchPage, collectAll, cleanup };
}

test('mixed tie at .123456 and .123000 pages losslessly across page edges with stable order, shape, and counts', async () => {
  for (const tiedAt of ['2026-06-01 10:20:30.123456', '2026-06-01 10:20:30.123000']) {
    const fx = await createFixture();
    try {
      const n1 = await fx.addMention('m1', tiedAt);
      const n2 = await fx.addMention('m2', tiedAt);
      const n3 = await fx.addMention('m3', tiedAt);
      const dm = await fx.addUnreadDm('tied-dm', tiedAt);
      const ap = await fx.addApproval('tied-ap', tiedAt);
      const older = await fx.addMention('older', '2026-06-01 10:20:30.122000');

      const unpaged = await fx.fetchPage({ limit: 20 });
      assert.equal(unpaged.status, 200);
      assert.equal(unpaged.body.unread_count, 6);
      assert.equal(unpaged.body.has_more, false);
      assert.equal(unpaged.body.next_cursor, null);
      const expectedIds = unpaged.body.items.map((it) => it.id);
      assert.equal(expectedIds.length, 6);
      assert.deepEqual(new Set(expectedIds), new Set([n1, n2, n3, dm, ap, older]));
      assert.equal(expectedIds[5], older, `older item comes last for ${tiedAt}`);

      for (const limit of [1, 2, 3]) {
        const { items, counts } = await fx.collectAll(limit);
        assert.deepEqual(items.map((it) => it.id), expectedIds, `tiedAt=${tiedAt} limit=${limit} matches unpaged order`);
        assert.ok(counts.every((c) => c === 6), `unread_count stays 6 on every page for limit=${limit}`);
        for (const item of items) {
          for (const key of Object.keys(item)) {
            assert.ok(ALLOWED_ITEM_KEYS.has(key), `unexpected internal field leaked on item: ${key}`);
          }
        }
      }
    } finally {
      await fx.cleanup();
    }
  }
});

test('1us-spaced items across notifications, DMs, and approvals page in exact microsecond order', async () => {
  const fx = await createFixture();
  try {
    const id0 = await fx.addMention('us-0', '2026-06-02 10:20:30.123000');
    const id1 = await fx.addUnreadDm('us-1', '2026-06-02 10:20:30.123001');
    const id2 = await fx.addApproval('us-2', '2026-06-02 10:20:30.123002');
    const id3 = await fx.addMention('us-3', '2026-06-02 10:20:30.123003');
    const id4 = await fx.addUnreadDm('us-4', '2026-06-02 10:20:30.123004');
    const id5 = await fx.addApproval('us-5', '2026-06-02 10:20:30.123005');
    const expectedIds = [id5, id4, id3, id2, id1, id0];

    const unpaged = await fx.fetchPage({ limit: 20 });
    assert.equal(unpaged.status, 200);
    assert.deepEqual(unpaged.body.items.map((it) => it.id), expectedIds);

    for (const limit of [1, 2]) {
      const { items, counts } = await fx.collectAll(limit);
      assert.deepEqual(items.map((it) => it.id), expectedIds, `1us spacing limit=${limit}`);
      assert.ok(counts.every((c) => c === 6));
    }
  } finally {
    await fx.cleanup();
  }
});

test('notification-only ties across page edges use deterministic codepoint ordering before limit', async () => {
  const fx = await createFixture();
  try {
    const prefix = randomUUID().slice(0, 8);
    // Mix hyphens, underscores, digits, uppercase and lowercase to catch collation mismatches.
    const rawIds = [
      `${prefix}-0`,
      `${prefix}-9`,
      `${prefix}-A`,
      `${prefix}-a`,
      `${prefix}_1`,
      `${prefix}-z`,
    ];
    for (const rawId of rawIds) {
      await fx.addMention(`tie-${rawId}`, '2026-06-03 10:20:30.654321', rawId);
    }
    const expectedIds = [...rawIds]
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
      .map((id) => `notif:${id}`);

    const unpaged = await fx.fetchPage({ limit: 20 });
    assert.equal(unpaged.status, 200);
    assert.deepEqual(unpaged.body.items.map((it) => it.id), expectedIds);

    const { items, counts } = await fx.collectAll(2);
    assert.deepEqual(items.map((it) => it.id), expectedIds);
    assert.ok(counts.every((c) => c === rawIds.length));
  } finally {
    await fx.cleanup();
  }
});

test('plain timestamp cursors keep working as before while invalid cursors return 400 VALIDATION_ERROR', async () => {
  const fx = await createFixture();
  try {
    const newerNotif = await fx.addMention('newer-n', '2026-06-04 10:20:30.500000');
    const newerDm = await fx.addUnreadDm('newer-dm', '2026-06-04 10:20:30.500000');
    const newerAp = await fx.addApproval('newer-ap', '2026-06-04 10:20:30.500000');
    const olderNotif = await fx.addMention('older-n', '2026-06-04 10:20:29.500000');
    const olderDm = await fx.addUnreadDm('older-dm', '2026-06-04 10:20:29.500000');
    const olderAp = await fx.addApproval('older-ap', '2026-06-04 10:20:29.500000');

    const plainBefore = await fx.fetchPage({ limit: 20, cursor: '2026-06-04T10:20:30.500Z' });
    assert.equal(plainBefore.status, 200);
    assert.equal(plainBefore.body.unread_count, 6);
    assert.deepEqual(
      new Set(plainBefore.body.items.map((it) => it.id)),
      new Set([olderNotif, olderDm, olderAp]),
    );

    const plainAfter = await fx.fetchPage({ limit: 20, cursor: '2026-06-04T10:20:30.501Z' });
    assert.equal(plainAfter.status, 200);
    assert.deepEqual(
      new Set(plainAfter.body.items.map((it) => it.id)),
      new Set([newerNotif, newerDm, newerAp, olderNotif, olderDm, olderAp]),
    );

    const earlyValid = await fx.fetchPage({ limit: 5, cursor: '0096-02-29T10:20:30.123456|notification|notif:abc' });
    assert.equal(earlyValid.status, 200);

    const malformed = [
      'not-a-timestamp',
      '2026-02-31T10:20:30.000000|notification|notif:abc',
      '0000-01-01T00:00:00.000000|notification|notif:abc',
      '2026-06-04T10:20:30.000000|unknown|unknown:abc',
      '2026-06-04T10:20:30.000000|dm|notif:abc',
      '2026-06-04T10:20:30.000000|notification|notif:',
      '2026-06-04T10:20:30.000000|notification|notif:a|extra',
      '2026-06-04T10:20:30.000000|notification|notif:bad space',
    ];
    for (const bad of malformed) {
      const res = await fx.fetchPage({ limit: 5, cursor: bad });
      assert.equal(res.status, 400, `expected 400 for cursor ${bad}`);
      assert.equal((res.body as unknown as { code: string }).code, 'VALIDATION_ERROR');
    }
  } finally {
    await fx.cleanup();
  }
});

test('kind=system pages cleanly when a colon/dot notification id sits on the page edge', async () => {
  const fx = await createFixture();
  try {
    const eventId = randomUUID();
    const newest = await fx.addNotification('system', 'sys-newest', '2026-06-05 10:20:30.300000', `sys.notice.${eventId}`);
    const edge = await fx.addNotification('system', 'sys-edge', '2026-06-05 10:20:30.200000', `agent-line:${eventId}:paused`);
    const older = await fx.addNotification('system', 'sys-older', '2026-06-05 10:20:30.100000', `agent-line:${eventId}:stopped`);

    const page1 = await fx.fetchPage({ kind: 'system', limit: 2 });
    assert.equal(page1.status, 200);
    assert.deepEqual(page1.body.items.map((it) => it.id), [newest, edge]);
    assert.equal(page1.body.next_cursor, `2026-06-05T10:20:30.200000|notification|${edge}`);

    const { items, counts } = await fx.collectAll(2, { kind: 'system' });
    assert.deepEqual(items.map((it) => it.id), [newest, edge, older]);
    assert.ok(counts.every((c) => c === 3));
  } finally {
    await fx.cleanup();
  }
});
