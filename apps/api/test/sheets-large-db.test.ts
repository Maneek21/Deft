/**
 * A full sheet (5,000 rows with a formula in each) through the routes: its
 * permanent sort, its files and its import are worked out in a worker, finish
 * every formula, and hold only what was in the sheet when they were stored.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-large-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import { cellKey, createEmptySnapshot, evaluateSheet, planRowSort, SHEET_LIMITS, SHEET_YDOC_KEYS, sheetToCsv, yDocToSnapshot, type SheetComputedV1, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { collabStateForTest, collabTestSeams } from '../src/collab/server.js';
import { hasSizeWarning } from '../src/collab/size-warning.js';
import { closeDb } from '../src/lib/db.js';
import { createDocument } from '../src/lib/documents.js';
import { _getImpexAdmissionStatsForTest, withAwaitedImpexSlot } from '../src/lib/impex-admission.js';
import { readSheetRangeForAgent } from '../src/lib/sheet-agent-tools.js';
import { applySheetOpsForWrite, applySheetOpsToSnapshot, SheetEditRefused, type SheetEditOp } from '../src/lib/sheet-edit.js';
import { finishStoredValues } from '../src/lib/sheet-values.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { connectCollab, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: safeTestDatabaseUrl() ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const ROWS = 5_000;

let fx: DrivesFixture;
let srv: CollabTestServer;
let restoreLimits: () => void;
let flagBefore: string | undefined;
let full: SheetSnapshotV1;
let values: SheetComputedV1;

/** Names, numbers and a formula in every row below the header. */
function fullSheet(): SheetSnapshotV1 {
  const s = createEmptySnapshot(ROWS, 4);
  const [a, b, c, d] = s.cols as [string, string, string, string];
  s.colMeta[a]!.name = 'Item';
  for (let r = 0; r < ROWS; r += 1) {
    const id = s.rows[r]!;
    s.cells[cellKey(id, a)] = `Item ${r}`;
    s.cells[cellKey(id, b)] = (r * 7_919) % 10_007;
    s.cells[cellKey(id, c)] = r % 13;
    if (r > 0) s.cells[cellKey(id, d)] = `=IF(#{${id}:${b}}>5000,ROUND(#{${id}:${b}}*3,1),#{${id}:${b}}+#{${id}:${c}}/100)`;
  }
  return s;
}

before(async () => {
  if (options.skip) return;
  flagBefore = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  fx = await setupDrivesFixture('sheets-large', {
    routes: [{ path: '/api/drives', app: driveRoutes }, { path: '/api/documents', app: documentRoutes }],
  });
  // The full sheet is above the size of the warning: raised, so that it opens without one.
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200, memoryBudgetBytes: 1_000_000_000, docWarnBytes: 4_000_000 });
  srv = await startCollabTestServer(fx);
  full = fullSheet();
  values = evaluateSheet(full);
  assert.equal(values.incomplete, undefined);
});

after(async () => {
  if (options.skip) return;
  collabTestSeams.afterWriteFlush = null;
  restoreLimits();
  await srv.close();
  await fx.teardown();
  await closeDb();
  if (flagBefore === undefined) delete process.env.DEFT_SHEETS_ENABLED;
  else process.env.DEFT_SHEETS_ENABLED = flagBefore;
});

const make = async (sheet?: SheetSnapshotV1) => (await createDocument({
  orgId: fx.orgId, userId: fx.people.member, driveId: fx.workspaceDriveId, kind: 'spreadsheet', title: 'Full sheet', sheet,
})).id;
const sortByResult = (id: string, body: Record<string, unknown> = {}) => fx.request(fx.people.member, 'POST', `/api/documents/${id}/sheet/sort`, {
  col_id: full.cols[3], direction: 'asc', preserve_header_row: true, ...body,
});
const wantedOrder = () => planRowSort({ snapshot: full, values: values.values, colId: full.cols[3]!, direction: 'asc', pinnedCount: 1 }).rows;
async function stored(id: string) {
  const { rows: [row] } = await fx.client.query(`SELECT d.revision, d.content_text, s.snapshot_json, s.computed_json, s.computed_revision, s.row_count, s.populated_cell_count
    FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1`, [id]);
  return row as { revision: string; content_text: string; snapshot_json: SheetSnapshotV1; computed_json: SheetComputedV1; computed_revision: string; row_count: number; populated_cell_count: number };
}
const versionNames = async (id: string) => (await fx.client.query<{ name: string }>(
  "SELECT coalesce(name, kind) AS name FROM document_versions WHERE document_id = $1 ORDER BY created_at, id", [id],
)).rows.map((row) => row.name);
const open = async (id: string) => {
  const client = connectCollab({ url: srv.url, documentId: id, token: await tokenFor(fx.people.member, fx.orgId) });
  await client.waitSynced();
  return client;
};

test('direct edits keep suggestion changes and undo data without preparing display values', () => {
  const sheet = createEmptySnapshot(2, 2);
  const row = sheet.rows[1]!;
  sheet.cells[cellKey(row, sheet.cols[0]!)] = 3;
  sheet.cells[cellKey(row, sheet.cols[1]!)] = '=1+1';
  const ops = [{ op: 'set_cells' as const, cells: [{ cell: 'B2', raw: '=A2+1' }] }];
  const direct = applySheetOpsForWrite(sheet, ops, 'same');
  const { suggestionPayload, ...suggested } = applySheetOpsToSnapshot(sheet, ops, 'same');
  assert.deepEqual(direct, suggested);
  const entry = suggestionPayload.entries[direct.changedKeys[0]!]!;
  assert.ok(entry.kind === 'cell');
  assert.equal(entry.beforeDisplay, '2');
  assert.equal(entry.afterDisplay, '4');
  const structural: SheetEditOp[] = [
    { op: 'insert_rows', after_row_index: 0, count: 1 },
    { op: 'delete_rows', row_indices: [1] },
    { op: 'insert_cols', after_col: 'A', columns: [{ name: 'Extra' }] },
    { op: 'delete_cols', cols: ['B'] },
    { op: 'set_column', col: 'B', name: 'Total' },
  ];
  for (const op of structural) {
    const { suggestionPayload: payload, ...expected } = applySheetOpsToSnapshot(sheet, [op], 'same');
    assert.ok(expected.changedKeys.length > 0);
    assert.deepEqual(Object.keys(payload.entries), expected.changedKeys);
    assert.deepEqual(applySheetOpsForWrite(sheet, [op], 'same'), expected);
  }

  const invalid = [{ op: 'set_cells' as const, cells: [{ cell: 'A3', raw: 1 }] }];
  assert.throws(() => applySheetOpsForWrite(sheet, invalid, 'same'), SheetEditRefused);
  assert.throws(() => applySheetOpsToSnapshot(sheet, invalid, 'same'), SheetEditRefused);
});

test('a full sheet nobody has open is sorted by finished values, and stored with them', options, async () => {
  const id = await make(full);
  const res = await sortByResult(id);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { revision: 1, row_count: ROWS });
  const row = await stored(id);
  assert.deepEqual(row.snapshot_json.rows, wantedOrder());
  const again = evaluateSheet(row.snapshot_json);
  assert.deepEqual(row.computed_json.values, again.values);
  assert.equal(row.computed_json.incomplete, undefined);
  assert.equal(row.computed_revision, row.revision);
  assert.equal(row.row_count, ROWS);
  assert.equal(row.populated_cell_count, Object.keys(full.cells).length);
  assert.match(row.content_text, /^Item B C D Item 0 /);
  assert.deepEqual(await versionNames(id), ['Before sort']);
});

test('a full sheet that is open is sorted for everyone who has it open, with the edits not stored yet', options, async () => {
  const id = await make(full);
  const asha = await open(id);
  try {
    // The largest number, which only the open copy has.
    const [a, b] = full.cols as [string, string];
    asha.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(full.rows[1]!, b), 9_999_999);
    while (asha.provider.unsyncedChanges > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const expected_state = Buffer.from(Y.encodeSnapshot(Y.snapshot(asha.ydoc))).toString('base64');
    const res = await sortByResult(id, { expected_state });
    assert.equal(res.status, 200, await res.clone().text());
    const row = await stored(id);
    assert.equal(row.snapshot_json.rows.at(-1), full.rows[1]);
    assert.equal(row.computed_json.values[cellKey(full.rows[1]!, full.cols[3]!)]?.d, '29999997');
    for (let n = 0; n < 200 && yDocToSnapshot(asha.ydoc).rows.at(-1) !== full.rows[1]; n += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(yDocToSnapshot(asha.ydoc), row.snapshot_json, 'the open copy and the stored one agree');
    assert.equal(yDocToSnapshot(asha.ydoc).cells[cellKey(full.rows[1]!, a)], 'Item 1');
    // An edit after the sort is stored on top of it.
    asha.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(full.rows[2]!, a), 'After');
  } finally {
    asha.destroy();
  }
  for (let n = 0; n < 200 && (await stored(id)).snapshot_json.cells[cellKey(full.rows[2]!, full.cols[0]!)] !== 'After'; n += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  const last = await stored(id);
  assert.equal(last.snapshot_json.cells[cellKey(full.rows[2]!, full.cols[0]!)], 'After');
  assert.equal(last.snapshot_json.rows.at(-1), full.rows[1]);
});

test('an edit that lands while a sort is worked out refuses it; an import goes into the sheet as it is then', options, async () => {
  const id = await make(full);
  const asha = await open(id);
  const key = cellKey(full.rows[4]!, full.cols[0]!);
  let edits = 0;
  collabTestSeams.afterWriteFlush = async ({ documentId, edit }) => {
    if (documentId !== id) return;
    edits += 1;
    edit(fx.people.admin, (doc) => doc.getMap(SHEET_YDOC_KEYS.cells).set(key, `Edited ${edits}`));
  };
  try {
    const refused = await sortByResult(id);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'REVISION_CHANGED');
    assert.deepEqual(yDocToSnapshot(asha.ydoc).rows, full.rows, 'nothing moved');
    assert.deepEqual(await versionNames(id), [], 'a refused sort leaves no version');

    const appended = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/sheet/import-csv`, { csv: 'x,y\r\n1,2\r\n', mode: 'append' });
    assert.equal(appended.status, 400, 'the sheet has no room for more rows');
    assert.equal(((await appended.json()) as { code: string }).code, 'SHEET_LIMIT_EXCEEDED');
    const replaced = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/sheet/import-csv`, { csv: 'Name\r\nPear\r\n', mode: 'replace' });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.equal(edits, 2);
    const row = await stored(id);
    assert.deepEqual(Object.values(row.snapshot_json.cells), ['Pear']);
    const { rows: [before] } = await fx.client.query("SELECT content_json FROM document_versions WHERE document_id = $1 AND name = 'Before CSV import'", [id]);
    assert.equal((before as { content_json: { sheet: SheetSnapshotV1 } }).content_json.sheet.cells[key], 'Edited 2', 'the version from before holds the last edit');
  } finally {
    collabTestSeams.afterWriteFlush = null;
    asha.destroy();
  }
});

test('an open sheet is sorted where a second copy of it has no room, and as it reaches the size of the warning', options, async () => {
  const id = await make(full);
  const asha = await open(id);
  const key = cellKey(full.rows[4]!, full.cols[0]!);
  const restore: Array<() => void> = [];
  try {
    restore.push(setCollabLimitsForTest({
      memoryBudgetBytes: Math.ceil(collabStateForTest().reservedBytes / 0.65),
      docWarnBytes: collabStateForTest().encodedBytes(id)! - 1_000,
    }));
    asha.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(key, 'Just edited');
    while (asha.provider.unsyncedChanges > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(hasSizeWarning(asha.ydoc), false);
    const expected_state = Buffer.from(Y.encodeSnapshot(Y.snapshot(asha.ydoc))).toString('base64');
    const res = await sortByResult(id, { expected_state });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual((await stored(id)).snapshot_json.rows, wantedOrder());
    for (let n = 0; n < 200 && !hasSizeWarning(asha.ydoc); n += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hasSizeWarning(asha.ydoc), true);
    assert.deepEqual(yDocToSnapshot(asha.ydoc).rows, wantedOrder());
  } finally {
    for (const undo of restore) undo();
    asha.destroy();
  }
});

test('a large file goes into a small sheet nobody has open, where a full one was just left', options, async () => {
  const left = await make(full);
  const small = await make();
  const asha = await open(left);
  for (let n = 0; n < 200 && collabStateForTest().loadedDocumentIds.length > 1; n += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(collabStateForTest().loadedDocumentIds, [left]);
  const undo = setCollabLimitsForTest({ unloadAfterMs: 60_000, memoryBudgetBytes: Math.ceil(collabStateForTest().reservedBytes * 1.2) });
  try {
    asha.destroy();
    for (let n = 0; n < 200 && collabStateForTest().heldDocuments > 0; n += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    const csv = ['Item,One,Two,Three', ...Array.from({ length: 4_500 }, (_, n) => `Item ${n},${n * 7},${n % 13},${n * 3}`)].join('\r\n');
    const res = await fx.request(fx.people.member, 'POST', `/api/documents/${small}/sheet/import-csv`, { csv, mode: 'replace' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await stored(small)).populated_cell_count, 18_000);
    assert.ok(!collabStateForTest().loadedDocumentIds.includes(left), 'the one nobody has open made room');
  } finally {
    undo();
    asha.destroy();
  }
});

test('someone without access is told so while others work on their files, and waits for nobody', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'edit');
  const { id } = await createDocument({ orgId: fx.orgId, userId: fx.people.member, driveId: drive, kind: 'spreadsheet', title: 'Closed' });
  let done!: () => void;
  const working = new Promise<void>((resolve) => { done = resolve; });
  const others = Array.from({ length: 4 }, () => withAwaitedImpexSlot(2, undefined, () => working));
  try {
    const answers = Promise.all([
      fx.request(fx.people.member2, 'GET', `/api/documents/${id}/sheet/export.xlsx`),
      fx.request(fx.people.member2, 'POST', '/api/documents/import-csv', { drive_id: drive, title: 'Large', csv: Array.from({ length: 4_500 }, (_, n) => `Line ${n} of a file with work in it`).join('\r\n') }),
    ]);
    const late = new Promise<null>((resolve) => { setTimeout(() => resolve(null), 3_000).unref(); });
    const first = await Promise.race([answers, late]);
    assert.ok(first, 'answered at once');
    assert.deepEqual(first.map((res) => res.status), [404, 404]);
  } finally {
    done();
    await Promise.allSettled(others);
  }
});

test('the files of a full sheet hold every result, also when the stored values were cut off', options, async () => {
  const id = await make(full);
  const want = sheetToCsv(full, values);
  const csv = async () => {
    const res = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.csv`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    return res.text();
  };
  assert.equal(await csv(), want);
  // As a store before this change left them: cut off, and without a mark.
  const { incomplete: _mark, ...cut } = evaluateSheet(full, { maxSteps: 9_000 });
  assert.ok(Object.values(cut.values).some((value) => value.d === '#LIMIT!'));
  await fx.client.query('UPDATE document_spreadsheets SET computed_json = $2 WHERE document_id = $1', [id, JSON.stringify(cut)]);
  assert.equal(await csv(), want);
  const excel = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.xlsx`);
  assert.equal(excel.status, 200);
  const fresh = await make();
  const imported = await fx.requestRaw(fx.people.member, 'POST', `/api/documents/${fresh}/sheet/import-xlsx`, new Uint8Array(await excel.arrayBuffer()) as unknown as string);
  assert.equal(imported.status, 200, await imported.clone().text());
  const back = await stored(fresh);
  assert.deepEqual(
    back.snapshot_json.rows.map((r) => back.computed_json.values[cellKey(r, back.snapshot_json.cols[3]!)]?.d),
    full.rows.map((r) => values.values[cellKey(r, full.cols[3]!)]?.d),
  );
  assert.deepEqual(await versionNames(fresh), ['Before Excel import', 'Excel import']);
});

test('a new sheet from a large CSV file is stored with its values and its version', options, async () => {
  const lines = Array.from({ length: 4_000 }, (_, n) => `Row ${n},${n},${n * 2}`);
  const res = await fx.request(fx.people.member, 'POST', '/api/documents/import-csv', {
    drive_id: fx.workspaceDriveId, title: 'Large', csv: `Name,One,Two\r\n${lines.join('\r\n')}\r\n`,
  });
  assert.equal(res.status, 201, await res.clone().text());
  const body = (await res.json()) as { document: { id: string }; sheet: Record<string, number> };
  assert.deepEqual(body.sheet, { row_count: 4_000, col_count: 3, populated_cell_count: 12_000 });
  const row = await stored(body.document.id);
  assert.deepEqual(row.computed_json.values, evaluateSheet(row.snapshot_json).values);
  assert.match(row.content_text, /^Name One Two Row 0 0 0 Row 1 1 2 /);
  assert.deepEqual(await versionNames(body.document.id), ['CSV import']);
});

test('access lost while a file is made gives no file', options, async () => {
  const id = await make(full);
  const guest = await fx.addPerson({ role: 'guest' });
  await fx.share(id, { user: guest }, 'view');
  const path = `/api/documents/${id}/sheet/export.csv`;
  const running = fx.request(guest, 'GET', path);
  while (_getImpexAdmissionStatsForTest().activeProcessingWeight === 0) await new Promise((resolve) => setImmediate(resolve));
  await fx.client.query('DELETE FROM document_shares WHERE document_id = $1 AND principal_id = $2', [id, guest]);
  const res = await running;
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { code: string }).code, 'NOT_FOUND');
  assert.equal(_getImpexAdmissionStatsForTest().activeProcessingWeight, 0);
});

test('values cut off by the clock are stored with a mark, then finished; versions and agents get finished ones', options, async () => {
  const limits = SHEET_LIMITS as { maxServerEvalMs: number };
  const normal = limits.maxServerEvalMs;
  const result = cellKey(full.rows[4_000]!, full.cols[3]!);
  const want = values.values[result]!.d;
  try {
    // No time at all on this thread: every calculation here stops at once.
    limits.maxServerEvalMs = -1;
    const id = await make(full);
    const cut = await stored(id);
    assert.equal(cut.computed_json.incomplete, 'time');
    assert.equal(cut.computed_json.values[result]?.d, '#LIMIT!');

    const sheet = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet`);
    const { sheet: read } = (await sheet.json()) as { sheet: { computed: SheetComputedV1 } };
    assert.equal(read.computed.incomplete, undefined);
    assert.equal(read.computed.values[result]?.d, want);

    const agent = (await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'D4001' })).result as unknown as { incomplete?: string; rows: Array<{ cells: Record<string, { display: string }> }> };
    assert.equal(agent.incomplete, undefined);
    assert.equal(agent.rows[0]!.cells.D!.display, want);

    const named = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/versions`, { name: 'Kept' });
    assert.equal(named.status, 201, await named.clone().text());
    const versionId = ((await named.json()) as { version: { id: string } }).version.id;
    const version = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/versions/${versionId}`);
    const { version: { content_json } } = (await version.json()) as { version: { content_json: { computed: SheetComputedV1 } } };
    assert.equal(content_json.computed.values[result]?.d, want);
    const compared = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/compare?from=${versionId}&to=current`);
    assert.deepEqual(((await compared.json()) as { changes: unknown[] }).changes, []);

    // An agent's proposal can't wait for a long calculation: it says that it has no result.
    const { suggestionPayload } = applySheetOpsToSnapshot(full, [{ op: 'set_cells', cells: [{ cell: 'D2', raw: '=B2' }] }], 'test');
    assert.deepEqual(Object.values(suggestionPayload.entries).map((entry) => entry.kind === 'cell' && [entry.beforeDisplay, entry.afterDisplay]), [['not calculated', 'not calculated']]);

    // The store asked for the rest itself; done here at once.
    await finishStoredValues(fx.orgId, id);
    const done = await stored(id);
    assert.equal(done.computed_json.incomplete, undefined);
    assert.deepEqual(done.computed_json.values, values.values);
    assert.equal(done.revision, cut.revision, 'the content is the same, and so is its revision');
    assert.ok(!cut.content_text.includes(` ${want} `) && done.content_text.includes(` ${values.values[cellKey(full.rows[9]!, full.cols[3]!)]!.d} `), 'search finds the results');
  } finally {
    limits.maxServerEvalMs = normal;
  }
});

test('a calculation that can’t finish is refused as a file, and says so to an agent', options, async () => {
  const heavy = createEmptySnapshot(1_000, 2);
  const [a, b] = heavy.cols as [string, string];
  for (const row of heavy.rows) {
    heavy.cells[cellKey(row, a)] = 1;
    heavy.cells[cellKey(row, b)] = `=SUM(#{${heavy.rows[0]}:${a}}:#{${heavy.rows[999]}:${a}})`;
  }
  const id = await make(heavy);
  assert.equal((await stored(id)).computed_json.incomplete, 'steps');
  for (const kind of ['csv', 'xlsx']) {
    const res = await fx.request(fx.people.member, 'GET', `/api/documents/${id}/sheet/export.${kind}`);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'Deft could not finish calculating this sheet, so it was not exported. Use fewer formulas or smaller ranges, then try again.', code: 'CALCULATION_INCOMPLETE',
    });
  }
  const agent = (await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:B2' })).result;
  assert.match((agent as { incomplete?: string }).incomplete ?? '', /could not finish calculating/);
});
