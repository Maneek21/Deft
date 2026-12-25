/**
 * A folder in a drive's trash over HTTP (routes/doc-folders.ts, lib/documents.ts), with the real auth middleware:
 * - what is inside a folder is told, and the folder is deleted and brought back, only with edit on its drive; someone
 *   who can't open the drive, or is in another workspace, gets the 404 of a missing folder;
 * - deleting takes everything inside along, at every depth, and the trash shows one row for it; restoring brings back
 *   exactly what went with it, in its place, and nothing that was deleted before or restored on its own;
 * - a chat's folder in it is unlinked, and the people of the chat lose what is inside, as with any deleted folder.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/doc-folder-trash-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { localFileStore } from '../src/lib/file-store.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { docFolderRoutes } from '../src/routes/doc-folders.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { driveRoutes } from '../src/routes/drives.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: safeTestDatabaseUrl() ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
let fx: DrivesFixture;
let viewer = '';
let member = '';
const tokens = new Map<string, string>();

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/doc-folders', docFolderRoutes);
app.route('/api/documents', documentRoutes);
app.route('/api/drive-files', driveFileRoutes);
app.route('/api/drives', driveRoutes);

before(async () => {
  if (options.skip) return;
  fx = await setupDrivesFixture('folder-trash');
  member = fx.people.member;
  viewer = await fx.addPerson();
  for (const userId of [member, viewer, fx.people.member2, fx.people.guest, fx.people.outsider]) {
    const orgId = userId === fx.people.outsider ? fx.otherOrgId : fx.orgId;
    tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@folder-trash.test`, org_id: orgId })).accessToken);
  }
});

after(async () => {
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['drive_file_versions', 'drive_files', 'attachment_derivatives', 'files', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

async function call(userId: string, method: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await app.request(path, {
    method, headers: { Authorization: `Bearer ${tokens.get(userId)}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await res.json().catch(() => null);
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(answer)}`);
  return answer;
}

async function upload(driveId: string, folderId: string, name: string): Promise<string> {
  const bytes = Buffer.from(`${name}\n`);
  const res = await app.request(`/api/drive-files?drive_id=${driveId}&folder_id=${folderId}`, {
    method: 'POST', body: bytes,
    headers: { Authorization: `Bearer ${tokens.get(member)}`, 'Content-Type': 'text/plain', 'Content-Length': String(bytes.length), 'X-Deft-File-Name': name },
  });
  const answer = await res.json() as any;
  assert.equal(res.status, 201, JSON.stringify(answer));
  return answer.file.id;
}

/** A private drive that `member` edits and `viewer` views: Plans (a page with a sub-page, a file) > 2026 (a page, a file). */
async function plans() {
  const drive = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(drive, { user: member }, 'edit');
  await fx.addDriveMember(drive, { user: viewer }, 'view');
  const folder = (name: string, parent: string | null) => call(member, 'POST', '/api/doc-folders', { drive_id: drive, parent_folder_id: parent, name }, 201).then((r) => r.folder.id as string);
  const top = await folder('Plans', null);
  const inner = await folder('2026', top);
  const page = await fx.insertDocument({ driveId: drive, folderId: top, title: 'Page' });
  const sub = await fx.insertDocument({ driveId: drive, parentDocumentId: page, title: 'Sub-page' });
  const deep = await fx.insertDocument({ driveId: drive, folderId: inner, title: 'Deep' });
  const outside = await fx.insertDocument({ driveId: drive, title: 'Beside it' });
  const file = await upload(drive, top, 'a.txt');
  const deepFile = await upload(drive, inner, 'b.txt');
  return { drive, top, inner, page, sub, deep, outside, file, deepFile };
}

const tree = async (drive: string) => {
  const { folders, documents } = await call(member, 'GET', `/api/drives/${drive}/tree`, undefined, 200);
  const { files } = await call(member, 'GET', `/api/drive-files?drive_id=${drive}`, undefined, 200);
  return {
    folders: Object.fromEntries(folders.map((f: any) => [f.id, f.parent_folder_id])),
    documents: Object.fromEntries(documents.map((d: any) => [d.id, d.parent_document_id ?? d.folder_id])),
    files: Object.fromEntries(files.map((f: any) => [f.id, f.folder_id])),
  };
};
const trash = async (drive: string) => ({
  ...await call(member, 'GET', `/api/drives/${drive}/trash`, undefined, 200),
  files: (await call(member, 'GET', `/api/drive-files/trash?drive_id=${drive}`, undefined, 200)).files,
});

test('deleting a folder takes everything inside along, and restoring brings all of it back in its place', options, async () => {
  const p = await plans();
  const before = await tree(p.drive);
  assert.deepEqual(await call(member, 'GET', `/api/doc-folders/${p.top}/contents`, undefined, 200),
    { contents: { folders: 1, documents: 3, files: 2 }, chat_folders: { inside: 0, in_drive: false } });
  assert.deepEqual((await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200)).contents, { folders: 1, documents: 3, files: 2 });

  assert.deepEqual(await tree(p.drive), { folders: {}, documents: { [p.outside]: null }, files: {} });
  await call(member, 'GET', `/api/documents/${p.sub}`, undefined, 404);
  await call(member, 'GET', `/api/drive-files/${p.deepFile}`, undefined, 404);
  // One row, not one for each thing in it.
  const listed = await trash(p.drive);
  assert.deepEqual(listed.folders.map((f: any) => [f.id, f.name, f.contents]), [[p.top, 'Plans', { folders: 1, documents: 3, files: 2 }]]);
  assert.deepEqual([listed.items, listed.files], [[], []]);

  await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 200);
  assert.deepEqual(await tree(p.drive), before);
  assert.deepEqual(await trash(p.drive), { items: [], folders: [], files: [] });
  await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 404);
});

test('what was deleted before, or restored on its own, is left as it is', options, async () => {
  const p = await plans();
  await call(member, 'DELETE', `/api/documents/${p.sub}`, undefined, 200);
  await call(member, 'DELETE', `/api/drive-files/${p.file}`, undefined, 200);
  await call(member, 'POST', `/api/doc-folders/${p.inner}/trash`, undefined, 200);
  assert.deepEqual((await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200)).contents, { folders: 0, documents: 1, files: 0 });
  const listed = await trash(p.drive);
  assert.deepEqual(new Set(listed.folders.map((f: any) => f.id)), new Set([p.top, p.inner]));
  assert.deepEqual([listed.items.map((d: any) => d.id), listed.files.map((f: any) => f.id)], [[p.sub], [p.file]]);

  // Out of the folder's trash on its own: it goes to the top of the drive, and stays there when the folder comes back.
  await call(member, 'POST', `/api/documents/${p.page}/restore`, undefined, 200);
  await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 200);
  assert.deepEqual(await tree(p.drive), { folders: { [p.top]: null }, documents: { [p.outside]: null, [p.page]: null }, files: {} });
  // The inner folder still knows its place.
  await call(member, 'POST', `/api/doc-folders/${p.inner}/restore`, undefined, 200);
  const after = await tree(p.drive);
  assert.equal(after.folders[p.inner], p.top);
  assert.deepEqual([after.documents[p.deep], after.files[p.deepFile]], [p.inner, p.inner]);
});

test('a folder whose parent is still deleted comes back at the top of the drive', options, async () => {
  const p = await plans();
  await call(member, 'POST', `/api/doc-folders/${p.inner}/trash`, undefined, 200);
  await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200);
  await call(member, 'POST', `/api/doc-folders/${p.inner}/restore`, undefined, 200);
  const now = await tree(p.drive);
  assert.deepEqual([now.folders, now.documents[p.deep]], [{ [p.inner]: null }, p.inner]);
});

test('reading, deleting and restoring a folder need edit on its drive', options, async () => {
  const p = await plans();
  const requests: Array<[string, string]> = [['GET', `/api/doc-folders/${p.top}/contents`], ['POST', `/api/doc-folders/${p.top}/trash`]];
  const refuse = async (method: string, path: string) => {
    assert.equal((await call(viewer, method, path, undefined, 403)).code, 'FORBIDDEN_ROLE');
    for (const other of [fx.people.member2, fx.people.guest, fx.people.outsider]) assert.equal((await call(other, method, path, undefined, 404)).code, 'NOT_FOUND');
  };
  for (const [method, path] of requests) await refuse(method, path);
  assert.equal(Object.keys((await tree(p.drive)).folders).length, 2);
  await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200);
  await refuse('POST', `/api/doc-folders/${p.top}/restore`);
  // After 30 days it is gone, as a file is.
  await fx.client.query(`UPDATE doc_folders SET deleted_at = deleted_at - interval '31 days' WHERE drive_id = $1`, [p.drive]);
  await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 404);
  assert.deepEqual((await trash(p.drive)).folders, []);
});

test('a chat loses its folder and what is inside, and does not get it back by a restore', options, async () => {
  const p = await plans();
  await fx.linkFolder(p.inner, fx.spaces.other, 'view');
  await call(fx.people.member2, 'GET', `/api/documents/${p.deep}`, undefined, 200);
  assert.deepEqual((await call(member, 'GET', `/api/doc-folders/${p.top}/contents`, undefined, 200)).chat_folders, { inside: 1, in_drive: true });
  await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200);
  await call(fx.people.member2, 'GET', `/api/documents/${p.deep}`, undefined, 404);
  await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 200);
  await call(member, 'GET', `/api/documents/${p.deep}`, undefined, 200);
  await call(fx.people.member2, 'GET', `/api/documents/${p.deep}`, undefined, 404);
});
