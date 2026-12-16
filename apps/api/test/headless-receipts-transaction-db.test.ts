import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@deft/db/schema';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { and, eq, sql } from 'drizzle-orm';
import { nativeCreateRequests, orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db, type DbTransaction } from '../src/lib/db.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Receipt tests require a disposable database');

after(async () => { await closeDb(); });

test('concurrent calls and lost replies share one committed effect and survive a fresh adapter', {
  skip: !url,
}, async () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const secret = randomBytes(32);
  const scope = {
    orgId, userId, credential: { family: 'personal' as const, tokenId: randomUUID() },
    operation: 'memory_write', key: 'private-key',
  };
  const payload = { target: 'private-target', version: 1, text: 'private-body' };
  await db.insert(orgs).values({ id: orgId, name: 'Original', slug: orgId });
  try {
    await db.insert(users).values({ id: userId, name: 'Writer' });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'admin' });
    const membership = and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId));
    let calls = 0;
    let allowed = true;
    const project = async (tx: DbTransaction, id: string) => {
      const [row] = await tx.select({ name: orgs.name }).from(orgs)
        .innerJoin(orgMembers, eq(orgMembers.org_id, orgs.id))
        .where(and(membership, eq(orgs.id, id), eq(orgMembers.is_active, true), eq(orgMembers.role, 'admin')));
      return row;
    };
    const invoke = (key = scope.key, fail = false) => runMcpWrite({
      secret, scope: { ...scope, key }, payload, compatibility: 'new',
      authorize: async () => allowed,
      effect: async tx => {
        calls++;
        await tx.update(orgs).set({ name: fail ? 'Rolled back' : 'Saved' }).where(eq(orgs.id, orgId));
        if (fail) throw new Error('Interrupted');
        return orgId;
      },
      project,
    });
    allowed = false;
    await assert.rejects(invoke(), { code: 'FORBIDDEN' });
    allowed = true;
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => invoke()));
    assert.equal(results.filter(r => r.status === 'fulfilled' && !r.value.replayed).length, 1);
    for (const result of results) {
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'INTENT_BUSY');
        assert.equal((await invoke()).replayed, true);
      }
    }
    assert.equal(calls, 1);
    await db.update(orgs).set({ name: 'Current' }).where(eq(orgs.id, orgId));
    assert.deepEqual((await invoke()).value, { name: 'Current' });
    allowed = false;
    await assert.rejects(invoke(), { code: 'FORBIDDEN' });
    allowed = true;
    await db.update(orgMembers).set({ role: 'member' }).where(membership);
    assert.deepEqual(await invoke(), { replayed: true, value: undefined });
    await db.update(orgMembers).set({ role: 'admin' }).where(membership);
    assert.equal(calls, 1);
    await assert.rejects(invoke('rollback', true), /Interrupted/);
    const [org] = await db.select().from(orgs).where(eq(orgs.id, orgId));
    assert.equal(org?.name, 'Current');
    const rows = await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.resource_id, orgId);
    assert.doesNotMatch(JSON.stringify(rows), /private-|Current|Saved/);
    const actions = {
      authorize: async () => allowed,
      effect: async (tx: DbTransaction) => {
        calls++;
        await tx.update(orgs).set({ name: 'Changed' }).where(eq(orgs.id, orgId));
        return orgId;
      },
      project,
    };
    const options = { ...actions, scope, payload, secret, compatibility: 'new' as const };
    const transaction = db.transaction.bind(db);
    const lost = mock.method(db, 'transaction', async (work: (tx: DbTransaction) => Promise<unknown>) => {
      await transaction(work);
      throw new Error('Acknowledgement lost');
    });
    try {
      await assert.rejects(invoke('rollback'), { code: 'UNKNOWN_COMPLETION' });
      await assert.rejects(runMcpWrite({ ...actions, unkeyed: true }), {
        code: 'UNKEYED_COMPLETION_UNKNOWN', message: /manually.*do not retry automatically/i,
      });
    } finally {
      lost.mock.restore();
    }
    assert.equal(calls, 4);
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      const fresh = drizzle(pool, { schema });
      const recover = () => runMcpWrite({
        ...options, scope: { ...scope, key: 'rollback' }, secret: Uint8Array.from(secret),
      }, fresh);
      await db.update(orgMembers).set({ role: 'member' }).where(membership);
      assert.deepEqual(await recover(), { replayed: true, value: undefined });
      await db.update(orgMembers).set({ role: 'admin' }).where(membership);
      assert.deepEqual(await recover(), { replayed: true, value: { name: 'Changed' } });
      const locked = { ...scope, key: 'locked' };
      const { id } = mcpIntent(secret, locked, payload);
      await fresh.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'native-create:' + id}, 0))`);
        allowed = false;
        await assert.rejects(runMcpWrite({ ...options, scope: locked }), { code: 'FORBIDDEN' });
        allowed = true;
        await assert.rejects(runMcpWrite({ ...options, scope: locked }), { code: 'INTENT_BUSY', message: /same key/i });
      });
      assert.equal(calls, 4);
      assert.equal((await runMcpWrite({ ...options, scope: locked })).replayed, false);
    } finally {
      await pool.end();
    }
    await assert.rejects(runMcpWrite({ ...options, payload: { ...payload, target: 'changed' } }),
      { code: 'IDEMPOTENCY_CONFLICT' });
    for (const mixed of [options, { secret }, { payload }, { compatibility: 'new' }]) {
      await assert.rejects(runMcpWrite({ ...actions, ...mixed, unkeyed: true }), { code: 'VALIDATION_ERROR' });
    }
    assert.equal(calls, 5);
    for (const [clientId, grantId] of [['one', 'first'], ['two', 'first'], ['one', 'second']] as const) {
      const request = { ...options, scope: { ...scope, credential: { family: 'oauth' as const, clientId, grantId } } };
      assert.equal((await runMcpWrite(request)).replayed, false);
      assert.equal((await runMcpWrite(request)).replayed, true);
    }
    assert.equal(calls, 8);
    const legacy = { ...scope, key: 'legacy' };
    const proof = { ...mcpIntent(secret, legacy, payload), resource_id: orgId };
    await assert.rejects(runMcpWrite({ ...options, scope: legacy, compatibility: async () => ({ status: 'unknown' }) }),
      { code: 'UNKNOWN_COMPLETION' });
    assert.equal((await runMcpWrite({ ...options, scope: legacy,
      compatibility: async () => ({ status: 'found', receipt: proof }) })).replayed, true);
    assert.equal((await runMcpWrite({ ...options, scope: legacy, compatibility: async () => assert.fail() })).replayed, true);
    assert.equal(calls, 8);
    const absent = { ...options, scope: { ...scope, key: 'absent' },
      compatibility: async () => ({ status: 'absent', serialized: true } as const) };
    assert.equal((await runMcpWrite(absent)).replayed, false);
    assert.equal((await runMcpWrite(absent)).replayed, true);
    assert.equal(calls, 9);
    for (const name of ['A', 'B', 'A', 'A']) {
      const result = await runMcpWrite({ ...actions, unkeyed: true, effect: async tx => {
        calls++;
        await tx.update(orgs).set({ name }).where(eq(orgs.id, orgId));
        return orgId;
      } });
      assert.equal(result.replayed, false);
      const [current] = await db.select().from(orgs).where(eq(orgs.id, orgId));
      assert.equal(current?.name, name);
    }
    assert.equal(calls, 13);
    const receipts = () => db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
    assert.equal((await receipts()).length, 8);
    await assert.rejects(runMcpWrite({ ...options, scope: { ...scope, key: 'invalid' },
      effect: async tx => { await actions.effect(tx); return 'invalid id'; },
    }), { code: 'INVALID_EFFECT_RESULT' });
    assert.equal(calls, 14);
    assert.equal((await receipts()).length, 8);
    const [unchanged] = await db.select().from(orgs).where(eq(orgs.id, orgId));
    assert.equal(unchanged?.name, 'A');
  } finally {
    await db.delete(orgMembers).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId)));
    await db.delete(orgs).where(eq(orgs.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
