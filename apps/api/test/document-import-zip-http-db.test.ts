/**
 * Importing a zip of Word, Markdown and HTML files over HTTP: who may, what is
 * reported, that an import is saved whole or not at all, and that the same zip
 * is not imported a second time without being asked for.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-import-zip-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { importDocumentFromStream, sweepStaleImportTempDirs, type ImportReport } from '../src/lib/document-import.js';
import { localFileStore } from '../src/lib/file-store.js';
import { _resetImpexAdmissionForTest } from '../src/lib/impex-admission.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { documentRoutes } from '../src/routes/documents.js';
import { buildDrivesTestApp, setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { makePng, wordFile } from './word-fixtures.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const ROUTES = [{ path: '/api/documents', app: documentRoutes }];
let fx: DrivesFixture;

before(async () => {
  if (url) fx = await setupDrivesFixture('import-zip', { routes: ROUTES });
});

after(async () => {
  _resetImpexAdmissionForTest();
  if (fx) {
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = $1', [fx.orgId]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['document_attachments', 'files']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

type Answer = { status: number; import?: ImportReport; error?: string; code?: string };

async function postZip(userId: string, zip: Uint8Array, query: Record<string, string>): Promise<Answer> {
  const { rows: [person] } = await fx.client.query('SELECT u.id, u.email, m.org_id, m.role FROM users u JOIN org_members m ON m.user_id = u.id WHERE u.id = $1', [userId]);
  const res = await buildDrivesTestApp(ROUTES).request(`http://localhost/api/documents/import?${new URLSearchParams({ filename: 'Handbook.zip', ...query })}`, {
    method: 'POST',
    headers: { 'x-drives-test-user': JSON.stringify(person), 'content-type': 'application/octet-stream', 'content-length': String(zip.byteLength) },
    body: new Uint8Array(zip),
  });
  return { status: res.status, ...(await res.json() as object) };
}

/** Everything an import can leave in the workspace. */
async function counts(): Promise<Record<string, number>> {
  const { rows: [row] } = await fx.client.query(`SELECT
      (SELECT count(*)::int FROM documents WHERE org_id = $1) AS documents,
      (SELECT count(*)::int FROM doc_folders WHERE org_id = $1) AS folders,
      (SELECT count(*)::int FROM files WHERE org_id = $1) AS files,
      (SELECT count(*)::int FROM document_versions WHERE org_id = $1) AS versions,
      (SELECT count(*)::int FROM audit_log WHERE org_id = $1) AS audit`, [fx.orgId]);
  return row as Record<string, number>;
}

/** A small zip unlike any other, so that no test meets another's import. */
const smallZip = (extra: Zippable = {}) => zipSync({ 'One.docx': wordFile({ paragraphs: [randomUUID()] }), 'Two.md': strToU8('Two'), ...extra });

test('a zip of Word files becomes documents in folders with their pictures, and the answer lists what was skipped and lost', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Team' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const answer = await postZip(fx.people.member, zipSync({
    'Welcome.docx': wordFile({ paragraphs: ['Hello.'], pictures: [makePng(8, 6)], comments: 2 }),
    'Plans/2026.docx': wordFile({ paragraphs: ['Grow.'], pictures: [makePng(9, 6)] }),
    'Plans/Budget.xlsx': strToU8('x'),
    'Broken.docx': strToU8('x'),
  }), { drive_id: driveId });
  assert.equal(answer.status, 201, JSON.stringify(answer));
  const report = answer.import!;
  assert.deepEqual(report.documents.map((doc) => doc.title), ['Welcome', '2026']);
  assert.equal(report.partial, false);
  assert.equal(report.images_imported, 2);
  assert.deepEqual(report.skipped.map(({ name, reason }) => [name, reason]), [['Broken.docx', 'damaged'], ['Plans/Budget.xlsx', 'spreadsheet']]);
  assert.deepEqual(report.notes, [{ name: 'Welcome.docx', detail: 'Left out: 2 comments' }]);

  const { rows: folders } = await fx.client.query('SELECT id, name, parent_folder_id FROM doc_folders WHERE drive_id = $1 ORDER BY created_at, name', [driveId]);
  const container = folders.find((folder) => folder.name === 'Handbook')!;
  const plans = folders.find((folder) => folder.name === 'Plans')!;
  assert.equal(folders.length, 2);
  assert.equal(plans.parent_folder_id, container.id);
  assert.deepEqual(report.documents.map((doc) => doc.folder_id), [container.id, plans.id]);
  const { rows: pictures } = await fx.client.query(`SELECT f.storage_key FROM document_attachments a JOIN files f ON f.id = a.file_id
    WHERE a.document_id = ANY($1::text[]) AND a.in_current`, [report.documents.map((doc) => doc.id)]);
  assert.equal(pictures.length, 2);
  for (const picture of pictures) assert.ok(await localFileStore.stat(picture.storage_key as string));
});

test('people with edit on the drive import a zip; a guest, an agent, someone removed and another workspace do not', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  const { owner, admin, member, member2, guest, agentUser, outsider } = fx.people;
  for (const user of [owner, admin, member]) await fx.addDriveMember(driveId, { user }, 'edit');
  await fx.addDriveMember(driveId, { user: member2 }, 'view');
  for (const user of [owner, admin, member]) assert.equal((await postZip(user, smallZip(), { drive_id: driveId })).status, 201);

  const removed = await fx.addPerson();
  await fx.addDriveMember(driveId, { user: removed }, 'edit');
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [removed]);
  const before = await counts();
  for (const [who, user, status, code] of [
    ['view only', member2, 403, 'FORBIDDEN_ROLE'],
    ['guest', guest, 404, 'NOT_FOUND'],
    ['agent', agentUser, 404, 'NOT_FOUND'],
    ['removed', removed, 403, 'ORG_MEMBERSHIP_INACTIVE'],
    ['another workspace', outsider, 404, 'NOT_FOUND'],
  ] as const) {
    const answer = await postZip(user, smallZip(), { drive_id: driveId });
    assert.deepEqual([who, answer.status, answer.code], [who, status, code]);
  }
  assert.deepEqual(await counts(), before);
});

test('an agent’s key does not open the import: it takes a person’s session', opts, async () => {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/documents', documentRoutes);
  for (const authorization of [undefined, 'Bearer deft_not-a-session']) {
    const res = await app.request('http://localhost/api/documents/import?filename=a.zip', {
      method: 'POST', body: new Uint8Array(smallZip()), headers: authorization ? { authorization } : {},
    });
    assert.equal(res.status, 401);
  }
});

test('the same zip is imported into a drive again only when the person asks for a second copy', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Repeat' });
  const other = await fx.insertDrive({ kind: 'private', name: 'Repeat elsewhere' });
  const { member, member2 } = fx.people;
  for (const user of [member, member2]) for (const drive of [driveId, other]) await fx.addDriveMember(drive, { user }, 'edit');
  const zip = smallZip();
  const first = await postZip(member, zip, { drive_id: driveId });
  assert.equal(first.status, 201);

  const before = await counts();
  const second = await postZip(member, zip, { drive_id: driveId, filename: 'Renamed.zip' });
  assert.deepEqual([second.status, second.code], [409, 'ALREADY_IMPORTED']);
  assert.match(second.error!, /^You already imported this zip into this drive on \d+ \w+ \d{4}\. 2 docs from it are still here\. Nothing was added now\.$/);
  assert.deepEqual(await counts(), before);

  assert.equal((await postZip(member2, zip, { drive_id: driveId })).status, 201, 'someone else is not told what this person imported');
  assert.equal((await postZip(member, zip, { drive_id: other })).status, 201, 'another drive is another import');
  assert.equal((await postZip(member, zip, { drive_id: driveId, again: 'yes' })).status, 400);
  const copy = await postZip(member, zip, { drive_id: driveId, again: '1' });
  assert.equal(copy.status, 201);

  const mine = [...first.import!.documents, ...copy.import!.documents].map((doc) => doc.id);
  await fx.client.query('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = ANY($1::text[])', [mine]);
  assert.equal((await postZip(member, zip, { drive_id: driveId })).status, 201, 'docs in the trash do not count');
});

test('without a drive the zip goes to My drive, and a second try there is noticed too', opts, async () => {
  const zip = smallZip();
  assert.equal((await postZip(fx.people.member, zip, {})).status, 201);
  assert.equal((await postZip(fx.people.member, zip, {})).code, 'ALREADY_IMPORTED');
});

test('an import that fails, is cancelled or loses its session halfway adds nothing and leaves no stored picture', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Whole or nothing' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const zip = smallZip({ 'Pictured.docx': wordFile({ pictures: [makePng(8, 6)] }), 'Z/Last one.docx': wordFile({ paragraphs: ['Last.'] }) });
  const stored: string[] = [];
  const put = localFileStore.put.bind(localFileStore);
  localFileStore.put = async (key, bytes) => { stored.push(key); await put(key, bytes); };
  const before = await counts();
  const nothingLeft = async (label: string) => {
    assert.deepEqual(await counts(), before, label);
    assert.ok(stored.length > 0, `${label}: a picture had been stored`);
    for (const key of stored.splice(0)) assert.equal(await localFileStore.stat(key), null, label);
  };
  const run = (extra: Partial<Parameters<typeof importDocumentFromStream>[0]>) => importDocumentFromStream({
    orgId: fx.orgId, userId: fx.people.member, driveId, filename: 'Handbook.zip', body: new Blob([new Uint8Array(zip)]).stream(), ...extra,
  });
  try {
    await fx.client.query(`CREATE OR REPLACE FUNCTION import_zip_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    await fx.client.query(`CREATE TRIGGER import_zip_test_refuse BEFORE INSERT ON documents FOR EACH ROW WHEN (NEW.title = 'Last one') EXECUTE FUNCTION import_zip_test_refuse()`);
    const failed = await postZip(fx.people.member, zip, { drive_id: driveId });
    assert.deepEqual([failed.status, failed.code], [500, 'INTERNAL_ERROR']);
    await nothingLeft('failed');
    await fx.client.query('DROP TRIGGER import_zip_test_refuse ON documents');

    let asked = 0;
    await assert.rejects(run({ reverifySession: async () => { asked += 1; return asked === 1; } }));
    await nothingLeft('session ended');
    asked = 0;
    await assert.rejects(run({ reverifySession: async () => { asked += 1; return asked < 3; } }));
    assert.equal(asked, 3, 'the session is asked for a last time before the commit');
    await nothingLeft('session ended while saving');

    const cancel = new AbortController();
    await assert.rejects(run({ signal: cancel.signal, reverifySession: async () => { if (stored.length > 0) cancel.abort(); return true; } }), { code: 'IMPORT_ABORTED' });
    await nothingLeft('cancelled');

    assert.equal((await postZip(fx.people.member, zip, { drive_id: driveId })).status, 201, 'the next try works and is not taken for a second one');
  } finally {
    localFileStore.put = put;
    await fx.client.query('DROP TRIGGER IF EXISTS import_zip_test_refuse ON documents');
    await fx.client.query('DROP FUNCTION IF EXISTS import_zip_test_refuse()');
  }
});

test('after the server stopped in the middle of an import, its start removes the pictures no document has', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Restart' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const kept = await postZip(fx.people.member, zipSync({ 'Kept.docx': wordFile({ paragraphs: [randomUUID()], pictures: [makePng(8, 6)] }) }), { drive_id: driveId });
  const { rows: [{ storage_key: keptKey }] } = await fx.client.query(`SELECT f.storage_key FROM document_attachments a JOIN files f ON f.id = a.file_id WHERE a.document_id = $1`, [kept.import!.documents[0]!.id]);
  const leftKey = `${randomUUID()}-image-1.png`;
  await localFileStore.put(leftKey, makePng());
  const dir = join(localFileStore.rootDir, '.import-tmp', randomUUID());
  await mkdir(dir, { recursive: true });
  const line = (key: string) => JSON.stringify({ org_id: fx.orgId, key });
  await writeFile(join(dir, 'stored-pictures.jsonl'), `${line(keptKey as string)}\n${line(leftKey)}\n{"org_id":"${fx.orgId}","ke`);
  await sweepStaleImportTempDirs();
  assert.equal(await localFileStore.stat(leftKey), null);
  assert.ok(await localFileStore.stat(keptKey as string));
  await assert.rejects(access(dir));
});
