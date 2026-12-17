import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { accessLossBarrierCovers, currentAccessGeneration } from '../src/lib/document-access-change.js';
import { applySuggestion, rejectSuggestion, reviewSuggestion } from '../src/lib/document-suggestions.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { test } from 'node:test';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { documentRoutes } from '../src/routes/documents.js';
import { uploadRoutes } from '../src/routes/upload.js';
import { localFileStore } from '../src/lib/file-store.js';
import { buildDrivesTestApp, setupDrivesFixture } from './fixtures/drives-fixture.js';
import { startCollabTestServer } from './fixtures/collab-client.js';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { nativeCreateRequests, oauthClients, oauthGrants } from '@deft/db/schema';
import * as oauth from '../src/lib/oauth-mcp.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { wasReplayed, withIdempotency, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { documentActionTransaction } from '../src/lib/mcp-tools/documents.js';
import { docsTools } from '../src/lib/mcp-tools/human/domains/docs.js';
import { setAgentEditMode } from '../src/lib/document-edit-landing.js';
import { restoreDocument, softDeleteDocument } from '../src/lib/documents.js';
import { onDocumentEvent } from '../src/lib/document-events.js';

test('threads and proposals commit with receipts while archive requires review', { skip: !safeTestDatabaseUrl() }, async t => {
  const fx = await setupDrivesFixture('docactions');
  const server = await startCollabTestServer(fx);
  const { orgId, client, workspaceDriveId: driveId, people: { member } } = fx;
  const clientId = randomUUID();
  const deleted: string[][] = [];
  const off = onDocumentEvent(event => {
    if (event.orgId === orgId && event.type === 'deleted') deleted.push([...event.documentIds]);
  });
  try {
    const scopes = ['read:workspace', 'write:workspace'];
    const { tokenId, raw } = await issuePersonalMcpToken({ orgId, userId: member, createdBy: member, name: 'fixture', scopes });
    const ctx = { org_id: orgId, user_id: member, role: 'member' as const, principal_kind: 'human' as const,
      token_id: tokenId, scopes };
    const grantId = randomUUID();
    await db.insert(oauthClients).values({ client_id: clientId, client_name: 'Actions', redirect_uris: ['http://localhost/callback'] });
    await db.insert(oauthGrants).values({ id: grantId, org_id: orgId, user_id: member, client_id: clientId,
      app_name: 'Actions', connector_profile: oauth.profileForScopes(scopes), scopes });
    const issued = await oauth.issueTokensForGrant(grantId, orgId, member, clientId, oauth.metadataUrls().resource, scopes);
    const actor = { ...await oauth.resolveOAuthAccessToken(issued.access_token), principal_kind: 'oauth' as const };
    const app = new Hono().route('/api/mcp/v1', mcpServerV1Routes);
    const doc = await fx.insertDocument({ driveId });
    const child = await fx.insertDocument({ driveId, parentDocumentId: doc });
    const comment = { document_id: doc, body_markdown: 'fixture body' };
    const edit = { document_id: doc, summary: 'change', mode: 'suggest', ops: [{ op: 'append', markdown: 'fixture addition' }] };
    const archive = { note_id: doc };
    const handler = (name: string) => docsTools.find(tool => tool.name === name)!.handler;
    // Only these isolated test operations have no legacy writers. Production
    // requests retain the historical proof requirement on the same payload.
    async function run(tool: 'document_comment' | 'document_edit' | 'sheet_write_cells',
      input: Record<string, unknown>, key = 'one', fault = false, loseDelivery = false, principal: HumanToolContext = ctx) {
      const adapter = documentActionTransaction(tool, input, principal);
      let refusal: unknown;
      const answer = await withIdempotency('test_' + tool, { ...input, idempotency_key: key }, principal,
        async () => assert.fail('expected a keyed operation'), { transaction: {
          ...adapter, compatibility: 'new',
          effect: async tx => {
            try {
              const id = await adapter.effect(tx);
              if (fault) throw new Error('before receipt');
              return id;
            } catch (error) { refusal = error; throw error; }
          },
        } });
      const text = answer.content[0]!.text;
      if (answer.isError) {
        // Preserve both observations. The keyed host currently normalizes
        // domain errors even when the effect saw a specific refusal.
        const publicCode = text.split(':')[0];
        const error = refusal instanceof Error ? refusal : Object.assign(new Error(text), { code: publicCode });
        throw Object.assign(error, { publicCode, publicText: text });
      }
      if (!loseDelivery) {
        await adapter.afterCommit();
        await adapter.afterCommit();
      }
      return { replayed: wasReplayed(answer), data: JSON.parse(text) };
    }
    const threads = async () => (await client.query('SELECT id FROM document_comments WHERE org_id=$1 AND document_id=$2', [orgId, doc])).rows;
    const jobs = async () => (await client.query("SELECT id FROM job_queue WHERE org_id=$1 AND dedupe_key LIKE 'document-notice:%'", [orgId])).rowCount;
    const tree = async () => (await client.query('SELECT id FROM documents WHERE org_id=$1 AND id=ANY($2::text[]) AND is_deleted', [orgId, [doc, child]])).rowCount;
    const proposals = async () => (await client.query('SELECT status FROM document_suggestions WHERE org_id=$1 AND document_id=$2', [orgId, doc])).rows;
    for (const [name, payload] of [['document_comment', comment], ['document_edit', edit], ['note_archive', archive]] as const) {
      const result = await handler(name)({ ...payload, idempotency_key: 'one' }, ctx);
      if (name === 'note_archive') assert.match(result.content[0]!.text, /UNKNOWN_COMPLETION/);
      else assert.deepEqual(JSON.parse(result.content[0]!.text), { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' });
    }
    const privateDrive = await fx.insertDrive({ kind: 'private' });
    const privateDoc = await fx.insertDocument({ driveId: privateDrive });
    await fx.share(privateDoc, { user: member }, 'view');
    await assert.rejects(run('document_comment', { ...comment, document_id: privateDoc }), { code: 'FORBIDDEN_ROLE' });
    await assert.rejects(run('document_edit', { ...edit, document_id: privateDoc }), { code: 'FORBIDDEN_ROLE' });
    // Inspect contention from the blocking connection. Never wait on a
    // membership row while holding the account lock in the opposite order.
    async function blockedByFixture() {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const result = await client.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
        if (result.rowCount) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('expected the document transaction to wait');
    }
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [member]);
    const waiting = run('document_comment', { ...comment, document_id: privateDoc }, 'order').catch(error => error.code);
    try {
      await blockedByFixture();
      // The current platform already holds membership before account.
      // NOWAIT observes the inversion without creating a deadlock.
      await assert.rejects(client.query('SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2 FOR UPDATE NOWAIT',
        [orgId, member]), { code: '55P03' });
    } finally {
      await client.query('ROLLBACK');
    }
    assert.equal(await waiting, 'FORBIDDEN_ROLE');
    await fx.share(privateDoc, { user: member }, 'edit');
    await client.query('BEGIN');
    await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, privateDrive]);
    const pending = run('document_edit', { ...edit, document_id: privateDoc }, 'drive').catch(error => error.code);
    try {
      await blockedByFixture();
      await fx.share(privateDoc, { user: member }, 'view');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    assert.equal(await pending, 'FORBIDDEN_ROLE');

    const web = buildDrivesTestApp([{ path: '/api/documents', app: documentRoutes }, { path: '/api/upload', app: uploadRoutes }]);
    const headers = { 'x-drives-test-user': JSON.stringify({ id: member, org_id: orgId, role: 'member' }) };
    const staged: string[] = [];
    const removed: string[] = [];
    t.mock.method(localFileStore, 'put', async (key: string) => { staged.push(key); });
    t.mock.method(localFileStore, 'delete', async (key: string) => { removed.push(key); });
    const counts = async (tables: string[]) => Promise.all(tables.map(async name =>
      (await client.query('SELECT count(*) FROM ' + name + ' WHERE org_id=$1', [orgId])).rows[0].count));
    for (const [role, code] of [[null, 'NOT_FOUND'], ['view', 'FORBIDDEN_ROLE'], ['comment', 'CONFLICT']] as const) {
      const destination = await fx.insertDrive({ kind: 'private' });
      if (role) await fx.addDriveMember(destination, { user: member }, role);
      const moving = await fx.insertDocument({ driveId });
      const tables = ['document_comments', 'job_queue', 'native_create_requests'];
      const before = await counts(tables);
      await client.query('BEGIN');
      await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, driveId]);
      const result = run('document_comment', { ...comment, document_id: moving }, 'move-' + code)
        .then(() => null, error => error);
      try {
        await blockedByFixture();
        await client.query('UPDATE documents SET drive_id=$3 WHERE org_id=$1 AND id=$2', [orgId, moving, destination]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      const refusal = await result;
      assert.equal(refusal?.code, code);
      assert.equal(refusal.publicCode, 'UNKNOWN_COMPLETION');
      assert.equal(refusal.publicText, 'UNKNOWN_COMPLETION: Check the original receipt before trying again.');
      assert.deepEqual(await counts(tables), before);
    }
    for (const upload of [false, true]) {
      for (const [role, status, code] of [[null, 404, 'NOT_FOUND'], ['view', 403, 'FORBIDDEN_ROLE'], ['edit', 409, 'CONFLICT']] as const) {
        const destination = await fx.insertDrive({ kind: 'private' });
        if (role) await fx.addDriveMember(destination, { user: member }, role);
        const moving = await fx.insertDocument({ driveId, title: 'unchanged' });
        const tables = ['files', 'document_attachments', 'document_versions'];
        const before = await counts(tables);
        const puts = staged.length;
        const form = new FormData();
        form.append('file', new Blob(['fixture'], { type: 'text/plain' }), 'fixture.txt');
        await client.query('BEGIN');
        await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, driveId]);
        const request = upload
          ? web.request('/api/upload?document_id=' + moving, { method: 'POST', headers, body: form })
          : web.request('/api/documents/' + moving, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'stale rename' }) });
        try {
          await blockedByFixture();
          await client.query('UPDATE documents SET drive_id=$3 WHERE org_id=$1 AND id=$2', [orgId, moving, destination]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
        const response = await request;
        assert.equal(response.status, status);
        assert.equal((await response.json() as { code: string }).code, code);
        assert.equal((await client.query('SELECT title FROM documents WHERE org_id=$1 AND id=$2', [orgId, moving])).rows[0].title, 'unchanged');
        assert.deepEqual(await counts(tables), before);
        assert.equal(staged.length, puts + Number(upload));
        assert.deepEqual(removed, staged);
      }
    }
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
    const previousFlag = process.env.DEFT_SHEETS_ENABLED;
    try {
      process.env.DEFT_SHEETS_ENABLED = 'true';
      const sheetDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: member });
      const created = await handler('document_create')({ title: 'sheet', kind: 'spreadsheet', drive_id: sheetDrive }, ctx);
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
      const limitedDrive = await fx.insertDrive({ kind: 'private' });
      await fx.addDriveMember(limitedDrive, { user: fx.people.owner }, 'full');
      const { createDocument } = await import('../src/lib/documents.js');
      const { id: limitedSheet } = await createDocument({
        orgId, userId: fx.people.owner, driveId: limitedDrive, title: 'Untitled', kind: 'spreadsheet',
      });
      await fx.share(limitedSheet, { user: member }, 'view');
      await assert.rejects(run('document_edit', { ...edit, document_id: sheetId }, 'kind'), { code: 'WRONG_DOCUMENT_KIND' });
      await assert.rejects(run('sheet_write_cells', { ...sheetEdit, document_id: limitedSheet }, 'view'), { code: 'FORBIDDEN_ROLE' });
      // Use the real OAuth grant on the same payloads. A personal receipt
      // must never satisfy this other credential family.
      for (const [tool, input] of [['document_comment', cells], ['sheet_write_cells', sheetEdit],
        ['document_edit', { ...edit, document_id: child }]] as const) {
        assert.deepEqual(JSON.parse((await handler(tool)({ ...input, idempotency_key: 'one' }, actor)).content[0]!.text),
          { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' });
        const created = await run(tool, input, 'one', false, false, actor);
        assert.equal(created.replayed, false);
        assert.ok((await run(tool, input, 'one', false, false, actor)).replayed);
      }
      assert.match((await handler('note_archive')(archive, actor)).content[0]!.text, /PREVIEW_REQUIRED/);
      for (const [tool, input, target] of [
        ['document_comment', cells, sheetDrive], ['sheet_write_cells', sheetEdit, sheetDrive],
        ['document_edit', { ...edit, document_id: child }, driveId],
      ] as const) {
        const tables = ['document_comments', 'document_suggestions', 'agent_actions', 'job_queue',
          'attention_items', 'notifications', 'native_create_requests'];
        const before = await counts(tables);
        const expires = new Date(Date.now() + 2500);
        await client.query('UPDATE oauth_access_tokens SET expires_at=$3 WHERE org_id=$1 AND id=$2', [orgId, actor.token_id, expires]);
        await client.query('BEGIN');
        await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, target]);
        const expired = run(tool, input, 'expiry', false, false, actor).catch(error => [error.code, error.publicCode]);
        try {
          await blockedByFixture();
          assert.ok(Date.now() < expires.getTime(), 'target wait must start with a live access token');
          await new Promise(resolve => setTimeout(resolve, expires.getTime() - Date.now() + 50));
        } finally {
          await client.query('ROLLBACK');
        }
        assert.deepEqual(await expired, ['FORBIDDEN', 'FORBIDDEN']);
        assert.deepEqual(await counts(tables), before);
        await client.query('UPDATE oauth_access_tokens SET expires_at=$3 WHERE org_id=$1 AND id=$2',
          [orgId, actor.token_id, new Date(Date.now() + 60_000)]);
      }
      assert.ok(await oauth.revokeGrant(grantId, orgId, member));
      for (const [tool, input] of [['document_comment', cells], ['sheet_write_cells', sheetEdit],
        ['document_edit', { ...edit, document_id: child }]] as const) {
        await assert.rejects(run(tool, input, 'one', false, false, actor), { code: 'FORBIDDEN' });
      }
      assert.match((await handler('note_archive')(archive, actor)).content[0]!.text, /FORBIDDEN/);
      process.env.DEFT_SHEETS_ENABLED = 'false';
      for (const extra of [{ is_pinned: true }, { title: 'changed' }]) {
        const result = await handler('note_update')({ note_id: sheetId, ...extra }, ctx);
        assert.equal(JSON.parse(result.content[0]!.text).code, 'NOT_FOUND');
      }
      assert.equal((await client.query('SELECT target_id FROM doc_favorites WHERE org_id=$1 AND target_id=$2', [orgId, sheetId])).rowCount, 0);
      assert.equal((await client.query('SELECT title FROM documents WHERE org_id=$1 AND id=$2', [orgId, sheetId])).rows[0].title, 'sheet');
      for (const document_id of [limitedSheet, sheetId]) {
        await assert.rejects(run('document_edit', { ...edit, document_id }, 'hidden'), { code: 'NOT_FOUND' });
        await assert.rejects(run('sheet_write_cells', { ...sheetEdit, document_id }, 'hidden'), { code: 'NOT_FOUND' });
      }
      assert.deepEqual((await run('sheet_write_cells', sheetEdit)).data, { landing: 'suggest' });
      assert.deepEqual((await run('document_comment', cells, 'sheet')).data, { commented: true });
    } finally {
      if (previousFlag === undefined) delete process.env.DEFT_SHEETS_ENABLED;
      else process.env.DEFT_SHEETS_ENABLED = previousFlag;
    }
    const snapshot = async () => ({
      generation: currentAccessGeneration(), deleted: deleted.length,
      barriers: [doc, child].map(id => accessLossBarrierCovers(orgId, id, member)),
      documents: (await client.query('SELECT id, revision, updated_at, deleted_at, is_deleted FROM documents WHERE org_id=$1 ORDER BY id', [orgId])).rows,
      proposals: await proposals(),
      effects: await Promise.all(['attention_items', 'attention_events', 'job_queue', 'notifications', 'document_versions', 'document_comments',
        'agent_actions', 'document_shares', 'native_create_requests'].map(async table =>
        (await client.query('SELECT count(*) FROM ' + table + ' WHERE org_id=$1', [orgId])).rows[0].count)),
    });
    // Seed real operation receipts. The personal tools must not even project
    // them. The independent transaction scenarios above use test operations.
    const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
    const held = [['document_edit', edit, proposal.data.action_id],
      ['document_comment', comment, retry.data.comment_id],
      ['sheet_write_cells', { ...edit, ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 2 }] }] }, randomUUID()]] as const;
    for (const [name, input, resource_id] of held) {
      await db.insert(nativeCreateRequests).values({
        ...mcpIntent(secret, writeScope(name, 'stored', ctx), input), resource_id,
      });
    }
    const before = await snapshot();
    for (const [name, input] of held) {
      for (const key of [undefined, 'new', 'stored']) {
        const result = await handler(name)({ ...input, ...(key ? { idempotency_key: key } : {}) }, ctx);
        assert.equal(result.isError, true);
        assert.equal(wasReplayed(result), false);
        assert.deepEqual(JSON.parse(result.content[0]!.text), { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' });
        assert.deepEqual(await snapshot(), before);
      }
    }
    for (const path of ['', '/tools/call']) {
      for (const extra of [{}, { preview: true }, { confirmed: true, manifest: 'unsigned' }]) {
        const params = { name: 'note_archive', arguments: { ...archive, ...extra } };
        const response = await app.request('/api/mcp/v1' + path, {
          method: 'POST', headers: { authorization: 'Bearer ' + raw, 'content-type': 'application/json' },
          body: JSON.stringify(path ? params : { jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
        });
        assert.match(await response.text(), /PREVIEW_REQUIRED/);
        assert.deepEqual(await snapshot(), before);
      }
    }
    const old = await fx.insertDocument({ driveId, parentDocumentId: doc, deleted: true });
    const hidden = await fx.insertDocument({ driveId, parentDocumentId: old });
    await softDeleteDocument({ orgId, userId: member, documentId: doc });
    assert.equal(await tree(), 2);
    const history = await client.query('SELECT id, is_deleted, deleted_at FROM documents WHERE org_id=$1 AND id=ANY($2::text[])', [orgId, [old, hidden]]);
    assert.equal(history.rows.find(row => row.id === hidden).is_deleted, false);
    assert.equal(history.rows.find(row => row.id === old).is_deleted, true);
    assert.deepEqual(await proposals(), [{ status: 'cancelled' }]);
    assert.deepEqual(deleted, [[doc, child].sort()]);
    assert.deepEqual((await run('document_comment', comment)).data, { commented: true });
    assert.deepEqual((await run('document_edit', edit)).data, { landing: 'suggest' });
    await restoreDocument({ orgId, userId: member, documentId: doc });
    await db.insert(nativeCreateRequests).values({ ...mcpIntent(secret, writeScope('note_archive', 'done', ctx), archive), resource_id: doc });
    const replay = await handler('note_archive')({ ...archive, idempotency_key: 'done' }, ctx);
    assert.ok(wasReplayed(replay));
    assert.deepEqual(JSON.parse(replay.content[0]!.text), { archived: true });
    assert.equal(await tree(), 0);
    assert.equal((await client.query('SELECT is_deleted FROM documents WHERE org_id=$1 AND id=$2', [orgId, old])).rows[0].is_deleted, true);
    assert.equal(deleted.length, 1);
    for (const decision of ['accepted', 'rejected']) {
      const proposed = await run('document_edit', edit, decision, false, decision === 'rejected');
      const actionId = proposed.data.action_id;
      const suggestion = async () => (await client.query('SELECT id, status FROM document_suggestions WHERE org_id=$1 AND action_id=$2', [orgId, actionId])).rows;
      const attention = async () => (await client.query('SELECT id FROM attention_items WHERE org_id=$1 AND source_id=$2', [orgId, actionId])).rowCount;
      const review = { orgId, userId: member, suggestionId: (await suggestion())[0].id };
      const { revision } = await reviewSuggestion(review);
      assert.equal(await attention(), decision === 'accepted' ? 1 : 0);
      if (decision === 'accepted') await applySuggestion({ ...review, blockIds: 'all', revision });
      else await rejectSuggestion(review);
      const settled = await snapshot();
      assert.equal((await run('document_edit', edit, decision)).data.action_id, actionId);
      assert.deepEqual(await suggestion(), [{ id: review.suggestionId, status: decision }]);
      assert.deepEqual(await snapshot(), settled);
    }
    await client.query('UPDATE mcp_tokens SET revoked_at=now() WHERE org_id=$1 AND id=$2', [orgId, tokenId]);
    await assert.rejects(run('document_comment', comment), { code: 'FORBIDDEN' });
    assert.match((await handler('note_archive')({ ...archive, idempotency_key: 'done' }, ctx)).content[0]!.text, /FORBIDDEN/);
  } finally {
    off();
    await server.close();
    await client.query('DELETE FROM oauth_grants WHERE org_id=$1 AND client_id=$2', [orgId, clientId]);
    await client.query('DELETE FROM oauth_clients WHERE client_id=$1', [clientId]);
    await client.query('DELETE FROM native_create_requests WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM document_user_settings WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM document_suggestions WHERE org_id=$1', [orgId]);
    for (const table of ['attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers', 'agent_mcp_call_audit']) {
      await client.query('DELETE FROM ' + table + ' WHERE org_id=$1', [orgId]);
    }
    await client.query('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM mcp_tokens WHERE org_id=$1', [orgId]);
    await fx.teardown();
    await closeDb();
  }
});
