/**
 * Suggestion accept and reject events: without live editing, accepting or
 * rejecting a suggestion sends one `document:updated` event to open readers,
 * none to someone without access, and none when the change fails.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-suggestion-events-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { attentionItems } from '@deft/db/schema';
import { jsonToText } from '@deft/doc-schema';
import { closeDb, db } from '../src/lib/db.js';
import type { DocumentEditOp } from '../src/lib/document-edit.js';
import { proposeDocumentEdit } from '../src/lib/document-suggestions.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { agentRoutes } from '../src/routes/agent.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { socketHarness, waitFor } from './fixtures/drives-socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

type JSONContent = Parameters<typeof jsonToText>[0];

let fx: DrivesFixture | undefined;
let deftyId = '';
let dmId = '';

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('suggest-ev', {
    routes: [
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/agent', app: agentRoutes },
    ],
  });
  deftyId = await ensureDeftyMembership(fx.orgId);
  dmId = randomUUID();
  await fx.client.query(
    "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'dm-suggest-ev', 'dm', $3)",
    [dmId, fx.orgId, fx.people.member],
  );
  for (const userId of [fx.people.member, deftyId]) {
    await fx.client.query(
      'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
      [randomUUID(), dmId, userId],
    );
  }
});

after(async () => {
  if (fx) {
    for (const table of ['document_suggestions', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const paragraph = (id: string, text: string): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  content: [{ type: 'text', text }],
});

async function setupPrivateDocWithSuggestion() {
  const driveId = await fx!.insertDrive({ kind: 'private' });
  const blockId = randomUUID();
  const docId = await fx!.insertDocument({
    driveId,
    title: 'Brief',
    json: { type: 'doc', content: [paragraph(blockId, 'Original text')] },
  });
  const asker = fx!.people.member;
  const reader = fx!.people.member2;
  const noAccess = await fx!.addPerson({ role: 'member' });
  await fx!.share(docId, { user: asker }, 'edit');
  await fx!.share(docId, { user: reader }, 'view');

  const messageId = randomUUID();
  await fx!.client.query(
    "INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Suggested edit')",
    [messageId, fx!.orgId, dmId, deftyId],
  );
  const actionId = randomUUID();
  await fx!.client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, conversation_id, message_id, source, action, params, approval_tier, approval_status)
     VALUES ($1, $2, $3, $4, $5, 'mention', 'edit_document', $6, 'quick', 'pending')`,
    [actionId, fx!.orgId, asker, dmId, messageId, JSON.stringify({ document_id: docId, summary: 'Tighten wording' })],
  );
  const ops: DocumentEditOp[] = [{ op: 'replace', block_id: blockId, markdown: 'Updated text' }];
  const { suggestionId } = await db.transaction((tx) => proposeDocumentEdit(tx, {
    orgId: fx!.orgId, documentId: docId, actionId, askerId: asker, agentUserId: deftyId, ops,
  }));
  const { rows: [row] } = await fx!.client.query('SELECT revision FROM documents WHERE id = $1', [docId]);
  return { driveId, docId, blockId, suggestionId, actionId, revision: Number(row.revision), asker, reader, noAccess };
}

test('accepting a suggestion sends one document:updated event to open readers, none to someone without access, and none on failure', { skip: !url && SKIP }, async () => {
  const ctx = await setupPrivateDocWithSuggestion();
  const sockets = await socketHarness(fx!.orgId, [ctx.asker, ctx.reader, ctx.noAccess]);
  try {
    // Non-asker refusal: 403, no event.
    const denied = await fx!.request(ctx.reader, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/apply`, {
      block_ids: [ctx.blockId], revision: ctx.revision,
    });
    assert.equal(denied.status, 403);

    // Stale revision conflict: 409, no event.
    const stale = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/apply`, {
      block_ids: [ctx.blockId], revision: ctx.revision + 99,
    });
    assert.equal(stale.status, 409);

    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), []);
    assert.deepEqual(sockets.updates(ctx.reader), []);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);

    // Accepted suggestion commits and notifies every current viewer once.
    const applied = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/apply`, {
      block_ids: [ctx.blockId], revision: ctx.revision,
    });
    assert.equal(applied.status, 200);

    await waitFor(
      () => sockets.updates(ctx.asker).length >= 1 && sockets.updates(ctx.reader).length >= 1,
      'document:updated delivered after accept',
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.reader), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);
  } finally {
    await sockets.close();
  }
});

test('rejecting a suggestion sends one document:updated event to open readers, none to someone without access, and none on failure', { skip: !url && SKIP }, async () => {
  const ctx = await setupPrivateDocWithSuggestion();
  const sockets = await socketHarness(fx!.orgId, [ctx.asker, ctx.reader, ctx.noAccess]);
  try {
    // Non-asker refusal: 403, no event.
    const denied = await fx!.request(ctx.reader, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/reject`);
    assert.equal(denied.status, 403);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), []);
    assert.deepEqual(sockets.updates(ctx.reader), []);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);

    // Rejected suggestion commits and notifies every current viewer once.
    const rejected = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/reject`);
    assert.equal(rejected.status, 200);

    await waitFor(
      () => sockets.updates(ctx.asker).length >= 1 && sockets.updates(ctx.reader).length >= 1,
      'document:updated delivered after reject',
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.reader), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);

    // Rejecting an already-rejected suggestion fails with 409 and sends nothing more.
    const again = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/reject`);
    assert.equal(again.status, 409);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sockets.updates(ctx.asker).length, 1);
    assert.equal(sockets.updates(ctx.reader).length, 1);
    assert.equal(sockets.updates(ctx.noAccess).length, 0);
  } finally {
    await sockets.close();
  }
});

test('document:updated is sent once right after accept commits even if the post-commit status read fails', { skip: !url && SKIP }, async (t) => {
  const ctx = await setupPrivateDocWithSuggestion();
  const sockets = await socketHarness(fx!.orgId, [ctx.asker, ctx.reader, ctx.noAccess]);
  const realSelect = db.select.bind(db);
  t.mock.method(db, 'select', ((fields?: Record<string, unknown>) => {
    if (fields && 'status' in fields && 'applied' in fields) {
      throw new Error('post-commit status read failed');
    }
    return (realSelect as any)(fields);
  }) as typeof db.select);
  try {
    const applied = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/apply`, {
      block_ids: [ctx.blockId], revision: ctx.revision,
    });
    assert.notEqual(applied.status, 200, 'post-commit failure bubbles out of apply');

    await waitFor(
      () => sockets.updates(ctx.asker).length >= 1 && sockets.updates(ctx.reader).length >= 1,
      'document:updated delivered before post-commit status read fails',
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.reader), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);
  } finally {
    await sockets.close();
  }
});

test('document:updated is sent once right after reject commits even if resolving attention fails', { skip: !url && SKIP }, async (t) => {
  const ctx = await setupPrivateDocWithSuggestion();
  const sockets = await socketHarness(fx!.orgId, [ctx.asker, ctx.reader, ctx.noAccess]);
  const realSelect = db.select.bind(db);
  t.mock.method(db, 'select', ((...args: unknown[]) => {
    const builder = (realSelect as any)(...args);
    const realFrom = builder.from.bind(builder);
    builder.from = (table: unknown, ...rest: unknown[]) => {
      if (table === attentionItems) throw new Error('post-commit attention read failed');
      return realFrom(table, ...rest);
    };
    return builder;
  }) as typeof db.select);
  try {
    const rejected = await fx!.request(ctx.asker, 'POST', `/api/documents/${ctx.docId}/suggestions/${ctx.suggestionId}/reject`);
    assert.equal(rejected.status, 500, 'post-commit attention failure bubbles out of reject');

    await waitFor(
      () => sockets.updates(ctx.asker).length >= 1 && sockets.updates(ctx.reader).length >= 1,
      'document:updated delivered before post-commit attention step fails',
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(sockets.updates(ctx.asker), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.reader), [{ id: ctx.docId, drive_id: ctx.driveId }]);
    assert.deepEqual(sockets.updates(ctx.noAccess), []);
  } finally {
    await sockets.close();
  }
});
