import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { APP_DATABASE_POOL_BUDGET } from '../src/lib/app-database-pool-budget.js';
import { destinationTransaction } from '../src/lib/app-integration-destination-runtime.js';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(() => closeDb());

for (const target of [{ kind: 'chat', space_id: 'held' }, { kind: 'task', project_id: 'held' }] as const) {
  test(`waiting ${target.kind} transfers leave ordinary queries a connection and hand back their places on rollback`, {
    skip: !safeTestDatabaseUrl(), timeout: 20_000,
  }, async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let entered = 0;
    let started!: () => void;
    const safety = setTimeout(release, 12_000);
    const holding = new Promise<void>(resolve => { started = resolve; });
    const transfers = Array.from({ length: APP_DATABASE_POOL_BUDGET.ordinary }, (_, i) =>
      destinationTransaction(async () => {
        entered++;
        started();
        await blocked;
        if (i === 0) throw new Error('rolled back');
        return i;
      }, i === 1 && target.kind === 'chat' ? { kind: 'document', space_id: target.space_id } : target));
    const results = Promise.allSettled(transfers);
    try {
      await holding;
      await db.execute(sql`select 1`);
      assert.equal(await destinationTransaction(async () => 'other', { kind: 'chat', space_id: 'other' }), 'other');
      assert.equal(entered, 1, 'only one transaction can wait on this destination');
      const abort = new AbortController();
      const cancelled = destinationTransaction(async () => assert.fail('a cancelled transfer ran'), target, abort.signal);
      abort.abort();
      await assert.rejects(cancelled, { name: 'AbortError' });
    } finally {
      clearTimeout(safety);
      release();
      await results;
    }
    assert.equal(entered, transfers.length);
    assert.deepEqual((await results).map(r => r.status), transfers.map((_, i) => i ? 'fulfilled' : 'rejected'));
    assert.equal(await destinationTransaction(async () => 'next'), 'next');
  });
}
