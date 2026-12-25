/**
 * A folder in a drive's trash over HTTP (routes/doc-folders.ts, lib/documents.ts), with the real auth middleware:
 * - what is inside a folder is told, and the folder is deleted and brought back, only with edit on its drive; someone
 *   who can't open the drive, or is in another workspace, gets the 404 of a missing folder;
 * - deleting takes everything inside along, at every depth, and the trash shows one row for it; restoring brings back
 *   exactly what went with it, in its place, and nothing that was deleted before or restored on its own;
 * - a chat's folder in it is unlinked, and the people of the chat lose what is inside, as with any deleted folder.
 * - the numbers are of what the person can see, and a folder with very many files is deleted and brought back in as
 *   many queries as a small one.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/doc-folder-trash-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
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
  try {
    if (fx) {
      const orgs = [fx.orgId, fx.otherOrgId];
      const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
      for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
      for (const table of ['drive_file_versions', 'drive_files', 'attachment_derivatives', 'files', 'web_sessions', 'audit_log']) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
      // The next test file plans over these tables as they are now, not as they were with thousands of rows.
      await fx.client.query('VACUUM (ANALYZE) files, drive_files, drive_file_versions, audit_log');
    }
  } finally {
    try {
      await fx?.teardown();
    } finally {
      await closeDb();
    }
  }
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

test('while spreadsheets are switched off they are not counted, and still go and come back with their folder', options, async () => {
  const p = await plans();
  for (const place of [{ folder_id: p.top }, { folder_id: p.inner }]) await call(member, 'POST', '/api/documents', { drive_id: p.drive, title: 'Budget', kind: 'spreadsheet', ...place }, 201);
  const before = await tree(p.drive);
  const was = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'false';
  try {
    const seen = { folders: 1, documents: 3, files: 2 };
    assert.deepEqual((await call(member, 'GET', `/api/doc-folders/${p.top}/contents`, undefined, 200)).contents, seen);
    assert.deepEqual((await call(member, 'POST', `/api/doc-folders/${p.top}/trash`, undefined, 200)).contents, seen);
    assert.deepEqual((await trash(p.drive)).folders.map((f: any) => f.contents), [seen]);
    const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM documents WHERE drive_id = $1 AND is_deleted', [p.drive]);
    assert.equal(rows[0].n, 5);
    await call(member, 'POST', `/api/doc-folders/${p.top}/restore`, undefined, 200);
  } finally {
    if (was === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = was;
  }
  assert.deepEqual(await tree(p.drive), before);
});

test('what is in a folder is read at one moment', options, async (t) => {
  const p = await plans();
  const query = pg.Client.prototype.query;
  let linked = false;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const run = () => (query as any).apply(this, args);
    if (linked || !/inside_folder/.test(args[0]?.text ?? '')) return run();
    linked = true;
    // Someone links a folder to a chat between the first and the last thing that is read.
    return fx.linkFolder(p.inner, fx.spaces.other, 'view').then(run);
  });
  assert.deepEqual((await call(member, 'GET', `/api/doc-folders/${p.top}/contents`, undefined, 200)).chat_folders, { inside: 0, in_drive: false });
  assert.equal(linked, true);
});

test('a folder with 8,000 files is deleted and brought back whole, in as many queries as one with 3', options, async (t) => {
  let texts: string[] = [];
  let mostValues = 0;
  const query = pg.Client.prototype.query;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (this !== fx.client && !/^SET jit/.test(text)) {
      texts.push(text);
      const values = Array.isArray(args[1]) ? args[1] : args[0]?.values ?? [];
      mostValues = Math.max(mostValues, values.length);
    }
    return (query as any).apply(this, args);
  });
  const isAudit = (text: string) => /^insert into "audit_log"/i.test(text);
  const measured = async (count: number) => {
    const drive = await fx.insertDrive({ kind: 'private' });
    await fx.addDriveMember(drive, { user: member }, 'edit');
    const folder = await fx.insertFolder({ driveId: drive });
    const small = await fx.insertFolder({ driveId: drive });
    await fx.client.query(`WITH made AS (SELECT gen_random_uuid()::text AS id, gen_random_uuid()::text AS file_id, n FROM generate_series(1, $4::int) n),
      bytes AS (INSERT INTO files (id, org_id, filename, storage_key, mime_type, size_bytes, uploaded_by)
        SELECT file_id, $1, 'f' || n, 'none/' || file_id, 'text/plain', 1, $5 FROM made),
      placed AS (INSERT INTO drive_files (id, org_id, drive_id, folder_id, name, current_file_id, created_by) SELECT id, $1, $2, $3, 'f' || n || '.txt', file_id, $5 FROM made)
      INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by) SELECT gen_random_uuid()::text, $1, id, file_id, 1, $5 FROM made`,
    [fx.orgId, drive, folder, count, member]);
    const counts: Record<string, number> = {};
    const step = async (name: string, method: string, path: string) => {
      texts = [];
      const answer = await call(member, method, path, undefined, 200);
      const audits = texts.filter(isAudit).length;
      if (method === 'POST') assert.equal(audits, Math.ceil(count / 500), name);
      counts[name] = texts.length - audits;
      return answer;
    };
    const before = await tree(drive);
    assert.equal(Object.keys(before.files).length, count);
    assert.equal((await step('contents', 'GET', `/api/doc-folders/${folder}/contents`)).contents.files, count);
    assert.equal((await step('delete', 'POST', `/api/doc-folders/${folder}/trash`)).contents.files, count);
    assert.deepEqual((await tree(drive)).files, {});
    // The trash asks as often for two folders as for one.
    assert.deepEqual((await step('trash', 'GET', `/api/drives/${drive}/trash`)).folders.map((f: any) => f.contents), [{ folders: 0, documents: 0, files: count }]);
    await call(member, 'POST', `/api/doc-folders/${small}/trash`, undefined, 200);
    const once = counts.trash;
    assert.deepEqual((await step('trash', 'GET', `/api/drives/${drive}/trash`)).folders.map((f: any) => f.contents.files), [0, count]);
    assert.equal(counts.trash, once);
    await call(member, 'POST', `/api/doc-folders/${small}/restore`, undefined, 200);

    assert.equal((await step('restore', 'POST', `/api/doc-folders/${folder}/restore`)).links_work_again, false);
    assert.deepEqual(await tree(drive), before);
    const { rows } = await fx.client.query(`SELECT action, count(DISTINCT entity_id)::int AS n FROM audit_log
      WHERE metadata->>'with_folder' = $1 GROUP BY action ORDER BY action`, [folder]);
    assert.deepEqual(rows, [{ action: 'drive_file.restore', n: count }, { action: 'drive_file.trash', n: count }]);

    // One working link among all of them is found.
    await fx.client.query(`INSERT INTO drive_file_links (id, org_id, drive_file_id, file_id, token_hash, created_by, expires_at)
      SELECT gen_random_uuid()::text, org_id, id, current_file_id, repeat(md5(id), 2), $2, now() + interval '7 days' FROM drive_files WHERE folder_id = $1 ORDER BY id DESC LIMIT 1`, [folder, member]);
    await call(member, 'POST', `/api/doc-folders/${folder}/trash`, undefined, 200);
    assert.equal((await step('restore with a link', 'POST', `/api/doc-folders/${folder}/restore`)).links_work_again, true);
    return counts;
  };
  const few = await measured(3);
  assert.deepEqual(await measured(8_000), few);
  assert.ok(mostValues <= 500 * 12, `${mostValues} values in one query`);
});
