/**
 * A permanent sort of a spreadsheet (`POST /api/documents/:id/sheet/sort`), over real collab sockets:
 *
 * - The fence. A person's own unsaved live edits never refuse their sort: the web client sends its own Yjs
 *   state (`expected_state`) once the live server has acknowledged its edits. An edit by someone else that
 *   the sorter has not received still refuses, as does a stale or garbled fingerprint (409, never a 500).
 *   A caller that sends only `expected_revision` is treated as before.
 * - Excel's rules. The block starts at the first row below the header that has content, and runs down to the
 *   first fully empty row after that; a
 *   total below a blank row stays in place with its range and its value; a row-local formula still refers
 *   to its own row; an absolute reference is unchanged.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-sort-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import {
  a1ToCanonical,
  canonicalToA1,
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  SHEET_YDOC_KEYS,
  yDocToSnapshot,
  type CellRawValue,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { collabStateForTest } from '../src/collab/server.js';
import { closeDb } from '../src/lib/db.js';
import { createDocument } from '../src/lib/documents.js';
import { SHEET_SORT_STATE_MAX_CHARS } from '../src/lib/sheets.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import {
  connectCollab,
  pollUntil,
  startCollabTestServer,
  tokenFor,
  type CollabTestClient,
  type CollabTestServer,
} from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;
let restoreLimits: (() => void) | undefined;
let sheetsFlagBefore: string | undefined;

before(async () => {
  if (!url) return;
  sheetsFlagBefore = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  fx = await setupDrivesFixture('sheets-sort', {
    routes: [
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
    ],
  });
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200 });
  srv = await startCollabTestServer(fx);
});

after(async () => {
  restoreLimits?.();
  await srv?.close();
  await fx?.teardown();
  await closeDb();
  if (sheetsFlagBefore === undefined) delete process.env.DEFT_SHEETS_ENABLED;
  else process.env.DEFT_SHEETS_ENABLED = sheetsFlagBefore;
});

const COLS = 'ABCDEFGHIJ';

/** What the web client sends: base64 of the Yjs snapshot of its own copy (apps/web/src/lib/sheet-sort-fence.ts). */
const fingerprint = (doc: Y.Doc) => Buffer.from(Y.encodeSnapshot(Y.snapshot(doc))).toString('base64');

/** Every edit this client made has been acknowledged by the live server. */
const acknowledged = (client: CollabTestClient, label: string) =>
  pollUntil(() => client.provider.unsyncedChanges === 0, `${label}: the live server acknowledged the edits`);

/** Writes cells by A1 address, as one edit; a formula is stored in its canonical form. */
function put(client: CollabTestClient, cells: Record<string, CellRawValue | null>): void {
  const snapshot = yDocToSnapshot(client.ydoc);
  client.ydoc.transact(() => {
    const yCells = client.ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
    for (const [a1, raw] of Object.entries(cells)) {
      const match = /^([A-J])(\d+)$/.exec(a1);
      assert.ok(match, `bad A1 ${a1}`);
      const key = cellKey(snapshot.rows[Number(match[2]) - 1]!, snapshot.cols[COLS.indexOf(match[1]!)]!);
      if (raw === null) yCells.delete(key);
      else yCells.set(key, typeof raw === 'string' && raw.startsWith('=') ? a1ToCanonical(raw, snapshot.rows, snapshot.cols) : raw);
    }
  });
}

/** The sheet as GET /sheet answers it, read by A1 address. */
async function readSheet(userId: string, documentId: string) {
  const res = await fx!.request(userId, 'GET', `/api/documents/${documentId}/sheet`);
  assert.equal(res.status, 200);
  const { sheet } = (await res.json()) as { sheet: { revision: number; snapshot: SheetSnapshotV1; computed: SheetComputedV1 } };
  const rowIndex = new Map(sheet.snapshot.rows.map((id, index) => [id, index] as const));
  const colIndex = new Map(sheet.snapshot.cols.map((id, index) => [id, index] as const));
  const keyAt = (a1: string) => {
    const match = /^([A-J])(\d+)$/.exec(a1)!;
    return cellKey(sheet.snapshot.rows[Number(match[2]) - 1]!, sheet.snapshot.cols[COLS.indexOf(match[1]!)]!);
  };
  const value = (a1: string) => {
    const cell = sheet.computed.values[keyAt(a1)];
    if (!cell || cell.t === 'empty') return null;
    return cell.t === 'error' ? cell.e : cell.v;
  };
  return {
    revision: sheet.revision,
    rows: sheet.snapshot.rows,
    value,
    formula: (a1: string) => {
      const raw = sheet.snapshot.cells[keyAt(a1)];
      return typeof raw === 'string' ? canonicalToA1(raw, rowIndex, colIndex) : raw;
    },
    column: (letter: string, from: number, to: number) => {
      const out: unknown[] = [];
      for (let row = from; row <= to; row += 1) out.push(value(`${letter}${row}`));
      return out;
    },
  };
}

async function newSheet(title: string): Promise<{ id: string; colA: string; colB: string }> {
  const res = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind: 'spreadsheet', title });
  assert.equal(res.status, 201);
  const { document } = (await res.json()) as { document: { id: string } };
  const sheet = await fx!.request(fx!.people.member, 'GET', `/api/documents/${document.id}/sheet`);
  const { sheet: { snapshot } } = (await sheet.json()) as { sheet: { snapshot: SheetSnapshotV1 } };
  return { id: document.id, colA: snapshot.cols[0]!, colB: snapshot.cols[1]! };
}

const sort = (userId: string, documentId: string, body: Record<string, unknown>) =>
  fx!.request(userId, 'POST', `/api/documents/${documentId}/sheet/sort`, { direction: 'asc', preserve_header_row: true, ...body });

async function refusedAsChanged(res: Response, label: string): Promise<void> {
  assert.equal(res.status, 409, label);
  assert.equal(((await res.json()) as { code: string }).code, 'REVISION_CHANGED', label);
}

/** Five budget lines under a header, a row-local formula column, and a total below a blank row. */
const BUDGET: Record<string, CellRawValue> = {
  A1: 'Item', B1: 'Cost', C1: 'Owner', D1: 'With tax', F1: 1.5,
  A2: 'Venue', B2: 1200, C2: 'Asha', D2: '=B2*$F$1',
  A3: 'Catering', B3: 800, C3: 'Rohan', D3: '=B3*$F$1',
  A4: 'Signage', B4: 150, C4: 'Meera', D4: '=B4*$F$1',
  A5: 'Photographer', B5: 300, C5: 'Rohan', D5: '=B5*$F$1',
  A6: 'Flowers', B6: 90, C6: 'Asha', D6: '=B6*$F$1',
  A8: 'Total', B8: '=SUM(B2:B6)', C8: '=VLOOKUP("Signage",A2:C6,2,FALSE)', D8: '=SUM($B$2:$B$6)',
};

test('a lone editor sorts on the first try, straight after an edit, and the sort follows Excel', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const sheet = await newSheet('Lone editor budget');
  const asha = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.member, fx.orgId) });
  try {
    await asha.waitSynced();
    put(asha, BUDGET);
    // One more edit, then the sort at once: nothing has been stored since these edits were made.
    put(asha, { B3: 950 });
    await acknowledged(asha, 'Asha');

    const before = await readSheet(fx.people.member, sheet.id);
    assert.equal(before.value('B8'), 2690);
    const totalRow = before.rows[7];

    const sorted = await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc) });
    assert.equal(sorted.status, 200, 'the first try works: the sorter’s own unsaved edits are part of what they sent');

    const now = await readSheet(fx.people.member, sheet.id);
    assert.deepEqual(now.column('A', 1, 8), ['Item', 'Catering', 'Flowers', 'Photographer', 'Signage', 'Venue', null, 'Total']);
    assert.deepEqual(now.column('B', 2, 6), [950, 90, 300, 150, 1200]);
    // The first and the last data row both moved (Venue from row 2 to 6, Flowers from row 6 to 3).
    assert.equal(now.rows[7], totalRow, 'the total row, below the blank row, is the same row in the same place');
    assert.equal(now.formula('B8'), '=SUM(B2:B6)');
    assert.equal(now.value('B8'), 2690);
    assert.equal(now.formula('C8'), '=VLOOKUP("Signage",A2:C6,2,FALSE)');
    assert.equal(now.value('C8'), 150);
    assert.equal(now.formula('D8'), '=SUM($B$2:$B$6)');
    assert.equal(now.value('D8'), 2690);
    for (let row = 2; row <= 6; row += 1) assert.equal(now.formula(`D${row}`), `=B${row}*$F$1`);
    assert.deepEqual(now.column('D', 2, 6), [1425, 135, 450, 225, 1800]);

    // The sorter's own copy receives the sort, formulas included.
    await pollUntil(() => {
      const mine = yDocToSnapshot(asha.ydoc);
      return mine.rows[7] === totalRow && mine.cells[cellKey(mine.rows[1]!, sheet.colA)] === 'Catering';
    }, 'Asha’s copy shows the sorted rows');
    const mine = yDocToSnapshot(asha.ydoc);
    const rowIndex = new Map(mine.rows.map((id, index) => [id, index] as const));
    const colIndex = new Map(mine.cols.map((id, index) => [id, index] as const));
    assert.equal(canonicalToA1(String(mine.cells[cellKey(mine.rows[7]!, sheet.colB)]), rowIndex, colIndex), '=SUM(B2:B6)');

    // Sorting the sorted sheet again, with the state Asha now holds, works and changes nothing.
    await acknowledged(asha, 'Asha');
    const again = await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc) });
    assert.equal(again.status, 200);
    assert.deepEqual((await readSheet(fx.people.member, sheet.id)).column('A', 2, 6), ['Catering', 'Flowers', 'Photographer', 'Signage', 'Venue']);
  } finally {
    asha.destroy();
  }
  await collabStateForTest().unloadIdle(5000);
});

test('an edit by someone else that the sorter has not received still refuses the sort', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const sheet = await newSheet('Two editors budget');
  const asha = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.member, fx.orgId) });
  const rohan = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.admin, fx.orgId), reconnect: true });
  try {
    await Promise.all([asha.waitSynced(), rohan.waitSynced()]);
    put(asha, BUDGET);
    await acknowledged(asha, 'Asha');
    await pollUntil(() => yDocToSnapshot(rohan.ydoc).cells[cellKey(yDocToSnapshot(rohan.ydoc).rows[5]!, sheet.colA)] === 'Flowers', 'Rohan received the budget');

    // Asha stops receiving. Rohan changes a value; Asha's copy never sees it.
    const held = fingerprint(asha.ydoc);
    asha.offline();
    put(rohan, { A4: 'Banners' });
    await acknowledged(rohan, 'Rohan');
    await refusedAsChanged(await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: held }), 'a new value by someone else');
    assert.deepEqual((await readSheet(fx.people.member, sheet.id)).column('A', 2, 6), ['Venue', 'Catering', 'Banners', 'Photographer', 'Flowers'], 'nothing was sorted');

    // The same for a cell someone else cleared, which moves no clock in a Yjs state vector.
    const rohanBefore = fingerprint(rohan.ydoc);
    const viewer = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.owner, fx.orgId) });
    try {
      await viewer.waitSynced();
      put(viewer, { C6: null });
      await acknowledged(viewer, 'the owner');
    } finally {
      viewer.destroy();
    }
    // Rohan has received the cleared cell or has not; the fingerprint he took before it is stale either way.
    await refusedAsChanged(await sort(fx.people.admin, sheet.id, { col_id: sheet.colA, expected_state: rohanBefore }), 'a cell cleared by someone else');

    // Once Rohan's copy has the cleared cell, the state he holds is the sheet's, and his sort works first time.
    await pollUntil(() => {
      const his = yDocToSnapshot(rohan.ydoc);
      return his.cells[cellKey(his.rows[5]!, his.cols[2]!)] === undefined;
    }, 'Rohan received the cleared cell');
    await acknowledged(rohan, 'Rohan');
    const sorted = await sort(fx.people.admin, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(rohan.ydoc) });
    assert.equal(sorted.status, 200);
    const now = await readSheet(fx.people.admin, sheet.id);
    assert.deepEqual(now.column('A', 2, 6), ['Banners', 'Catering', 'Flowers', 'Photographer', 'Venue']);
    assert.equal(now.value('B8'), 2540);
  } finally {
    asha.destroy();
    rohan.destroy();
  }
  await collabStateForTest().unloadIdle(5000);
});

test('a stale or garbled fingerprint is refused, never a 500; a caller with only expected_revision is treated as before', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const sheet = await newSheet('Fence budget');
  const asha = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.member, fx.orgId) });
  try {
    await asha.waitSynced();
    put(asha, BUDGET);
    await acknowledged(asha, 'Asha');
    const stale = fingerprint(asha.ydoc);
    put(asha, { B2: 1300 });
    await acknowledged(asha, 'Asha');

    // Stale: the state before Asha's own last edit.
    await refusedAsChanged(await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: stale }), 'a stale fingerprint');
    // Garbled: not base64; base64 of bytes that are no Yjs snapshot; a snapshot of some other document.
    const other = new Y.Doc();
    other.getMap('sheet_cells').set('r1:c1', 'elsewhere');
    const garbled = ['not a fingerprint!', '%%%%', Buffer.from([255, 255, 255, 255, 7, 1, 2]).toString('base64'), 'AAAA', fingerprint(other), fingerprint(new Y.Doc())];
    for (const value of garbled) {
      await refusedAsChanged(await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: value }), `garbled: ${value.slice(0, 24)}`);
    }
    // Wrong type, empty, or far too long: a bad request, refused before anything is read.
    for (const value of [12, '', null, 'A'.repeat(SHEET_SORT_STATE_MAX_CHARS + 1)]) {
      const res = await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: value });
      assert.equal(res.status, 400, `expected_state ${String(value).slice(0, 12)}`);
      assert.equal(((await res.json()) as { code: string }).code, 'VALIDATION_ERROR');
    }
    assert.deepEqual((await readSheet(fx.people.member, sheet.id)).column('A', 2, 6), ['Venue', 'Catering', 'Signage', 'Photographer', 'Flowers'], 'no refused sort changed the rows');

    // A matching fingerprint with a stale revision is refused too: both fences hold.
    await refusedAsChanged(
      await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc), expected_revision: 999_999 }),
      'a matching state with a stale revision',
    );

    // A caller with only expected_revision, as before: a stale revision is refused, the stored one is accepted.
    await refusedAsChanged(await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_revision: 999_999 }), 'a stale revision');
    const unfenced = await sort(fx.people.member, sheet.id, { col_id: sheet.colB });
    assert.equal(unfenced.status, 200);
    await pollUntil(() => yDocToSnapshot(asha.ydoc).cells[cellKey(yDocToSnapshot(asha.ydoc).rows[1]!, sheet.colA)] === 'Flowers', 'Asha received the sort by cost');
    // Read the revision, then sort with it, as an older web client does; nothing is pending in between.
    const { revision } = await readSheet(fx.people.member, sheet.id);
    const byRevision = await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_revision: revision });
    assert.equal(byRevision.status, 200, 'the stored revision is accepted when nothing is pending');
    assert.deepEqual((await readSheet(fx.people.member, sheet.id)).column('A', 2, 6), ['Catering', 'Flowers', 'Photographer', 'Signage', 'Venue']);
  } finally {
    asha.destroy();
  }
  await collabStateForTest().unloadIdle(5000);
});

test('with no blank row everything below the header sorts, and an empty sorted cell goes to the block’s end, not past the blank row', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const sheet = await newSheet('Blocks');
  const asha = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.member, fx.orgId) });
  try {
    await asha.waitSynced();
    put(asha, {
      A1: 'Item', B1: 'Cost',
      A2: 'Pears', B2: 3,
      B3: 7, // no item name
      A4: 'Apples', B4: 5,
      A5: 'Figs', B5: 2,
      A7: 'Zebra', B7: 1,
      A8: 'Aardvark', B8: 9,
    });
    await acknowledged(asha, 'Asha');
    assert.equal((await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc) })).status, 200);
    const now = await readSheet(fx.people.member, sheet.id);
    assert.deepEqual(now.column('A', 2, 8), ['Apples', 'Figs', 'Pears', null, null, 'Zebra', 'Aardvark']);
    assert.deepEqual(now.column('B', 2, 8), [5, 2, 3, 7, null, 1, 9]);

    // Fill the blank row: now there is no blank row, and every row below the header is one block.
    await pollUntil(() => yDocToSnapshot(asha.ydoc).cells[cellKey(yDocToSnapshot(asha.ydoc).rows[1]!, sheet.colA)] === 'Apples', 'Asha received the sort');
    put(asha, { A6: 'Total', B6: '=SUM(B2:B5)' });
    await acknowledged(asha, 'Asha');
    assert.equal((await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc) })).status, 200);
    const all = await readSheet(fx.people.member, sheet.id);
    // Known limit: with no blank row above it, "Total" is one more item in the block. Here it sorts to the row it
    // was in, so its formula is unchanged, and its range now covers the four rows above it: 9 + 5 + 2 + 3.
    assert.deepEqual(all.column('A', 2, 8), ['Aardvark', 'Apples', 'Figs', 'Pears', 'Total', 'Zebra', null]);
    assert.equal(all.formula('B6'), '=SUM(B2:B5)');
    assert.equal(all.value('B6'), 19);
  } finally {
    asha.destroy();
  }
  await collabStateForTest().unloadIdle(5000);
});

/** A sheet with a header and `rows` more rows: numbers in A, and in B what `formula` gives for each row (its id, and the ids of the first and last row). */
function formulaSheet(rows: number, formula: (row: string, first: string, last: string, cols: string[], index: number) => string): SheetSnapshotV1 {
  const sheet = createEmptySnapshot(rows + 1, 3);
  for (let r = 1; r <= rows; r += 1) {
    sheet.cells[cellKey(sheet.rows[r]!, sheet.cols[0]!)] = (r * 7_919) % 10_007;
    sheet.cells[cellKey(sheet.rows[r]!, sheet.cols[1]!)] = formula(sheet.rows[r]!, sheet.rows[1]!, sheet.rows[rows]!, sheet.cols, r);
  }
  return sheet;
}

test('a sheet whose calculation can’t finish is not sorted; one with its own #LIMIT! cell is', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const owned = { orgId: fx.orgId, userId: fx.people.member, driveId: fx.workspaceDriveId, kind: 'spreadsheet' as const };
  // Every row adds up the whole column: more steps than one calculation has.
  const heavy = formulaSheet(1_000, (row, first, last, [a]) => `=SUM(#{${first}:${a}}:#{${last}:${a}})+#{${row}:${a}}`);
  assert.equal(evaluateSheet(heavy).incomplete, 'steps');
  const doc = await createDocument({ ...owned, title: 'Too much', sheet: heavy });
  const refused = await sort(fx.people.member, doc.id, { col_id: heavy.cols[1] });
  assert.equal(refused.status, 400);
  const body = (await refused.json()) as { code: string; error: string };
  assert.equal(body.code, 'CALCULATION_INCOMPLETE');
  assert.match(body.error, /nothing was sorted/);
  const now = await readSheet(fx.people.member, doc.id);
  assert.deepEqual(now.rows, heavy.rows, 'the rows are where they were');
  assert.equal(now.revision, 0, 'nothing was stored');
  assert.deepEqual((await fx.client.query('SELECT name FROM document_versions WHERE document_id = $1', [doc.id])).rows, [], 'no version is left');

  // One formula over a range that is too large gives #LIMIT! by itself: the others have their values.
  const own = createEmptySnapshot(5_000, 12);
  [3, null, 1, 2].forEach((value, index) => {
    own.cells[cellKey(own.rows[index + 1]!, own.cols[0]!)] = value ?? `=SUM(#{!${own.rows[0]}:!${own.cols[1]}}:#{!${own.rows[4_999]}:!${own.cols[11]}})`;
  });
  const small = await createDocument({ ...owned, title: 'One large range', sheet: own });
  const sorted = await sort(fx.people.member, small.id, { col_id: own.cols[0] });
  assert.equal(sorted.status, 200);
  assert.deepEqual((await readSheet(fx.people.member, small.id)).column('A', 2, 5), [1, 2, 3, '#LIMIT!']);
});

test('a sort saves the sheet as it was, unsaved edits included, and restoring that version undoes the sort', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  const sheet = await newSheet('Way back');
  const asha = connectCollab({ url: srv.url, documentId: sheet.id, token: await tokenFor(fx.people.member, fx.orgId) });
  const versions = async () => (await fx!.client.query<{ id: string; name: string; kind: string; created_by: string; content_json: { format: string; sheet: SheetSnapshotV1 } }>(
    'SELECT id, name, kind, created_by, content_json FROM document_versions WHERE document_id = $1 ORDER BY created_at, id', [sheet.id],
  )).rows;
  try {
    await asha.waitSynced();
    put(asha, BUDGET);
    await acknowledged(asha, 'Asha');
    const was = yDocToSnapshot(asha.ydoc);
    // A sort that is refused saves nothing.
    await refusedAsChanged(await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: 'AAAA' }), 'another state');
    assert.deepEqual(await versions(), []);

    assert.equal((await sort(fx.people.member, sheet.id, { col_id: sheet.colA, expected_state: fingerprint(asha.ydoc) })).status, 200);
    const saved = await versions();
    assert.deepEqual(saved.map((v) => [v.name, v.kind, v.created_by]), [['Before sort', 'restore', fx.people.member]]);
    assert.deepEqual(saved[0]!.content_json, { format: 'sheet.v1', sheet: was });

    const restored = await fx.request(fx.people.member, 'POST', `/api/documents/${sheet.id}/versions/${saved[0]!.id}/restore`, {});
    assert.equal(restored.status, 200, await restored.clone().text());
    const now = await readSheet(fx.people.member, sheet.id);
    assert.deepEqual(now.rows, was.rows);
    assert.deepEqual(now.column('A', 2, 6), ['Venue', 'Catering', 'Signage', 'Photographer', 'Flowers']);
    assert.equal(now.formula('D2'), '=B2*$F$1');
  } finally {
    asha.destroy();
  }
  await collabStateForTest().unloadIdle(5000);
});
