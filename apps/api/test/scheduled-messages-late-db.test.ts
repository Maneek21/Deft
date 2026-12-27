/**
 * A scheduled message goes out up to an hour late. Later than that it is called off, and its sender is told once.
 *
 * Run: pnpm --filter @deft/api test test/scheduled-messages-late-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { files, messages, scheduledMessages } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { dequeueJob, enqueue, QUEUE_NAMES } from '../src/lib/queues.js';
import { giveUpScheduledMessage } from '../src/lib/scheduled-work-notice.js';
import { takeSeatInTx } from '../src/lib/space-seats.js';
import { rehydratePendingScheduledMessages, sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let ws: Workspace;
let other: Workspace;
let hand: pg.Client;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Late');
  other = await createAgentAccessWorkspace('Late too');
  hand = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await hand.connect();
});
beforeEach(async () => { for (const each of ws ? [ws, other] : []) await each.run(sql`DELETE FROM job_queue WHERE org_id = ${each.orgId}`); });
after(async () => {
  if (ws) {
    await hand.end();
    for (const each of [ws, other]) {
      await each.run(sql`DELETE FROM message_attachments WHERE org_id = ${each.orgId}`);
      for (const table of ['files', 'scheduled_messages']) await each.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${each.orgId}`);
      await each.drop();
    }
  }
  await closeDb();
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
async function plan(room: string, person: string, content: string, minutesLate: number, in_ = ws): Promise<string> {
  const [row] = await db.insert(scheduledMessages)
    .values({ org_id: in_.orgId, user_id: person, space_id: room, content, scheduled_for: ago(minutesLate) }).returning();
  return row!.id;
}
const queue = (id: string) => enqueue(QUEUE_NAMES.SCHEDULED_JOBS, 'scheduled-message-send', { scheduledId: id },
  { maxAttempts: 5, orgId: ws.orgId, dedupeKey: `scheduled-message:${id}` });
const claim = (in_ = ws) => dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: in_.orgId, jobName: 'scheduled-message-send' });
/** Runs every due job as the worker does, 25 at once. */
async function work(in_ = ws) {
  await Promise.all(Array.from({ length: 25 }, async () => {
    for (let job = await claim(in_); job; job = await claim(in_)) await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
  }));
}
const sent = async (room: string, person?: string) => (await db.select().from(messages).where(eq(messages.space_id, room))
  .orderBy(messages.created_at, messages.id)).filter((row) => !person || row.user_id === person).map((row) => row.content);
const status = async (id: string) => (await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, id)))[0]!.status;
const notices = async (person: string) => (await hand.query(
  'SELECT title, body, link FROM notifications WHERE user_id = $1 ORDER BY body', [person])).rows;
const notice = (body: string) => ({ title: 'Your scheduled message was not sent', body, link: null });

async function stagedFile(person: string): Promise<string> {
  const id = randomUUID();
  await db.insert(files).values({
    id, org_id: ws.orgId, uploaded_by: person, filename: 'plan.txt', mime_type: 'text/plain', size_bytes: 4, storage_key: id,
    staged_expires_at: new Date(Date.now() + 90 * 86_400_000),
  } as typeof files.$inferInsert);
  return id;
}
const marker = (file: string) => `[[file:${file}:plan.txt:text/plain:4:/api/files/${file}]]`;

/** Resolves with the connection that waits, directly, for the one by hand. */
async function waiter(): Promise<number> {
  const holder = (await hand.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    const { rows } = await hand.query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [holder]);
    if (rows[0]) return rows[0].pid;
  }
  throw new Error('nothing waits');
}

test('59 minutes late it goes out, 61 minutes late it is called off and its sender told with their words', options, async () => {
  const person = await ws.person('Ada');
  const room = await ws.room('private', [person]);
  const inTime = await plan(room, person, 'in time', 59);
  assert.equal(await sendScheduledMessage(inTime), true);
  assert.deepEqual([await status(inTime), await notices(person)], ['sent', []]);
  const late = await plan(room, person, '<p>Doors open at <strong>nine</strong></p>', 61);
  assert.equal(await sendScheduledMessage(late), false);
  assert.equal(await sendScheduledMessage(late), false);
  assert.deepEqual([await status(late), await sent(room), await notices(person)], ['cancelled', ['in time'], [notice('Doors open at nine')]]);
});

test('at a start, late messages of several people and workspaces are called off, one notice each, and the others go out in order', options, async () => {
  const rooms: Array<{ in_: Workspace; person: string; room: string }> = [];
  for (const in_ of [ws, ws, other]) {
    const person = await in_.person('Bea');
    const room = await in_.room('private', [person]);
    rooms.push({ in_, person, room });
    for (let at = 0; at < 40; at += 1) await plan(room, person, `late ${at}`, 500 - at, in_);
    for (let at = 0; at < 5; at += 1) await plan(room, person, `on time ${at}`, 5 - at, in_);
  }
  await rehydratePendingScheduledMessages();
  await Promise.all([work(), work(other)]);
  await rehydratePendingScheduledMessages();
  await Promise.all([work(), work(other)]);
  for (const { person, room } of rooms) {
    assert.deepEqual(await sent(room), Array.from({ length: 5 }, (_, at) => `on time ${at}`));
    assert.deepEqual((await notices(person)).map((row) => row.body), Array.from({ length: 40 }, (_, at) => `late ${at}`).sort());
  }
});

test('a retry that comes after the hour sends nothing', options, async () => {
  const person = await ws.person('Cy');
  const room = await ws.room('private', [person]);
  const file = randomUUID();
  const id = await plan(room, person, `retry ${marker(file)}`, 59);
  await queue(id);
  const job = await claim();
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job!);
  assert.deepEqual([await status(id), await notices(person)], ['pending', []]);
  // What failed the first try is mended, and two minutes go by.
  await hand.query('UPDATE files SET id = $1 WHERE id = $2', [file, await stagedFile(person)]);
  await db.update(scheduledMessages).set({ scheduled_for: ago(61) }).where(eq(scheduledMessages.id, id));
  await hand.query('UPDATE job_queue SET run_at = now() WHERE id = $1', [job!.id]);
  await work();
  assert.deepEqual([await status(id), await sent(room), await notices(person)], ['cancelled', [], [notice('retry')]]);
});

test('an earlier late message is called off and does not hold up the next', options, async () => {
  const person = await ws.person('Di');
  const room = await ws.room('private', [person]);
  const late = await plan(room, person, 'late', 61);
  assert.equal(await sendScheduledMessage(await plan(room, person, 'next', 0)), true);
  assert.deepEqual([await status(late), await sent(room), await notices(person)], ['cancelled', ['next'], [notice('late')]]);
});

test('workers at the same moment tell the sender once', options, async () => {
  const person = await ws.person('Ed');
  const room = await ws.room('private', [person]);
  const late = await plan(room, person, 'late', 61);
  const next = await plan(room, person, 'next', 0);
  await Promise.all([late, late, next, next].map((id) => sendScheduledMessage(id)));
  assert.deepEqual([await sent(room), await notices(person)], [['next'], [notice('late')]]);
});

test('a worker stopped before the commit leaves the message as it was; the next one calls it off and tells once', options, async () => {
  const person = await ws.person('Flo');
  const room = await ws.room('private', [person]);
  const file = await stagedFile(person);
  const id = await plan(room, person, `late ${marker(file)}`, 61);
  await hand.query('BEGIN');
  await hand.query('SELECT 1 FROM files WHERE id = $1 FOR UPDATE', [file]);
  const stopped = assert.rejects(sendScheduledMessage(id));
  await hand.query('SELECT pg_terminate_backend($1)', [await waiter()]);
  await stopped;
  await hand.query('COMMIT');
  assert.deepEqual([await status(id), await notices(person)], ['pending', []]);
  assert.equal(await sendScheduledMessage(id), false);
  assert.deepEqual([await status(id), await notices(person)], ['cancelled', [notice('late')]]);
});

test('the time or the cancelling a person sets at that moment counts', options, async () => {
  const person = await ws.person('Gus');
  const room = await ws.room('private', [person]);
  for (const [content, change, result, state] of [
    ['moved', `scheduled_for = now() AT TIME ZONE 'UTC'`, true, 'sent'],
    ['cancelled', `status = 'cancelled'`, false, 'cancelled'],
    ['moved back', `scheduled_for = now() AT TIME ZONE 'UTC' - interval '61 minutes'`, false, 'cancelled'],
  ] as const) {
    const id = await plan(room, person, content, content === 'moved back' ? 59 : 61);
    await hand.query('BEGIN');
    await hand.query(`UPDATE scheduled_messages SET ${change} WHERE id = $1`, [id]);
    const sending = sendScheduledMessage(id);
    await waiter();
    await hand.query('COMMIT');
    assert.deepEqual([await sending, await status(id)], [result, state]);
  }
  assert.deepEqual([await sent(room), await notices(person)], [['moved'], [notice('moved back')]]);
});

test('its files are let go', options, async () => {
  const person = await ws.person('Hal');
  const room = await ws.room('private', [person]);
  const file = await stagedFile(person);
  await sendScheduledMessage(await plan(room, person, `Plan ${marker(file)}`, 61));
  const [row] = await db.select().from(files).where(eq(files.id, file));
  assert.equal(row!.message_id, null);
  assert.ok(row!.staged_expires_at! < new Date(Date.now() + 89 * 86_400_000));
  assert.deepEqual(await notices(person), [notice('Plan')]);
});

/** Tries the message as often as the worker does, until its job has failed for good. */
async function tryUntilGivenUp(id: string) {
  await queue(id);
  const job = (await claim())!;
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
  for (let at = 1; at < 5; at += 1) {
    assert.equal(await status(id), 'pending');
    await hand.query('UPDATE job_queue SET run_at = now() WHERE id = $1', [job.id]);
    await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, (await claim())!);
  }
  assert.deepEqual((await hand.query('SELECT status, attempts FROM job_queue WHERE id = $1', [job.id])).rows, [{ status: 'failed', attempts: 5 }]);
}

test('after the last try it is called off and its files are let go, also when its notice cannot be written', options, async (t) => {
  const person = await ws.person('Lou');
  const room = await ws.room('private', []);
  const file = await stagedFile(person);
  const id = await plan(room, person, `secret plan ${marker(file)}`, 0);
  const logged: string[] = [];
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, (...parts: unknown[]) => { logged.push(parts.map((part) => part instanceof Error ? part.stack : String(part)).join(' ')); });
  await hand.query(`CREATE FUNCTION no_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no notice'; END $$`);
  try {
    await hand.query(`CREATE TRIGGER no_notice BEFORE INSERT ON notifications FOR EACH ROW WHEN (NEW.user_id = '${person}') EXECUTE FUNCTION no_notice()`);
    await tryUntilGivenUp(id);
  } finally { await hand.query('DROP FUNCTION no_notice CASCADE'); }
  t.mock.restoreAll();
  const [row] = await db.select().from(files).where(eq(files.id, file));
  assert.deepEqual([await status(id), row!.message_id, row!.staged_expires_at! < new Date(Date.now() + 89 * 86_400_000)], ['cancelled', null, true]);
  assert.equal(logged.filter((line) => line.includes('called off without a notice')).length, 1);
  assert.deepEqual(logged.filter((line) => line.includes('secret plan')), []);

  // Its place is back and notices work: still nothing sends it.
  await ws.join(room, person);
  await rehydratePendingScheduledMessages();
  await work();
  assert.equal(await sendScheduledMessage(id), false);
  assert.deepEqual([await status(id), await sent(room), await notices(person)], ['cancelled', [], []]);
});

test('a sender without a place in the room is told; one who left the workspace is not', options, async () => {
  const [away, gone] = [await ws.person('Ida', 'guest'), await ws.person('Jo')];
  const room = await ws.room('private', [gone]);
  await hand.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [gone]);
  const ids = [await plan(room, away, 'away', 61), await plan(room, gone, 'gone', 61)];
  for (const id of ids) assert.equal(await sendScheduledMessage(id), false);
  assert.deepEqual([await status(ids[0]!), await status(ids[1]!), await sent(room)], ['cancelled', 'cancelled', []]);
  assert.deepEqual([await notices(away), await notices(gone)], [[notice('away')], []]);
});

test('on time or after the last try, too: who lost only the room is told, who left the workspace is not', options, async () => {
  for (const end of [sendScheduledMessage, (id: string) => giveUpScheduledMessage(ws.orgId, id)]) {
    const [away, shut, gone] = [await ws.person('Max', 'guest'), await ws.person('Nia'), await ws.person('Oz')];
    const [room, archived] = [await ws.room('private', [gone]), await ws.room('private', [shut])];
    await hand.query('UPDATE spaces SET is_archived = true WHERE id = $1', [archived]);
    await hand.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [gone]);
    const file = await stagedFile(gone);
    const ids = [await plan(room, away, 'away', 0), await plan(archived, shut, 'shut', 0), await plan(room, gone, `gone ${marker(file)}`, 0)];
    for (const id of ids) await end(id);
    assert.deepEqual([await Promise.all(ids.map(status)), await sent(room), await sent(archived)], [Array(3).fill('cancelled'), [], []]);
    assert.deepEqual([await notices(away), await notices(shut), await notices(gone)], [[notice('away')], [notice('shut')], []]);
    assert.ok((await db.select().from(files).where(eq(files.id, file)))[0]!.staged_expires_at! < new Date(Date.now() + 89 * 86_400_000));
  }
});

test('what an earlier version left with a failed job is ended by the next start', options, async () => {
  const person = await ws.person('Kim');
  const room = await ws.room('private', [person]);
  const [late, next] = [await plan(room, person, 'late', 600), await plan(room, person, 'next', 0)];
  for (const id of [late, next]) await queue(id);
  await hand.query("UPDATE job_queue SET status = 'failed', attempts = 5, completed_at = now() WHERE org_id = $1", [ws.orgId]);
  await rehydratePendingScheduledMessages();
  await work();
  assert.deepEqual([await status(late), await status(next), await sent(room), await notices(person)], ['cancelled', 'sent', ['next'], [notice('late')]]);
});

test('who leaves a room is told of each message that is called off with it, and of no other', options, async () => {
  const [person, stays] = [await ws.person('Lea'), await ws.person('Lou')];
  const [room, elsewhere] = [await ws.room('private', [person, stays]), await ws.room('private', [person])];
  const ids = [await plan(room, person, 'one', -60), await plan(room, person, 'two', -90)];
  const others = [await plan(elsewhere, person, 'elsewhere', -60), await plan(room, stays, 'stays', -60)];
  const { showNotices } = await db.transaction((tx) => takeSeatInTx(tx, { orgId: ws.orgId, spaceId: room, userId: person }));
  showNotices();
  assert.deepEqual(await Promise.all([...ids, ...others].map(status)), ['cancelled', 'cancelled', 'pending', 'pending']);
  assert.deepEqual([await notices(person), await notices(stays)], [[notice('one'), notice('two')], []]);
});

test('who loses the room with the workspace is not told, and a notice that cannot be written keeps nobody in the room', options, async (t) => {
  const [gone, person] = [await ws.person('Mo'), await ws.person('Ned')];
  const room = await ws.room('private', [gone, person]);
  const ids = [await plan(room, gone, 'gone', -60), await plan(room, person, 'words', -60)];
  await hand.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [gone]);
  await db.transaction((tx) => takeSeatInTx(tx, { orgId: ws.orgId, spaceId: room, userId: gone }));
  await hand.query(`ALTER TABLE notifications ADD CONSTRAINT no_notice_here CHECK (user_id <> '${person}') NOT VALID`);
  t.after(() => hand.query('ALTER TABLE notifications DROP CONSTRAINT IF EXISTS no_notice_here'));
  const { removed } = await db.transaction((tx) => takeSeatInTx(tx, { orgId: ws.orgId, spaceId: room, userId: person }));
  assert.equal(removed.length, 1);
  assert.deepEqual([await Promise.all(ids.map(status)), await notices(gone), await notices(person)], [['cancelled', 'cancelled'], [], []]);
});

test('after the last try, somebody removed from the workspace at that moment is not told', options, async () => {
  const person = await ws.person('Pat');
  const id = await plan(await ws.room('private', [person]), person, 'words', 0);
  await hand.query('BEGIN');
  await hand.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [person]);
  await hand.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [person]);
  const ending = giveUpScheduledMessage(ws.orgId, id);
  await waiter();
  await hand.query('COMMIT');
  await ending;
  assert.deepEqual([await status(id), await notices(person)], ['cancelled', []]);
});

for (const hours of [-3, 3]) {
  test(`the hour is the database's when the clock here is ${Math.abs(hours)} hours ${hours < 0 ? 'behind' : 'ahead'}`, options, async (t) => {
    const person = await ws.person('Kim');
    const room = await ws.room('private', [person]);
    const [late, inTime] = [await plan(room, person, 'late', 61), await plan(room, person, 'in time', 59)];
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + hours * 3_600_000 });
    assert.deepEqual([await sendScheduledMessage(late), await sendScheduledMessage(inTime)], [false, true]);
    t.mock.timers.reset();
    assert.deepEqual([await sent(room), await notices(person)], [['in time'], [notice('late')]]);
  });
}
