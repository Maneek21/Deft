import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { nativeCreateRequests, oauthClients, oauthGrants } from '@deft/db/schema';
import * as oauth from '../src/lib/oauth-mcp.js';
import { driveMembers } from '@deft/db/documents';
import { ensurePersonalDrive } from '../src/lib/drives.js';
import { createDocument } from '../src/lib/documents.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { test } from 'node:test';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb, db } from '../src/lib/db.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { withIdempotency, wasReplayed, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { docsTools, documentTransaction } from '../src/lib/mcp-tools/human/domains/docs.js';

test('document receipt and document share the same commit and live authority', { skip: !safeTestDatabaseUrl() }, async () => {
  const fx = await setupDrivesFixture('docreceipt');
  const { orgId, people: { member }, client } = fx;
  const clientId = randomUUID();
  try {
    const scopes = ['read:workspace', 'write:workspace'];
    const { tokenId } = await issuePersonalMcpToken({ orgId, userId: member, createdBy: member, name: 'fixture', scopes });
    const ctx = { org_id: orgId, user_id: member, role: 'member' as const, principal_kind: 'human' as const,
      token_id: tokenId, scopes };
    const create = docsTools.find(tool => tool.name === 'document_create')!.handler;
    const homes = (user: string) => client.query("SELECT id FROM drives WHERE org_id=$1 AND owner_user_id=$2 AND kind='personal' AND NOT is_deleted AND frozen_at IS NULL", [orgId, user]);
    assert.equal((await homes(member)).rowCount, 0);
    const first = documentTransaction('document_create', { title: 'rollback first use' }, ctx);
    await assert.rejects(db.transaction(async tx => {
      assert.ok(await first.authorizeUnkeyed(tx));
      await first.effect(tx);
      throw new Error('rollback first use');
    }), /rollback first use/);
    assert.equal((await homes(member)).rowCount, 0);
    assert.equal((await client.query('SELECT id FROM documents WHERE org_id=$1 AND title=$2', [orgId, 'rollback first use'])).rowCount, 0);

    // An unrelated FK reference must not force a review or block private setup.
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE', [member]);
    try {
      const result = await create({ title: 'first use' }, ctx);
      assert.equal(result.isError, false);
      const home = await homes(member);
      assert.equal(home.rowCount, 1);
      const row = await client.query('SELECT drive_id FROM documents WHERE org_id=$1 AND id=$2',
        [orgId, JSON.parse(result.content[0]!.text).document_id]);
      assert.equal(row.rows[0].drive_id, home.rows[0].id);
    } finally {
      await client.query('ROLLBACK');
    }
    const personalDrive = (await homes(member)).rows[0].id as string;
    const fresh = await fx.addPerson();
    const freshToken = await issuePersonalMcpToken({ orgId, userId: fresh, createdBy: fresh, name: 'first use', scopes });
    const freshCtx = { ...ctx, user_id: fresh, token_id: freshToken.tokenId };
    const competing = { title: 'competing default' };
    await db.transaction(async tx => {
      const home = await ensurePersonalDrive(orgId, fresh, tx);
      // The uncommitted drive is invisible but the Web account lock is held.
      const busy = await create(competing, freshCtx);
      assert.equal(JSON.parse(busy.content[0]!.text).code, 'BUSY');
      await tx.insert(driveMembers).values({ org_id: orgId, drive_id: home.id, principal_type: 'user',
        principal_id: member, role: 'view', added_by: fresh });
    });
    assert.equal((await homes(fresh)).rowCount, 1);
    assert.equal(JSON.parse((await create(competing, freshCtx)).content[0]!.text).code, 'PREVIEW_REQUIRED');
    assert.equal((await client.query('SELECT id FROM documents WHERE org_id=$1 AND title=$2', [orgId, competing.title])).rowCount, 0);

    const payload = { title: 'transaction fixture', drive_id: personalDrive };
    assert.match((await create({ ...payload, idempotency_key: 'legacy' }, ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
    // The isolated test operation has never had a legacy writer. Production
    // operation names above must keep returning unknown without proof.
    const run = async (input = payload, fault = false) => {
      const adapter = documentTransaction('document_create', input, ctx);
      const value = await withIdempotency('test_document_create', { ...input, idempotency_key: 'one' }, ctx,
        async () => assert.fail('expected a keyed operation'), { transaction: {
          ...adapter, compatibility: 'new',
          effect: async tx => {
            const id = await adapter.effect(tx);
            if (fault) throw new Error('before receipt');
            return id;
          },
        } });
      if (value.isError) throw Object.assign(new Error(value.content[0]!.text), { code: value.content[0]!.text.split(':')[0] });
      return { replayed: wasReplayed(value), value };
    };
    const count = async () => (await client.query('SELECT id FROM documents WHERE org_id=$1 AND title=$2', [orgId, payload.title])).rowCount;
    await assert.rejects(run(payload, true), { code: 'UNKNOWN_COMPLETION' });
    assert.equal(await count(), 0);
    const pair = await Promise.allSettled([run(), run()]);
    assert.equal(pair.filter(r => r.status === 'fulfilled' && !r.value.replayed).length, 1);
    for (const r of pair) if (r.status === 'rejected') assert.equal(r.reason.code, 'INTENT_BUSY');
    assert.equal(await count(), 1);
    assert.equal((await run()).replayed, true);
    await assert.rejects(run({ ...payload, title: 'different' }), { code: 'IDEMPOTENCY_CONFLICT' });
    const documentId = JSON.parse((await run()).value.content[0]!.text).document_id;
    const grantId = randomUUID();
    await db.insert(oauthClients).values({ client_id: clientId, client_name: 'Fixture', redirect_uris: ['http://localhost/callback'] });
    await db.insert(oauthGrants).values({ id: grantId, org_id: orgId, user_id: member, client_id: clientId,
      app_name: 'Fixture', connector_profile: oauth.profileForScopes(scopes), scopes });
    const issued = await oauth.issueTokensForGrant(grantId, orgId, member, clientId, oauth.metadataUrls().resource, scopes);
    const actor = async (token: string) => ({ ...await oauth.resolveOAuthAccessToken(token), principal_kind: 'oauth' as const });
    const original = await actor(issued.access_token);
    const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
    const keyed = { ...payload, idempotency_key: 'known' };
    await db.insert(nativeCreateRequests).values({
      ...mcpIntent(secret, writeScope('document_create', 'known', original), payload), resource_id: documentId,
    });
    assert.ok(wasReplayed(await create(keyed, original)));
    const refreshed = await oauth.refreshOAuthAccessToken({ clientId, refreshToken: issued.refresh_token });
    const renewed = await actor(refreshed.access_token);
    assert.ok(wasReplayed(await create(keyed, renewed)));
    assert.match((await create({ ...keyed, title: 42 }, renewed)).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
    assert.match((await create(keyed, ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
    const update = docsTools.find(tool => tool.name === 'note_update')!.handler;
    const note = { note_id: documentId, icon: '  x  ', is_pinned: true };
    for (const extra of [{ icon: ' ' }, { icon: 'x'.repeat(65) }, { title: 'x'.repeat(501) }, { is_pinned: 'yes' }]) {
      assert.match((await update({ ...note, ...extra }, renewed)).content[0]!.text, /VALIDATION_ERROR/);
    }
    const pins = () => client.query('SELECT created_at FROM doc_favorites WHERE org_id=$1 AND user_id=$2 AND target_id=$3', [orgId, member, documentId]);
    assert.equal((await pins()).rowCount, 0);
    // The credential is valid when read, then expires behind a real drive
    // lock. A forbidden answer alone is insufficient: compare durable state.
    const state = async () => ({
      docs: (await client.query('SELECT id, title, icon, updated_at FROM documents WHERE org_id=$1 ORDER BY id', [orgId])).rows,
      pins: (await pins()).rows,
      counts: await Promise.all(['drives', 'drive_members', 'document_shares', 'document_attachments', 'job_queue',
        'notifications', 'attention_items', 'native_create_requests'].map(async name =>
        (await client.query('SELECT count(*) FROM ' + name + ' WHERE org_id=$1', [orgId])).rows[0].count)),
    });
    const createNote = docsTools.find(tool => tool.name === 'note_create')!.handler;
    const shared = await fx.insertDrive({ kind: 'private' });
    await fx.addDriveMember(shared, { user: member }, 'full');
    await fx.addDriveMember(shared, { space: fx.spaces.team }, 'view');
    const parent = await fx.insertDocument({ driveId: personalDrive });
    await fx.share(parent, { user: fx.people.member2 }, 'view');
    const inherited = await createDocument({ orgId, userId: member, title: 'Web child', parentDocumentId: parent });
    assert.equal((await client.query('SELECT id FROM document_shares WHERE org_id=$1 AND document_id=$2 AND principal_id=$3',
      [orgId, inherited.id, fx.people.member2])).rowCount, 1);
    const folder = await fx.insertFolder({ driveId: personalDrive });
    const nested = await fx.insertFolder({ driveId: personalDrive, parentFolderId: folder });
    await fx.linkFolder(folder, fx.spaces.team, 'view');
    const linkedParent = await fx.insertDocument({ driveId: personalDrive, folderId: nested });
    const sole = await fx.insertDrive({ kind: 'private' });
    await fx.addDriveMember(sole, { user: member }, 'full');
    const plain = await fx.insertFolder({ driveId: sole });
    const plainParent = await fx.insertDocument({ driveId: sole });
    const hidden = await fx.insertDrive({ kind: 'private' });
    const hiddenDoc = await fx.insertDocument({ driveId: hidden });
    const linkedOnly = await fx.insertFolder({ driveId: hidden });
    await fx.linkFolder(linkedOnly, fx.spaces.team, 'edit');
    const untouched = await state();
    for (const [target, code] of [
      [{ drive_id: hidden }, 'NOT_FOUND'],
      [{ drive_id: hidden, folder_id: linkedOnly }, 'PREVIEW_REQUIRED'],
      [{ drive_id: fx.workspaceDriveId, parent_document_id: hiddenDoc }, 'NOT_FOUND'],
      [{ drive_id: personalDrive, parent_document_id: plainParent }, 'PARENT_NOT_IN_DRIVE'],
      [{ drive_id: fx.workspaceDriveId, folder_id: plain }, 'FOLDER_NOT_IN_DRIVE'],
      [{ parent_document_id: linkedParent }, 'PREVIEW_REQUIRED'],
    ] as const) {
      const answer = await create({ title: 'invalid destination', ...target }, ctx);
      assert.equal(JSON.parse(answer.content[0]!.text).code, code);
      assert.deepEqual(await state(), untouched);
    }
    const privateNote = await createNote({ title: 'private note', icon: ' star ', is_pinned: true }, ctx);
    const noteId = JSON.parse(privateNote.content[0]!.text).note.id;
    assert.deepEqual((await client.query('SELECT drive_id, icon FROM documents WHERE org_id=$1 AND id=$2',
      [orgId, noteId])).rows, [{ drive_id: personalDrive, icon: 'star' }]);
    assert.equal((await client.query('SELECT target_id FROM doc_favorites WHERE org_id=$1 AND user_id=$2 AND target_id=$3',
      [orgId, member, noteId])).rowCount, 1);

    async function waitForDrive() {
      const deadline = Date.now() + 5000;
      while (!(await client.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))')).rowCount) {
        assert.ok(Date.now() < deadline, 'write must wait for the drive lock');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    await fx.share(hiddenDoc, { user: member }, 'view');
    await client.query('BEGIN');
    await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR SHARE', [orgId, hidden]);
    await client.query('SELECT id FROM documents WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, hiddenDoc]);
    const pin = update({ note_id: hiddenDoc, is_pinned: true }, ctx);
    try {
      await waitForDrive();
      await client.query('DELETE FROM document_shares WHERE org_id=$1 AND document_id=$2 AND principal_id=$3', [orgId, hiddenDoc, member]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    assert.equal(JSON.parse((await pin).content[0]!.text).code, 'NOT_FOUND');
    assert.equal((await client.query('SELECT target_id FROM doc_favorites WHERE org_id=$1 AND user_id=$2 AND target_id=$3',
      [orgId, member, hiddenDoc])).rowCount, 0);

    const moving = await fx.insertDocument({ driveId: sole });
    await client.query('BEGIN');
    await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, sole]);
    const child = create({ title: 'moving parent', parent_document_id: moving }, ctx);
    try {
      await waitForDrive();
      await client.query('UPDATE documents SET drive_id=$3 WHERE org_id=$1 AND id=$2', [orgId, moving, personalDrive]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    assert.equal(JSON.parse((await child).content[0]!.text).code, 'PARENT_NOT_IN_DRIVE');
    assert.equal((await client.query('SELECT id FROM documents WHERE org_id=$1 AND parent_document_id=$2', [orgId, moving])).rowCount, 0);
    const previousFlag = process.env.DEFT_SHEETS_ENABLED;
    try {
      process.env.DEFT_SHEETS_ENABLED = 'true';
      for (const kind of ['document', 'spreadsheet']) {
        const input = { kind, title: 'Private ' + kind };
        const created = await create(input, ctx);
        const id = JSON.parse(created.content[0]!.text).document_id;
        assert.equal((await client.query('SELECT drive_id FROM documents WHERE org_id=$1 AND id=$2', [orgId, id])).rows[0].drive_id, personalDrive);
        for (const target of [{ drive_id: sole }, { drive_id: sole, folder_id: plain },
          ...(kind === 'document' ? [{ parent_document_id: plainParent }] : [])]) {
          const answer = await create({ ...input, ...target }, ctx);
          const createdId = JSON.parse(answer.content[0]!.text).document_id;
          const row = await client.query('SELECT drive_id, folder_id, parent_document_id FROM documents WHERE org_id=$1 AND id=$2', [orgId, createdId]);
          assert.deepEqual(row.rows, [{ drive_id: sole, folder_id: 'folder_id' in target ? plain : null,
            parent_document_id: 'parent_document_id' in target ? plainParent : null }]);
        }
        if (kind === 'spreadsheet') {
          process.env.DEFT_SHEETS_ENABLED = 'false';
          const answer = await create({ title: 'hidden sheet', parent_document_id: id }, ctx);
          assert.deepEqual(JSON.parse(answer.content[0]!.text), { code: 'NOT_FOUND', error: 'Document not found' });
          process.env.DEFT_SHEETS_ENABLED = 'true';
        }
        const before = await state();
        for (const target of [{ drive_id: fx.workspaceDriveId }, { drive_id: shared }, { folder_id: nested },
          ...(kind === 'document' ? [{ parent_document_id: parent }, { parent_document_id: inherited.id }] : [])]) {
          assert.match((await create({ ...input, ...target, confirmed: true }, ctx)).content[0]!.text, /PREVIEW_REQUIRED/);
          assert.deepEqual(await state(), before);
        }
        await client.query('BEGIN');
        await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, personalDrive]);
        const changing = create(input, ctx);
        try {
          await waitForDrive();
          await fx.addDriveMember(personalDrive, { user: fx.people.member2 }, 'view');
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
        assert.match((await changing).content[0]!.text, /PREVIEW_REQUIRED/);
        assert.match((await createNote({ title: 'default' }, ctx)).content[0]!.text, /PREVIEW_REQUIRED/);
        await client.query('DELETE FROM drive_members WHERE org_id=$1 AND drive_id=$2 AND principal_id=$3',
          [orgId, personalDrive, fx.people.member2]);
        assert.deepEqual(await state(), before);
      }
    } finally {
      if (previousFlag === undefined) delete process.env.DEFT_SHEETS_ENABLED;
      else process.env.DEFT_SHEETS_ENABLED = previousFlag;
    }
    const baseline = await state();
    for (const visibility of ['space', 'org']) {
      const result = await createNote({ visibility, visibility_space_id: fx.spaces.team, is_pinned: true, confirmed: true,
        content: '<img src="file:private">' }, renewed);
      assert.match(result.content[0]!.text, /PREVIEW_REQUIRED/);
      assert.deepEqual(await state(), baseline);
    }
    for (const attempt of [
      () => update({ note_id: documentId, title: 'expired title' }, renewed),
      () => update({ note_id: documentId, is_pinned: true }, renewed),
      () => create({ ...payload, title: 'expired creation' }, renewed),
    ]) {
      const expires = new Date(Date.now() + 2500);
      await client.query('UPDATE oauth_access_tokens SET expires_at=$3 WHERE org_id=$1 AND id=$2', [orgId, renewed.token_id, expires]);
      await client.query('BEGIN');
      await client.query('SELECT id FROM drives WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, personalDrive]);
      const pending = attempt();
      try {
        let blocked = false;
        while (Date.now() < expires.getTime()) {
          const wait = await client.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
          if (wait.rowCount) { blocked = true; break; }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(blocked, 'the target must be reached while the credential is live');
        await new Promise(resolve => setTimeout(resolve, Math.max(0, expires.getTime() - Date.now()) + 50));
      } finally {
        await client.query('ROLLBACK');
      }
      const result = await pending;
      assert.equal(JSON.parse(result.content[0]!.text).code, 'FORBIDDEN');
      assert.doesNotMatch(result.content[0]!.text, /expired title|expired creation|document_id/);
      assert.deepEqual(await state(), baseline);
    }
    await client.query('UPDATE oauth_access_tokens SET expires_at=$3 WHERE org_id=$1 AND id=$2',
      [orgId, renewed.token_id, new Date(Date.now() + 60_000)]);
    assert.equal((await update(note, renewed)).isError, false);
    await client.query("UPDATE doc_favorites SET created_at='2001-01-01' WHERE org_id=$1 AND user_id=$2 AND target_id=$3", [orgId, member, documentId]);
    assert.equal((await update(note, renewed)).isError, false);
    assert.ok((await pins()).rows[0].created_at.getFullYear() > 2001);
    assert.equal((await client.query('SELECT icon FROM documents WHERE org_id=$1 AND id=$2', [orgId, documentId])).rows[0].icon, 'x');
    assert.ok(await oauth.revokeGrant(grantId, orgId, member));
    assert.match((await create(keyed, renewed)).content[0]!.text, /FORBIDDEN/);
    assert.match((await update(note, renewed)).content[0]!.text, /FORBIDDEN/);
    await client.query('UPDATE documents SET is_deleted=true WHERE org_id=$1 AND title=$2', [orgId, payload.title]);
    assert.deepEqual(JSON.parse((await run()).value!.content[0]!.text), { created: true });
    await client.query('UPDATE mcp_tokens SET revoked_at=now() WHERE org_id=$1 AND id=$2', [orgId, tokenId]);
    await assert.rejects(run(), { code: 'FORBIDDEN' });
    assert.match((await create(payload, ctx)).content[0]!.text, /FORBIDDEN/);
    assert.equal(await count(), 1);
  } finally {
    await client.query('DELETE FROM oauth_grants WHERE org_id=$1 AND client_id=$2', [orgId, clientId]);
    await client.query('DELETE FROM oauth_clients WHERE client_id=$1', [clientId]);
    await client.query('DELETE FROM native_create_requests WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM mcp_tokens WHERE org_id=$1', [orgId]);
    await fx.teardown();
    await closeDb();
  }
});
