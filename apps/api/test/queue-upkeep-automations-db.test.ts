// The App automation scan runs while there is an automation to scan: its
// chain ends when there is none, and the upkeep tick starts it again.
// Run: pnpm --filter @deft/api test test/queue-upkeep-automations-db.test.ts
import './fixtures/app-run-enabled-env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { APP_AUTOMATION_SCAN_CRON, APP_AUTOMATION_SCAN_JOB } from '../src/lib/app-automation-scan-progress.js';
import { stopAppRunMaintenance } from '../src/lib/app-run-maintenance.js';
import { ensureCronJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { _processDequeuedJobForTest, _runUpkeepForTest } from '../src/workers/index.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('queue-upkeep-automations-db needs a disposable test database');

const fire = randomUUID();
before(async () => { await db.execute(sql`DELETE FROM job_queue`); });
after(async () => {
  await replica(`DELETE FROM app_automation_fires WHERE id = $1`, [fire]);
  await db.execute(sql`DELETE FROM job_queue`);
  await stopAppRunMaintenance();
  await closeDb();
});

/** Without foreign keys: this test does not build the App the fire belongs to. */
async function replica(text: string, values: unknown[]) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query(text, values);
  } finally { await client.end(); }
}

const queued = async () => (await db.execute<{ in_ms: number }>(sql`
  SELECT (extract(epoch FROM run_at - now()::timestamp) * 1000)::float8 AS in_ms FROM job_queue
  WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status = 'pending'`)).rows[0]?.in_ms;

async function runScan(handler: () => Promise<void> = async () => undefined) {
  const { rows: [job] } = await db.execute<{ id: string; lock_token: string }>(sql`UPDATE job_queue SET status = 'running', attempts = 1,
    lock_token = ${randomUUID()}, lock_expires_at = now() + interval '1 minute'
    WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status = 'pending' RETURNING id, lock_token`);
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, {
    id: job!.id, name: APP_AUTOMATION_SCAN_JOB, data: {}, attempts: 1, cronKey: APP_AUTOMATION_SCAN_CRON, lockedBy: 'test',
    lockToken: job!.lock_token, lockExpiresAt: new Date(Date.now() + 60_000),
  }, { resolveHandler: async () => handler });
}

test('the scan stops with nothing to scan, and an unsettled fire brings it back within a minute of the last one', async () => {
  await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, APP_AUTOMATION_SCAN_JOB, APP_AUTOMATION_SCAN_CRON);
  await runScan();
  assert.equal(await queued(), undefined, 'nothing to scan: no successor');
  await _runUpkeepForTest();
  assert.equal(await queued(), undefined);

  await replica(`INSERT INTO app_automation_fires (id, org_id, definition_id, definition_epoch, logical_local_date, local_time, timezone,
    fire_identity, resolved_at_utc, state) VALUES ($1, 'none', 'none', 1, '2026-01-02', '09:00', 'UTC', $2, now(), 'pending')`,
  [fire, `sha256:${fire.replaceAll('-', '').padEnd(64, '0')}`]);
  await _runUpkeepForTest();
  const back = await queued();
  assert.ok(back !== undefined && back > 50_000 && back <= 60_001, `a minute after the last scan: ${back} ms`);

  await runScan();
  assert.notEqual(await queued(), undefined, 'with work left the scan queues its successor');
});

test('a scan that failed keeps its chain even with nothing to scan', async () => {
  await replica(`DELETE FROM app_automation_fires WHERE id = $1`, [fire]);
  await runScan(async () => { throw new Error('scan failed'); });
  assert.notEqual(await queued(), undefined);
});

test('a scan keeps its chain while the automation tables are locked', async () => {
  await db.execute(sql`DELETE FROM job_queue`);
  await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, APP_AUTOMATION_SCAN_JOB, APP_AUTOMATION_SCAN_CRON);
  const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await locker.connect();
  try {
    await locker.query('BEGIN; LOCK TABLE app_automation_fires IN ACCESS EXCLUSIVE MODE');
    await runScan();
    assert.notEqual(await queued(), undefined);
  } finally { await locker.query('ROLLBACK'); await locker.end(); }
});
