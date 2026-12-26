/**
 * Assistant replies run one per thread, and one per space for messages
 * outside a thread. A message in a thread also waits for the reply to the
 * message that started the thread. One workspace runs at most
 * AGENT_REPLIES_PER_WORKSPACE replies at once.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/agent-reply-thread-ordering-db.test.ts
 */
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { inArray, sql, type SQL } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { AGENT_REPLIES_PER_WORKSPACE, agentRepliesPerWorkspace } from '../src/lib/agent-reply-limit.js';
import { closeDb, db } from '../src/lib/db.js';
import { completeJob, dequeueJob, deferJob, enqueue, failJob, QUEUE_NAMES, type DequeuedJob } from '../src/lib/queues.js';
import { QUEUE_WAKE_CHANNEL, parseQueueWakePayload } from '../src/lib/queue-wake.js';

const orgIds: string[] = [];
let listener: pg.Client;
let notices = 0;
/** Those that say a job is due on receipt. */
let dueNow = 0;

before(async () => {
  listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await listener.connect();
  listener.on('notification', (message) => {
    const wake = parseQueueWakePayload(message.payload);
    if (wake?.queue !== QUEUE_NAMES.AGENT_JOBS) return;
    notices += 1;
    if (wake.dueNow) dueNow += 1;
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

async function ask(orgId: string, spaceId: string, parentId?: string | null): Promise<string> {
  const messageId = crypto.randomUUID();
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', {
    orgId, spaceId, messageId, ...(parentId === undefined ? {} : { parentId }), userId: 'u', orgName: 'Org', content: 'hi',
  }, { orgId, dedupeKey: `agent-reply:${messageId}` });
  return messageId;
}

const claim = (orgId: string) => dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId, leaseMs: 30_000 });
const finish = async (job: DequeuedJob | null) => {
  assert.ok(job);
  assert.equal(await completeJob(job.id, job.lockToken), true);
};
const messageOf = (job: DequeuedJob | null) => job?.data.messageId;

/** Start counting notices from here, once every earlier one has arrived. */
async function resetNotices(): Promise<void> {
  await listener.query('SELECT 1');
  await delay(100);
  notices = 0;
}
async function noticed(): Promise<boolean> {
  for (let i = 0; i < 100 && notices === 0; i += 1) await delay(10);
  return notices > 0;
}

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
    await resetNotices();
    assert.equal(await stop(jobs.pop()!), true);
    assert.ok(await noticed(), 'woken without waiting for the next poll');
    const next = await claim(orgId);
    assert.ok(next);
    await finish(next);
    for (const job of jobs) await finish(job);
  }
});

test('a message with a null, missing or empty parentId is outside a thread', async () => {
  const outside: Array<string | null | undefined> = [null, undefined, ''];
  for (const one of outside) {
    for (const two of outside) {
      const orgId = newOrg();
      const spaceId = crypto.randomUUID();
      const first = await ask(orgId, spaceId, one);
      const second = await ask(orgId, spaceId, two);
      const threaded = await ask(orgId, spaceId, crypto.randomUUID());
      const running = await claim(orgId);
      assert.equal(messageOf(running), first);
      const parallel = await claim(orgId);
      assert.equal(messageOf(parallel), threaded, `${JSON.stringify(two)} waits for ${JSON.stringify(one)}; a thread does not`);
      assert.equal(await claim(orgId), null);
      await finish(running);
      const next = await claim(orgId);
      assert.equal(messageOf(next), second);
      await finish(next);
      await finish(parallel);
    }
  }
});

test('a reply that fails and will be retried wakes one waiting in another room at the limit', async () => {
  const orgId = newOrg();
  for (let i = 0; i < AGENT_REPLIES_PER_WORKSPACE; i += 1) await ask(orgId, crypto.randomUUID());
  const waiting = await ask(orgId, crypto.randomUUID());
  const jobs: DequeuedJob[] = [];
  for (let job = await claim(orgId); job; job = await claim(orgId)) jobs.push(job);
  assert.equal(jobs.length, AGENT_REPLIES_PER_WORKSPACE);
  await resetNotices();
  dueNow = 0;
  const failing = jobs.pop()!;
  assert.equal(await failJob(failing.id, failing.lockToken, 'x'), true);
  assert.ok(await noticed());
  await delay(100);
  assert.equal(dueNow, 1, 'one notice due now, besides the one for its own later retry');
  const next = await claim(orgId);
  assert.equal(messageOf(next), waiting);
  await finish(next);
  for (const job of jobs) await finish(job);
});

test('a reply that ends while another claim is not yet committed still wakes a waiting reply', async () => {
  const orgId = newOrg();
  for (let i = 0; i < AGENT_REPLIES_PER_WORKSPACE; i += 1) await ask(orgId, crypto.randomUUID());
  const taken = await ask(orgId, crypto.randomUUID());
  const waiting = await ask(orgId, crypto.randomUUID());
  const jobs: DequeuedJob[] = [];
  for (let job = await claim(orgId); job; job = await claim(orgId)) jobs.push(job);
  await finish(jobs.pop()!);

  // A claim takes the free place, but has not committed when the next reply ends.
  const claiming = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await claiming.connect();
  try {
    await claiming.query('BEGIN');
    await claiming.query(`UPDATE job_queue SET status = 'running', lock_token = 'claiming', lock_expires_at = now() + interval '30 seconds'
      WHERE org_id = $1 AND data->>'messageId' = $2`, [orgId, taken]);
    await resetNotices();
    await finish(jobs.pop()!);
    assert.ok(await noticed(), 'the ending reply saw fewer than the limit running, and still sends its notice');
    await claiming.query('COMMIT');
  } finally {
    await claiming.end();
  }
  const next = await claim(orgId);
  assert.equal(messageOf(next), waiting);
  await finish(next);
  for (const job of jobs) await finish(job);
});

test('a reply that ends sends no notice when no due reply of its workspace waits', async () => {
  const orgId = newOrg();
  const other = newOrg();
  await ask(orgId, crypto.randomUUID());
  const running = await claim(orgId);
  await ask(other, crypto.randomUUID());
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'employee-trigger', { orgId }, { orgId });
  await ask(orgId, crypto.randomUUID());
  await db.execute(sql`UPDATE job_queue SET run_at = now() + interval '1 hour'
    WHERE org_id = ${orgId} AND status = 'pending' AND name = 'agent-reply'`);
  await resetNotices();
  await finish(running);
  await delay(300);
  assert.equal(notices, 0);
});

test('the workspaces at their limit are worked out once per claim, not once per waiting reply', async () => {
  const orgId = newOrg();
  for (let i = 0; i < AGENT_REPLIES_PER_WORKSPACE; i += 1) await ask(orgId, crypto.randomUUID());
  const jobs: DequeuedJob[] = [];
  for (let job = await claim(orgId); job; job = await claim(orgId)) jobs.push(job);
  for (let i = 0; i < 20; i += 1) await ask(orgId, crypto.randomUUID());
  // The claim's own statement, explained: every part that reads the queue runs at most once.
  const execute = db.execute.bind(db);
  let plan = '';
  const spy = mock.method(db, 'execute', async (query: SQL) => {
    const explained = await execute(sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${query}`);
    plan = (explained.rows as Array<Record<string, string>>).map((line) => line['QUERY PLAN']).join('\n');
    return { rows: [] };
  });
  try {
    await claim(orgId);
  } finally {
    spy.mock.restore();
  }
  const scans = [...plan.matchAll(/Scan .*on job_queue.*loops=(\d+)/g)].map((match) => Number(match[1]));
  assert.ok(scans.length >= 2, plan);
  assert.ok(scans.every((loops) => loops <= 1), plan);
  for (const job of jobs) await finish(job);
});

test('the workspace limit leaves one worker slot for other work', () => {
  assert.equal(agentRepliesPerWorkspace(undefined), 4);
  assert.equal(agentRepliesPerWorkspace('10'), 9);
  assert.equal(agentRepliesPerWorkspace('2'), 1);
  assert.equal(agentRepliesPerWorkspace('1'), 1);
  assert.equal(agentRepliesPerWorkspace('0'), 1);
  assert.equal(agentRepliesPerWorkspace('many'), 4);
});
