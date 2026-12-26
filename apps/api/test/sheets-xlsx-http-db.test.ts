/**
 * Excel import and export of a spreadsheet over HTTP: the preview changes
 * nothing, an import replaces or appends and keeps the sheet from before, and
 * who may do which.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { cellKey, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { _getImpexAdmissionStatsForTest, _setImpexWaitForTest, acquireImpexProcessingSlot, acquireImpexUploadSlot } from '../src/lib/impex-admission.js';
import { XLSX_IMPORT_LIMITS } from '../src/lib/xlsx-reader.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { documentRoutes } from '../src/routes/documents.js';
import { Hono } from 'hono';
import { startCollabTestServer, type CollabTestServer } from './fixtures/collab-client.js';
import { buildDrivesTestApp, setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { inline, num, xlsxFile, xlsxRow } from './fixtures/xlsx-file.js';

const url = safeTestDatabaseUrl();
const options = { skip: url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const previousFlag = process.env.DEFT_SHEETS_ENABLED;
let fx: DrivesFixture;
let srv: CollabTestServer;
const app = buildDrivesTestApp([{ path: '/api/documents', app: documentRoutes }]);

before(async () => {
  if (!url) return;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  fx = await setupDrivesFixture('sheets-xlsx', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  srv = await startCollabTestServer(fx);
});
after(async () => {
  if (previousFlag === undefined) delete process.env.DEFT_SHEETS_ENABLED; else process.env.DEFT_SHEETS_ENABLED = previousFlag;
  await srv?.close();
  await fx?.teardown();
  await closeDb();
});

const file = xlsxFile({ tabs: [
  { name: 'Budget', data: xlsxRow(1, inline('A1', 'Item'), inline('B1', 'Cost')) + xlsxRow(2, inline('A2', 'Tea'), num('B2', 3)) + xlsxRow(3, inline('A3', '=1+1'), '<c r="B3"><f>B2*2</f><v>6</v></c>') },
  { name: 'Notes' },
] });

/** Sends a file as the request's body, as the web app does. */
async function send(userId: string, path: string, body: Uint8Array | ReadableStream = file, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
  const { rows: [m] } = await fx.client.query('SELECT org_id, role FROM org_members WHERE user_id = $1', [userId]);
  return app.request(path, {
    method: 'POST', body: body as BodyInit, duplex: 'half', signal,
    headers: { 'content-type': 'application/octet-stream', 'x-drives-test-user': JSON.stringify({ id: userId, org_id: m.org_id, role: m.role, email: 'x@example.test', name: 'x' }), ...headers },
  } as RequestInit);
}
async function make(title = 'Plan'): Promise<string> {
  const res = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, kind: 'spreadsheet', title });
  assert.equal(res.status, 201);
  return ((await res.json()) as { document: { id: string } }).document.id;
}
async function sheetOf(id: string) {
  const res = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { sheet: { revision: number; snapshot: SheetSnapshotV1 } }).sheet;
}
const grid = (s: SheetSnapshotV1) => s.rows.map((r) => s.cols.map((c) => s.cells[cellKey(r, c)] ?? ''));
const versionNames = async (id: string) => (await fx.client.query(
  'SELECT name FROM document_versions WHERE document_id = $1 AND org_id = $2 AND kind = \'import\' ORDER BY created_at', [id, fx.orgId])).rows.map((r) => r.name);
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

test('the preview says what would be imported and changes nothing', options, async () => {
  const id = await make();
  const before = await sheetOf(id);
  const res = await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx/preview`);
  assert.equal(res.status, 200);
  const { preview } = (await res.json()) as { preview: Record<string, any> };
  assert.equal(preview.tab, 'Budget');
  assert.equal(preview.left_out.tabs, 1);
  assert.equal(preview.left_out.formulas, 1);
  assert.deepEqual(preview.with_header.rows, [['Tea', '3'], ['=1+1', '6']]);
  assert.deepEqual(await sheetOf(id), before);
  assert.deepEqual(await versionNames(id), []);
});

test('an import replaces the sheet and keeps the one from before as a version; append adds rows', options, async () => {
  const id = await make();
  const res = await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual({ ...((await res.json()) as object), revision: 0 }, { revision: 0, row_count: 2, col_count: 2, populated_cell_count: 4 });
  const { snapshot, revision } = await sheetOf(id);
  assert.deepEqual(grid(snapshot), [['Tea', 3], ["'=1+1", 6]]);
  assert.deepEqual(snapshot.cols.map((c) => snapshot.colMeta[c]!.name), ['Item', 'Cost']);
  assert.deepEqual(await versionNames(id), ['Before Excel import', 'Excel import']);

  const stale = await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx?expected_revision=${revision + 50}`);
  assert.equal(stale.status, 409);
  const more = await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx?mode=append&has_header=0`);
  assert.equal(more.status, 200);
  assert.deepEqual(grid((await sheetOf(id)).snapshot).slice(2), [['Item', 'Cost'], ['Tea', 3], ["'=1+1", 6]]);
  for (const query of ['mode=delete', 'has_header=yes', 'expected_revision=-1', 'other=1']) {
    assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx?${query}`)).status, 400);
  }
});

test('owner, admin, member and a guest with edit can import; a viewer, a guest, a removed person and another workspace cannot', options, async () => {
  const id = await make('SecretPlan');
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const paths = ['/sheet/import-xlsx/preview', '/sheet/import-xlsx'];
  const editor = await fx.addPerson({ role: 'guest' });
  await fx.share(id, { user: editor }, 'edit');
  for (const person of [fx.people.owner, fx.people.admin, fx.people.member, editor]) {
    for (const path of paths) assert.equal((await send(person, `/api/documents/${id}${path}`)).status, 200);
  }
  const before = await sheetOf(id);

  const viewer = await fx.addPerson({ role: 'guest' });
  const commenter = await fx.addPerson({ role: 'guest' });
  await fx.share(id, { user: viewer }, 'view');
  await fx.share(id, { user: commenter }, 'comment');
  const gone = await fx.addPerson({ role: 'member' });
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [gone]);
  for (const path of paths) {
    for (const person of [viewer, commenter]) {
      const res = await send(person, `/api/documents/${id}${path}`);
      assert.equal(res.status, 403);
      assert.equal(await codeOf(res), 'FORBIDDEN_ROLE');
    }
    for (const person of [fx.people.guest, gone, fx.people.outsider]) {
      const res = await send(person, `/api/documents/${id}${path}`);
      assert.equal(res.status, 404);
      assert.equal(await codeOf(res), 'NOT_FOUND');
    }
    assert.equal(await codeOf(await send(fx.people.member, `/api/documents/${doc}${path}`)), 'WRONG_DOCUMENT_KIND');
    assert.equal((await send(fx.people.member, `/api/documents/${randomUUID()}${path}`)).status, 404);
  }
  assert.deepEqual(await sheetOf(id), before);

  const exportAs = (person: string) => fx.request(person, 'GET', `/api/documents/${id}/sheet/export.xlsx`);
  for (const person of [fx.people.owner, fx.people.admin, fx.people.member, editor, viewer, commenter]) assert.equal((await exportAs(person)).status, 200);
  for (const person of [fx.people.guest, gone, fx.people.outsider]) {
    const res = await exportAs(person);
    assert.equal(res.status, 404);
    assert.doesNotMatch(await res.text(), /SecretPlan/);
  }
});

test('an agent key opens none of the Excel routes', options, async () => {
  const id = await make();
  const real = new Hono();
  real.use('/api/*', authMiddleware);
  real.route('/api/documents', documentRoutes);
  for (const key of [`deft_mcp_${'0'.repeat(48)}`]) {
    for (const [method, path] of [['POST', 'import-xlsx/preview'], ['POST', 'import-xlsx'], ['GET', 'export.xlsx']] as const) {
      const res = await real.request(`/api/documents/${id}/sheet/${path}`, { method, headers: { authorization: `Bearer ${key}` } });
      assert.equal(res.status, 401);
    }
  }
});

test('the export is a file with the title as its name, and reads back as the same sheet', options, async () => {
  const id = await make('Büdget "Q1"');
  await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx`);
  const before = await sheetOf(id);
  const res = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.xlsx`);
  assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-disposition')!, /filename\*=UTF-8''B%C3%BCdget%20Q1\.xlsx/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx`, bytes)).status, 200);
  assert.deepEqual(grid((await sheetOf(id)).snapshot), grid(before.snapshot));
});

test('an imported file is not stored and makes no embed: its cells are text, and Storage counts only an Excel file kept in a drive', options, async () => {
  const { storageSums, _resetStorageSumsForTest } = await import('../src/lib/storage-use.js');
  const sums = async () => { _resetStorageSumsForTest(); return storageSums(fx.orgId); };
  const before = await sums();
  const id = await make('Links');
  const addresses = ['deft-embed:youtube/dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'];
  const linked = xlsxFile({ tabs: [{ name: 'Links', data: xlsxRow(1, inline('A1', 'Link')) + addresses.map((text, i) => xlsxRow(i + 2, inline(`A${i + 2}`, text))).join('') }] });
  assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx`, linked)).status, 200);
  assert.deepEqual(grid((await sheetOf(id)).snapshot).map((row) => row[0]), addresses);
  const { rows: [stored] } = await fx.client.query('SELECT kind, content_json FROM documents WHERE id = $1', [id]);
  assert.equal(stored.kind, 'spreadsheet');
  assert.doesNotMatch(JSON.stringify(stored.content_json), /"type":"image"/);
  assert.deepEqual(await sums(), before);

  const kept = randomUUID(), item = randomUUID();
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, storage_key, mime_type, size_bytes) VALUES ($1, $2, $3, 'plan.xlsx', $1, 'application/octet-stream', $4)`, [kept, fx.orgId, fx.people.member, linked.byteLength]);
  await fx.client.query(`INSERT INTO drive_files (id, org_id, drive_id, name, current_file_id, created_by, updated_by) VALUES ($1, $2, $3, 'plan.xlsx', $4, $5, $5)`, [item, fx.orgId, fx.workspaceDriveId, kept, fx.people.member]);
  await fx.client.query(`INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by) VALUES ($1, $2, $3, $4, 1, $5)`, [randomUUID(), fx.orgId, item, kept, fx.people.member]);
  assert.deepEqual(await sums(), { ...before, drive_files: before.drive_files + linked.byteLength });
  await fx.client.query('DELETE FROM drive_file_versions WHERE drive_file_id = $1', [item]);
  await fx.client.query('DELETE FROM drive_files WHERE id = $1', [item]);
  await fx.client.query('DELETE FROM files WHERE id = $1', [kept]);
});

test('a file that is too large, not Excel, empty or sent twice at once is refused, and the slots are given back', options, async () => {
  const id = await make();
  const path = `/api/documents/${id}/sheet/import-xlsx`;
  assert.equal(await codeOf(await send(fx.people.member, path, file, { 'content-length': String(XLSX_IMPORT_LIMITS.maxFileBytes + 1) })), 'PAYLOAD_TOO_LARGE');
  let sent = 0;
  const endless = new ReadableStream({ pull(c) { sent += 1; c.enqueue(new Uint8Array(1024 * 1024)); } });
  const large = await send(fx.people.member, path, endless);
  assert.equal(large.status, 413);
  assert.ok(sent <= 13, 'reading stops at the limit');
  const text = await send(fx.people.member, path, new TextEncoder().encode('a,b'));
  assert.equal(text.status, 400);
  assert.equal(await codeOf(text), 'NOT_AN_EXCEL_FILE');
  assert.equal(await codeOf(await fx.request(fx.people.member, 'POST', path)), 'NOT_AN_EXCEL_FILE');

  const upload = acquireImpexUploadSlot(fx.people.member);
  const busy = await send(fx.people.member, path);
  upload();
  assert.equal(busy.status, 503);
  assert.ok(busy.headers.get('retry-after'));
  // A sheet job waits for a slot first, here only for a moment.
  const restoreWait = _setImpexWaitForTest(20);
  const work = acquireImpexProcessingSlot(2);
  assert.equal((await send(fx.people.member, path)).status, 503);
  work();
  const light = acquireImpexProcessingSlot(1);
  for (const other of [path, `${path}/preview`]) assert.equal((await send(fx.people.member, other)).status, 503, 'an import needs the whole budget, like a Word file');
  const busyExport = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.xlsx`);
  light();
  restoreWait();
  assert.equal(busyExport.status, 503);
  assert.ok(busyExport.headers.get('retry-after'));
  assert.equal((await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.xlsx`)).status, 200);
  assert.deepEqual(_getImpexAdmissionStatsForTest(), { activeProcessingWeight: 0, activeUploads: 0, activeUploadUsers: 0 });
  assert.deepEqual(await versionNames(id), []);
});

test('a preview that was cancelled stops and gives its slot back', options, async () => {
  const id = await make();
  const stop = new AbortController();
  // Long to read: many empty rows.
  const rows = Array.from({ length: 400_000 }, (_, n) => `<row r="${n + 2}"><c r="A${n + 2}" s="0"/></row>`).join('');
  const long = xlsxFile({ tabs: [{ name: 'Budget', data: xlsxRow(1, inline('A1', 'x')) + rows }] });
  const running = send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx/preview`, long, {}, stop.signal);
  while (_getImpexAdmissionStatsForTest().activeProcessingWeight === 0) await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  assert.notEqual((await running).status, 200);
  assert.equal(_getImpexAdmissionStatsForTest().activeProcessingWeight, 0);
  assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx/preview`)).status, 200);
});

test('with spreadsheets off every Excel route answers not found', options, async () => {
  const id = await make();
  process.env.DEFT_SHEETS_ENABLED = 'false';
  try {
    assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx/preview`)).status, 404);
    assert.equal((await send(fx.people.member, `/api/documents/${id}/sheet/import-xlsx`)).status, 404);
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.xlsx`)).status, 404);
  } finally {
    process.env.DEFT_SHEETS_ENABLED = 'true';
  }
});
