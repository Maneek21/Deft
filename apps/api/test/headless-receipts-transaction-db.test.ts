import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { nativeCreateRequests, orgs, users } from '@deft/db/schema';
import { closeDb, db, type DbTransaction } from '../src/lib/db.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

after(async () => { await closeDb(); });

test('concurrent calls and lost replies share one committed effect and survive a fresh adapter', {
  skip: !safeTestDatabaseUrl(),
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
    let calls = 0;
    let allowed = true;
    let visible = true;
    const invoke = (key = scope.key, fail = false) => runMcpWrite({
      secret, scope: { ...scope, key }, payload, compatibility: 'new',
      authorize: async () => allowed,
      effect: async tx => {
        calls++;
        await tx.update(orgs).set({ name: fail ? 'Rolled back' : 'Saved' }).where(eq(orgs.id, orgId));
        if (fail) throw new Error('Interrupted');
        return orgId;
      },
      project: async (tx, id) => {
        if (!visible) return undefined;
        const [row] = await tx.select({ name: orgs.name }).from(orgs).where(and(eq(orgs.id, orgId), eq(orgs.id, id)));
        return row;
      },
    });
    allowed = false;
    await assert.rejects(invoke(), { code: 'NOT_FOUND' });
    allowed = true;
    const results = await Promise.all(Array.from({ length: 5 }, () => invoke()));
    assert.equal(results.filter(r => !r.replayed).length, 1);
    assert.equal(calls, 1);
    await db.update(orgs).set({ name: 'Current' }).where(eq(orgs.id, orgId));
    assert.deepEqual((await invoke()).value, { name: 'Current' });
    allowed = false;
    await assert.rejects(invoke(), { code: 'NOT_FOUND' });
    allowed = true;
    visible = false;
    assert.deepEqual(await invoke(), { replayed: true, value: undefined });
    assert.equal(calls, 1);
    await assert.rejects(invoke('rollback', true), /Interrupted/);
    const [org] = await db.select().from(orgs).where(eq(orgs.id, orgId));
    assert.equal(org?.name, 'Current');
    const rows = await db.select().from(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.resource_id, orgId);
    assert.doesNotMatch(JSON.stringify(rows), /private-|Current|Saved/);
    const transaction = db.transaction.bind(db);
    const lost = mock.method(db, 'transaction', async (work: (tx: DbTransaction) => Promise<unknown>) => {
      await transaction(work);
      throw new Error('Acknowledgement lost');
    });
    try {
      await assert.rejects(invoke('rollback'), { code: 'UNKNOWN_COMPLETION' });
    } finally {
      lost.mock.restore();
    }
    assert.equal((await invoke('rollback')).replayed, true);
    assert.equal(calls, 3);
  } finally {
    await db.delete(orgs).where(eq(orgs.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
