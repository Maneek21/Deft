// The worker's upkeep tick and fallback look against PostgreSQL: an idle tick
// is one read, every pass still runs when it has something to do, and the
// on-demand scans keep their spacing.
// Run: pnpm --filter @deft/api test test/queue-upkeep-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { sql, type SQL } from 'drizzle-orm';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { onQueueNext } from '../src/lib/queue-wake.js';
import { queuesWithDueJobs, QUEUE_NAMES, type QueueName } from '../src/lib/queues.js';
import { AppRunMaintenance } from '../src/lib/app-run-maintenance.js';
import { orgsMissingChatObservations } from '../src/lib/chat-observation.js';
import { _processDequeuedJobForTest, _runUpkeepForTest, stopWorkers } from '../src/workers/index.js';
import { cronTriggerDue, handleTriggerDispatch } from '../src/workers/handlers/trigger-dispatch.js';
import { checkUpkeep, type UpkeepDue } from '../src/workers/upkeep-check.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('queue-upkeep-db needs a disposable test database');

const org = randomUUID();
const user = randomUUID();
const rows = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
const check = () => checkUpkeep({ cron: [], dedupe: [] });
const SCANS = ['cron:ics-sync', 'cron:github-sync-scan', 'cron:trigger-dispatch', 'cron:app-integration-knowledge-repair'];

before(async () => {
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${org}, 'Upkeep', ${org})`);
  await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${user}, ${`${user}@t.local`}, 'Upkeep')`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role) VALUES (${randomUUID()}, ${org}, ${user}, 'owner')`);
});
beforeEach(async () => { await db.execute(sql`DELETE FROM job_queue`); });
after(async () => {
  await stopWorkers({ timeoutMs: 2_000 });
  await db.execute(sql`DELETE FROM job_queue`);
  for (const table of ['agent_actions', 'ics_subscriptions', 'connected_accounts', 'org_members']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
  }
  await db.execute(sql`DELETE FROM users WHERE id = ${user}`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`);
  await closeDb();
});

function countStatements(t: TestContext) {
  const sent = t.mock.method(pg.Client.prototype, 'query');
  return () => {
    const texts = sent.mock.calls.map((call) => {
      const query = call.arguments[0] as string | { text: string };
      return typeof query === 'string' ? query : query.text;
    }).filter((text) => !text.startsWith('SET jit'));
    sent.mock.resetCalls();
    return texts;
  };
}

const active = async (key: string) => (await rows<{ status: string; in_ms: number }>(sql`
  SELECT status, (extract(epoch FROM run_at - now()::timestamp) * 1000)::float8 AS in_ms FROM job_queue
  WHERE cron_key = ${key} AND status IN ('pending', 'running')`))[0];
const running = (id: string, name: string, opts: { attempts: number; cronKey?: string; leaseSeconds: number }) => db.execute(sql`
  INSERT INTO job_queue (id, queue, name, data, status, attempts, max_attempts, run_at, cron_key, locked_by, lock_token, lock_expires_at)
  VALUES (${id}, ${QUEUE_NAMES.SCHEDULED_JOBS}, ${name}, '{}'::jsonb, 'running', ${opts.attempts}, 2, now(), ${opts.cronKey ?? null},
    'gone', ${randomUUID()}, now() + ${opts.leaseSeconds} * interval '1 second')`);
/** Rows whose parents this test does not build. */
async function withoutForeignKeys(work: (client: pg.Client) => Promise<void>) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await work(client);
  } finally { await client.end(); }
}

test('an idle upkeep tick is one statement, and changes nothing', async (t) => {
  await _runUpkeepForTest();
  const before = await rows(sql`SELECT * FROM job_queue ORDER BY id`);
  assert.ok(before.length > 10, 'the first tick registered the recurring jobs');
  const statements = countStatements(t);
  await _runUpkeepForTest();
  assert.equal(statements().length, 1);
  assert.deepEqual(await rows(sql`SELECT * FROM job_queue ORDER BY id`), before);
  for (const key of SCANS) assert.equal(await active(key), undefined, `${key} waits until it is due`);
});

test('a crashed worker\'s job is returned by the next tick; a live one is left alone', async () => {
  const [crashed, live] = [randomUUID(), randomUUID()];
  await running(crashed, 'certification-noop', { attempts: 1, leaseSeconds: -1 });
  await running(live, 'certification-noop', { attempts: 1, leaseSeconds: 60 });
  await _runUpkeepForTest();
  const states = await rows<{ id: string; status: string; in_ms: number }>(sql`SELECT id, status,
    (extract(epoch FROM run_at - now()::timestamp) * 1000)::float8 AS in_ms FROM job_queue WHERE id IN (${crashed}, ${live})`);
  const returned = states.find((row) => row.id === crashed)!;
  assert.equal(returned.status, 'pending');
  assert.ok(returned.in_ms > 3_000 && returned.in_ms <= 5_000);
  assert.equal(states.find((row) => row.id === live)!.status, 'running');
});

test('a recurring job that went missing, or crashed for good, is queued again in the same tick', async () => {
  await _runUpkeepForTest();
  await db.execute(sql`DELETE FROM job_queue WHERE cron_key IN ('cron:nudge', 'cron:weekly-digest', 'cron:heartbeat-native')
    OR dedupe_key LIKE 'document-history-retention:%' OR cron_key LIKE 'agent-daily-reset:%'`);
  const crashed = randomUUID();
  await running(crashed, 'nudge-check', { attempts: 2, cronKey: 'cron:nudge', leaseSeconds: -1 });
  await _runUpkeepForTest();
  assert.equal((await rows<{ status: string }>(sql`SELECT status FROM job_queue WHERE id = ${crashed}`))[0]!.status, 'failed');
  for (const key of ['cron:nudge', 'cron:weekly-digest', 'cron:heartbeat-native']) assert.equal((await active(key))?.status, 'pending', key);
  assert.equal((await rows(sql`SELECT id FROM job_queue WHERE status = 'pending'
    AND (dedupe_key LIKE 'document-history-retention:%' OR cron_key LIKE 'agent-daily-reset:%')`)).length, 2);

  // A crash alone: every key was present when the tick looked.
  await db.execute(sql`DELETE FROM job_queue WHERE cron_key = 'cron:nudge'`);
  await running(randomUUID(), 'nudge-check', { attempts: 2, cronKey: 'cron:nudge', leaseSeconds: -1 });
  await _runUpkeepForTest();
  assert.equal((await active('cron:nudge'))?.status, 'pending');
});

test('a due calendar feed queues its scan at once, then no sooner than a minute after the last one ended', async () => {
  const feed = randomUUID();
  await db.execute(sql`INSERT INTO ics_subscriptions (id, org_id, user_id, ics_url, sync_interval_min, last_synced_at)
    VALUES (${feed}, ${org}, ${user}, 'https://calendar.invalid/a.ics', 15, now())`);
  assert.equal((await check()).calendarFeeds, false);
  await _runUpkeepForTest();
  assert.equal(await active('cron:ics-sync'), undefined);

  await db.execute(sql`UPDATE ics_subscriptions SET last_synced_at = now() - interval '16 minutes' WHERE id = ${feed}`);
  await _runUpkeepForTest();
  assert.ok((await active('cron:ics-sync'))!.in_ms <= 0, 'due now');

  const { rows: [job] } = await db.execute<{ id: string; lock_token: string }>(sql`UPDATE job_queue SET status = 'running', attempts = 1,
    lock_token = ${randomUUID()}, lock_expires_at = now() + interval '1 minute' WHERE cron_key = 'cron:ics-sync' RETURNING id, lock_token`);
  await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, {
    id: job!.id, name: 'ics-sync', data: {}, attempts: 1, cronKey: 'cron:ics-sync', lockedBy: 'test',
    lockToken: job!.lock_token, lockExpiresAt: new Date(Date.now() + 60_000),
  }, { resolveHandler: async () => async () => undefined });
  assert.equal(await active('cron:ics-sync'), undefined, 'a scan does not queue its successor');
  await _runUpkeepForTest();
  const next = (await active('cron:ics-sync'))!.in_ms;
  assert.ok(next > 50_000 && next <= 60_001, `still due: ${next} ms`);
  await db.execute(sql`DELETE FROM ics_subscriptions WHERE id = ${feed}`);
});

test('a GitHub connection whose turn has come, and an enabled capture policy, queue their scans', async () => {
  const account = randomUUID();
  const policy = randomUUID();
  await db.execute(sql`INSERT INTO connected_accounts (id, org_id, user_id, provider, access_token_encrypted, metadata) VALUES
    (${account}, ${org}, ${user}, 'github', 'x', jsonb_build_object('github_sync', jsonb_build_object('next_at', now() + interval '5 minutes')))`);
  assert.equal((await check()).githubConnections, false);
  await db.execute(sql`UPDATE connected_accounts SET metadata = jsonb_build_object('github_sync', jsonb_build_object('next_at', now() - interval '1 second')) WHERE id = ${account}`);
  await withoutForeignKeys(async (client) => {
    await client.query(`INSERT INTO app_integration_capture_policies (id, org_id, owner_user_id, installation_id, account_ref, store_key, revision, enabled, input, history_since)
      VALUES ($1, $2, $3, 'i', 'a', 's', 1, true, '{}', now())`, [policy, org, user]);
  });
  await _runUpkeepForTest();
  assert.ok((await active('cron:github-sync-scan'))!.in_ms <= 0);
  assert.ok((await active('cron:app-integration-knowledge-repair'))!.in_ms <= 0);
  await db.execute(sql`DELETE FROM app_integration_capture_policies WHERE id = ${policy}`);
});

test('the nightly trigger is queued once its hour has come, once a night', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2031, 4, 6, 20, 59, 59) });
  await _runUpkeepForTest();
  assert.equal(await active('cron:trigger-dispatch'), undefined);
  for (const day of [6, 7]) {
    t.mock.timers.setTime(Date.UTC(2031, 4, day, 21, 0, 10));
    await _runUpkeepForTest();
    const queued = await active('cron:trigger-dispatch');
    assert.ok(queued && queued.in_ms <= 0);
    await db.execute(sql`DELETE FROM job_queue WHERE cron_key = 'cron:trigger-dispatch'`);
    await handleTriggerDispatch({ id: randomUUID(), name: 'trigger-dispatch', attempts: 1, data: {}, cronKey: 'cron:trigger-dispatch' });
    assert.equal(cronTriggerDue(), false);
    t.mock.timers.setTime(Date.UTC(2031, 4, day, 21, 59, 59));
    await _runUpkeepForTest();
    assert.equal(await active('cron:trigger-dispatch'), undefined);
  }
});

test('unfinished approvals, expired private App state and lost App Run leases are each seen once they are due', async () => {
  const id = randomUUID();
  const only = async (key: keyof UpkeepDue, expected: boolean, label: string) => assert.equal((await check())[key], expected, label);
  await only('approvals', false, 'nothing approved');
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, approved_by_user_id, approved_at)
    VALUES (${id}, ${org}, ${user}, 'create_task', '{}'::jsonb, 'quick', 'approved', ${user}, now() - interval '1 minute')`);
  await only('approvals', false, 'approved a minute ago');
  await db.execute(sql`UPDATE agent_actions SET approved_at = now() - interval '3 minutes' WHERE id = ${id}`);
  await only('approvals', true, 'no outcome for three minutes');
  await db.execute(sql`UPDATE agent_actions SET action = 'module_record_create' WHERE id = ${id}`);
  await only('approvals', true, 'a module change with no outcome');
  await db.execute(sql`UPDATE agent_actions SET action = 'create_task', executed_at = now() - interval '3 minutes' WHERE id = ${id}`);
  await only('approvals', true, 'done, its receipt missing');
  await db.execute(sql`DELETE FROM agent_actions WHERE id = ${id}`);

  await only('privateState', false, 'no private state');
  await withoutForeignKeys(async (client) => {
    await client.query(`INSERT INTO app_private_state_records (org_id, owner_user_id, installation_id, state_key, record_id, artifact_digest,
      declaration_digest, revision, byte_length, deleted_at, created_at, expires_at)
      VALUES ($1, $2, 'i', 'k', $3, $4, $4, 1, 0, now(), now() - interval '2 days', now() - interval '1 second')`,
    [org, user, id, `sha256:${'0'.repeat(64)}`]);
  });
  await only('privateState', true, 'an expired record');
  await db.execute(sql`DELETE FROM app_private_state_records WHERE record_id = ${id}`);

  const due = async (maintenance: AppRunMaintenance) =>
    (await rows<{ due: boolean }>(sql`SELECT ${maintenance.recoveryDueSql()} AS due`))[0]!.due;
  assert.equal(await due(new AppRunMaintenance(() => false)), false, 'App Runs off');
  assert.equal(await due(new AppRunMaintenance(() => true)), false, 'no Run');
});

test('when the upkeep read fails, every pass runs as if it had something to do', async (t) => {
  const crashed = randomUUID();
  await running(crashed, 'certification-noop', { attempts: 1, leaseSeconds: -1 });
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  t.mock.method(pg.Client.prototype, 'query', function failing(this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
    if (!text?.includes('"staleJobs"')) return query.apply(this, args);
    return query.apply(this, ['SELECT 1 / 0', ...args.filter((arg) => typeof arg === 'function')]);
  });
  await _runUpkeepForTest();
  assert.equal((await rows<{ status: string }>(sql`SELECT status FROM job_queue WHERE id = ${crashed}`))[0]!.status, 'pending');
  assert.equal((await active('cron:standup'))?.status, 'pending');
  assert.equal((await active('cron:ics-sync'))?.status, 'pending');
});

test('a locked table does not hold up a crashed worker\'s job', async () => {
  const crashed = randomUUID();
  await running(crashed, 'certification-noop', { attempts: 1, leaseSeconds: -1 });
  const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await locker.connect();
  try {
    await locker.query('BEGIN; LOCK TABLE ics_subscriptions IN ACCESS EXCLUSIVE MODE');
    const started = performance.now();
    await _runUpkeepForTest();
    assert.ok(performance.now() - started < 10_000);
    assert.equal((await rows<{ status: string }>(sql`SELECT status FROM job_queue WHERE id = ${crashed}`))[0]!.status, 'pending');
  } finally { await locker.query('ROLLBACK'); await locker.end(); }
});

test('one look reads which queues have a due job and reports the others\' next moment', async () => {
  const names = ['due', 'later', 'leased', 'empty'].map((name) => `${name}-${randomUUID()}` as QueueName);
  const [due, later, leased] = names;
  const add = (queue: string, status: string, seconds: number) => db.execute(sql`INSERT INTO job_queue (id, queue, name, data, status, run_at, lock_expires_at)
    VALUES (${randomUUID()}, ${queue}, 'x', '{}'::jsonb, ${status}, now() + ${status === 'pending' ? seconds : 0} * interval '1 second',
      ${status === 'running' ? sql`now() + ${seconds} * interval '1 second'` : null})`);
  await add(due!, 'pending', -1);
  await add(later!, 'pending', 4);
  await add(later!, 'pending', 6);
  await add(leased!, 'running', 3);
  const reported = new Map<string, number>();
  const stop = onQueueNext((queue, nextMs, dbNowMs) => { reported.set(queue, nextMs! - dbNowMs); });
  try { assert.deepEqual(await queuesWithDueJobs(names), [due]); } finally { stop(); }
  assert.equal(reported.has(due!), false, 'its claim reports');
  for (const [queue, ms] of [[later!, 4_000], [leased!, 3_000], [names[3]!, 10_000]] as const) {
    assert.ok(Math.abs(reported.get(queue)! - ms) < 1_000, `${queue}: ${reported.get(queue)}`);
  }
});

test('the observation catch-up names only workspaces with an unobserved message', async () => {
  const space = randomUUID();
  const message = randomUUID();
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, created_by) VALUES (${space}, ${org}, 'upkeep', ${user})`);
  assert.equal((await orgsMissingChatObservations(1_000)).includes(org), false);
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (${message}, ${org}, ${space}, ${user}, 'hello there team')`);
  assert.equal((await orgsMissingChatObservations(1_000)).filter((id) => id === org).length, 1);
  await db.execute(sql`DELETE FROM messages WHERE id = ${message}`);
  await db.execute(sql`DELETE FROM spaces WHERE id = ${space}`);
});
