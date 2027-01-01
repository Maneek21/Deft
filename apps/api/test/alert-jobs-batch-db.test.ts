/**
 * The browser alerts of one room message are queued in one statement, with the
 * same rows, delays, dedupe and wake as one enqueue each.
 *
 * Run: DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/alert-jobs-batch-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inArray } from 'drizzle-orm';
import pg from 'pg';
import webpush from 'web-push';
import { attentionItems } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { enqueue, enqueueMany, QUEUE_NAMES, type QueueName } from '../src/lib/queues.js';
import { parseQueueWakePayload, QUEUE_WAKE_CHANNEL } from '../src/lib/queue-wake.js';
import { roomEntryKey, roomNoticeId } from '../src/lib/room-notice-ids.js';
import { PUSH_MAX_ATTEMPTS, scheduleAttentionDeliveries, scheduleAttentionDelivery } from '../src/lib/web-push.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const orgId = randomUUID();
const roomId = randomUUID();
const senderId = randomUUID();
const recipientIds = Array.from({ length: 50 }, () => randomUUID());
const quietRecipients = new Set<string>(recipientIds.slice(0, 5));

let client: pg.Client | undefined;
let observer: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;

const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
};
const originalHosted = process.env.DEFT_HOSTED;

type SeenNotice = { queue: string; dueMs: number; dueNow?: true; at: number };
const notices: SeenNotice[] = [];

const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const testQueue = (label: string) => `alert-batch:${run}:${label}` as QueueName;

async function eventually(check: () => boolean, message: string, ms = 3_000): Promise<void> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(message);
}

async function createMessage(content: string): Promise<string> {
  const id = randomUUID();
  await q(
    'INSERT INTO messages(id, org_id, space_id, user_id, content) VALUES($1, $2, $3, $4, $5)',
    [id, orgId, roomId, senderId, content],
  );
  return id;
}

async function createRoomItems(userIds: readonly string[], messageId: string, version: number) {
  const ids: string[] = [];
  for (const userId of userIds) {
    const id = randomUUID();
    ids.push(id);
    const noticeId = roomNoticeId(roomId, userId);
    await q(
      `INSERT INTO attention_items(
         id, org_id, user_id, kind, lane, priority, dedupe_key,
         source_type, source_id, title, link, version, metadata
       ) VALUES($1, $2, $3, 'message', 'needs_you', 'normal', $4, 'message', $5, 'Room message', '/inbox', $6, $7)`,
      [
        id,
        orgId,
        userId,
        `${roomEntryKey(roomId)}:${version}:${id}`,
        messageId,
        version,
        JSON.stringify({ legacy_notification_id: noticeId, space_id: roomId, unseen_from: version }),
      ],
    );
  }
  return db.select().from(attentionItems).where(inArray(attentionItems.id, ids));
}

/** What a queued row holds besides its id and times. */
const queuedRow = (row: Record<string, unknown>) => ({
  org_id: row.org_id, name: row.name, data: row.data, status: row.status, attempts: row.attempts,
  max_attempts: row.max_attempts, dedupe_key: row.dedupe_key, cron_key: row.cron_key, lock_token: row.lock_token, started_at: row.started_at,
});
const expectedRow = (data: unknown, more: Record<string, unknown> = {}) => ({
  org_id: null, name: 'attention-delivery', data, status: 'pending', attempts: 0,
  max_attempts: PUSH_MAX_ATTEMPTS, dedupe_key: null, cron_key: null, lock_token: null, started_at: null, ...more,
});

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  observer = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    await observer.connect();
  } catch (error) {
    unavailable = String(error);
    return;
  }
  observer.on('notification', (msg) => {
    if (msg.channel !== QUEUE_WAKE_CHANNEL) return;
    const wake = parseQueueWakePayload(msg.payload);
    if (wake) notices.push({ queue: wake.queue, dueMs: wake.dueMs, dueNow: wake.dueNow, at: performance.now() });
  });
  await observer.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);

  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, {
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:alert-batch@example.test',
  });

  await q('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [orgId, 'Alert batch', `alert-batch-${run}`]);
  const allUsers = [senderId, ...recipientIds];
  const now = new Date();
  const hhmm = (date: Date) =>
    `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
  const quietStart = hhmm(new Date(now.getTime() - 60 * 60_000));
  const quietEnd = hhmm(new Date(now.getTime() + 60 * 60_000));

  for (let i = 0; i < allUsers.length; i += 1) {
    const id = allUsers[i]!;
    const quiet = quietRecipients.has(id);
    const prefs = {
      push: {
        enabled: true,
        chat: true,
        approvals: true,
        tasks: true,
        agents: true,
        calendar: true,
        ...(quiet ? { quiet_hours: { enabled: true, start: quietStart, end: quietEnd } } : {}),
      },
    };
    await q(
      `INSERT INTO users(id, email, name, kind, is_agent, timezone, notification_preferences)
       VALUES($1, $2, $3, 'human', false, 'UTC', $4)`,
      [id, `${id}@example.test`, `Person ${i}`, JSON.stringify(prefs)],
    );
    await q(
      `INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, 'member', true)`,
      [randomUUID(), orgId, id],
    );
  }
  await q(
    `INSERT INTO spaces(id, org_id, name, type, created_by) VALUES($1, $2, 'general', 'private', $3)`,
    [roomId, orgId, senderId],
  );
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  for (let i = 0; i < allUsers.length; i += 1) {
    const id = allUsers[i]!;
    await q('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), roomId, id]);
    const sub = protectPushSubscription({
      endpoint: `https://fcm.googleapis.com/fcm/send/alert-batch-${run}-${i}`,
      p256dh: keys.publicKey,
      auth: 'abcdefghijklmnop',
    });
    await q(
      `INSERT INTO web_push_subscriptions(id, org_id, user_id, endpoint, endpoint_hash, p256dh, auth)
       VALUES($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), orgId, id, sub.endpoint, sub.endpoint_hash, sub.p256dh, sub.auth],
    );
  }
  seeded = true;
});

after(async () => {
  Object.assign(env, originalSettings);
  if (originalHosted === undefined) delete process.env.DEFT_HOSTED;
  else process.env.DEFT_HOSTED = originalHosted;
  if (seeded && client) {
    await q(
      `DELETE FROM job_queue
       WHERE queue LIKE $1
          OR org_id = $2
          OR (name = 'attention-delivery' AND data->>'delivery_id' IN (
            SELECT id FROM attention_deliveries WHERE org_id = $2
          ))`,
      [`alert-batch:${run}:%`, orgId],
    );
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [orgId]);
    for (const table of [
      'web_push_subscriptions',
      'attention_deliveries',
      'attention_events',
      'attention_items',
      'messages',
      'spaces',
      'org_members',
    ]) {
      await q(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id = $1', [orgId]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[senderId, ...recipientIds]]);
  }
  await observer?.end().catch(() => undefined);
  await client?.end().catch(() => undefined);
  await closeDb();
});

/** The statements the app sends into job_queue from here on; `failing.next` lets the next one fail. */
function watchJobWrites(t: TestContext) {
  const writes: string[] = [];
  const failing = { next: false };
  const realQuery = pg.Client.prototype.query;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (this !== client && this !== observer && /\bINSERT\s+INTO\s+job_queue\b/i.test(text)) {
      writes.push(text);
      if (failing.next) {
        failing.next = false;
        return Reflect.apply(realQuery, this, ['SELECT 1 / 0', ...args.slice(1).filter((arg) => typeof arg === 'function')]);
      }
    }
    return Reflect.apply(realQuery, this, args);
  });
  return { writes, failing };
}

/** Rows of a queue, or of `deliveryIds`, with their delay and due moment as the wake notice names it. */
async function queuedRows(queue: string, deliveryIds: string[] | null = null) {
  const { rows } = await q(
    `SELECT *, extract(epoch FROM (run_at - created_at)) * 1000 AS delay_ms,
            ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint AS due_ms
     FROM job_queue WHERE queue = $1 AND ($2::text[] IS NULL OR data->>'delivery_id' = ANY($2::text[]))`,
    [queue, deliveryIds],
  );
  return rows;
}

test('49 people with browser alerts: one statement, each with their own delay; nothing twice, nothing for nobody', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const messageId = await createMessage('Team update for all 50 members');
  const items = await createRoomItems(recipientIds.slice(0, 49), messageId, 1);
  const { writes } = watchJobWrites(t);

  const deliveries = await scheduleAttentionDeliveries(items, { roomMessageId: messageId });
  assert.equal(deliveries.length, 49);
  assert.equal(writes.length, 1);

  const rows = new Map((await queuedRows(QUEUE_NAMES.SCHEDULED_JOBS, deliveries.map((d) => d.id))).map((row) => [row.data.delivery_id, row]));
  assert.equal(rows.size, 49);
  for (const delivery of deliveries) {
    const row = rows.get(delivery.id);
    assert.deepEqual(queuedRow(row), expectedRow({ delivery_id: delivery.id }, { org_id: orgId }));
    if (quietRecipients.has(delivery.user_id)) assert.ok(Number(row.delay_ms) >= 45 * 60_000, `quiet hours kept (${row.delay_ms} ms)`);
    else assert.equal(Number(row.delay_ms), 10_000);
  }
  const first = Math.min(...[...rows.values()].map((row) => Number(row.due_ms)));
  await eventually(() => notices.some((n) => n.queue === QUEUE_NAMES.SCHEDULED_JOBS && n.dueMs === first), 'workers are told the first due moment');

  assert.deepEqual(await scheduleAttentionDeliveries(items, { roomMessageId: messageId }), []);
  assert.deepEqual(await scheduleAttentionDeliveries([]), []);
  assert.equal(writes.length, 1);
});

test('when the jobs cannot be queued no delivery is kept, and the next attempt queues them all', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const messageId = await createMessage('A second update');
  const items = await createRoomItems(recipientIds.slice(0, 5), messageId, 2);
  const { failing } = watchJobWrites(t);

  failing.next = true;
  await assert.rejects(scheduleAttentionDeliveries(items, { roomMessageId: messageId }));
  const { rows: [kept] } = await q('SELECT count(*)::int AS n FROM attention_deliveries WHERE attention_item_id = ANY($1::text[])', [items.map((item) => item.id)]);
  assert.equal(kept.n, 0);

  const deliveries = await scheduleAttentionDeliveries(items, { roomMessageId: messageId });
  assert.equal(deliveries.length, 5);
  assert.equal((await queuedRows(QUEUE_NAMES.SCHEDULED_JOBS, deliveries.map((d) => d.id))).length, 5);
});

test('a failed alert rolls back and two concurrent retries queue one job for its workspace', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const messageId = await createMessage('A single update');
  const [item] = await createRoomItems([recipientIds[5]!], messageId, 3);
  assert.ok(item);
  const { writes, failing } = watchJobWrites(t);

  failing.next = true;
  await assert.rejects(scheduleAttentionDelivery(item));
  const { rows: [kept] } = await q('SELECT count(*)::int AS n FROM attention_deliveries WHERE attention_item_id = $1', [item.id]);
  assert.equal(kept.n, 0);
  assert.equal(writes.length, 1);

  const beforeRetry = notices.length;
  const retries = await Promise.all([scheduleAttentionDelivery(item), scheduleAttentionDelivery(item)]);
  assert.equal(retries.filter((result) => result === null).length, 1);
  const delivery = retries.find((result) => result !== null);
  assert.ok(delivery);
  assert.equal(writes.length, 2);

  const rows = await queuedRows(QUEUE_NAMES.SCHEDULED_JOBS, [delivery.id]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(queuedRow(row), expectedRow({ delivery_id: delivery.id }, { org_id: orgId }));
  assert.equal(Number(row.delay_ms), 10_000);
  await eventually(
    () => notices.slice(beforeRetry).some((n) => n.queue === QUEUE_NAMES.SCHEDULED_JOBS && n.dueMs === Number(row.due_ms)),
    'workers are told when the single alert is due',
  );

  assert.equal(await scheduleAttentionDelivery(item), null);
  assert.equal(writes.length, 2);
  assert.equal((await queuedRows(QUEUE_NAMES.SCHEDULED_JOBS, [delivery.id])).length, 1);
});

test('enqueueMany: workspace, delay and dedupe key per row, as enqueue does; parts of 500', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const otherOrg = randomUUID();
  const casesFor = (key: string) => [
    { data: { kind: 'explicit-org', orgId: otherOrg }, delay: 0, orgId, dedupeKey: ` a-${key} `, row: { org_id: orgId, dedupe_key: `a-${key}` } },
    { data: { kind: 'explicit-null', orgId }, delay: 10_000, orgId: null, row: {} },
    { data: { kind: 'inferred-camel', orgId }, delay: 3_600_000, dedupeKey: `b-${key}`, row: { org_id: orgId, dedupe_key: `b-${key}` } },
    { data: { kind: 'inferred-snake', org_id: otherOrg }, delay: 2_500, row: { org_id: otherOrg } },
    { data: { kind: 'none' }, delay: 5_000, row: {} },
  ];
  const check = async (queue: string, cases: ReturnType<typeof casesFor>) => {
    const rows = new Map((await queuedRows(queue)).map((row) => [row.data.kind, row]));
    assert.equal(rows.size, cases.length);
    for (const { data, delay, row } of cases) {
      assert.deepEqual(queuedRow(rows.get(data.kind)), expectedRow(data, row), data.kind);
      assert.equal(Number(rows.get(data.kind).delay_ms), delay, data.kind);
    }
  };
  const { writes } = watchJobWrites(t);

  const oneByOne = testQueue('one-by-one');
  const single = casesFor(`${run}-1`);
  for (const { data, delay, orgId: org, dedupeKey } of single) {
    await enqueue(oneByOne, 'attention-delivery', data, { delay, orgId: org, dedupeKey, maxAttempts: PUSH_MAX_ATTEMPTS });
  }
  await check(oneByOne, single);

  const together = testQueue('together');
  const cases = casesFor(`${run}-2`);
  writes.length = 0;
  await enqueueMany(together, 'attention-delivery', cases, { maxAttempts: PUSH_MAX_ATTEMPTS });
  assert.equal(writes.length, 1);
  await check(together, cases);
  await eventually(() => notices.some((n) => n.queue === together), 'wake for the first call');

  // Keys that are there already, and one key twice in a statement.
  const before = notices.filter((n) => n.queue === together).length;
  await enqueueMany(together, 'attention-delivery', cases.filter((c) => c.dedupeKey), { maxAttempts: PUSH_MAX_ATTEMPTS });
  await check(together, cases);
  await sleep(150);
  assert.equal(notices.filter((n) => n.queue === together).length, before, 'no wake when nothing was added');
  const twice = testQueue('twice');
  await enqueueMany(twice, 'attention-delivery', [1, 2].map((n) => ({ data: { n }, orgId, dedupeKey: `c-${run}` })));
  assert.equal((await queuedRows(twice)).length, 1);

  writes.length = 0;
  const many = testQueue('many');
  await enqueueMany(many, 'attention-delivery', []);
  assert.equal(writes.length, 0);
  await enqueueMany(many, 'attention-delivery', Array.from({ length: 502 }, (_, n) => ({ data: { n } })));
  assert.equal(writes.length, 2);
  assert.equal((await queuedRows(many)).length, 502);
});

test('enqueueMany wakes workers on earliest run_at, only after commit, never on rollback', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const delayedQueue = testQueue('wake-delayed');
  const beforeDelayed = notices.length;
  await enqueueMany(delayedQueue, 'attention-delivery', [
    { data: { n: 1 }, delay: 60_000 },
    { data: { n: 2 }, delay: 1_500 },
  ]);
  await eventually(
    () => notices.slice(beforeDelayed).some((n) => n.queue === delayedQueue),
    'wake notice delivered for delayed batch',
  );
  const delayedNotices = notices.slice(beforeDelayed).filter((n) => n.queue === delayedQueue);
  assert.equal(delayedNotices.length, 1);
  const { rows: [minDelayed] } = await q(
    `SELECT min(ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint) AS due_ms FROM job_queue WHERE queue = $1`,
    [delayedQueue],
  );
  assert.equal(delayedNotices[0]!.dueMs, Number(minDelayed.due_ms), 'notice carries earliest run_at');
  assert.equal(delayedNotices[0]!.dueNow, undefined);

  // Inside a transaction: delivered only after commit.
  const txQueue = testQueue('wake-tx');
  const beforeTx = notices.length;
  await db.transaction(async (tx) => {
    await enqueueMany(
      txQueue,
      'attention-delivery',
      [
        { data: { n: 1 }, delay: 0 },
        { data: { n: 2 }, delay: 5_000 },
      ],
      { executor: tx },
    );
    await observer!.query('SELECT 1');
    await sleep(150);
    assert.equal(
      notices.slice(beforeTx).filter((n) => n.queue === txQueue).length,
      0,
      'not delivered before commit',
    );
  });
  await eventually(
    () => notices.slice(beforeTx).some((n) => n.queue === txQueue),
    'delivered after commit',
  );
  const txNotices = notices.slice(beforeTx).filter((n) => n.queue === txQueue);
  assert.equal(txNotices.length, 1);
  assert.equal(txNotices[0]!.dueNow, true, 'due-now marker when earliest row has zero delay');

  // Rolled-back transaction: no rows and no wake notice.
  const beforeRollback = notices.length;
  await assert.rejects(
    db.transaction(async (tx) => {
      await enqueueMany(txQueue, 'attention-delivery', [{ data: { n: 3 } }], { executor: tx });
      throw new Error('rollback');
    }),
    /rollback/,
  );
  await observer!.query('SELECT 1');
  await sleep(150);
  assert.equal(notices.slice(beforeRollback).filter((n) => n.queue === txQueue).length, 0, 'no notice on rollback');
  const { rows: txRows } = await q('SELECT id FROM job_queue WHERE queue = $1', [txQueue]);
  assert.equal(txRows.length, 2, 'rolled-back row not persisted');
});
