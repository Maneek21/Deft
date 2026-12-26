// The worker's part of the queue health answer through a real database
// outage: the worker reaches PostgreSQL over a local relay this test cuts.
// Run: pnpm --filter @deft/api test test/queue-upkeep-outage-db.test.ts
import assert from 'node:assert/strict';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { test } from 'node:test';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const direct = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
if (!direct) throw new Error('queue-upkeep-outage-db needs a disposable test database');

test('an outage longer than 15 s degrades the queue health answer, and it recovers', async () => {
  const target = new URL(direct);
  const open = new Set<Socket>();
  let cut = false;
  const relay = createServer((incoming) => {
    if (cut) { incoming.destroy(); return; }
    const outgoing = connect(Number(target.port || 5432), target.hostname);
    for (const [socket, other] of [[incoming, outgoing], [outgoing, incoming]] as const) {
      open.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => { open.delete(socket); other.destroy(); });
      socket.pipe(other);
    }
  });
  await new Promise<void>((resolve) => { relay.listen(0, '127.0.0.1', resolve); });
  const relayed = new URL(direct);
  relayed.hostname = '127.0.0.1';
  relayed.port = String((relay.address() as AddressInfo).port);
  process.env.DATABASE_URL = relayed.toString();

  const { sql } = await import('drizzle-orm');
  const { db, closeDb } = await import('../src/lib/db.js');
  const { getQueueHealthSnapshot, summarizeQueueHealth } = await import('../src/lib/queue-health.js');
  const { getWorkerStatus, startWorkers, stopWorkers } = await import('../src/workers/index.js');
  const until = async (what: string, ms: number, done: () => Promise<boolean>) => {
    const deadline = performance.now() + ms;
    while (!await done().catch(() => false)) {
      assert.ok(performance.now() < deadline, what);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const healthy = async () => (await getQueueHealthSnapshot(getWorkerStatus())).status === 'ok';
  try {
    await db.execute(sql`DELETE FROM job_queue`);
    await startWorkers();
    await until('healthy at first', 5_000, healthy);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const started = getWorkerStatus().lastPollAt;
    await until('the fallback look alone keeps an idle worker healthy', 12_000, async () => getWorkerStatus().lastPollAt !== started);

    cut = true;
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 16_500));
    await assert.rejects(getQueueHealthSnapshot(getWorkerStatus()), 'the aggregate itself cannot be read');
    const during = summarizeQueueHealth(undefined, getWorkerStatus());
    assert.equal(during.worker.running, true);
    assert.equal(during.worker.heartbeat_stale, true, `last answer ${during.worker.heartbeat_age_seconds} s ago`);
    assert.equal(during.status, 'degraded');

    cut = false;
    await until('healthy again', 12_000, healthy);
  } finally {
    cut = false;
    await stopWorkers({ timeoutMs: 5_000 });
    await closeDb();
    for (const socket of open) socket.destroy();
    relay.close();
  }
});
