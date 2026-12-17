/**
 * The green dot on a document (170): GET /api/documents/:id/knowledge lists
 * the Knowledge pages made from a document (the note_to_wiki action's
 * after_state.source_document_id), only those the caller can open.
 *
 * - A member who can open the document and the page gets the page.
 * - A page the caller cannot open (another person's own page), a deleted
 *   page, and a page whose action never ran give nothing.
 * - A guest who can open the document gets nothing.
 * - Another workspace's page that names this document gives nothing; a
 *   person of another workspace, or one who cannot open the document, gets 404.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-knowledge-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let documentId: string;
let privateDocumentId: string;
const pageIds: Record<string, string> = {};

async function page(orgId: string, key: string, i: { scope?: 'org' | 'user'; userId: string; deleted?: boolean }): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, is_deleted)
    VALUES ($1, $2, $3, $4, 'fact', $5, $6, 'Body', $7)`,
  [id, orgId, i.scope ?? 'org', i.userId, `Page ${key}`, `page-${key}-${id.slice(0, 8)}`, i.deleted === true]);
  pageIds[key] = id;
  return id;
}

async function promoted(orgId: string, userId: string, sourceDocumentId: string, wikiPageId: string, executed = true): Promise<void> {
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, executed_at, after_state)
    VALUES ($1, $2, $3, 'note_to_wiki', $4::jsonb, 'full', 'approved', $5, $6::jsonb)`,
  [randomUUID(), orgId, userId, JSON.stringify({ note_id: sourceDocumentId }), executed ? new Date() : null,
    JSON.stringify({ wiki_page_id: wikiPageId, source_document_id: sourceDocumentId })]);
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('doc-knowledge', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  const { people } = fx;
  documentId = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Launch plan' });
  await fx.share(documentId, { user: people.guest }, 'view');
  const ownDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: people.member2, name: 'My drive' });
  privateDocumentId = await fx.insertDocument({ driveId: ownDrive, title: 'Private plan' });

  await promoted(fx.orgId, people.member, documentId, await page(fx.orgId, 'visible', { userId: people.member }));
  await promoted(fx.orgId, people.owner, documentId, await page(fx.orgId, 'owners-own', { scope: 'user', userId: people.owner }));
  await promoted(fx.orgId, people.member, documentId, await page(fx.orgId, 'deleted', { userId: people.member, deleted: true }));
  await promoted(fx.orgId, people.member, documentId, await page(fx.orgId, 'not-run', { userId: people.member }), false);
  // Another workspace's page whose action names this document's id.
  await promoted(fx.otherOrgId, people.outsider, documentId, await page(fx.otherOrgId, 'other-org', { userId: people.outsider }));
  await promoted(fx.orgId, people.member2, privateDocumentId, await page(fx.orgId, 'private-doc', { userId: people.member2 }));
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    await fx.client.query('DELETE FROM agent_actions WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

async function pagesFor(userId: string, id = documentId): Promise<{ status: number; body: any }> {
  const res = await fx.request(userId, 'GET', `/api/documents/${id}/knowledge`);
  return { status: res.status, body: await res.json() };
}

test('a member who can open the document and the page gets that page, and only that one', { skip }, async () => {
  const { status, body } = await pagesFor(fx.people.member);
  assert.equal(status, 200);
  assert.deepEqual(body.pages.map((p: { id: string }) => p.id), [pageIds.visible]);
  assert.equal(body.pages[0].title, 'Page visible');
  assert.match(body.pages[0].slug, /^page-visible-/);
  assert.deepEqual(Object.keys(body.pages[0]).sort(), ['id', 'slug', 'title']);
});

test('a page the caller cannot open gives no dot and no title; its owner sees it', { skip }, async () => {
  const member = await pagesFor(fx.people.member);
  assert.ok(!JSON.stringify(member.body).includes('owners-own'));
  const owner = await pagesFor(fx.people.owner);
  assert.equal(owner.status, 200);
  assert.deepEqual(new Set(owner.body.pages.map((p: { id: string }) => p.id)), new Set([pageIds.visible, pageIds['owners-own']]));
});

test('a deleted page and a page whose action never ran are not listed', { skip }, async () => {
  const { body } = await pagesFor(fx.people.owner);
  const ids = body.pages.map((p: { id: string }) => p.id);
  assert.ok(!ids.includes(pageIds.deleted));
  assert.ok(!ids.includes(pageIds['not-run']));
});

test('a guest who can open the document is told of no page', { skip }, async () => {
  const { status, body } = await pagesFor(fx.people.guest);
  assert.equal(status, 200);
  assert.deepEqual(body, { pages: [] });
});

test('another workspace: its page naming this document is never listed, and its people get 404', { skip }, async () => {
  for (const userId of [fx.people.owner, fx.people.member, fx.people.admin]) {
    const { body } = await pagesFor(userId);
    assert.ok(!body.pages.some((p: { id: string }) => p.id === pageIds['other-org']));
  }
  const outsider = await pagesFor(fx.people.outsider);
  assert.equal(outsider.status, 404);
  assert.deepEqual(outsider.body, { error: 'Document not found', code: 'NOT_FOUND' });
});

test('a person who cannot open the document gets 404 and no title', { skip }, async () => {
  const { status, body } = await pagesFor(fx.people.member, privateDocumentId);
  assert.equal(status, 404);
  assert.equal(body.code, 'NOT_FOUND');
  assert.ok(!JSON.stringify(body).includes('Page private-doc'));
  const ownerOfDoc = await pagesFor(fx.people.member2, privateDocumentId);
  assert.equal(ownerOfDoc.status, 200);
  assert.deepEqual(ownerOfDoc.body.pages.map((p: { id: string }) => p.id), [pageIds['private-doc']]);
});
