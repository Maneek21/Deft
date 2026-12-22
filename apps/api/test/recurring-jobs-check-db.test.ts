import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { ensureMissingCronJobs } from '../src/workers/index.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(closeDb);

test('one idle check, one-pass repair, and one successor under concurrent repair', { skip: !safeTestDatabaseUrl() }, async (t) => {
  const jobs: [string, string][] = ['nudge-check', 'wiki-lint', 'people-graph'].map((name) => [name, randomUUID()]);
  const keys = jobs.map(([, key]) => key);
  const ours = inArray(jobQueue.cron_key, keys);
  t.after(async () => { await db.delete(jobQueue).where(ours); });
  const active = () => db.select({ key: jobQueue.cron_key, id: jobQueue.id })
    .from(jobQueue).where(and(ours, inArray(jobQueue.status, ['pending', 'running'])));
  const sent = t.mock.method(pg.Client.prototype, 'query');
  const pass = async () => {
    sent.mock.resetCalls();
    await ensureMissingCronJobs(jobs);
    return sent.mock.calls.map((call) => {
      const sql = call.arguments[0] as string | { text: string };
      return typeof sql === 'string' ? sql : sql.text;
    }).filter((sql) => !sql.startsWith('SET jit'));
  };

  await pass();
  const first = await active();
  assert.equal(first.length, jobs.length);
  const [running, removed, finished] = first;
  await db.update(jobQueue).set({ status: 'running' }).where(eq(jobQueue.id, running!.id));
  const idle = await pass();
  await db.delete(jobQueue).where(eq(jobQueue.id, removed!.id));
  const repair = await pass();
  const next = await active();
  assert.deepEqual(next.map((row) => row.key).sort(), [...keys].sort());
  assert.ok(next.some((row) => row.id === running!.id));
  await db.update(jobQueue).set({ status: 'completed' }).where(eq(jobQueue.id, finished!.id));
  await Promise.all([ensureMissingCronJobs(jobs), ensureMissingCronJobs(jobs)]);
  assert.deepEqual((await active()).map((row) => row.key).sort(), [...keys].sort());
  t.diagnostic('idle statements ' + idle.length + ', repair statements ' + repair.length);
  assert.equal(idle.length, 1);
  assert.match(idle[0]!, /^select/i);
  assert.equal(repair.length, 2);
  assert.match(repair[1]!, /on conflict do nothing/i);
});
