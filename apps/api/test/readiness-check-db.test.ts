import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { app } from '../src/index.js';
import { closeDb, db } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');
after(closeDb);

const ready = () => app.request('/health/ready');

test('readiness looks up the two relations directly', async (t) => {
  const query = t.mock.method(db, 'execute');
  const response = await ready();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'ready');
  assert.deepEqual(body.checks, { agent_channel_v2_schema: true, wiki_memory_sync: true, job_workers: true });
  assert.equal(query.mock.callCount(), 1);
  const [statement] = query.mock.calls[0]!.arguments;
  const times = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await db.execute(statement);
    times.push(performance.now() - start);
  }
  t.diagnostic(`Warm readiness query median: ${times.sort((a, b) => a - b)[3]!.toFixed(2)} ms`);
  const text = typeof statement === 'string' ? statement : new PgDialect().sqlToQuery(statement.getSQL()).sql;
  assert.doesNotMatch(text, /information_schema/i);
  assert.match(text, /pg_attribute/i);
});

for (const [name, change, channel, memory] of [
  ['claim token', sql`ALTER TABLE public.agent_channel_events RENAME COLUMN claim_token TO held_claim_token`, false, true],
  ['channel events', sql`ALTER TABLE public.agent_channel_events RENAME TO held_channel_events`, false, true],
  ['memory syncs', sql`ALTER TABLE public.wiki_memory_syncs RENAME TO held_memory_syncs`, true, false],
] as const) {
  test(`readiness reports missing ${name}`, async (t) => {
    // Run the route's statement on the same connection as the temporary rename.
    const rollback = new Error('roll back the rename');
    await assert.rejects(db.transaction(async (tx) => {
      await tx.execute(change);
      t.mock.method(db, 'execute', tx.execute.bind(tx));
      const response = await ready();
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.status, 'not_ready');
      assert.deepEqual(body.checks, { agent_channel_v2_schema: channel, wiki_memory_sync: memory, job_workers: true });
      throw rollback;
    }), (error) => error === rollback);
  });
}

test('readiness counts only what its own role can read', async (t) => {
  const rollback = new Error('roll back the role');
  await assert.rejects(db.transaction(async (tx) => {
    // A superuser reads everything, so there the statement runs as a role made for this transaction.
    const superuser = await tx.execute<{ yes: boolean }>(sql`SELECT current_setting('is_superuser') = 'on' AS yes`);
    if (superuser.rows[0]?.yes) {
      const role = sql.identifier(`ready_${process.pid}`);
      await tx.execute(sql`CREATE ROLE ${role}`);
      await tx.execute(sql`SET LOCAL ROLE ${role}`);
    } else {
      await tx.execute(sql`REVOKE ALL ON public.agent_channel_events, public.wiki_memory_syncs FROM CURRENT_USER`);
    }
    t.mock.method(db, 'execute', tx.execute.bind(tx));
    const response = await ready();
    assert.equal(response.status, 503);
    assert.deepEqual((await response.json()).checks, { agent_channel_v2_schema: false, wiki_memory_sync: false, job_workers: true });
    throw rollback;
  }), (error) => error === rollback);
});

test('readiness reports an unavailable database', async (t) => {
  t.mock.method(db, 'execute', () => { throw new Error('offline'); });
  const response = await ready();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    status: 'not_ready', error: 'Database readiness check failed', code: 'DATABASE_NOT_READY', paused: false,
  });
});
