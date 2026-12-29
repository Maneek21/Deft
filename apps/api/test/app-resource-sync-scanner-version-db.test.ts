import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, mock } from 'node:test';
import { createResourceSyncServices, syntheticKeyrings } from './fixtures/resource-sync-services.js';
import { createReviewedResourceSyncFixture } from './fixtures/resource-sync-v5.js';

// The scan sends each binding to the admission of its own contract version. The real service can do both kinds, so
// which methods it has says nothing about the binding.
Object.assign(process.env, { DEFT_APPS_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true', DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true',
  DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true', DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED: 'true' });
process.env.DEFT_APP_RUN_KEYRINGS = syntheticKeyrings('scanner-version');
const safe = Boolean((await import('./fixtures/safe-test-database.js')).safeTestDatabaseUrl());
after(async () => { await (await import('../src/lib/db.js')).closeDb(); });

/** The id just before this one, so that a scan starts with this binding whatever else the database holds. */
const before = (id: string) => {
  const digits = (BigInt(`0x${id.replaceAll('-', '')}`) - 1n).toString(16).padStart(32, '0');
  return digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};

test('a v2 binding is admitted as due, a v3 binding as an observation', { skip: !safe }, async (t) => {
  const [{ db }, s, { and, eq, inArray, sql }, scanner, queues, { dropWorkspace }] = await Promise.all([
    import('../src/lib/db.js'), import('@deft/db/schema'), import('drizzle-orm'), import('../src/lib/app-resource-sync-scanner.js'),
    import('../src/lib/queues.js'), import('./fixtures/drop-workspace.js'),
  ]);
  const { keys, clock, admission } = await createResourceSyncServices();
  t.after(() => keys.destroy());
  const owned = await createReviewedResourceSyncFixture({ keys, clock });
  t.after(() => dropWorkspace(owned.org_id, [owned.owner_user_id, owned.operator_user_id]));

  // A scan that waits in this database is not ours: it is there afterwards as it was.
  const scanJobs = () => db.select().from(s.jobQueue).where(eq(s.jobQueue.name, scanner.APP_RESOURCE_SYNC_SCAN_JOB)).orderBy(s.jobQueue.id);
  // The id this call gives its scan, read from its own statement: another scan that starts meanwhile has another one.
  const made: string[] = [];
  t.after(() => db.delete(s.jobQueue).where(inArray(s.jobQueue.id, made)));
  const execute = db.execute.bind(db);
  mock.method(db, 'execute', ((query: any) => {
    made.push(...query.queryChunks.filter((chunk: unknown) => typeof chunk === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(chunk)));
    return execute(query);
  }) as typeof db.execute);
  await scanner.ensureAppResourceSyncScan();
  mock.restoreAll();
  assert.equal(made.length, 1);
  const waiting = await scanJobs();

  /** One scan that begins with our binding and stops after it. */
  const scan = async (run: (abort: AbortController) => [typeof admission, typeof admission]) => {
    const job = { id: randomUUID(), lockToken: randomUUID() }, abort = new AbortController();
    // Only one scan may wait or run: one that does gives up that mark until ours has ended.
    let aside: string[] = [];
    try {
      aside = (await db.update(s.jobQueue).set({ cron_key: null }).where(and(eq(s.jobQueue.cron_key, scanner.APP_RESOURCE_SYNC_SCAN_CRON),
        inArray(s.jobQueue.status, ['pending', 'running']))).returning({ id: s.jobQueue.id })).map((held) => held.id);
      await db.insert(s.jobQueue).values({ id: job.id, queue: queues.QUEUE_NAMES.SCHEDULED_JOBS, name: scanner.APP_RESOURCE_SYNC_SCAN_JOB,
        cron_key: scanner.APP_RESOURCE_SYNC_SCAN_CRON, data: { after_binding_id: before(owned.binding_id) }, status: 'running',
        max_attempts: 2, lock_token: job.lockToken, lock_expires_at: new Date(Date.now() + 60_000) });
      return await scanner.scanAppResourceSyncBindings({ ...job, signal: abort.signal }, ...run(abort));
    } finally {
      await db.delete(s.jobQueue).where(eq(s.jobQueue.id, job.id));
      await db.update(s.jobQueue).set({ cron_key: scanner.APP_RESOURCE_SYNC_SCAN_CRON }).where(inArray(s.jobQueue.id, aside));
    }
  };

  const due = admission.admitDue.bind(admission);
  const first = await scan((abort) => {
    mock.method(admission, 'admitDue', async (...args: Parameters<typeof due>) => { try { return await due(...args); } finally { abort.abort(); } });
    return [admission, admission];
  });
  mock.restoreAll();
  assert.deepEqual([first.inspected, first.created, first.rejected], [1, 1, 0], 'the real service admits the v2 binding');
  assert.equal((await db.select().from(s.appRuns).where(eq(s.appRuns.org_id, owned.org_id))).length, 1);

  // The same scan, reading the binding as one of version 3.
  const transaction = db.transaction.bind(db);
  mock.method(db, 'transaction', ((work: (tx: any) => Promise<unknown>) => transaction(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (fields?: object) => select(fields && 'contract_version' in fields
      ? { ...fields, contract_version: sql<string>`'deft.app_runtime_channel.v3'` } : fields);
    return work(tx);
  })) as typeof db.transaction);
  t.after(() => mock.restoreAll());
  const calls: string[] = [];
  const both = (name: string, abort: AbortController) => {
    const answer = (method: string) => async () => { calls.push(`${name}.${method}`); abort.abort(); return { state: 'existing' as const, run_id: randomUUID() }; };
    return { admitDue: answer('admitDue'), admitObservation: answer('admitObservation') } as unknown as typeof admission;
  };
  assert.equal((await scan((abort) => [both('sync', abort), both('observation', abort)])).existing, 1);
  assert.deepEqual(calls, ['observation.admitObservation']);
  mock.restoreAll();
  assert.deepEqual(await scanJobs(), waiting);
});
