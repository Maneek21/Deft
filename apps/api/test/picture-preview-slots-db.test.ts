// Picture preview jobs in the worker (workers/index.ts): two are claimed at
// most and never for the last free slot, the others wait in the queue
// untouched, and other work keeps running.
// Run: DATABASE_URL and DEFT_TEST_DATABASE_URL set to a disposable database,
//   pnpm --filter @deft/api exec tsx --test --test-force-exit test/picture-preview-slots-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { dequeueJob, enqueue, QUEUE_NAMES } from '../src/lib/queues.js';
import { enqueuePicturePreview, PICTURE_PREVIEW_JOB } from '../src/lib/picture-preview.js';
import { _pollQueueBatchForTest, _resetPreviewTurnForTest, getWorkerStatus } from '../src/workers/index.js';

const target = process.env.DEFT_TEST_DATABASE_URL ?? '';
const safe = target !== '' && process.env.DATABASE_URL === target;
const skip = !safe && 'DEFT_TEST_DATABASE_URL must be the disposable DATABASE_URL';
const org = `pps-${randomUUID()}`;
const QUEUE = QUEUE_NAMES.AGENT_JOBS;

// Agent jobs that other test files left waiting stand aside, so the slots here are for these jobs alone.
const ASIDE = `aside:${org}`;
before(async () => {
  if (safe) await db.execute(sql`UPDATE job_queue SET queue = ${ASIDE} WHERE queue = ${QUEUE} AND status = 'pending'`);
});

beforeEach(() => _resetPreviewTurnForTest());

after(async () => {
  if (safe) await db.execute(sql`UPDATE job_queue SET queue = ${QUEUE} WHERE queue = ${ASIDE}`);
  if (safe) await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
  await closeDb();
});

const rows = async () => (await db.execute(sql`SELECT name, status, attempts, data->>'file_id' AS file_id FROM job_queue
  WHERE org_id = ${org} ORDER BY created_at, id`)).rows as Array<{ name: string; status: string; attempts: number; file_id: string | null }>;

async function eventually(check: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

test('a claim can leave one kind of job out', { skip }, async () => {
  await enqueuePicturePreview(org, 'left-out');
  assert.equal(await dequeueJob(QUEUE, { orgId: org, exceptJobName: PICTURE_PREVIEW_JOB }), null);
  assert.deepEqual((await rows()).map((row) => [row.status, row.attempts]), [['pending', 0]]);
  assert.equal((await dequeueJob(QUEUE, { orgId: org, exceptJobName: 'embed-content' }))?.data.file_id, 'left-out');
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
});

test('two previews at most are claimed; the rest wait untouched, other jobs run, and a finished one lets the next in', { skip }, async () => {
  const running = new Map<string, () => void>();
  const others: string[] = [];
  let most = 0;
  const overrides = { resolveHandler: async (_queue: string, name: string) => async (job: { data: Record<string, unknown>; orgId?: string | null }) => {
    if (job.orgId !== org) return;
    if (name !== PICTURE_PREVIEW_JOB) { others.push(String(job.data.n)); return; }
    await new Promise<void>((resolve) => {
      running.set(String(job.data.file_id), resolve);
      most = Math.max(most, running.size);
    });
    running.delete(String(job.data.file_id));
  } };
  try {
    for (let i = 0; i < 6; i += 1) await enqueuePicturePreview(org, `picture-${i}`);
    for (let turn = 0; turn < 3; turn += 1) {
      await enqueue(QUEUE, 'embed-content', { n: turn }, { orgId: org });
      const poll = _pollQueueBatchForTest(QUEUE, overrides);
      await eventually(() => running.size === 2 && others.length === turn + 1, 'two previews and the other job did not run together');
      assert.deepEqual([...running.keys()].sort(), [`picture-${turn * 2}`, `picture-${turn * 2 + 1}`], 'oldest first');
      const waiting = (await rows()).filter((row) => row.status === 'pending');
      assert.equal(waiting.length, 4 - turn * 2);
      assert.ok(waiting.every((row) => Number(row.attempts) === 0), 'the waiting ones stay as they are');
      for (const finish of running.values()) finish();
      // The poll says work may be waiting, so the worker polls again as soon as a slot is free.
      assert.equal(await poll, true);
    }
    assert.equal(most, 2);
    assert.ok((await rows()).every((row) => row.status === 'completed' && Number(row.attempts) === 1));
  } finally {
    for (const finish of running.values()) finish();
  }
});

/** Jobs of this file run until they are let go; `seen` keeps every start, in order. */
function heldJobs() {
  const running = new Map<string, () => void>();
  const seen: string[] = [];
  const overrides = { resolveHandler: async (_queue: string, name: string) => async (job: { data: Record<string, unknown>; orgId?: string | null }) => {
    if (job.orgId !== org) return;
    const key = `${name}:${String(job.data.file_id ?? job.data.n)}`;
    seen.push(key);
    await new Promise<void>((resolve) => { running.set(key, resolve); });
    running.delete(key);
  } };
  const names = () => [...running.keys()].sort();
  const finish = () => { for (const end of running.values()) end(); };
  const finishOne = (key: string) => running.get(key)!();
  return { seen, overrides, names, finish, finishOne };
}

test('four replies of one workspace and another job run while previews queued before them wait; then the previews run', { skip }, async () => {
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
  const held = heldJobs();
  try {
    for (let i = 0; i < 4; i += 1) await enqueuePicturePreview(org, `early-${i}`);
    await enqueue(QUEUE, 'embed-content', { n: 'other' }, { orgId: org });
    for (let i = 0; i < 4; i += 1) {
      await enqueue(QUEUE, 'agent-reply', { n: i, spaceId: 'space', messageId: `message-${i}`, parentId: `thread-${i}` }, { orgId: org });
    }
    const first = _pollQueueBatchForTest(QUEUE, held.overrides);
    await eventually(() => held.names().length === 5, 'five jobs did not run together');
    assert.deepEqual(held.names(), ['agent-reply:0', 'agent-reply:1', 'agent-reply:2', 'agent-reply:3', 'embed-content:other']);
    const waiting = (await rows()).filter((row) => row.name === PICTURE_PREVIEW_JOB);
    assert.deepEqual(waiting.map((row) => [row.status, Number(row.attempts)]), Array.from({ length: 4 }, () => ['pending', 0]));
    held.finish();
    assert.equal(await first, true);
    for (const pair of [[0, 1], [2, 3]]) {
      const poll = _pollQueueBatchForTest(QUEUE, held.overrides);
      await eventually(() => held.names().length === 2, 'two previews did not run together');
      assert.deepEqual(held.names(), pair.map((i) => `${PICTURE_PREVIEW_JOB}:early-${i}`));
      held.finish();
      assert.equal(await poll, true);
    }
    assert.equal(held.seen.length, 9, 'each job ran once');
    assert.ok((await rows()).every((row) => row.status === 'completed' && Number(row.attempts) === 1));
  } finally {
    held.finish();
  }
});

test('with other jobs in four slots a preview waits, and it runs once they end', { skip }, async () => {
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
  const held = heldJobs();
  try {
    for (let i = 0; i < 4; i += 1) await enqueue(QUEUE, 'embed-content', { n: i }, { orgId: org });
    await enqueuePicturePreview(org, 'late');
    const first = _pollQueueBatchForTest(QUEUE, held.overrides);
    await eventually(() => held.names().length >= 4, 'the four other jobs did not run together');
    held.finish();
    // The poll left the preview out and says so: a freed slot polls again.
    assert.equal(await first, true);
    assert.deepEqual([...held.seen].sort(), ['embed-content:0', 'embed-content:1', 'embed-content:2', 'embed-content:3']);
    assert.deepEqual((await rows()).filter((row) => row.name === PICTURE_PREVIEW_JOB).map((row) => [row.status, Number(row.attempts)]), [['pending', 0]]);
    const next = _pollQueueBatchForTest(QUEUE, held.overrides);
    await eventually(() => held.names().length === 1, 'the preview did not run');
    assert.deepEqual(held.names(), [`${PICTURE_PREVIEW_JOB}:late`]);
    held.finish();
    await next;
    assert.ok((await rows()).every((row) => row.status === 'completed' && Number(row.attempts) === 1));
  } finally {
    held.finish();
  }
});

for (const withPreview of [true, false]) {
  test(withPreview
    ? 'while one workspace keeps four replies going, a waiting preview gets the next slot that frees, then the next reply runs'
    : 'with no preview waiting, each reply that ends is followed by the next one', { skip }, async () => {
    await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
    const held = heldJobs();
    const preview = `${PICTURE_PREVIEW_JOB}:waiting`;
    const replies = (...ids: number[]) => ids.map((id) => `agent-reply:${id}`);
    const poll = () => _pollQueueBatchForTest(QUEUE, held.overrides, { backgroundDispatch: true });
    const settled = (count: number) => eventually(() => getWorkerStatus().inFlight === count, `not ${count} slots in use`);
    const running = async (names: string[]) => {
      await eventually(() => held.names().length === names.length, `not ${names.length} jobs running: ${held.names().join()}`);
      assert.deepEqual(held.names(), [...names].sort());
      assert.equal(getWorkerStatus().inFlight, names.length, 'nothing else was claimed');
    };
    try {
      for (let i = 0; i < 7; i += 1) {
        await enqueue(QUEUE, 'agent-reply', { n: i, spaceId: 'space', messageId: `message-${i}`, parentId: `thread-${i}` }, { orgId: org });
      }
      if (withPreview) await enqueuePicturePreview(org, 'waiting');
      // Four replies run; the fifth slot stays empty, also with a preview waiting.
      assert.equal(await poll(), true);
      await running(replies(0, 1, 2, 3));

      held.finishOne('agent-reply:0');
      await settled(3);
      assert.equal(await poll(), true);
      await running([...replies(1, 2, 3, 4), ...(withPreview ? [preview] : [])]);
      if (withPreview) {
        const { rows: [order] } = await db.execute(sql`SELECT
          (SELECT started_at FROM job_queue WHERE org_id = ${org} AND name = ${PICTURE_PREVIEW_JOB})
          < (SELECT started_at FROM job_queue WHERE org_id = ${org} AND name = 'agent-reply' AND data->>'n' = '4') AS preview_first`);
        assert.equal(order!.preview_first, true, 'the preview was claimed before the next reply');
        held.finishOne(preview);
        await settled(4);
      }

      held.finishOne('agent-reply:1');
      await settled(3);
      assert.equal(await poll(), true);
      await running(replies(2, 3, 4, 5));
      held.finish();
      await settled(0);
      await poll();
      await running(replies(6));
      held.finish();
      await settled(0);
      assert.ok((await rows()).every((row) => row.status === 'completed' && Number(row.attempts) === 1));
    } finally {
      held.finish();
      await settled(0);
    }
  });
}
