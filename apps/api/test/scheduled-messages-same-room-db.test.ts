/**
 * Messages planned for the same minute in one room are all sent, each once, also while people write, leave or are removed.
 *
 * Run: pnpm --filter @deft/api test test/scheduled-messages-same-room-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { files, messages, scheduledMessages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { dequeueJob, enqueue, QUEUE_NAMES } from '../src/lib/queues.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
/** How many jobs of this queue one worker runs at once (workers/index.ts). */
const AT_ONCE = 25;
const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
let hand: pg.Client;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Same minute');
  owner = await ws.person('Olive', 'owner');
  hand = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await hand.connect();
});
// Each test starts with no job of the one before.
beforeEach(async () => { if (ws) await ws.run(sql`DELETE FROM job_queue WHERE org_id = ${ws.orgId}`); });
after(async () => {
  if (ws) {
    await hand.end();
    await ws.run(sql`DELETE FROM message_attachments WHERE org_id = ${ws.orgId}`);
    await ws.run(sql`UPDATE files SET message_id = NULL WHERE org_id = ${ws.orgId}`);
    for (const table of ['scheduled_messages', 'files']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
    await ws.drop();
  }
  await closeDb();
});

async function request(actor: string, method: string, path: string, body: object = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: actor === owner ? 'owner' : 'member' });
    await next();
  });
  app.route('/members', memberRoutes);
  app.route('/spaces', spaceRoutes);
  app.route('/messages', messageRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.status;
}
/** Plans a message with its job, as the route does; its time has come. */
async function plan(room: string, person: string, content: string, at = minute): Promise<string> {
  const [row] = await db.insert(scheduledMessages).values({ org_id: ws.orgId, user_id: person, space_id: room, content, scheduled_for: at }).returning();
  await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'scheduled-message-send', { scheduledId: row!.id },
    { maxAttempts: 5, orgId: ws.orgId, dedupeKey: `scheduled-message:${row!.id}` });
  return row!.id;
}
const claim = () => dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: ws.orgId, jobName: 'scheduled-message-send' });
/** Runs every due job as the worker does, as many at once. */
async function work() {
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let job = await claim(); job; job = await claim()) await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
  }));
}
/** The room's messages, first to last, by whom they are. */
const sent = async (room: string) => (await db.select({ content: messages.content, by: messages.user_id }).from(messages)
  .where(eq(messages.space_id, room)).orderBy(messages.created_at, messages.id));
const status = async (id: string) => (await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, id)))[0]!.status;
/** How often each job of the room's messages was tried, and how it ended. */
const tries = async (room: string) => (await hand.query(`SELECT DISTINCT j.status, j.attempts FROM job_queue j
  JOIN scheduled_messages s ON s.id = j.data->>'scheduledId' WHERE s.space_id = $1`, [room])).rows;
const told = async (person: string) => (await hand.query(
  `SELECT body FROM notifications WHERE user_id = $1 AND title = 'Your scheduled message was not sent'`, [person])).rows.map((row) => row.body);

/** Resolves with the connection that waits, directly, for `holder`. */
async function waiterOf(holder: number): Promise<number> {
  const watch = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await watch.connect();
  try {
    for (const until = Date.now() + 10_000; Date.now() < until;) {
      const { rows } = await watch.query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [holder]);
      if (rows[0]) return rows[0].pid;
    }
  } finally { await watch.end(); }
  throw new Error('nothing waits');
}
const handPid = async () => (await hand.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;

for (const count of [10, 30]) {
  test(`${count} messages of one person for one minute are all sent, once, in the order planned`, options, async () => {
    const person = await ws.person('Mia');
    const room = await ws.room('private', [owner, person]);
    const words = Array.from({ length: count }, (_, at) => `line ${at}`);
    // Made last to first, so only the planned time gives the order.
    for (const [at, content] of [...words.entries()].reverse()) await plan(room, person, content, new Date(minute.getTime() + at * 10));
    await work();
    assert.deepEqual((await sent(room)).map((row) => row.content), words);
    assert.deepEqual(await tries(room), [{ status: 'completed', attempts: 1 }]);
  });
}

test('messages of several people for one minute are all sent, each person\'s in their order', options, async () => {
  const people = [await ws.person('Ann'), await ws.person('Ben'), await ws.person('Cleo')];
  const room = await ws.room('public', [owner, ...people]);
  for (let at = 0; at < 10; at += 1) for (const person of people) await plan(room, person, `${at}`);
  await work();
  const all = await sent(room);
  assert.equal(all.length, 30);
  for (const person of people) assert.deepEqual(all.filter((row) => row.by === person).map((row) => row.content), Array.from({ length: 10 }, (_, at) => `${at}`));
  assert.deepEqual(await tries(room), [{ status: 'completed', attempts: 1 }]);
});

test('what people write in the room at that moment is saved too', options, async () => {
  const person = await ws.person('Dee');
  const room = await ws.room('private', [owner, person]);
  for (let at = 0; at < 10; at += 1) await plan(room, person, `planned ${at}`);
  const [, ...answers] = await Promise.all([work(), ...Array.from({ length: 6 }, (_, at) => request(at % 2 ? owner : person, 'POST', `/messages/${room}`, { content: `written ${at}` }))]);
  assert.deepEqual(answers, Array(6).fill(201));
  const all = (await sent(room)).map((row) => row.content);
  assert.equal(all.length, 16);
  assert.equal(new Set(all).size, 16);
  assert.deepEqual(await tries(room), [{ status: 'completed', attempts: 1 }]);
});

test('an earlier message that cannot go out does not hold up the next', options, async () => {
  const person = await ws.person('Eve');
  const room = await ws.room('private', [owner, person]);
  const broken = await plan(room, person, 'gone [[file:none:plan.txt:text/plain:4:/api/files/none]]', new Date(minute.getTime() - 1_000));
  const next = await plan(room, person, 'next');
  assert.equal(await sendScheduledMessage(next), true);
  assert.deepEqual([await status(broken), (await sent(room)).map((row) => row.content)], ['pending', ['next']]);
});

/** Each way to lose the place: by hand up to the commit, and as the app does it. */
const losses = {
  'the sender leaves the room': {
    told: true,
    byHand: (room: string, person: string) => [['DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [room, person]]],
    inApp: (room: string, person: string) => request(person, 'DELETE', `/spaces/${room}/members/me`),
  },
  'the sender is removed from the workspace': {
    told: false,
    byHand: (_room: string, person: string) => [
      ['SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [person]],
      ['UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [ws.orgId, person]],
      ['DELETE FROM space_members WHERE user_id = $1', [person]],
    ],
    inApp: (_room: string, person: string) => request(owner, 'DELETE', `/members/${person}`),
  },
  'the room is archived': {
    told: true,
    byHand: (room: string) => [['UPDATE spaces SET is_archived = true WHERE id = $1', [room]]],
    inApp: (room: string) => request(owner, 'DELETE', `/spaces/${room}`),
  },
} as const;

for (const [name, { told: tells, byHand, inApp }] of Object.entries(losses)) {
  test(`${name} first: nothing is sent, and the sender is ${tells ? '' : 'not '}told`, options, async () => {
    const person = await ws.person('Finn');
    const room = await ws.room('private', [owner, person]);
    const id = await plan(room, person, 'too late');
    await hand.query('BEGIN');
    for (const [text, values] of byHand(room, person)) await hand.query(text as string, values as string[]);
    const sending = sendScheduledMessage(id);
    await waiterOf(await handPid());
    await hand.query('COMMIT');
    assert.equal(await sending, false);
    assert.deepEqual([await status(id), await sent(room), await told(person)], ['cancelled', [], tells ? ['too late'] : []]);
  });

  test(`${name} while a message goes out: it is sent, and the change follows`, options, async () => {
    const person = await ws.person('Gina');
    const room = await ws.room('private', [owner, person]);
    const file = await stagedFile(person);
    const id = await plan(room, person, `in time ${marker(file)}`);
    await hand.query('BEGIN');
    await hand.query('SELECT 1 FROM files WHERE id = $1 FOR UPDATE', [file]);
    // It has written the message and waits for its file.
    const sending = sendScheduledMessage(id);
    const sender = await waiterOf(await handPid());
    const change = inApp(room, person);
    await waiterOf(sender);
    await hand.query('COMMIT');
    assert.equal(await sending, true);
    assert.equal(await change, 200);
    assert.equal(await status(id), 'sent');
    assert.equal((await sent(room)).length, 1);
    assert.deepEqual(await told(person), []);
  });
}

async function stagedFile(person: string): Promise<string> {
  const id = randomUUID();
  await db.insert(files).values({
    id, org_id: ws.orgId, uploaded_by: person, filename: 'plan.txt', mime_type: 'text/plain', size_bytes: 4, storage_key: id,
    staged_expires_at: new Date(Date.now() + 30 * 86_400_000),
  } as typeof files.$inferInsert);
  return id;
}
const marker = (file: string) => `[[file:${file}:plan.txt:text/plain:4:/api/files/${file}]]`;

test('a worker stopped after the message was written sends it once when it runs again, with its file', options, async () => {
  const person = await ws.person('Hana');
  const room = await ws.room('private', [owner, person]);
  const file = await stagedFile(person);
  const id = await plan(room, person, `once ${marker(file)}`);
  await hand.query('BEGIN');
  await hand.query('SELECT 1 FROM files WHERE id = $1 FOR UPDATE', [file]);
  const job = await claim();
  assert.ok(job);
  const running = _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
  const sender = await waiterOf(await handPid());
  await hand.query('SELECT pg_terminate_backend($1)', [sender]);
  await running;
  await hand.query('COMMIT');
  assert.deepEqual([await status(id), await sent(room)], ['pending', []]);

  await hand.query(`UPDATE job_queue SET run_at = now() WHERE id = $1`, [job.id]);
  await work();
  await work();
  assert.equal((await sent(room)).length, 1);
  assert.equal(await status(id), 'sent');
  assert.deepEqual(await tries(room), [{ status: 'completed', attempts: 2 }]);
  assert.ok((await db.select().from(files).where(eq(files.id, file)))[0]!.message_id);
});
