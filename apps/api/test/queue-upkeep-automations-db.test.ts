// The App automation scan runs while there is an automation to scan: its
// chain ends when there is none, and the upkeep tick starts it again. Also
// what the upkeep read says with App Runs on.
// Run: pnpm --filter @deft/api test test/queue-upkeep-automations-db.test.ts
import './fixtures/app-run-enabled-env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { APP_AUTOMATION_SCAN_CRON, APP_AUTOMATION_SCAN_JOB, initialAppAutomationScanProgress, saveAppAutomationScanProgress,
  type AppAutomationScanProgress } from '../src/lib/app-automation-scan-progress.js';
import { stopAppRunMaintenance } from '../src/lib/app-run-maintenance.js';
import { ensureCronJob, QUEUE_NAMES } from '../src/lib/queues.js';
import { _processDequeuedJobForTest, _runUpkeepForTest } from '../src/workers/index.js';
import { checkUpkeep } from '../src/workers/upkeep-check.js';
import { insertBareRow } from './fixtures/bare-row.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('queue-upkeep-automations-db needs a disposable test database');

const fire = randomUUID();
before(async () => { await db.execute(sql`DELETE FROM job_queue`); });
after(async () => {
  await deleteFire();
  await db.execute(sql`DELETE FROM job_queue`);
  await stopAppRunMaintenance();
  await closeDb();
});

/** Without foreign keys: this test does not build the App the fire belongs to. */
async function replica(text: string, values: unknown[]) {
  await withoutForeignKeys((client) => client.query(text, values));
}
async function withoutForeignKeys(work: (client: pg.Client) => Promise<unknown>) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await work(client);
  } finally { await client.end(); }
}

const queued = async () => (await db.execute<{ in_ms: number }>(sql`
  SELECT (extract(epoch FROM run_at - now()::timestamp) * 1000)::float8 AS in_ms FROM job_queue
  WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status = 'pending'`)).rows[0]?.in_ms;

const insertFire = () => replica(`INSERT INTO app_automation_fires (id, org_id, definition_id, definition_epoch, logical_local_date, local_time, timezone,
    fire_identity, resolved_at_utc, state) VALUES ($1, 'none', 'none', 1, '2026-01-02', '09:00', 'UTC', $2, now(), 'pending')`,
[fire, `sha256:${fire.replaceAll('-', '').padEnd(64, '0')}`]);
const deleteFire = () => replica(`DELETE FROM app_automation_fires WHERE id = $1`, [fire]);
const look = () => checkUpkeep({ cron: [], dedupe: [] });
const wholePass: AppAutomationScanProgress = { ...initialAppAutomationScanProgress(), complete: true };
const partialPass: AppAutomationScanProgress = { ...initialAppAutomationScanProgress(),
  definitions: { done: false, after: { organization_id: 'z', definition_id: 'z' }, partial: null }, fires: { done: true, after: null } };

/** Runs the pending scan: it saves this progress, or fails. */
async function runScan(progress: AppAutomationScanProgress | 'fails' = wholePass) {
  const { rows: [job] } = await db.execute<{ id: string; lock_token: string }>(sql`UPDATE job_queue SET status = 'running', attempts = 1,
    lock_token = ${randomUUID()}, lock_expires_at = now() + interval '1 minute'
    WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status = 'pending' RETURNING id, lock_token`);
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, {
    id: job!.id, name: APP_AUTOMATION_SCAN_JOB, data: {}, attempts: 1, cronKey: APP_AUTOMATION_SCAN_CRON, lockedBy: 'test',
    lockToken: job!.lock_token, lockExpiresAt: new Date(Date.now() + 60_000),
  }, { resolveHandler: async () => async () => {
    if (progress === 'fails') throw new Error('scan failed');
    await saveAppAutomationScanProgress({ id: job!.id, lockToken: job!.lock_token }, progress);
  } });
}

test('the scan stops with nothing to scan, and an unsettled fire brings it back within a minute of the last one', async () => {
  await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, APP_AUTOMATION_SCAN_JOB, APP_AUTOMATION_SCAN_CRON);
  await runScan();
  assert.equal(await queued(), undefined, 'nothing to scan: no successor');
  await _runUpkeepForTest();
  assert.equal(await queued(), undefined);

  await insertFire();
  await _runUpkeepForTest();
  const back = await queued();
  assert.ok(back !== undefined && back > 50_000 && back <= 60_001, `a minute after the last scan: ${back} ms`);

  await runScan();
  assert.notEqual(await queued(), undefined, 'with work left the scan queues its successor');
});

test('a scan that failed keeps its chain even with nothing to scan', async () => {
  await deleteFire();
  await runScan('fails');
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

const progressQueued = async () => (await db.execute<{ progress: unknown }>(sql`SELECT data->'automation_scan' AS progress FROM job_queue
  WHERE cron_key = ${APP_AUTOMATION_SCAN_CRON} AND status = 'pending'`)).rows[0]?.progress;

test('a scan that did not finish its pass is followed by one that does, even with nothing left to scan', async () => {
  await db.execute(sql`DELETE FROM job_queue`);
  await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, APP_AUTOMATION_SCAN_JOB, APP_AUTOMATION_SCAN_CRON);
  await runScan(partialPass);
  assert.deepEqual(await progressQueued(), partialPass);
  assert.ok((await queued())! <= 0, 'at once');
  await runScan({ ...partialPass, complete: true });
  assert.equal(await queued(), undefined);
  await insertFire();
  try {
    await _runUpkeepForTest();
    assert.deepEqual(await progressQueued(), { ...partialPass, complete: true }, 'a finished pass: the next one loads from the beginning');
  } finally { await deleteFire(); }
});

test('a scan lost with its worker is queued again in the tick that fails it', async () => {
  for (const work of [true, false]) {
    await db.execute(sql`DELETE FROM job_queue`);
    if (work) await insertFire();
    const lost = randomUUID();
    await db.execute(sql`INSERT INTO job_queue (id, queue, name, data, status, attempts, max_attempts, run_at, cron_key, lock_token, lock_expires_at)
      VALUES (${lost}, ${QUEUE_NAMES.SCHEDULED_JOBS}, ${APP_AUTOMATION_SCAN_JOB}, ${JSON.stringify({ automation_scan: partialPass })}::jsonb,
        'running', 2, 2, now(), ${APP_AUTOMATION_SCAN_CRON}, 'gone', now() - interval '1 second')`);
    await _runUpkeepForTest();
    const { rows: [row] } = await db.execute<{ status: string }>(sql`SELECT status FROM job_queue WHERE id = ${lost}`);
    assert.equal(row!.status, 'failed');
    assert.notEqual(await queued(), undefined, work ? 'with a fire to settle' : 'its pass is not finished');
    if (work) await deleteFire();
  }
});

test('a definition keeps the scan running only within its validity window, and is picked up when that opens', async () => {
  await db.execute(sql`DELETE FROM job_queue`);
  const id = randomUUID();
  const iso = (inMs: number) => new Date(Date.now() + inMs).toISOString();
  const valid = async (from: number, until: number) => {
    await replica(`DELETE FROM app_automation_definitions WHERE id = $1`, [id]);
    const ref = JSON.stringify({ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module' } });
    const opens = iso(from); // read once: the table wants both dates to be the same
    await withoutForeignKeys((client) => insertBareRow(client, 'app_automation_definitions', { id, org_id: 'none', state: 'active',
      provider_kind: 'mcp', placement_resource_ref: ref, selected_resource_ref: ref, schedule_kind: 'daily_local_time', local_time: '09:00',
      timezone: 'UTC', misfire_policy: 'catch_up_within_15m', policy_version: '1',
      valid_from: opens, approved_at: opens, valid_until: iso(until) }));
  };
  try {
    await valid(-120_000, -60_000);
    assert.equal((await look()).automations, false, 'its window ended');
    await valid(-60_000, 60_000);
    assert.equal((await look()).automations, true, 'within it');
    await valid(1_500, 60_000);
    await _runUpkeepForTest();
    assert.equal(await queued(), undefined, 'not open yet');
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await _runUpkeepForTest();
    const back = await queued();
    assert.ok(back !== undefined && back <= 60_001, `${back} ms`);
  } finally { await replica(`DELETE FROM app_automation_definitions WHERE id = $1`, [id]); }
});

const hmac = `hmac-sha256:${'0'.repeat(64)}`;
const bareRun = (client: pg.Client, id: string, state: string) => insertBareRow(client, 'app_runs', { id, root_run_id: id, org_id: 'none', state,
  contract_version: 'deft.app_run.v1', origin_kind: 'core', initiating_actor_type: 'human', execution_actor_type: 'human', provider_kind: 'mcp',
  risk_class: 'read', review_requirement: 'policy', review_scope: 'per_invocation', retry_class: 'safe', retention_class: 'standard',
  idempotency_fingerprint: hmac, input_fingerprint: hmac, ...Object.fromEntries(['input', 'result', 'idempotency']
    .map((name) => [`${name}_expires_at`, '2100-01-01T00:00:00Z'])) });

test('an App Run attempt is due once its lease has ended', async () => {
  const id = randomUUID();
  await withoutForeignKeys(async (client) => {
    try {
      await bareRun(client, id, 'running');
      await insertBareRow(client, 'app_run_attempts', { id, org_id: 'none', run_id: id, state: 'claimed', claim_owner: 'gone', claim_token: 'gone',
        claimed_at: new Date().toISOString(), lease_expires_at: new Date(Date.now() + 60_000).toISOString() });
      assert.equal((await look()).appRuns, false, 'its worker still holds it');
      await client.query(`UPDATE app_run_attempts SET lease_expires_at = $2 WHERE id = $1`, [id, new Date(Date.now() - 1_000).toISOString()]);
      assert.equal((await look()).appRuns, true);
    } finally {
      await client.query('DELETE FROM app_run_attempts WHERE id = $1', [id]);
      await client.query('DELETE FROM app_runs WHERE id = $1', [id]);
    }
  });
});

test('a public cancellation is due once its Run has ended and it is not settled', async () => {
  const id = randomUUID();
  const digest = `sha256:${'0'.repeat(64)}`;
  await withoutForeignKeys(async (client) => {
    try {
      await bareRun(client, id, 'running');
      await insertBareRow(client, 'app_public_cancellations', { id, org_id: 'none', state: 'cancel_run_pending' });
      await insertBareRow(client, 'app_public_cancellation_selections', { id, org_id: 'none', cancellation_id: id, cancel_run_id: id,
        historical_create_pin: JSON.stringify({ app_version_id: id, grant_snapshot_id: id, package_digest: digest, grant_snapshot_digest: digest }) });
      assert.equal((await look()).appRuns, false, 'its Run still works');
      await client.query(`UPDATE app_runs SET state = 'succeeded' WHERE id = $1`, [id]);
      assert.equal((await look()).appRuns, true);
      await client.query(`UPDATE app_public_cancellations SET state = 'cancelled', settled_at = accepted_at WHERE id = $1`, [id]);
      assert.equal((await look()).appRuns, false, 'settled');
    } finally {
      await client.query('DELETE FROM app_public_cancellation_selections WHERE id = $1', [id]);
      await client.query('DELETE FROM app_public_cancellations WHERE id = $1', [id]);
      await client.query('DELETE FROM app_runs WHERE id = $1', [id]);
    }
  });
});
