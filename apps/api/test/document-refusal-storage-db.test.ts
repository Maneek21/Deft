import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import { applyJsonToYDoc } from '@deft/doc-schema';
import { closeDb } from '../src/lib/db.js';
import { writeDocument, DocumentWriteRefused } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { startCollabTestServer, connectCollab, tokenFor, pollUntil, type CollabTestServer } from './fixtures/collab-client.js';

const enabled = safeTestDatabaseUrl();
let fx: DrivesFixture;
let server: CollabTestServer;
before(async () => {
  if (!enabled) return;
  fx = await setupDrivesFixture('refusal-storage', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key) VALUES ($1, $2, $3, 'invented.png', 'image/png', 1, 'invented-test-key')`, [fileId, fx.orgId, fx.people.member]);
  server = await startCollabTestServer(fx);
});
after(async () => {
  await server?.close();
  if (fx) {
    await fx.client.query('DELETE FROM document_attachments WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM files WHERE id = $1 AND org_id = $2', [fileId, fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});
const opts = { skip: !enabled && 'Requires disposable DEFT_TEST_DATABASE_URL' };
const title = 'Invented private launch dossier';
const secret = 'Invented confidential launch details 7042';
const paragraph = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
async function privateDocument() {
  const drive = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'full');
  return { drive, doc: await fx.insertDocument({ driveId: drive, title, json: paragraph(secret) }) };
}
async function snapshot() {
  const result: Record<string, unknown> = {};
  for (const table of ['documents', 'document_shares', 'document_versions', 'drive_members', 'document_attachments', 'notifications', 'attention_items', 'attention_events', 'audit_log', 'job_queue']) {
    const { rows } = await fx.client.query(`SELECT row_to_json(t) AS value FROM ${table} t WHERE org_id = $1 ORDER BY id`, [fx.orgId]);
    result[table] = rows;
  }
  return result;
}
async function refused(actor: string, method: string, path: string, body: unknown, status: number, code: string) {
  const before = await snapshot();
  const response = await fx.request(actor, method, path, body);
  const text = await response.text();
  assert.deepEqual(await snapshot(), before, `${method} ${path} must write nothing`);
  assert.equal(response.status, status, text);
  assert.equal(JSON.parse(text).code, code, text);
  assert.ok(!text.includes(title), 'title must not leak');
  assert.ok(!text.includes(secret), 'content must not leak');
}
const shareBody = (id: string) => ({ principal_type: 'user', principal_id: id, role: 'edit' });
for (const target of ['foreign', 'nonmember', 'inactive', 'invisible-to-guest'] as const) {
  test(`share create and raise refuse ${target} without writes or disclosure`, opts, async () => {
    const { doc, drive } = await privateDocument();
    let actor = fx.people.member;
    let recipient: string;
    if (target === 'foreign') {
      recipient = await fx.addPerson();
      await fx.share(doc, { user: recipient }, 'view');
      await fx.client.query('UPDATE org_members SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [fx.otherOrgId, recipient, fx.orgId]);
    }
    else if (target === 'inactive') recipient = await fx.addPerson({ active: false });
    else if (target === 'nonmember') {
      recipient = await fx.addPerson();
      await fx.share(doc, { user: recipient }, 'view');
      await fx.client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [fx.orgId, recipient]);
    } else {
      actor = fx.people.guest;
      await fx.addDriveMember(drive, { user: actor }, 'edit');
      recipient = await fx.addPerson();
    }
    await refused(actor, 'POST', `/api/documents/${doc}/shares`, shareBody(recipient), 400, 'PRINCIPAL_CANNOT_HOLD_ACCESS');
    if (target === 'foreign' || target === 'nonmember') {
      const { rows: [share] } = await fx.client.query('SELECT id FROM document_shares WHERE document_id = $1 AND principal_id = $2', [doc, recipient]);
      await refused(actor, 'PATCH', `/api/documents/${doc}/shares/${share.id}`, { role: 'edit' }, 400, 'PRINCIPAL_CANNOT_HOLD_ACCESS');
    }
    // Create stale grants before membership departure; never bypass the DB principal constraints.
    if (target === 'inactive' || target === 'invisible-to-guest') {
      await fx.share(doc, { user: recipient }, 'view');
      const { rows: [share] } = await fx.client.query('SELECT id FROM document_shares WHERE document_id = $1 AND principal_id = $2', [doc, recipient]);
      await refused(actor, 'PATCH', `/api/documents/${doc}/shares/${share.id}`, { role: 'edit' }, 400, 'PRINCIPAL_CANNOT_HOLD_ACCESS');
    }
  });
}
for (const permission of ['view', 'none'] as const) {
  test(`${permission} actor cannot create, raise or remove shares or copy unread content`, opts, async () => {
    const { doc, drive } = await privateDocument();
    const recipient = await fx.addPerson();
    await fx.share(doc, { user: recipient }, 'view');
    if (permission === 'view') await fx.addDriveMember(drive, { user: fx.people.member2 }, 'view');
    const { rows: [share] } = await fx.client.query('SELECT id FROM document_shares WHERE document_id = $1 AND principal_id = $2', [doc, recipient]);
    const status = permission === 'view' ? 403 : 404;
    const code = permission === 'view' ? 'FORBIDDEN_ROLE' : 'NOT_FOUND';
    await refused(fx.people.member2, 'POST', `/api/documents/${doc}/shares`, shareBody(await fx.addPerson()), status, code);
    await refused(fx.people.member2, 'PATCH', `/api/documents/${doc}/shares/${share.id}`, { role: 'edit' }, status, code);
    await refused(fx.people.member2, 'DELETE', `/api/documents/${doc}/shares/${share.id}`, undefined, status, code);
    if (permission === 'none') await refused(fx.people.member2, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: doc } }, 404, 'NOT_FOUND');
  });
}
const fileId = randomUUID();
const signedSrc = 'https://private-files.example.test/image.png?X-Amz-Signature=secret-token&X-Amz-Expires=60';
const image = () => ({ type: 'doc', content: [{ type: 'image', attrs: { fileId, src: signedSrc, alt: 'Invented image' } }] });
function assertStable(json: unknown) {
  const text = JSON.stringify(json);
  assert.ok(text.includes(fileId), 'retain stable file identity');
  assert.doesNotMatch(text, /private-files|https?:|X-Amz-|secret-token/, 'stored images must never contain a host or signed URL');
}
for (const path of ['create', 'writer', 'agent', 'template', 'live', 'named-version', 'restore'] as const) {
  test(`image identity stays stable through ${path}`, opts, async (t) => {
    let doc: string;
    if (path === 'template') {
      const source = await fx.insertDocument({ driveId: fx.workspaceDriveId, json: image() });
      await fx.client.query('INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current, added_by) VALUES ($1, $2, $3, $4, true, $5)', [randomUUID(), fx.orgId, source, fileId, fx.people.member]);
      const res = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: source } });
      const body = await res.json() as any;
      assert.equal(res.status, 201, JSON.stringify(body));
      doc = body.document.id;
    } else if (path === 'create') {
      const res = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Image probe', json: image() });
      const body = await res.json() as any;
      assert.equal(res.status, 201, JSON.stringify(body));
      doc = body.document.id;
    } else {
      doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
      if (path === 'live') {
        const client = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(fx.people.member, fx.orgId) });
        t.after(() => client.destroy());
        await client.waitSynced();
        applyJsonToYDoc(client.ydoc, image());
        await pollUntil(async () => {
          const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
          return row.json.includes(fileId);
        }, 'image stored', 15000);
      } else {
        if (path === 'agent') {
          await fx.addDriveMember(fx.workspaceDriveId, { user: fx.people.agentUser }, 'edit');
          await fx.client.query('UPDATE drives SET agent_suggest_only = false WHERE id = $1', [fx.workspaceDriveId]);
        }
        await writeDocument({ orgId: fx.orgId, documentId: doc, actor: path === 'agent' ? { kind: 'agent', userId: fx.people.agentUser } : { kind: 'user', userId: fx.people.member }, reason: path === 'agent' ? 'agent_edit' : 'import', mutate: d => applyJsonToYDoc(d, image()) });
      }
    }
    if (path === 'named-version' || path === 'restore') {
      const res = await fx.request(fx.people.member, 'POST', `/api/documents/${doc}/versions`, { name: 'Image snapshot' });
      const body = await res.json() as any;
      assert.equal(res.status, 201, JSON.stringify(body));
      if (path === 'restore') {
        await writeDocument({ orgId: fx.orgId, documentId: doc, actor: { kind: 'user', userId: fx.people.member }, reason: 'import', mutate: d => applyJsonToYDoc(d, paragraph('Newer content')) });
        const restored = await fx.request(fx.people.member, 'POST', `/api/documents/${doc}/versions/${body.version.id}/restore`);
        assert.equal(restored.status, 200, await restored.text());
        const { rows: [current] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [doc]);
        assertStable(current.content_json);
      }
      const { rows } = await fx.client.query('SELECT content_json FROM document_versions WHERE document_id = $1', [doc]);
      assert.ok(rows.length);
      for (const row of rows) if (JSON.stringify(row.content_json).includes(fileId)) assertStable(row.content_json);
    }
    const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [doc]);
    assertStable(row.content_json);
  });
}
test('a delayed writer using the old revision cannot replace a newer save', opts, async () => {
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const { rows: [initial] } = await fx.client.query('SELECT revision FROM documents WHERE id = $1', [doc]);
  const write = (text: string, expectedRevision: number) => writeDocument({ orgId: fx.orgId, documentId: doc, actor: { kind: 'user', userId: fx.people.member }, expectedRevision, reason: 'import', mutate: d => applyJsonToYDoc(d, paragraph(text)) });
  await write('Newest accepted content', Number(initial.revision));
  const before = await snapshot();
  await assert.rejects(write('Delayed old content', Number(initial.revision)), e => e instanceof DocumentWriteRefused && e.code === 'REVISION_CHANGED');
  assert.deepEqual(await snapshot(), before);
  const { rows: [saved] } = await fx.client.query('SELECT content_text FROM documents WHERE id = $1', [doc]);
  assert.equal(saved.content_text.trim(), 'Newest accepted content');
});
