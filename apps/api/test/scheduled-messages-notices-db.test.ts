/**
 * Scheduled messages send the same notices, native mentions and task links as
 * typed messages, decided at send time by current room access and preferences,
 * without waking agents or observing chat.
 *
 * Run: pnpm --filter @deft/api test test/scheduled-messages-notices-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  crossReferences,
  messages,
  nativeMentionDeliveries,
  notifications,
  scheduledMessages,
  spaceMembers,
  userGroupMembers,
  userGroups,
  users,
} from '@deft/db/schema';
import { NATIVE_MENTION_LIMIT, nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { closeDb, db } from '../src/lib/db.js';
import { MESSAGE_ALERTS_JOB, sendMessageAlerts } from '../src/lib/message-alerts.js';
import { dequeueJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { scheduledRoutes } from '../src/routes/scheduled.js';
import { sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;

before(async () => {
  if (options.skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  ws = await createAgentAccessWorkspace('Scheduled notices');
});

beforeEach(async () => {
  if (!ws) return;
  await ws.run(sql`DELETE FROM job_queue WHERE org_id = ${ws.orgId}`);
});

after(async () => {
  try {
    if (ws) {
      await ws.run(sql`DELETE FROM native_mention_deliveries WHERE org_id = ${ws.orgId}`);
      await ws.run(sql`DELETE FROM native_reference_states WHERE org_id = ${ws.orgId}`);
      await ws.run(sql`DELETE FROM cross_references WHERE org_id = ${ws.orgId}`);
      await ws.run(sql`DELETE FROM user_group_members WHERE group_id IN (SELECT id FROM user_groups WHERE org_id = ${ws.orgId})`);
      await ws.run(sql`DELETE FROM user_groups WHERE org_id = ${ws.orgId}`);
      await ws.run(sql`DELETE FROM scheduled_messages WHERE org_id = ${ws.orgId}`);
      await ws.drop();
    }
  } finally {
    if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
    await closeDb();
  }
});

const personToken = (id: string) => nativeMentionToken(nativeMentionRef('person', id));

async function plan(room: string, person: string, content: string): Promise<string> {
  const [row] = await db.insert(scheduledMessages).values({
    org_id: ws.orgId,
    user_id: person,
    space_id: room,
    content,
    scheduled_for: new Date(Date.now() - 1_000),
  }).returning();
  return row!.id;
}

async function settleAgentJob(jobName: string): Promise<number> {
  for (let handled = 0; ; handled += 1) {
    const job = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: ws.orgId, jobName });
    if (!job) return handled;
    await _processDequeuedJobForTest(QUEUE_NAMES.AGENT_JOBS, job);
    const { rows } = await db.execute(sql`SELECT status, error FROM job_queue WHERE id = ${job.id}`);
    assert.equal(rows[0]?.status, 'completed', `${jobName} failed: ${rows[0]?.error ?? 'no error'}`);
  }
}

async function sentMessages(room: string) {
  return db.select().from(messages)
    .where(and(eq(messages.org_id, ws.orgId), eq(messages.space_id, room)))
    .orderBy(messages.created_at, messages.id);
}

async function noticesForMessage(messageId: string) {
  return db.select({
    userId: notifications.user_id,
    type: notifications.type,
    title: notifications.title,
    body: notifications.body,
  })
    .from(notifications)
    .where(and(
      eq(notifications.org_id, ws.orgId),
      sql`${notifications.link} LIKE ${`%message=${messageId}%`}`,
    ));
}

async function scheduleViaRoute(actor: string, body: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: 'member' } as never);
    await next();
  });
  app.route('/', scheduledRoutes);
  const res = await app.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

test('scheduled direct message notifies the other person once', options, async () => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const dm = await ws.room('dm', [ada, ben]);

  const id = await plan(dm, ada, 'Keys are on the desk');
  assert.equal(await sendScheduledMessage(id), true);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const [msg] = await sentMessages(dm);
  assert.ok(msg);
  const notices = await noticesForMessage(msg.id);
  assert.deepEqual(
    notices.map((row) => ({ userId: row.userId, type: row.type, title: row.title })),
    [{ userId: ben, type: 'message', title: 'Ada sent you a message' }],
  );
});

test('scheduled message sends direct, group and native mentions once each and links task keys', options, async () => {
  const [ada, ben, cara, dev, eli] = [
    await ws.person('Ada'),
    await ws.person('Ben'),
    await ws.person('Cara'),
    await ws.person('Dev'),
    await ws.person('Eli'),
  ];
  const room = await ws.room('private', [ada, ben, cara, dev, eli]);
  const taskId = await ws.task(ada);

  const [group] = await db.insert(userGroups).values({
    org_id: ws.orgId,
    name: 'Ops',
    handle: 'ops',
    created_by: ada,
  }).returning();
  await db.insert(userGroupMembers).values({ group_id: group!.id, user_id: cara });

  const id = await plan(
    room,
    ada,
    `<@${ben}|Ben> @ops ${personToken(dev)} please review SHOP-1`,
  );
  assert.equal(await sendScheduledMessage(id), true);

  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  assert.equal(await settleAgentJob('native-mention-publish'), 1);
  assert.equal(await settleAgentJob('native-mention-deliver'), 1);
  assert.equal(await settleAgentJob('cross-reference'), 1);

  const [msg] = await sentMessages(room);
  assert.ok(msg);

  const notices = await noticesForMessage(msg.id);
  const byUser = new Map(notices.map((row) => [row.userId, row.type]));
  assert.equal(notices.length, 4, 'each recipient gets one notice, including native mentions');
  assert.equal(byUser.get(ben), 'mention');
  assert.equal(byUser.get(cara), 'mention');
  assert.equal(byUser.get(dev), 'mention');
  assert.equal(byUser.get(eli), 'message');
  assert.equal(byUser.has(ada), false);

  const refs = await db.select({ targetId: crossReferences.target_id })
    .from(crossReferences)
    .where(and(
      eq(crossReferences.org_id, ws.orgId),
      eq(crossReferences.source_type, 'message'),
      eq(crossReferences.source_id, msg.id),
    ));
  assert.deepEqual(refs, [{ targetId: taskId }]);

  const { rows: observeJobs } = await db.execute(
    sql`SELECT id FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'observe-chat-message'`,
  );
  assert.equal(observeJobs.length, 0);
});

test('scheduled @all and keyword alerts honor muted rooms and mentions-only preferences', options, async () => {
  const [ada, ben, cara, dev, eli] = [
    await ws.person('Ada'),
    await ws.person('Ben'),
    await ws.person('Cara'),
    await ws.person('Dev'),
    await ws.person('Eli'),
  ];
  const room = await ws.room('private', [ada, ben, cara, dev, eli]);
  await db.update(spaceMembers).set({ notification_level: 'mentions' })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, ben)));
  await db.update(spaceMembers).set({ is_muted: true })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, cara)));
  await db.update(spaceMembers).set({ notification_level: 'mentions' })
    .where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, dev)));
  await db.update(users).set({ notification_preferences: { keywords: ['lantern'] } as never })
    .where(eq(users.id, dev));

  const broadcastId = await plan(room, ada, '@all doors open at nine');
  assert.equal(await sendScheduledMessage(broadcastId), true);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const keywordId = await plan(room, ada, 'Bring the lantern tonight');
  assert.equal(await sendScheduledMessage(keywordId), true);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const [broadcastMsg, keywordMsg] = await sentMessages(room);
  assert.ok(broadcastMsg && keywordMsg);

  const broadcastNotices = await noticesForMessage(broadcastMsg.id);
  assert.deepEqual(
    broadcastNotices.map((row) => [row.userId, row.type]).sort(),
    [[ben, 'mention'], [dev, 'mention'], [eli, 'mention']].sort(),
  );

  const keywordNotices = await noticesForMessage(keywordMsg.id);
  assert.deepEqual(
    keywordNotices.map((row) => [row.userId, row.type]).sort(),
    [[dev, 'mention'], [eli, 'message']].sort(),
  );
});

test('people who left before delivery or joined after sending get no notice', options, async () => {
  const [ada, leaver, stayer, joiner] = [
    await ws.person('Ada'),
    await ws.person('Leaver'),
    await ws.person('Stayer'),
    await ws.person('Joiner'),
  ];
  const room = await ws.room('private', [ada, leaver, stayer]);
  await db.update(users).set({ notification_preferences: { keywords: ['crate'] } as never })
    .where(eq(users.id, joiner));

  const ordinaryId = await plan(room, ada, `crate @all <@${leaver}|Leaver> <@${joiner}|Joiner>`);
  const nativeLeaveId = await plan(room, ada, `ping ${personToken(leaver)}`);

  assert.equal(await sendScheduledMessage(ordinaryId), true);
  assert.equal(await sendScheduledMessage(nativeLeaveId), true);

  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, leaver)));
  await ws.join(room, joiner);

  assert.equal(await settleMessageAlerts(ws.orgId), 2);
  await settleAgentJob('native-mention-publish');
  await settleAgentJob('native-mention-deliver');

  const sent = await sentMessages(room);
  assert.equal(sent.length, 2);

  for (const msg of sent) {
    const notices = await noticesForMessage(msg.id);
    const recipients = notices.map((row) => row.userId);
    assert.equal(recipients.includes(leaver), false, 'person who left gets no notice');
    assert.equal(recipients.includes(joiner), false, 'person who joined after send gets no notice');
  }

  const deliveries = await db.select({ recipient: nativeMentionDeliveries.recipient_user_id, status: nativeMentionDeliveries.status })
    .from(nativeMentionDeliveries)
    .where(and(
      eq(nativeMentionDeliveries.org_id, ws.orgId),
      eq(nativeMentionDeliveries.recipient_user_id, leaver),
    ));
  assert.deepEqual(
    deliveries.filter((row) => row.status === 'delivered'),
    [],
    'who left gets no delivered native mention',
  );
  assert.ok((await noticesForMessage(sent[0]!.id)).some((row) => row.userId === stayer));
});

test('a second run of the same scheduled message sends and tells nothing twice', options, async () => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const room = await ws.room('private', [ada, ben]);

  const id = await plan(room, ada, `<@${ben}|Ben> once only`);
  assert.equal(await sendScheduledMessage(id), true);
  assert.equal(await sendScheduledMessage(id), false);

  const sent = await sentMessages(room);
  assert.equal(sent.length, 1);

  const { rows: jobs } = await db.execute(
    sql`SELECT data FROM job_queue WHERE org_id = ${ws.orgId} AND name = ${MESSAGE_ALERTS_JOB} AND data->>'messageId' = ${sent[0]!.id}`,
  );
  assert.equal(jobs.length, 1);

  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  await sendMessageAlerts(jobs[0]!.data as Parameters<typeof sendMessageAlerts>[0], { retry: true });

  const notices = await noticesForMessage(sent[0]!.id);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.userId, ben);
});

test('too many native mentions: scheduling is refused with 400, an existing scheduled row still sends without native notices', options, async () => {
  const [ada, ben] = [await ws.person('Ada'), await ws.person('Ben')];
  const room = await ws.room('private', [ada, ben]);
  const flood = [
    `<@${ben}|Ben>`,
    ...Array.from({ length: NATIVE_MENTION_LIMIT + 1 }, () => personToken(randomUUID())),
  ].join(' ');

  const refused = await scheduleViaRoute(ada, {
    space_id: room,
    content: flood,
    scheduled_for: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'NATIVE_MENTION_LIMIT');

  const storedId = await plan(room, ada, flood);
  assert.equal(await sendScheduledMessage(storedId), true);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);

  const [msg] = await sentMessages(room);
  assert.ok(msg);
  const [state] = await db.select({ status: scheduledMessages.status })
    .from(scheduledMessages)
    .where(eq(scheduledMessages.id, storedId));
  assert.equal(state?.status, 'sent');

  const { rows: nativeJobs } = await db.execute(
    sql`SELECT id FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'native-mention-publish'`,
  );
  assert.equal(nativeJobs.length, 0);

  const notices = await noticesForMessage(msg.id);
  assert.deepEqual(notices.map((row) => ({ userId: row.userId, type: row.type })), [{ userId: ben, type: 'mention' }]);
});

test('mentioning @defty or an agent in a scheduled message wakes nobody', options, async () => {
  const ada = await ws.person('Ada');
  const nova = await ws.agent('Nova', ada);
  const room = await ws.room('private', [ada, nova.userId]);
  const content = `@defty @nova <@${nova.userId}|Nova> ${personToken(nova.userId)} check this later`;

  const id = await plan(room, ada, content);
  assert.equal(await sendScheduledMessage(id), true);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  await settleAgentJob('native-mention-publish');
  await settleAgentJob('native-mention-deliver');

  const [msg] = await sentMessages(room);
  assert.ok(msg);
  assert.equal(msg.content, content, 'plain @defty and agent handles are not rewritten');

  const { rows: wakeJobs } = await db.execute(sql`
    SELECT name FROM job_queue
    WHERE org_id = ${ws.orgId}
      AND name IN ('agent-reply', 'agent-employee-message', 'observe-chat-message')
  `);
  assert.deepEqual(wakeJobs, []);
});
