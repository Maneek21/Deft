/**
 * Assistant replies run one per thread, and one per space for messages
 * outside a thread. A message in a thread also waits for the reply to the
 * message that started the thread. One workspace runs at most
 * AGENT_REPLIES_PER_WORKSPACE replies at once.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/agent-reply-thread-ordering-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { inArray, sql } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { AGENT_REPLIES_PER_WORKSPACE, agentRepliesPerWorkspace } from '../src/lib/agent-reply-limit.js';
import { closeDb, db } from '../src/lib/db.js';
import { completeJob, dequeueJob, deferJob, enqueue, failJob, QUEUE_NAMES, type DequeuedJob } from '../src/lib/queues.js';
import { QUEUE_WAKE_CHANNEL, parseQueueWakePayload } from '../src/lib/queue-wake.js';

const orgIds: string[] = [];
let listener: pg.Client;
let notices = 0;

before(async () => {
  listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await listener.connect();
  listener.on('notification', (message) => {
    if (parseQueueWakePayload(message.payload)?.queue === QUEUE_NAMES.AGENT_JOBS) notices += 1;
  });
  await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
});

after(async () => {
  await listener.end();
  if (orgIds.length) await db.delete(jobQueue).where(inArray(jobQueue.org_id, orgIds));
  await closeDb();
});

function newOrg(): string {
  const id = crypto.randomUUID();
  orgIds.push(id);
  return id;
}

async function ask(orgId: string, spaceId: string, parentId?: string): Promise<string> {
  const messageId = crypto.randomUUID();
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', {
    orgId, spaceId, messageId, ...(parentId ? { parentId } : {}), userId: 'u', orgName: 'Org', content: 'hi',
  }, { orgId, dedupeKey: `agent-reply:${messageId}` });
  return messageId;
}

const claim = (orgId: string) => dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId, leaseMs: 30_000 });
const finish = async (job: DequeuedJob | null) => {
  assert.ok(job);
  assert.equal(await completeJob(job.id, job.lockToken), true);
};
const messageOf = (job: DequeuedJob | null) => job?.data.messageId;

test('questions in different threads of one space are answered at the same time', async () => {
  const orgId = newOrg();
  const spaceId = crypto.randomUUID();
  const first = await ask(orgId, spaceId, crypto.randomUUID());
  const second = await ask(orgId, spaceId, crypto.randomUUID());
  const outside = await ask(orgId, spaceId);
  const jobs = [await claim(orgId), await claim(orgId), await claim(orgId)];
  assert.deepEqual(jobs.map(messageOf), [first, second, outside]);
  for (const job of jobs) await finish(job);
});

test('questions in one thread are answered one after the other, in order', async () => {
  const orgId = newOrg();
  const spaceId = crypto.randomUUID();
  const thread = crypto.randomUUID();
  const first = await ask(orgId, spaceId, thread);
  const second = await ask(orgId, spaceId, thread);
  const third = await ask(orgId, spaceId, thread);
  for (const expected of [first, second, third]) {
    const job = await claim(orgId);
    assert.equal(messageOf(job), expected);
    assert.equal(await claim(orgId), null, 'the next one waits');
    await finish(job);
  }
});

test('a message in a thread waits for the reply to the message that started it', async () => {
  const orgId = newOrg();
  const spaceId = crypto.randomUUID();
  const root = await ask(orgId, spaceId);
  const followUp = await ask(orgId, spaceId, root);
  const other = await ask(orgId, spaceId, crypto.randomUUID());
  const running = await claim(orgId);
  assert.equal(messageOf(running), root);
  const parallel = await claim(orgId);
  assert.equal(messageOf(parallel), other, 'another thread goes ahead');
  assert.equal(await claim(orgId), null, 'the follow-up waits for its thread to have an answer');
  await finish(running);
  const next = await claim(orgId);
  assert.equal(messageOf(next), followUp);
  await finish(next);
  await finish(parallel);
});

test('a follow-up waits while the question that started its thread is itself waiting', async () => {
  const orgId = newOrg();
  const spaceId = crypto.randomUUID();
  const one = await ask(orgId, spaceId);
  const two = await ask(orgId, spaceId);
  const followUp = await ask(orgId, spaceId, two);
  const running = await claim(orgId);
  assert.equal(messageOf(running), one);
  assert.equal(await claim(orgId), null, 'neither the second question nor its follow-up runs yet');
  await finish(running);
  const second = await claim(orgId);
  assert.equal(messageOf(second), two);
  assert.equal(await claim(orgId), null);
  await finish(second);
  const last = await claim(orgId);
  assert.equal(messageOf(last), followUp);
  await finish(last);
});

test('a retry of the question that started a thread waits for a running follow-up', async () => {
  const orgId = newOrg();
  const spaceId = crypto.randomUUID();
  const root = await ask(orgId, spaceId);
  await db.execute(sql`UPDATE job_queue SET run_at = now() + interval '1 hour' WHERE org_id = ${orgId}`);
  const followUp = await ask(orgId, spaceId, root);
  const running = await claim(orgId);
  assert.equal(messageOf(running), followUp);
  await db.execute(sql`UPDATE job_queue SET run_at = now() WHERE org_id = ${orgId} AND status = 'pending'`);
  assert.equal(await claim(orgId), null);
  await finish(running);
  await finish(await claim(orgId));
});

test('one workspace never runs more than its limit, and another workspace is not held back', async () => {
  const orgId = newOrg();
  const other = newOrg();
  const spaceId = crypto.randomUUID();
  const limit = AGENT_REPLIES_PER_WORKSPACE;
  for (let i = 0; i < limit; i += 1) await ask(orgId, spaceId, crypto.randomUUID());
  const waiting = await ask(orgId, crypto.randomUUID());
  const elsewhere = await ask(other, crypto.randomUUID());
  const jobs: Array<DequeuedJob | null> = [];
  for (let i = 0; i < limit; i += 1) jobs.push(await claim(orgId));
  assert.equal(jobs.filter(Boolean).length, limit);
  assert.equal(await claim(orgId), null, 'the workspace is at its limit, whichever space asks');
  const otherJob = await claim(other);
  assert.equal(messageOf(otherJob), elsewhere);
  await finish(jobs.pop()!);
  const next = await claim(orgId);
  assert.equal(messageOf(next), waiting, 'a finished reply makes room');
  for (const job of [...jobs, next, otherJob]) await finish(job);
});

test('a reply that stops while the workspace is at its limit wakes one waiting in another space', async () => {
  const settle: Array<(job: DequeuedJob) => Promise<boolean>> = [
    (job) => completeJob(job.id, job.lockToken),
    (job) => failJob(job.id, job.lockToken, 'x', { terminal: true }),
    (job) => deferJob(job.id, job.lockToken, 'x', 60_000),
  ];
  for (const stop of settle) {
    const orgId = newOrg();
    for (let i = 0; i < AGENT_REPLIES_PER_WORKSPACE; i += 1) await ask(orgId, crypto.randomUUID());
    await ask(orgId, crypto.randomUUID());
    const jobs: DequeuedJob[] = [];
    for (let job = await claim(orgId); job; job = await claim(orgId)) jobs.push(job);
    assert.equal(jobs.length, AGENT_REPLIES_PER_WORKSPACE);
    await listener.query('SELECT 1');
    await delay(100);
    notices = 0;
    assert.equal(await stop(jobs.pop()!), true);
    for (let i = 0; i < 100 && notices === 0; i += 1) await delay(10);
    assert.ok(notices >= 1, 'woken without waiting for the next poll');
    const next = await claim(orgId);
    assert.ok(next);
    await finish(next);
    for (const job of jobs) await finish(job);
  }
});

test('the workspace limit leaves one worker slot for other work', () => {
  assert.equal(agentRepliesPerWorkspace(undefined), 4);
  assert.equal(agentRepliesPerWorkspace('10'), 9);
  assert.equal(agentRepliesPerWorkspace('2'), 1);
  assert.equal(agentRepliesPerWorkspace('1'), 1);
  assert.equal(agentRepliesPerWorkspace('0'), 1);
  assert.equal(agentRepliesPerWorkspace('many'), 4);
});
