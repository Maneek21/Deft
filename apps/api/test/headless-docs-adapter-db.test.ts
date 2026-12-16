import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';

test('document receipt and document share the same commit and live authority', { skip: !safeTestDatabaseUrl() }, async () => {
  const fx = await setupDrivesFixture('docreceipt');
  const { orgId, people: { member }, client } = fx;
  try {
    const scopes = ['read:workspace', 'write:workspace'];
    const { tokenId } = await issuePersonalMcpToken({ orgId, userId: member, createdBy: member, name: 'fixture', scopes });
    const ctx = { org_id: orgId, user_id: member, role: 'member' as const, principal_kind: 'human' as const,
      token_id: tokenId, scopes };
    const payload = { title: 'transaction fixture', drive_id: fx.workspaceDriveId };
    const create = docsTools.find(tool => tool.name === 'document_create')!.handler;
    assert.match((await create({ ...payload, idempotency_key: 'legacy' }, ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
    // The isolated test operation has never had a legacy writer. Production
    // operation names above must keep returning unknown without proof.
    const scope = writeScope('test_document_create', 'one', ctx);
    const secret = randomBytes(32);
    const run = (input = payload, fault = false) => {
      const adapter = documentTransaction('document_create', input, ctx);
      return runMcpWrite({
        scope, secret, payload: input, compatibility: 'new',
        authorize: adapter.authorizeUnkeyed,
        effect: async tx => {
          const id = await adapter.effect(tx);
          if (fault) throw new Error('before receipt');
          return id;
        },
        project: adapter.project,
      });
    };
    const count = async () => (await client.query('SELECT id FROM documents WHERE org_id=$1 AND title=$2', [orgId, payload.title])).rowCount;
    await assert.rejects(run(payload, true), /before receipt/);
    assert.equal(await count(), 0);
    const pair = await Promise.allSettled([run(), run()]);
    assert.equal(pair.filter(r => r.status === 'fulfilled' && !r.value.replayed).length, 1);
    for (const r of pair) if (r.status === 'rejected') assert.equal(r.reason.code, 'INTENT_BUSY');
    assert.equal(await count(), 1);
    assert.equal((await run()).replayed, true);
    await assert.rejects(run({ ...payload, title: 'different' }), { code: 'IDEMPOTENCY_CONFLICT' });
    await client.query('UPDATE documents SET is_deleted=true WHERE org_id=$1 AND title=$2', [orgId, payload.title]);
    assert.deepEqual(JSON.parse((await run()).value!.content[0]!.text), { created: true });
    await client.query('UPDATE mcp_tokens SET revoked_at=now() WHERE org_id=$1 AND id=$2', [orgId, tokenId]);
    await assert.rejects(run(), { code: 'FORBIDDEN' });
    assert.match((await create(payload, ctx)).content[0]!.text, /FORBIDDEN/);
    assert.equal(await count(), 1);
  } finally {
    await client.query('DELETE FROM native_create_requests WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM mcp_tokens WHERE org_id=$1', [orgId]);
    await fx.teardown();
    await closeDb();
  }
});
