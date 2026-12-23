// Picture preview jobs in the worker (workers/index.ts): two are claimed at
// most, the others wait in the queue untouched, and other work keeps running.
// Run: DATABASE_URL and DEFT_TEST_DATABASE_URL set to a disposable database,
//   pnpm --filter @deft/api exec tsx --test --test-force-exit test/picture-preview-slots-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { dequeueJob, enqueue, QUEUE_NAMES } from '../src/lib/queues.js';
import { enqueuePicturePreview, PICTURE_PREVIEW_JOB } from '../src/lib/picture-preview.js';
import { _pollQueueBatchForTest } from '../src/workers/index.js';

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
