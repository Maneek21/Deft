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
import { setTimeout as sleep } from 'node:timers/promises';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { importDocumentFromStream, importsOfZipQuery, sweepStaleImportTempDirs, type ImportReport } from '../src/lib/document-import.js';
import { updateDocument } from '../src/lib/documents.js';
import { localFileStore } from '../src/lib/file-store.js';
import { _resetImpexAdmissionForTest } from '../src/lib/impex-admission.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { documentRoutes } from '../src/routes/documents.js';
import { buildDrivesTestApp, setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { makePng, noisyPng, wordFile } from './word-fixtures.js';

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

/** Posts the zip through the real sign-in of this person. */
async function postSignedIn(token: string, zip: Uint8Array, driveId: string): Promise<Answer> {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/documents', documentRoutes);
  const res = await app.request(`http://localhost/api/documents/import?${new URLSearchParams({ filename: 'Handbook.zip', drive_id: driveId })}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: new Uint8Array(zip),
  });
  return { status: res.status, ...(await res.json() as object) };
}

async function signIn(userId: string): Promise<string> {
  const { rows: [person] } = await fx.client.query('SELECT email FROM users WHERE id = $1', [userId]);
  return (await createWebSession({ id: userId, email: person.email as string, org_id: fx.orgId })).accessToken;
}

/** Runs `work` and gives back every key stored meanwhile. */
async function withStoredKeys<T>(work: (stored: string[]) => Promise<T>): Promise<T> {
  const stored: string[] = [];
  const put = localFileStore.put.bind(localFileStore);
  localFileStore.put = async (key, bytes) => { stored.push(key); await put(key, bytes); };
  try {
    return await work(stored);
  } finally {
    localFileStore.put = put;
  }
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
  _setPausedStartForTest(true);
  try {
    await sweepStaleImportTempDirs();
  } finally {
    _setPausedStartForTest(false);
  }
  assert.ok(await localFileStore.stat(leftKey), 'a start for reading only deletes nothing');
  await access(join(dir, 'stored-pictures.jsonl'));
  await sweepStaleImportTempDirs();
  assert.equal(await localFileStore.stat(leftKey), null);
  assert.ok(await localFileStore.stat(keptKey as string));
  await assert.rejects(access(dir));
});

test('an import is saved while every other database connection is taken', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Busy' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const token = await signIn(fx.people.member);
  let free = () => {};
  const until = new Promise<void>((resolve) => { free = resolve; });
  // Three of the pool's four.
  const holders = Array.from({ length: 3 }, () => db.transaction(async () => { await until; }));
  try {
    const answer = await postSignedIn(token, smallZip(), driveId);
    assert.equal(answer.status, 201, JSON.stringify(answer));
  } finally {
    free();
    await Promise.all(holders);
  }
});

test('a sign-in that ends while the import waits to be saved saves nothing', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Signed out' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const token = await signIn(fx.people.member);
  const before = await counts();
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await withStoredKeys(async (stored) => {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM drives WHERE id = $1 FOR UPDATE', [driveId]);
      const importing = postSignedIn(token, smallZip({ 'Pictured.docx': wordFile({ pictures: [makePng()] }) }), driveId);
      for (let waiting = false; !waiting;) {
        await sleep(50);
        const { rows } = await fx.client.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%drives%for update%'`);
        waiting = rows.length > 0;
      }
      await other.query('UPDATE web_sessions SET revoked_at = now() WHERE user_id = $1', [fx.people.member]);
      await other.query('COMMIT');
      const answer = await importing;
      assert.equal(answer.status, 401, JSON.stringify(answer));
      assert.deepEqual(await counts(), before);
      assert.equal(stored.length, 1);
      assert.equal(await localFileStore.stat(stored[0]!), null);
    });
  } finally {
    await other.end();
  }
});

test('one picture in many documents counts for each of them: past the limit the import is refused and nothing stays', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'One picture' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const picture = noisyPng(320, 320); // About 300 KB, so 200 copies are about 60 MB.
  const pages = (count: number) => zipSync({
    'logo.png': [picture, { level: 0 }],
    ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`${i}.html`, strToU8(`<html><body><p>${i} ${randomUUID()}</p><img src="logo.png"></body></html>`)])),
  });
  const before = await counts();
  await withStoredKeys(async (stored) => {
    const answer = await postZip(fx.people.member, pages(200), { drive_id: driveId });
    assert.deepEqual([answer.status, answer.code], [413, 'PAYLOAD_TOO_LARGE'], JSON.stringify(answer).slice(0, 300));
    assert.match(answer.error!, /pictures.*50 MB.*Nothing was imported/);
    assert.deepEqual(await counts(), before);
    for (const key of stored) assert.equal(await localFileStore.stat(key), null);
    const fits = await postZip(fx.people.member, pages(20), { drive_id: driveId });
    assert.equal(fits.status, 201);
    assert.equal(fits.import!.images_imported, 20);
  });
});

test('a server that starts while another one saves an import leaves the pictures it is about to have, or stops it', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Update' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  const run = (reverifySession: () => Promise<boolean>) => importDocumentFromStream({
    orgId: fx.orgId, userId: fx.people.member, driveId, filename: 'Handbook.zip', reverifySession,
    body: new Blob([new Uint8Array(smallZip({ 'Pictured.docx': wordFile({ pictures: [makePng()] }) }))]).stream(),
  });
  await withStoredKeys(async (stored) => {
    // The other server starts before the last look at the list: the import ends, and nothing of it stays.
    const before = await counts();
    let asked = 0;
    await assert.rejects(run(async () => { asked += 1; if (asked === 2) await sweepStaleImportTempDirs(); return true; }));
    assert.equal(stored.length, 1);
    assert.equal(await localFileStore.stat(stored[0]!), null);
    assert.deepEqual(await counts(), before);

    // It starts after that look and before the commit: the documents are saved with their picture.
    asked = 0;
    let sweeping: Promise<void> | undefined;
    const report = await run(async () => {
      asked += 1;
      if (asked === 3) {
        sweeping = sweepStaleImportTempDirs();
        await sleep(500);
      }
      return true;
    });
    assert.ok(sweeping);
    await sweeping;
    assert.equal(report.images_imported, 1);
    assert.ok(await localFileStore.stat(stored[1]!), 'the picture of a saved document is still there');
  });
});

test('whether a zip was imported before is asked through an index, and never for a single Word file', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Audited' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'edit');
  assert.equal((await postZip(fx.people.member, smallZip(), { drive_id: driveId })).status, 201);
  await fx.client.query(`INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, entity_type, entity_id, metadata, created_at)
    SELECT 'import-zip-audit-' || n, $1, 'user', $2, 'document.imported', CASE WHEN n % 2 = 0 THEN 'document' ELSE 'task' END, 'import-zip-entity-' || n, '{"archive_sha256":"x"}', now()
    FROM generate_series(1, 100000) n`, [fx.orgId, fx.people.member]);
  try {
    await fx.client.query('ANALYZE audit_log');
    await fx.client.query('ANALYZE documents');
    const query = importsOfZipQuery(fx.orgId, fx.people.member, driveId, 'x').toSQL();
    const { rows } = await fx.client.query(`EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`, query.params);
    const plan = rows.map((row) => row['QUERY PLAN'] as string).join('\n');
    console.log(plan);
    assert.match(plan, /audit_log_(?:org_entity_created|entity)_idx/);
    assert.doesNotMatch(plan, /Seq Scan on audit_log|audit_log_actor_idx/);
  } finally {
    await fx.client.query(`DELETE FROM audit_log WHERE org_id = $1 AND id LIKE 'import-zip-audit-%'`, [fx.orgId]);
    await fx.client.query('ANALYZE audit_log');
  }

  const asked: string[] = [];
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
    if (text?.includes('archive_sha256')) asked.push(text);
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  try {
    assert.equal((await postZip(fx.people.member, wordFile({ paragraphs: ['One.'] }), { drive_id: driveId, filename: 'One.docx' })).status, 201);
    assert.deepEqual(asked.filter((text) => /^select/i.test(text)), []);
    assert.equal((await postZip(fx.people.member, smallZip(), { drive_id: driveId })).status, 201);
    assert.equal(asked.filter((text) => /^select/i.test(text)).length, 1);
  } finally {
    pg.Client.prototype.query = query;
  }
});

test('someone who saves in the drive during an import of 200 documents waits no longer than two seconds', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Shared work' });
  for (const user of [fx.people.member, fx.people.member2]) await fx.addDriveMember(driveId, { user }, 'edit');
  const documentId = await fx.insertDocument({ driveId, title: 'Mine' });
  const text = (i: number) => Array.from({ length: 30 }, (_, n) => `Paragraph ${n} of document ${i}. ${'The lamps are in the hall and the chairs are by the door. '.repeat(6)}`);
  const zip = zipSync(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`Folder ${i % 10}/Doc ${i}.docx`, wordFile({ paragraphs: text(i), pictures: i % 4 === 0 ? [makePng(8 + i, 8)] : [] })])));
  let running = true;
  let steps = 0;
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const words = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
    if (/^insert into "(documents|document_versions|files|document_attachments)"/.test(words ?? '')) steps += 1;
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  const importing = postZip(fx.people.member, zip, { drive_id: driveId }).finally(() => { running = false; pg.Client.prototype.query = query; });
  let longest = 0;
  let saves = 0;
  while (running) {
    const started = performance.now();
    await updateDocument({ orgId: fx.orgId, userId: fx.people.member2, documentId, patch: { title: `Mine ${saves}` } });
    longest = Math.max(longest, performance.now() - started);
    saves += 1;
    await sleep(20);
  }
  const answer = await importing;
  assert.equal(answer.status, 201, JSON.stringify(answer).slice(0, 300));
  assert.equal(answer.import!.documents.length, 200);
  const { rows: [positions] } = await fx.client.query(`SELECT count(DISTINCT (folder_id, position))::int AS n FROM documents WHERE drive_id = $1 AND created_by = $2`, [driveId, fx.people.member]);
  assert.equal(positions.n, 200, 'each document has a place of its own in its folder');
  console.log(`longest save: ${Math.round(longest)} ms of ${saves} saves, ${steps} steps`);
  assert.ok(steps <= 40, `the documents go in groups, not one by one: ${steps} steps`);
  assert.ok(longest < 2_000, `a save took ${Math.round(longest)} ms`);
});
