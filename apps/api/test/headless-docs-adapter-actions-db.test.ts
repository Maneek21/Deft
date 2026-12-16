import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { startCollabTestServer } from './fixtures/collab-client.js';
import { closeDb } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { runMcpWrite } from '../src/lib/mcp-receipts.js';
import { writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { documentActionTransaction } from '../src/lib/mcp-tools/documents.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';
import { sheetsEnabled } from '../src/lib/sheets-flag.js';
import { setAgentEditMode } from '../src/lib/document-edit-landing.js';
import { restoreDocument } from '../src/lib/documents.js';
import { onDocumentEvent } from '../src/lib/document-events.js';

test('thread, notice, proposal, archive and receipt commit together', { skip: !safeTestDatabaseUrl() }, async () => {
  const fx = await setupDrivesFixture('docactions');
  const server = await startCollabTestServer(fx);
  const { orgId, client, workspaceDriveId: driveId, people: { member } } = fx;
  const deleted: string[][] = [];
  const off = onDocumentEvent(event => {
    if (event.orgId === orgId && event.type === 'deleted') deleted.push([...event.documentIds]);
  });
  try {
    const scopes = ['read:workspace', 'write:workspace'];
    const { tokenId } = await issuePersonalMcpToken({ orgId, userId: member, createdBy: member, name: 'fixture', scopes });
    const ctx = { org_id: orgId, user_id: member, role: 'member' as const, principal_kind: 'human' as const,
      token_id: tokenId, scopes };
    const secret = randomBytes(32);
    const doc = await fx.insertDocument({ driveId });
    const child = await fx.insertDocument({ driveId, parentDocumentId: doc });
    const comment = { document_id: doc, body_markdown: 'fixture body' };
    const edit = { document_id: doc, summary: 'change', mode: 'suggest', ops: [{ op: 'append', markdown: 'fixture addition' }] };
    const archive = { note_id: doc };
    const handler = (name: string) => docsTools.find(tool => tool.name === name)!.handler;
    // Only these isolated test operations have no legacy writers. Production
    // requests retain the historical proof requirement on the same payload.
    async function run(tool: 'document_comment' | 'note_archive' | 'document_edit' | 'sheet_write_cells',
      input: Record<string, unknown>, key = 'one', fault = false) {
      const adapter = tool === 'note_archive' ? documentTransaction(tool, input, ctx) : documentActionTransaction(tool, input, ctx);
      const answer = await runMcpWrite({
        scope: writeScope('test_' + tool, key, ctx), secret, payload: input, compatibility: 'new',
        authorize: documentTransaction('note_archive', {}, ctx).authorizeUnkeyed,
        effect: async tx => {
          const id = await adapter.effect(tx);
          if (fault) throw new Error('before receipt');
          return id;
        },
        project: adapter.project,
      });
      if (!answer.replayed) await adapter.afterCommit();
      return { replayed: answer.replayed, data: JSON.parse(answer.value!.content[0]!.text) };
    }
    const threads = async () => (await client.query('SELECT id FROM document_comments WHERE org_id=$1 AND document_id=$2', [orgId, doc])).rows;
    const jobs = async () => (await client.query("SELECT id FROM job_queue WHERE org_id=$1 AND dedupe_key LIKE 'document-notice:%'", [orgId])).rowCount;
    const tree = async () => (await client.query('SELECT id FROM documents WHERE org_id=$1 AND id=ANY($2::text[]) AND is_deleted', [orgId, [doc, child]])).rowCount;
    const proposals = async () => (await client.query('SELECT status FROM document_suggestions WHERE org_id=$1 AND document_id=$2', [orgId, doc])).rows;
    for (const [name, payload] of [['document_comment', comment], ['document_edit', edit], ['note_archive', archive]] as const) {
      const result = await handler(name)({ ...payload, idempotency_key: 'one' }, ctx);
      assert.match(result.content[0]!.text, /UNKNOWN_COMPLETION/);
    }
    const privateDrive = await fx.insertDrive({ kind: 'private' });
    const privateDoc = await fx.insertDocument({ driveId: privateDrive });
    await fx.share(privateDoc, { user: member }, 'view');
    await assert.rejects(run('document_comment', { ...comment, document_id: privateDoc }), { code: 'FORBIDDEN_ROLE' });
    await assert.rejects(run('note_archive', { note_id: privateDoc }), { code: 'FORBIDDEN_ROLE' });
    await assert.rejects(run('document_edit', { ...edit, document_id: privateDoc }), { code: 'FORBIDDEN_ROLE' });
    await assert.rejects(run('document_comment', { ...comment, block_id: 'missing' }), { code: 'BLOCK_NOT_FOUND' });
    await assert.rejects(run('document_comment', comment, 'one', true), /before receipt/);
    assert.equal((await threads()).length, 0);
    assert.equal(await jobs(), 0);
    const pair = await Promise.allSettled([run('document_comment', comment), run('document_comment', comment)]);
    assert.equal(pair.filter(r => r.status === 'fulfilled' && !r.value.replayed).length, 1);
    for (const r of pair) if (r.status === 'rejected') assert.equal(r.reason.code, 'INTENT_BUSY');
    const retry = await run('document_comment', comment);
    assert.ok(retry.replayed);
    assert.deepEqual(await threads(), [{ id: retry.data.comment_id }]);
    assert.equal(await jobs(), 1);
    await assert.rejects(run('document_comment', { ...comment, body_markdown: 'changed' }), { code: 'IDEMPOTENCY_CONFLICT' });
    const competing = await Promise.allSettled([comment, { ...comment, body_markdown: 'different intent' }]
      .map(input => run('document_comment', input, 'conflict')));
    assert.equal(competing.filter(r => r.status === 'fulfilled').length, 1);
    for (const r of competing) if (r.status === 'rejected') assert.ok(['INTENT_BUSY', 'IDEMPOTENCY_CONFLICT'].includes(r.reason.code));
    assert.equal((await threads()).length, 2);
    assert.equal(await jobs(), 2);
    await client.query("UPDATE orgs SET trust_level='standard' WHERE id=$1", [orgId]);
    assert.equal(await setAgentEditMode(orgId, member, 'direct'), 'direct');
    await assert.rejects(run('document_edit', { ...edit, mode: 'direct' }), { code: 'UNSUPPORTED_IN_CLIENT' });
    await assert.rejects(run('document_edit', edit, 'one', true), /before receipt/);
    assert.equal((await proposals()).length, 0);
    const proposal = await run('document_edit', edit);
    assert.equal(proposal.data.landing, 'suggest');
    assert.equal((await run('document_edit', edit)).data.action_id, proposal.data.action_id);
    assert.deepEqual(await proposals(), [{ status: 'pending' }]);
    if (sheetsEnabled()) {
      const created = await handler('document_create')({ title: 'sheet', kind: 'spreadsheet', drive_id: driveId }, ctx);
      const sheetId = JSON.parse(created.content[0]!.text).document_id;
      assert.ok(sheetId);
      const cells = { ...comment, document_id: sheetId, range: 'A1:B2' };
      const thread = await run('document_comment', cells, 'sheet');
      assert.equal((await run('document_comment', cells, 'sheet')).data.comment_id, thread.data.comment_id);
      const sheetEdit = { ...edit, document_id: sheetId, ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 4 }] }] };
      await assert.rejects(run('sheet_write_cells', { ...sheetEdit, mode: 'direct' }), { code: 'UNSUPPORTED_IN_CLIENT' });
      await assert.rejects(run('sheet_write_cells', sheetEdit, 'one', true), /before receipt/);
      const suggested = await run('sheet_write_cells', sheetEdit);
      assert.ok(suggested.data.action_id);
      assert.equal((await run('sheet_write_cells', sheetEdit)).data.action_id, suggested.data.action_id);
    }
    await assert.rejects(run('note_archive', archive, 'one', true), /before receipt/);
    assert.equal(await tree(), 0);
    assert.equal(deleted.length, 0);
    assert.deepEqual(await proposals(), [{ status: 'pending' }]);
    const done = await run('note_archive', archive);
    assert.deepEqual(done.data, { archived: true });
    assert.equal(await tree(), 2);
    assert.deepEqual(await proposals(), [{ status: 'cancelled' }]);
    assert.deepEqual(deleted, [[doc, child].sort()]);
    assert.deepEqual((await run('document_comment', comment)).data, { commented: true });
    assert.deepEqual((await run('document_edit', edit)).data, { landing: 'suggest' });
    await restoreDocument({ orgId, userId: member, documentId: doc });
    assert.ok((await run('note_archive', archive)).replayed);
    assert.equal(await tree(), 0);
    assert.equal(deleted.length, 1);
    const other = await fx.insertDocument({ driveId });
    const unkeyed = await handler('note_archive')({ note_id: other }, ctx);
    assert.deepEqual(JSON.parse(unkeyed.content[0]!.text), { archived: true });
    assert.deepEqual(deleted[1], [other]);
    await client.query('UPDATE mcp_tokens SET revoked_at=now() WHERE org_id=$1 AND id=$2', [orgId, tokenId]);
    await assert.rejects(run('document_comment', comment), { code: 'FORBIDDEN' });
    await assert.rejects(run('note_archive', archive), { code: 'FORBIDDEN' });
  } finally {
    off();
    await server.close();
    await client.query('DELETE FROM native_create_requests WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM document_user_settings WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM document_suggestions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM mcp_tokens WHERE org_id=$1', [orgId]);
    await fx.teardown();
    await closeDb();
  }
});
