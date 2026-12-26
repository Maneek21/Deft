/**
 * Spreadsheets v1 PR 2 integration tests:
 * - Live collab persistence into `document_spreadsheets`, server-side formula
 *   evaluation (`computed_json`), `computed_revision` sync, `documents.ydoc_state` NULL.
 * - Pre-apply malformed-frame rejection (no fitsFast bypass): rogue Y.Doc root
 *   and invalid ColumnMeta rejected with 4413 before apply/broadcast.
 * - Server-mediated permanent sort (`POST /api/documents/:id/sheet/sort`) +
 *   delayed socket row-delete racing server permanent sort (tombstone prevents
 *   row resurrection), revision CAS (`409 REVISION_CHANGED`), role & kind guards.
 * - Stale `computed_revision < documents.revision` cold read fallback (decodes
 *   `ydoc_state` & evaluates fresh formulas without bumping revision).
 * - `writeDocument` on live & cold sheets, awareness `sheetSelection` allowlist,
 *   `SHEET_HEAP_FACTOR`, and `DEFT_SHEETS_ENABLED=false` refusal.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-collab-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import pg from 'pg';
import * as Y from 'yjs';
import {
  a1ToCanonical,
  cellKey,
  createEmptySnapshot,
  encodeSheetYDoc,
  evaluateSheet,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  snapshotToYDoc,
  SPREADSHEET_SHELL_CONTENT,
  yDocToSnapshot,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { relayedAwarenessState } from '../src/collab/awareness.js';
import { COLLAB_LIMITS, setCollabLimitsForTest, SHEET_HEAP_FACTOR } from '../src/collab/limits.js';
import { SIZE_WARNING_BYTES, writeStore } from '../src/collab/persistence.js';
import { collabStateForTest, collabTestSeams } from '../src/collab/server.js';
import { closeDb, db } from '../src/lib/db.js';
import { readSheetRangeForAgent } from '../src/lib/sheet-agent-tools.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { createDocument } from '../src/lib/documents.js';
import { finishStoredValues } from '../src/lib/sheet-values.js';
import { writeDocumentSpreadsheetsCsv } from '../src/lib/workspace-export/render.js';
import { Snapshot } from '../src/lib/workspace-export/snapshot.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import {
  collabFrames,
  connectCollab,
  pollUntil,
  rawCollab,
  startCollabTestServer,
  tokenFor,
  type CollabTestServer,
} from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;
let restoreLimits: (() => void) | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sheets-collab', {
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
});

async function withSheetsFlag<T>(value: 'true' | 'false', fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prev;
  }
}

test('awareness allowlist relays valid sheetSelection and strips disallowed fields (rule C4)', () => {
  const clean = relayedAwarenessState({
    user: { id: 'spoofed', name: 'Secret Name', email: 'secret@example.com', color: '#3b82f6' },
    sheetSelection: { startRowId: 'r000001', startColId: 'c000001', endRowId: 'r000005', endColId: 'c000002' },
    extra: 'must-be-dropped',
  }, 'real-user-id');

  assert.deepEqual(clean, {
    user: { id: 'real-user-id', color: '#3b82f6' },
    sheetSelection: { startRowId: 'r000001', startColId: 'c000001', endRowId: 'r000005', endColId: 'c000002' },
  });

  // Invalid IDs in sheetSelection are dropped cleanly
  const bad = relayedAwarenessState({
    sheetSelection: { startRowId: 'not-a-row', startColId: 'c000001', endRowId: 'r000005', endColId: 'c000002' },
  }, 'real-user-id');
  assert.deepEqual(bad, { user: { id: 'real-user-id' } });
});

test('live collab persists spreadsheet state to document_spreadsheets, evaluates formulas, and keeps documents.ydoc_state NULL', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Collab Budget',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    const tokenA = await tokenFor(fx!.people.member, fx!.orgId);
    const tokenB = await tokenFor(fx!.people.admin, fx!.orgId);
    const clientA = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenA });
    const clientB = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenB });

    try {
      await Promise.all([clientA.waitSynced(), clientB.waitSynced()]);

      // Loaded spreadsheet reserves memory using SHEET_HEAP_FACTOR
      const encodedNow = collabStateForTest().encodedBytes(doc.id);
      assert.ok(encodedNow && encodedNow > 0);
      assert.ok(collabStateForTest().reservedBytes >= encodedNow * SHEET_HEAP_FACTOR);

      const rows = clientA.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
      const cols = clientA.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
      assert.equal(rows.length, 100);
      assert.equal(cols.length, 10);

      const kA1 = cellKey(rows[0]!, cols[0]!);
      const kA2 = cellKey(rows[1]!, cols[0]!);
      const kA3 = cellKey(rows[2]!, cols[0]!);
      const kB1 = cellKey(rows[0]!, cols[1]!);

      // Client A writes numbers, Client B writes a label and a SUM formula concurrently
      clientA.ydoc.transact(() => {
        clientA.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(kA1, 150);
        clientA.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(kA2, 250);
      });
      clientB.ydoc.transact(() => {
        clientB.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(kB1, 'QuarterlyTarget');
        clientB.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(kA3, a1ToCanonical('=SUM(A1:A2)', rows, cols));
      });

      // Both clients converge
      await pollUntil(() => clientA.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(kB1) === 'QuarterlyTarget', 'clientA converges');
      await pollUntil(() => clientB.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(kA1) === 150, 'clientB converges');

      // GET /api/documents/:id/sheet reads live state & evaluates formulas immediately
      const liveSheetRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
      assert.equal(liveSheetRes.status, 200);
      const liveSheet = (await liveSheetRes.json()) as {
        sheet: { snapshot: SheetSnapshotV1; computed: SheetComputedV1; populated_cell_count: number };
      };
      assert.equal(liveSheet.sheet.populated_cell_count, 4);
      assert.equal(liveSheet.sheet.computed.values[kA3]?.t, 'number');
      assert.equal((liveSheet.sheet.computed.values[kA3] as { v: number }).v, 400);

      // Outsider without access gets 404
      const outsiderRes = await fx!.request(fx!.people.outsider, 'GET', `/api/documents/${doc.id}/sheet`);
      assert.equal(outsiderRes.status, 404);
    } finally {
      clientA.destroy();
      clientB.destroy();
    }

    // Wait for unload + final derived store to land in document_spreadsheets
    await pollUntil(async () => {
      const { rows: [row] } = await fx!.client.query(
        'SELECT populated_cell_count, ydoc_state IS NOT NULL AS has_state, size_bytes, computed_revision FROM document_spreadsheets WHERE document_id = $1',
        [doc.id],
      );
      return row?.populated_cell_count === 4 && row?.has_state === true && Number(row?.size_bytes) > 0;
    }, 'spreadsheet persisted to document_spreadsheets', 5000);

    // Verify documents shell invariants: ydoc_state stays NULL, content_json stays sentinel,
    // content_text indexed, and computed_revision matches documents.revision!
    const { rows: [docRow] } = await fx!.client.query(
      'SELECT revision, ydoc_state, content_json, content_text, size_bytes FROM documents WHERE id = $1',
      [doc.id],
    );
    const { rows: [sheetRow] } = await fx!.client.query(
      'SELECT computed_revision, size_bytes FROM document_spreadsheets WHERE document_id = $1',
      [doc.id],
    );
    assert.equal(docRow.ydoc_state, null);
    assert.deepEqual(docRow.content_json, SPREADSHEET_SHELL_CONTENT);
    assert.ok(String(docRow.content_text).includes('QuarterlyTarget'));
    assert.ok(String(docRow.content_text).includes('400'));
    assert.ok(Number(docRow.size_bytes) > 0);
    assert.equal(Number(sheetRow.size_bytes), Number(docRow.size_bytes));
    assert.equal(Number(sheetRow.computed_revision), Number(docRow.revision));
  });
});

/** A new sheet with one live client, and the keys of its first cells. */
async function openSheetFor(t: { after(fn: () => void): void }, title: string) {
  const created = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind: 'spreadsheet', title });
  assert.equal(created.status, 201);
  const { document: { id } } = (await created.json()) as { document: { id: string } };
  const client = connectCollab({ url: srv!.url, documentId: id, token: await tokenFor(fx!.people.member, fx!.orgId) });
  t.after(() => client.destroy());
  await client.waitSynced();
  const row = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).get(0);
  const cols = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
  return {
    id, client, a1: cellKey(row, cols[0]!), b1: cellKey(row, cols[1]!),
    cells: client.ydoc.getMap(SHEET_YDOC_KEYS.cells),
    stored: async () => (await fx!.client.query(
      'SELECT d.content_text, s.snapshot_json, s.ydoc_state FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1', [id],
    )).rows[0] as { content_text: string; snapshot_json: SheetSnapshotV1; ydoc_state: Buffer | null },
  };
}

/** The value of a cell in the stored live state. */
function storedCell(state: Buffer | null, key: string): unknown {
  if (!state) return undefined;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, new Uint8Array(state));
    return doc.getMap(SHEET_YDOC_KEYS.cells).get(key);
  } finally {
    doc.destroy();
  }
}

test('a sheet stays live when one database write is refused, and its stored copies follow', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    collabTestSeams.derivedEveryMs = 100;
    t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
    const sheet = await openSheetFor(t, 'One refused write');
    const refuse = `refuse_${sheet.id.replaceAll('-', '')}`;
    await fx!.client.query(`CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    const allow = () => fx!.client.query(`DROP FUNCTION IF EXISTS ${refuse}() CASCADE`);
    try {
      await fx!.client.query(`CREATE TRIGGER ${refuse} BEFORE UPDATE ON document_spreadsheets FOR EACH ROW
        WHEN (NEW.document_id = '${sheet.id}' AND NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json) EXECUTE FUNCTION ${refuse}()`);
      const refusedBefore = collabStateForTest().derivedFallbacks;
      sheet.cells.set(sheet.a1, 'Kept');
      await pollUntil(() => collabStateForTest().derivedFallbacks > refusedBefore, 'the copies are refused', 10_000);
      await pollUntil(async () => storedCell((await sheet.stored()).ydoc_state, sheet.a1) === 'Kept', 'the live state is stored alone', 10_000);
      assert.equal((await sheet.stored()).snapshot_json.cells[sheet.a1], undefined, 'the copies are still behind');
    } finally {
      await allow();
    }
    await pollUntil(async () => (await sheet.stored()).snapshot_json.cells[sheet.a1] === 'Kept', 'the copies are stored by the retry', 45_000);
    assert.ok((await sheet.stored()).content_text.includes('Kept'));
    // The same connection still writes.
    sheet.cells.set(sheet.b1, 'After');
    await pollUntil(async () => (await sheet.stored()).snapshot_json.cells[sheet.b1] === 'After', 'the next change is stored', 20_000);
    assert.equal(sheet.client.closes.length, 0);
  });
});

test('the character U+0000 is refused in a live change, and nobody else sees it', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const sheet = await openSheetFor(t, 'One odd character');
    const col = sheet.client.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).get(0);
    const token = await tokenFor(fx!.people.admin, fx!.orgId);
    for (const write of [
      (doc: Y.Doc) => doc.getMap(SHEET_YDOC_KEYS.cells).set(sheet.a1, 'North\0wind'),
      (doc: Y.Doc) => doc.getMap(SHEET_YDOC_KEYS.colMeta).set(col, { name: 'Na\0me', type: 'auto', width: 120 }),
      (doc: Y.Doc) => doc.getMap(SHEET_YDOC_KEYS.colMeta).set(col, { name: 'Name', type: 'select', width: 120, options: [{ id: 'a', label: 'Op\0en' }] }),
    ]) {
      const other = connectCollab({ url: srv!.url, documentId: sheet.id, token });
      try {
        await other.waitSynced();
        write(other.ydoc);
        assert.equal((await other.waitClosed(3000)).code, 4413);
      } finally {
        other.destroy();
      }
    }
    assert.equal(sheet.cells.get(sheet.a1), undefined);
    assert.equal(sheet.client.ydoc.getMap<{ name: string }>(SHEET_YDOC_KEYS.colMeta).get(col)?.name, 'A');
    sheet.cells.set(sheet.b1, 'Later');
    await pollUntil(async () => storedCell((await sheet.stored()).ydoc_state, sheet.b1) === 'Later', 'the next change is stored', 10_000);
    assert.equal(sheet.client.closes.length, 0);
  });
});

/** A sheet nobody has open whose stored state holds U+0000 in A2, B2 and the name of column A, as an earlier version could leave it. */
async function sheetStoredWithNullCharacter(title: string) {
  const created = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind: 'spreadsheet', title });
  const { document: { id } } = (await created.json()) as { document: { id: string } };
  const doc = snapshotToYDoc(createEmptySnapshot(6, 3));
  const rows = doc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
  const cols = doc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
  const cells = doc.getMap(SHEET_YDOC_KEYS.cells);
  cells.set(cellKey(rows[1]!, cols[0]!), 'South\0wind');
  cells.set(cellKey(rows[1]!, cols[1]!), '\0');
  cells.set(cellKey(rows[2]!, cols[0]!), 'East');
  doc.getMap(SHEET_YDOC_KEYS.colMeta).set(cols[0]!, { name: 'Wi\0nd', type: 'auto', width: 120 });
  await writeStore(db, { documentId: id, orgId: fx!.orgId, kind: 'spreadsheet', state: Y.encodeStateAsUpdate(doc), derived: null, editedBy: null, editedAt: null });
  doc.destroy();
  return { id, a2: cellKey(rows[1]!, cols[0]!), b2: cellKey(rows[1]!, cols[1]!), a3: cellKey(rows[2]!, cols[0]!), rows, cols };
}

test('a sheet stored with U+0000 is read, opened, changed and sorted without it', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    collabTestSeams.derivedEveryMs = 100;
    t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
    const read = async (id: string) => {
      const response = await fx!.request(fx!.people.member, 'GET', `/api/documents/${id}/sheet`);
      assert.equal(response.status, 200);
      return ((await response.json()) as { sheet: { snapshot: SheetSnapshotV1 } }).sheet.snapshot;
    };

    const sorted = await sheetStoredWithNullCharacter('Sorted while closed');
    assert.equal((await read(sorted.id)).cells[sorted.a2], 'Southwind');
    const sort = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sorted.id}/sheet/sort`, { col_id: sorted.cols[0], direction: 'asc', preserve_header_row: true });
    assert.equal(sort.status, 200);
    const after = await read(sorted.id);
    assert.deepEqual([after.rows[1], after.rows[2]], [sorted.rows[2], sorted.rows[1]]);
    assert.equal(after.colMeta[sorted.cols[0]!]!.name, 'Wind');

    const changed = await sheetStoredWithNullCharacter('Changed while closed');
    await writeDocument({
      documentId: changed.id, orgId: fx!.orgId, actor: { kind: 'user', userId: fx!.people.member }, reason: 'import',
      mutate: (ydoc) => {
        const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        assert.equal(cells.get(changed.a2), 'Southwind', 'what was read is what the sheet holds');
        cells.set(changed.a3, 'West');
      },
    });
    assert.deepEqual((await read(changed.id)).cells, { [changed.a2]: 'Southwind', [changed.a3]: 'West' });

    const opened = await sheetStoredWithNullCharacter('Opened');
    const client = connectCollab({ url: srv!.url, documentId: opened.id, token: await tokenFor(fx!.people.member, fx!.orgId) });
    t.after(() => client.destroy());
    await client.waitSynced();
    const cells = client.ydoc.getMap(SHEET_YDOC_KEYS.cells);
    assert.equal(cells.get(opened.a2), 'Southwind');
    assert.equal(cells.has(opened.b2), false);
    cells.set(opened.a3, 'North');
    await pollUntil(async () => {
      const { rows: [row] } = await fx!.client.query('SELECT snapshot_json FROM document_spreadsheets WHERE document_id = $1', [opened.id]);
      return row.snapshot_json.cells[opened.a3] === 'North' && row.snapshot_json.cells[opened.a2] === 'Southwind';
    }, 'the stored copies follow', 20_000);
    assert.equal(client.closes.length, 0);
  });
});

test('what is stored and exported of TODAY() has the date of the workspace', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    collabTestSeams.derivedEveryMs = 100;
    t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
    const { rows: [org] } = await fx!.client.query('SELECT timezone FROM orgs WHERE id = $1', [fx!.orgId]);
    t.after(() => fx!.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx!.orgId, org.timezone]));
    // A zone with another date than UTC, at any hour.
    const zone = new Date().getUTCHours() < 11 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
    await fx!.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx!.orgId, zone]);
    const today = () => new Date().toLocaleDateString('en-CA', { timeZone: zone });
    const date = today();
    const day = '=TEXT(TODAY(),"YYYY-MM-DD")';
    const stored = async (id: string) => (await fx!.client.query(
      'SELECT d.content_text, s.computed_json FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1', [id],
    )).rows[0] as { content_text: string; computed_json: SheetComputedV1 };
    const holds = async (id: string, how: string) => {
      const row = await stored(id);
      if (date !== today()) return; // midnight came in between
      assert.ok(Object.values(row.computed_json.values).some((value) => value.d === date), `${how}: the stored values`);
      assert.ok(row.content_text.includes(date), `${how}: the search text`);
    };
    const upload = { csv: `Day\n"${day.replaceAll('"', '""')}"\n`, has_header: true, import_formulas: true };

    const created = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', { drive_id: fx!.workspaceDriveId, title: 'From a file', ...upload });
    assert.equal(created.status, 201);
    const { document: { id: fromFile } } = (await created.json()) as { document: { id: string } };
    await holds(fromFile, 'a new sheet from a file');

    const snapshot = createEmptySnapshot(2, 1);
    snapshot.cells[cellKey(snapshot.rows[0]!, snapshot.cols[0]!)] = day;
    const { id: made } = await createDocument({ orgId: fx!.orgId, userId: fx!.people.member, driveId: fx!.workspaceDriveId, kind: 'spreadsheet', title: 'Made', sheet: snapshot });
    await holds(made, 'a new sheet with cells');

    const sheet = await openSheetFor(t, 'Edited');
    sheet.cells.set(sheet.a1, day);
    await pollUntil(async () => (await stored(sheet.id)).computed_json.hasVolatile, 'the edit is stored', 20_000);
    await holds(sheet.id, 'an open sheet');

    const written = await openSheetFor(t, 'Written');
    await writeDocument({
      documentId: written.id, orgId: fx!.orgId, actor: { kind: 'user', userId: fx!.people.member }, reason: 'import',
      mutate: (ydoc) => { ydoc.getMap(SHEET_YDOC_KEYS.cells).set(written.a1, day); },
    });
    await holds(written.id, 'a write');

    const imported = await openSheetFor(t, 'Imported');
    const res = await fx!.request(fx!.people.member, 'POST', `/api/documents/${imported.id}/sheet/import-csv`, { ...upload, mode: 'replace' });
    assert.equal(res.status, 200, await res.clone().text());
    await holds(imported.id, 'a file put into a sheet');

    // Values cut off by the clock are finished later.
    const cut = { ...evaluateSheet(snapshot), incomplete: 'time' };
    await fx!.client.query('UPDATE document_spreadsheets SET computed_json = $2 WHERE document_id = $1', [made, JSON.stringify(cut)]);
    await fx!.client.query("UPDATE documents SET content_text = '' WHERE id = $1", [made]);
    await finishStoredValues(fx!.orgId, made);
    assert.equal((await stored(made)).computed_json.incomplete, undefined);
    await holds(made, 'finished values');

    // Values stored on an earlier day are calculated again for a file of the whole workspace.
    await fx!.client.query('UPDATE document_spreadsheets SET computed_json = $2 WHERE document_id = $1',
      [made, JSON.stringify(evaluateSheet(snapshot, { now: new Date('2020-02-03T12:00:00Z') }))]);
    const files = new Map<string, string>();
    const reader = await Snapshot.open({ databaseUrl: url! });
    try {
      await writeDocumentSpreadsheetsCsv(reader, {
        writeText: async (path: string, text: string) => { files.set(path, text); }, omit: async () => {},
      } as unknown as Parameters<typeof writeDocumentSpreadsheetsCsv>[1], { orgId: fx!.orgId, scope: { kind: 'workspace' } });
    } finally {
      await reader.close();
    }
    if (date === today()) assert.equal(files.get(`spreadsheets/${made}.csv`)?.trim(), date);
  });
});

test('TODAY() is the date in the workspace\'s time zone, open or closed, for people, files and agents', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const sheet = await openSheetFor(t, 'Dates');
    sheet.cells.set(sheet.a1, '=TODAY()');
    sheet.cells.set(sheet.b1, '=TEXT(TODAY(),"YYYY-MM-DD")');
    await pollUntil(async () => (await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/sheet`)).json() as { sheet: { populated_cell_count: number } })
      .sheet.populated_cell_count === 2, 'the formulas are there');
    const { rows: [org] } = await fx!.client.query('SELECT timezone FROM orgs WHERE id = $1', [fx!.orgId]);
    t.after(() => fx!.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx!.orgId, org.timezone]));
    // These two never have the same date.
    const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];
    const check = async () => {
      for (const zone of zones) {
        await fx!.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx!.orgId, zone]);
        const date = () => new Date().toLocaleDateString('en-CA', { timeZone: zone });
        const before = date();
        const body = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/sheet`)).json() as { sheet: { computed: SheetComputedV1 } };
        const csv = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/sheet/export.csv`)).text();
        const agent = await readSheetRangeForAgent(fx!.orgId, fx!.people.member, { document_id: sheet.id, range: 'B1' });
        const page = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}`)).json() as { document: { time_zone?: string } };
        if (before !== date()) continue; // midnight came in between
        assert.equal(body.sheet.computed.values[sheet.b1]?.d, before, zone);
        assert.ok(csv.includes(before), `${zone}: ${csv}`);
        assert.ok(JSON.stringify(agent.result).includes(before), zone);
        assert.equal(page.document.time_zone, zone);
      }
    };
    await check();
    sheet.client.destroy();
    await collabStateForTest().unloadIdle(5000);
    await check();
  });
});

test('an open sheet is stored in the time zone the workspace has now', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    collabTestSeams.derivedEveryMs = 100;
    t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
    const { rows: [org] } = await fx!.client.query('SELECT timezone FROM orgs WHERE id = $1', [fx!.orgId]);
    const setZone = (zone: string) => fx!.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx!.orgId, zone]);
    t.after(() => setZone(org.timezone));
    // These two never have the same date.
    const [first, second] = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'] as const;
    const dateIn = (zone: string) => new Date().toLocaleDateString('en-CA', { timeZone: zone });
    await setZone(first);
    const sheet = await openSheetFor(t, 'Zone');
    const stored = async () => (await fx!.client.query(
      'SELECT d.content_text, s.snapshot_json, s.computed_json FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1', [sheet.id],
    )).rows[0] as { content_text: string; snapshot_json: SheetSnapshotV1; computed_json: SheetComputedV1 };
    /** Types `text` next to the date, and gives what is stored once the text is. */
    const edit = async (text: string) => {
      sheet.cells.set(sheet.b1, text);
      await pollUntil(async () => (await stored()).snapshot_json.cells[sheet.b1] === text, `${text} is stored`, 20_000);
      return stored();
    };
    sheet.cells.set(sheet.a1, '=TEXT(TODAY(),"YYYY-MM-DD")');
    const before = dateIn(first);
    const opened = await edit('opened');
    if (before === dateIn(first)) assert.equal(opened.computed_json.values[sheet.a1]?.d, before);

    await setZone(second);
    const date = dateIn(second);
    const row = await edit('moved');
    const body = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/sheet`)).json() as { sheet: { computed: SheetComputedV1 } };
    const csv = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/sheet/export.csv`)).text();
    if (date === dateIn(second)) {
      assert.equal(row.computed_json.values[sheet.a1]?.d, date, 'the stored values');
      assert.ok(row.content_text.includes(date), 'the search text');
      assert.equal(body.sheet.computed.values[sheet.a1]?.d, date, 'the sheet that is read');
      assert.ok(csv.includes(date), 'the exported file');
    }

    // The zone can't be read: the sheet is stored all the same, in the zone it has.
    await setZone(first);
    const transaction = db.transaction.bind(db) as (work: (tx: object) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
    /** Answers the read of the time zone with `answer`, inside its own transaction; everything else runs as it is. */
    const answerZone = (answer: () => unknown) => t.mock.method(db, 'transaction', (work: (tx: object) => Promise<unknown>, ...rest: unknown[]) => transaction((tx) => work(new Proxy(tx, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== 'function') return value;
        if (key !== 'select') return value.bind(target);
        return (...args: unknown[]) => (Object.keys(args[0] ?? {}).join() === 'workspaceTimeZone' ? answer() : value.apply(target, args));
      },
    })), ...rest));
    let refused = 0;
    const mocked = answerZone(() => { refused += 1; throw new Error('no connection'); });
    const kept = await edit('kept');
    mocked.mock.restore();
    assert.ok(refused > 0);
    if (date === dateIn(second)) assert.equal(kept.computed_json.values[sheet.a1]?.d, date, 'the zone it has');

    // The read does not answer: the sheet waits for it for a moment only.
    let release = () => {};
    const held = new Promise<unknown[]>((_, reject) => { release = () => reject(new Error('refused late')); });
    held.catch(() => undefined);
    t.after(() => release());
    let asked = 0;
    const holding = answerZone(() => {
      asked += 1;
      const query = { from: () => query, where: () => query, limit: () => held };
      return query;
    });
    const waited = await edit('waited');
    assert.ok(asked > 0);
    if (date === dateIn(second)) assert.equal(waited.computed_json.values[sheet.a1]?.d, date, 'the zone it has');
    holding.mock.restore();
    release();
    const again = dateIn(first);
    const answered = await edit('answered');
    if (again === dateIn(first)) assert.equal(answered.computed_json.values[sheet.a1]?.d, again, 'the zone read once it answers');
  });
});

test('a time zone that cannot be read keeps neither the sheet nor a connection waiting', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    collabTestSeams.derivedEveryMs = 100;
    t.after(() => { collabTestSeams.derivedEveryMs = 60_000; });
    const sheet = await openSheetFor(t, 'Held zone');
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', note);
    t.after(() => { process.off('unhandledRejection', note); });
    const holder = new pg.Client({ connectionString: url! });
    await holder.connect();
    t.after(() => holder.end());
    const waiting = async () => (await fx!.client.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%timezone%'",
    )).rows[0].n as number;
    await holder.query('BEGIN');
    // A reader waits for this lock only; one row locked for a change would not stop it.
    await holder.query('LOCK TABLE orgs IN ACCESS EXCLUSIVE MODE');
    sheet.cells.set(sheet.b1, 'held');
    await pollUntil(async () => (await waiting()) > 0, 'the time zone is asked for', 5_000);
    await pollUntil(async () => (await fx!.client.query('SELECT snapshot_json FROM document_spreadsheets WHERE document_id = $1', [sheet.id]))
      .rows[0].snapshot_json.cells[sheet.b1] === 'held', 'the sheet is stored', 6_000);
    await pollUntil(async () => (await waiting()) === 0, 'no connection waits for the time zone', 1_500);
    await holder.query('ROLLBACK');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  });
});

test('pre-apply collab validation rejects disallowed root keys and malformed ColumnMeta without mutating live doc (spec §1.4)', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Pre-apply Guard',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    const tokenGood = await tokenFor(fx!.people.member, fx!.orgId);
    const tokenBad1 = await tokenFor(fx!.people.admin, fx!.orgId);
    const tokenBad2 = await tokenFor(fx!.people.admin, fx!.orgId);

    const observer = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenGood });
    const rogueRootClient = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenBad1 });

    try {
      await Promise.all([observer.waitSynced(), rogueRootClient.waitSynced()]);

      // 1. Disallowed Y.Doc root key (well below 1.8 MB fast-accept threshold -> proves no fitsFast bypass!)
      rogueRootClient.ydoc.transact(() => {
        rogueRootClient.ydoc.getMap('rogue_root').set('evil', 'payload');
      });
      const closed1 = await rogueRootClient.waitClosed(3000);
      assert.equal(closed1.code, 4413);
      assert.equal(observer.ydoc.share.has('rogue_root'), false);

      // 2. Malformed ColumnMeta object
      const badColClient = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenBad2 });
      try {
        await badColClient.waitSynced();
        const cols = badColClient.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
        badColClient.ydoc.transact(() => {
          badColClient.ydoc.getMap(SHEET_YDOC_KEYS.colMeta).set(cols[0]!, { name: 'Bad', type: 'not-a-type', width: 120 });
        });
        const closed2 = await badColClient.waitClosed(3000);
        assert.equal(closed2.code, 4413);
        const observerMeta = observer.ydoc.getMap<{ type: string }>(SHEET_YDOC_KEYS.colMeta).get(cols[0]!);
        assert.equal(observerMeta?.type, 'auto');
      } finally {
        badColClient.destroy();
      }
    } finally {
      rogueRootClient.destroy();
      observer.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('every item of an update holds at least one element, in documents and sheets', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const named = (name: string) => [name.length, ...Buffer.from(name)];
    /** One client's section with one item in the root type `root`. */
    const oneItem = (info: number, root: string, content: number[]) => Uint8Array.from([1, 1, 90, 0, info, 1, ...named(root), ...content, 0]);
    const cases = [
      { kind: 'document', empty: oneItem(4, 'document', [0]), filled: oneItem(4, 'document', named('a')) },
      { kind: 'spreadsheet', empty: oneItem(8, SHEET_YDOC_KEYS.rows, [0]), filled: oneItem(8, SHEET_YDOC_KEYS.rows, [1, 119, ...named('rAdded01')]) },
    ];
    for (const { kind, empty, filled } of cases) {
      const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind, title: 'Whole Items' });
      assert.equal(createRes.status, 201);
      const { document: doc } = (await createRes.json()) as { document: { id: string } };
      const observer = connectCollab({ url: srv!.url, documentId: doc.id, token: await tokenFor(fx!.people.member, fx!.orgId) });
      const editors = [rawCollab(srv!.url), rawCollab(srv!.url)];
      const itemsOf90 = () => observer.ydoc.store.clients.get(90)?.length ?? 0;
      try {
        await observer.waitSynced();
        for (const editor of editors) await editor.authenticate(`doc:${doc.id}`, await tokenFor(fx!.people.admin, fx!.orgId));
        editors[0]!.send(collabFrames.update(`doc:${doc.id}`, empty));
        assert.equal((await editors[0]!.closed(3000)).code, 4413, kind);
        assert.equal(itemsOf90(), 0, kind);
        editors[1]!.send(collabFrames.update(`doc:${doc.id}`, filled));
        await pollUntil(() => itemsOf90() === 1, `the ${kind} takes the item with an element`);
      } finally {
        for (const editor of editors) editor.ws.terminate();
        observer.destroy();
      }
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('delayed socket row-delete racing server permanent sort keeps deleted row excluded via tombstone (spec §1.3)', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Sort Tombstone Race',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    // Also create a rich-text doc to verify 400 WRONG_DOCUMENT_KIND on sheet endpoints
    const textRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'document',
      title: 'Not A Sheet',
    });
    assert.equal(textRes.status, 201);
    const { document: textDoc } = (await textRes.json()) as { document: { id: string } };
    const wrongGet = await fx!.request(fx!.people.member, 'GET', `/api/documents/${textDoc.id}/sheet`);
    assert.equal(wrongGet.status, 400);
    assert.equal(((await wrongGet.json()) as { code: string }).code, 'WRONG_DOCUMENT_KIND');

    const tokenA = await tokenFor(fx!.people.member, fx!.orgId);
    const tokenB = await tokenFor(fx!.people.admin, fx!.orgId);
    const clientA = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenA });
    const clientB = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenB });

    try {
      await Promise.all([clientA.waitSynced(), clientB.waitSynced()]);

      // Populate rows 0..3: row 0 header ("Score"), rows 1..3 values 30, 10, 20
      const rows = clientA.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
      const cols = clientA.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
      const [rHeader, r30, r10, r20] = [rows[0]!, rows[1]!, rows[2]!, rows[3]!];
      const c0 = cols[0]!;

      clientA.ydoc.transact(() => {
        const cells = clientA.ydoc.getMap(SHEET_YDOC_KEYS.cells);
        cells.set(cellKey(rHeader, c0), 'Score');
        cells.set(cellKey(r30, c0), 30);
        cells.set(cellKey(r10, c0), 10);
        cells.set(cellKey(r20, c0), 20);
      });
      await pollUntil(() => clientB.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(cellKey(r20, c0)) === 20, 'clientB synced data');

      // Client B goes offline and deletes row r10 atomically (removing from sheet_rows + writing tombstone)
      clientB.offline();
      clientB.ydoc.transact(() => {
        const yRows = clientB.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        const idx = yRows.toArray().indexOf(r10);
        assert.ok(idx >= 0);
        yRows.delete(idx, 1);
        clientB.ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(r10, true);
      });

      // Meanwhile, server executes permanent sort ascending (preserving header row)
      const staleSortRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/sheet/sort`, {
        col_id: c0,
        direction: 'asc',
        preserve_header_row: true,
        expected_revision: 999999,
      });
      assert.equal(staleSortRes.status, 409);
      assert.equal(((await staleSortRes.json()) as { code: string }).code, 'REVISION_CHANGED');

      const sortRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/sheet/sort`, {
        col_id: c0,
        direction: 'asc',
        preserve_header_row: true,
      });
      assert.equal(sortRes.status, 200);

      // Verify sorted order before Client B reconnects: rHeader, r10, r20, r30
      await pollUntil(() => {
        const snap = yDocToSnapshot(clientA.ydoc);
        return snap.rows[0] === rHeader && snap.rows[1] === r10 && snap.rows[2] === r20 && snap.rows[3] === r30;
      }, 'clientA received permanent sort');

      // Client B comes back online and delivers the delayed deletion of r10!
      clientB.online();
      await pollUntil(() => clientA.ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).get(r10) === true, 'tombstone converged');

      // r10 must stay excluded on BOTH Client A and REST GET /sheet (never resurrected by the sort!)
      const clientASnap = yDocToSnapshot(clientA.ydoc);
      assert.equal(clientASnap.rows.includes(r10), false);
      assert.deepEqual(clientASnap.rows.slice(0, 3), [rHeader, r20, r30]);

      const afterRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
      assert.equal(afterRes.status, 200);
      const afterBody = (await afterRes.json()) as { sheet: { snapshot: SheetSnapshotV1 } };
      assert.equal(afterBody.sheet.snapshot.rows.includes(r10), false);
      assert.deepEqual(afterBody.sheet.snapshot.rows.slice(0, 3), [rHeader, r20, r30]);
    } finally {
      clientA.destroy();
      clientB.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('cold read falls back to decoding ydoc_state when computed_revision < documents.revision without bumping revision', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Stale Cache Recovery',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    // Perform an initial derived write so ydoc_state & computed_revision are populated
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'import',
      mutate: (ydoc) => {
        const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
        const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
        ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(rows[0]!, cols[0]!), 10);
        ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(rows[0]!, cols[1]!), `=#{${rows[0]!}:${cols[0]!}}*5`);
      },
    });

    // Simulate a state-only collab store (derived: null) that bumps documents.revision
    // and writes a newer ydoc_state while leaving computed_revision behind!
    const { rows: [beforeRow] } = await fx!.client.query(
      'SELECT d.revision, s.ydoc_state, s.computed_revision FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1',
      [doc.id],
    );
    const ydoc = new Y.Doc();
    let k0: string;
    let k1: string;
    try {
      Y.applyUpdate(ydoc, new Uint8Array(beforeRow.ydoc_state));
      const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
      const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
      k0 = cellKey(rows[0]!, cols[0]!);
      k1 = cellKey(rows[0]!, cols[1]!);
      ydoc.getMap(SHEET_YDOC_KEYS.cells).set(k0, 99);
      const nextState = Y.encodeStateAsUpdate(ydoc);
      const bumpedRev = await writeStore(db, {
        documentId: doc.id,
        orgId: fx!.orgId,
        kind: 'spreadsheet',
        state: nextState,
        derived: null,
        editedBy: fx!.people.member,
        editedAt: new Date(),
      });
      assert.equal(bumpedRev, Number(beforeRow.revision) + 1);
    } finally {
      ydoc.destroy();
    }

    // Confirm computed_revision is strictly behind documents.revision
    const { rows: [staleRow] } = await fx!.client.query(
      'SELECT d.revision, s.computed_revision FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1',
      [doc.id],
    );
    assert.ok(Number(staleRow.computed_revision) < Number(staleRow.revision));

    // Cold GET /sheet must evaluate fresh ydoc_state (99 * 5 = 495) without changing documents.revision
    const getRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as {
      sheet: { revision: number; snapshot: SheetSnapshotV1; computed: SheetComputedV1 };
    };
    assert.equal(body.sheet.revision, Number(staleRow.revision));
    assert.equal(body.sheet.snapshot.cells[k0!], 99);
    assert.equal((body.sheet.computed.values[k1!] as { v: number }).v, 495);

    const { rows: [afterRow] } = await fx!.client.query('SELECT revision FROM documents WHERE id = $1', [doc.id]);
    assert.equal(Number(afterRow.revision), Number(staleRow.revision));
  });
});

test('writeDocument mutates an unloaded spreadsheet and broadcasts to live clients, and off switch refuses /collab with 4403', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Writer Target',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    // 1. Cold write via writeDocument (unloaded)
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'import',
      mutate: (ydoc) => {
        const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
        const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
        const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        cells.set(cellKey(rows[0]!, cols[0]!), 12);
        cells.set(cellKey(rows[0]!, cols[1]!), `=#{${rows[0]!}:${cols[0]!}}*3`);
      },
    });

    const coldRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
    assert.equal(coldRes.status, 200);
    const coldBody = (await coldRes.json()) as { sheet: { snapshot: SheetSnapshotV1; computed: SheetComputedV1 } };
    const r0 = coldBody.sheet.snapshot.rows[0]!;
    const c1 = coldBody.sheet.snapshot.cols[1]!;
    assert.equal((coldBody.sheet.computed.values[cellKey(r0, c1)] as { v: number }).v, 36);

    // 2. Live write via writeDocument while client is connected -> client receives update live
    const token = await tokenFor(fx!.people.member, fx!.orgId);
    const client = connectCollab({ url: srv!.url, documentId: doc.id, token });
    try {
      await client.waitSynced();
      await writeDocument({
        documentId: doc.id,
        orgId: fx!.orgId,
        actor: { kind: 'user', userId: fx!.people.member },
        reason: 'agent_edit',
        mutate: (ydoc) => {
          const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
          const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
          ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(rows[0]!, cols[0]!), 20);
        },
      });
      await pollUntil(
        () => client.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(cellKey(r0, coldBody.sheet.snapshot.cols[0]!)) === 20,
        'live client receives writeDocument update',
      );
    } finally {
      client.destroy();
    }

    // 3. When DEFT_SHEETS_ENABLED=false, /collab closes with 4403 and GET /:id/sheet returns 404
    await withSheetsFlag('false', async () => {
      const hiddenRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
      assert.equal(hiddenRes.status, 404);

      const deniedClient = connectCollab({ url: srv!.url, documentId: doc.id, token });
      try {
        const closed = await deniedClient.waitClosed(3000);
        assert.equal(closed.code, 4403);
      } finally {
        deniedClient.destroy();
      }
    });
  });
});

test('edits to an open sheet are checked without copying it, and a refused one leaves the sheet and later edits as they were', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    // The budget below holds this sheet only: one that an earlier test left open would take its room.
    await collabStateForTest().unloadIdle(5000);
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Checked Edits',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };
    const observer = connectCollab({ url: srv!.url, documentId: doc.id, token: await tokenFor(fx!.people.member, fx!.orgId) });
    const editor = connectCollab({ url: srv!.url, documentId: doc.id, token: await tokenFor(fx!.people.admin, fx!.orgId) });
    const seen = (key: string) => observer.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(key);
    const arrives = (key: string, value: unknown) => pollUntil(() => seen(key) === value, `the observer receives ${String(value)}`);
    const fullChecks = () => collabStateForTest().sheetFullChecks;
    let restoreBudget: (() => void) | undefined;
    try {
      await Promise.all([observer.waitSynced(), editor.waitSynced()]);
      const rows = editor.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
      const cols = editor.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
      const cells = editor.ydoc.getMap(SHEET_YDOC_KEYS.cells);
      const at = (row: number, col: number) => cellKey(rows[row]!, cols[col]!);
      cells.set(at(0, 0), 'first');
      await arrives(at(0, 0), 'first');

      const before = fullChecks();
      for (let i = 0; i < 40; i += 1) cells.set(at(i, 1), i);
      editor.ydoc.getArray(SHEET_YDOC_KEYS.rows).insert(3, ['rInserted']);
      cells.delete(at(0, 0));
      cells.set(at(1, 0), 'last');
      await arrives(at(1, 0), 'last');
      assert.equal(fullChecks(), before, 'none of these copied the sheet');
      assert.equal(seen(at(39, 1)), 39);
      assert.equal(seen(at(0, 0)), undefined);

      // A write by the server: the next edit is checked in full, the one after it isn't.
      await writeDocument({
        documentId: doc.id, orgId: fx!.orgId, actor: { kind: 'user', userId: fx!.people.member }, reason: 'restore',
        mutate: (ydoc) => { ydoc.getMap(SHEET_YDOC_KEYS.cells).set(at(2, 0), 'written'); },
      });
      await arrives(at(2, 0), 'written');
      assert.equal(observer.ydoc.getArray(SHEET_YDOC_KEYS.rows).length, rows.length + 1);
      cells.set(at(3, 0), 'after the write');
      await arrives(at(3, 0), 'after the write');
      assert.equal(fullChecks(), before + 1);
      cells.set(at(4, 0), 'and again');
      await arrives(at(4, 0), 'and again');
      assert.equal(fullChecks(), before + 1);

      // The budget weighs the sheet's exact size, not what the edits since were charged.
      const exact = collabStateForTest().encodedBytes(doc.id)!;
      restoreBudget = setCollabLimitsForTest({ memoryBudgetBytes: Math.ceil((exact * 2 + 1_000) * SHEET_HEAP_FACTOR) });
      cells.set(at(5, 0), 'within the budget');
      await arrives(at(5, 0), 'within the budget');
      restoreBudget();
      restoreBudget = undefined;

      // Refused before anyone sees it; the sheet stays, and the next edit is taken.
      cells.set(at(6, 0), { nested: { deeply: true } });
      assert.equal((await editor.waitClosed(3000)).code, 4413);
      assert.equal(seen(at(6, 0)), undefined);
      const next = connectCollab({ url: srv!.url, documentId: doc.id, token: await tokenFor(fx!.people.admin, fx!.orgId) });
      try {
        await next.waitSynced();
        assert.equal(next.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(at(6, 0)), undefined);
        next.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(at(7, 0), 'good');
        await arrives(at(7, 0), 'good');
      } finally {
        next.destroy();
      }
    } finally {
      restoreBudget?.();
      editor.destroy();
      observer.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

/** A new sheet, open in the live editor of `person`, whose edits are being checked without a copy. */
async function openSheet(title: string, person: string) {
  const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', { drive_id: fx!.workspaceDriveId, kind: 'spreadsheet', title });
  assert.equal(createRes.status, 201);
  const { document: doc } = (await createRes.json()) as { document: { id: string } };
  const client = connectCollab({ url: srv!.url, documentId: doc.id, token: await tokenFor(person, fx!.orgId) });
  await client.waitSynced();
  const rows = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
  const cols = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
  const ids = rows.toArray();
  const cells = client.ydoc.getMap<unknown>(SHEET_YDOC_KEYS.cells);
  const settled = () => pollUntil(() => !client.provider.hasUnsyncedChanges, `${title}: the server takes the edits`);
  cells.set(cellKey(ids[0]!, cols[0]!), 'first');
  await settled();
  return {
    id: doc.id, client, rows, cells, settled,
    at: (row: number, col: number) => cellKey(ids[row]!, cols[col]!),
    bound: () => collabStateForTest().approxBytes(doc.id)!,
    bytes: () => collabStateForTest().encodedBytes(doc.id)!,
  };
}
type OpenSheet = Awaited<ReturnType<typeof openSheet>>;

test('after a full check, rows put in the middle or several at once are checked without a copy again', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const sheet = await openSheet('Rows In The Middle', fx!.people.member);
    const fullChecks = () => collabStateForTest().sheetFullChecks;
    try {
      for (const ids of [['rMiddle1'], ['rMiddle2', 'rMiddle3', 'rMiddle4']]) {
        // A write by the server: the next edit is checked in full.
        await writeDocument({
          documentId: sheet.id, orgId: fx!.orgId, actor: { kind: 'user', userId: fx!.people.member }, reason: 'restore',
          mutate: (ydoc) => { ydoc.getMap(SHEET_YDOC_KEYS.cells).set(sheet.at(2, 0), ids[0]!); },
        });
        await pollUntil(() => sheet.cells.get(sheet.at(2, 0)) === ids[0], 'the written cell arrives');
        const before = fullChecks();
        sheet.rows.insert(5, ids);
        await sheet.settled();
        assert.equal(fullChecks(), before + 1);
        sheet.rows.insert(8, ids.map((id) => `${id.slice(0, -1)}x${id.slice(-1)}`));
        await sheet.settled();
        sheet.cells.set(sheet.at(1, 1), ids[0]!);
        await sheet.settled();
        assert.equal(fullChecks(), before + 1, `${ids.length} at once`);
      }
      assert.deepEqual(sheet.client.closes, []);
    } finally {
      sheet.client.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('a frame that was not applied whole, or that is held back, leaves the next one to the full check', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const sheet = await openSheet('Not Applied Whole', fx!.people.member);
    const fullChecks = () => collabStateForTest().sheetFullChecks;
    const { integrate, delete: remove } = Y.Item.prototype;
    const { error } = console;
    const other = rawCollab(srv!.url);
    try {
      /** Has the server fail to apply the next frame, at its first item or its first deletion. */
      const failNext = (method: 'integrate' | 'delete') => {
        collabTestSeams.afterSizeCheck = () => {
          collabTestSeams.afterSizeCheck = null;
          console.error = () => undefined;
          Y.Item.prototype[method] = () => {
            Object.assign(Y.Item.prototype, { integrate, delete: remove });
            throw new Error('not applied');
          };
        };
      };
      for (const [method, edit] of [
        ['integrate', () => sheet.cells.set(sheet.at(1, 0), 'x')], ['delete', () => sheet.cells.delete(sheet.at(0, 0))],
      ] as const) {
        const before = fullChecks();
        failNext(method);
        edit();
        await pollUntil(() => collabTestSeams.afterSizeCheck === null && Y.Item.prototype[method] === { integrate, delete: remove }[method], `${method} fails once`);
        await sheet.settled();
        console.error = error;
        assert.equal(fullChecks(), before, 'the frame itself was checked alone');
        // Another person's edit, which doesn't wait for the lost one.
        const editor = connectCollab({ url: srv!.url, documentId: sheet.id, token: await tokenFor(fx!.people.admin, fx!.orgId) });
        try {
          await editor.waitSynced();
          const settled = () => pollUntil(() => !editor.provider.hasUnsyncedChanges, 'the server takes the edit');
          await settled();
          assert.ok(fullChecks() > before, `${method}: the next frame is checked in full`);
        } finally {
          editor.destroy();
        }
        // Made good, so the document holds everything again.
        sheet.client.provider.forceSync();
        await new Promise((resolve) => setTimeout(resolve, 100));
        await sheet.settled();
        sheet.cells.set(sheet.at(3, 0), method);
        await sheet.settled();
      }

      await other.authenticate(`doc:${sheet.id}`, await tokenFor(fx!.people.admin, fx!.orgId));
      const waiting = new Y.Doc();
      waiting.clientID = 90;
      const updates: Uint8Array[] = [];
      waiting.on('update', (update: Uint8Array) => updates.push(update));
      waiting.getMap(SHEET_YDOC_KEYS.cells).set(sheet.at(4, 0), 'one');
      waiting.getMap(SHEET_YDOC_KEYS.cells).set(sheet.at(4, 1), 'two');
      other.send(collabFrames.update(`doc:${sheet.id}`, updates[1]!));
      other.send(collabFrames.update(`doc:${sheet.id}`, Uint8Array.of(0, 0)));
      const before = fullChecks();
      await pollUntil(() => fullChecks() === before + 2, 'both frames are checked in full');
      other.send(collabFrames.update(`doc:${sheet.id}`, updates[0]!));
      await pollUntil(() => sheet.cells.get(sheet.at(4, 1)) === 'two', 'the frame held back is applied');
    } finally {
      console.error = error;
      collabTestSeams.afterSizeCheck = null;
      Object.assign(Y.Item.prototype, { integrate, delete: remove });
      other.ws.terminate();
      sheet.client.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('at a tight memory budget open sheets are measured one after another until it is met, and an edit is refused only after that', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    await collabStateForTest().unloadIdle(5000);
    const sheets: OpenSheet[] = [];
    const restores: Array<() => void> = [];
    try {
      for (const title of ['Loose One', 'Loose Two', 'Loose Three']) sheets.push(await openSheet(title, fx!.people.member));
      const [one, two, three] = sheets as [OpenSheet, OpenSheet, OpenSheet];
      const measured = () => collabStateForTest().sheetMeasurements;
      const slack = (sheet: OpenSheet) => sheet.bound() - sheet.bytes();
      const loosen = async () => {
        for (const sheet of [one, two]) {
          sheet.client.ydoc.transact(() => { for (let i = 0; i < 60; i += 1) sheet.cells.set(sheet.at(i, 2), measured() + i); });
          await sheet.settled();
          assert.ok(slack(sheet) > 5_000, 'its charge is far above its size');
        }
      };
      /** The budget the next small edit of the third sheet needs when `freed` bytes of the bounds are given back. */
      const tighten = (freed: number) => restores.push(setCollabLimitsForTest({
        memoryBudgetBytes: collabStateForTest().reservedBytes + (three.bound() + 1_000 - freed) * SHEET_HEAP_FACTOR,
      }));

      await loosen();
      let before = measured();
      tighten(slack(one) - 1_000);
      three.cells.set(three.at(1, 0), 'one is enough');
      await three.settled();
      assert.equal(measured(), before + 1);
      assert.ok(slack(one) < 200);
      assert.ok(slack(two) > 5_000, 'not measured');
      restores.pop()!();

      await loosen();
      before = measured();
      tighten(slack(one) + slack(two) - 1_000);
      three.cells.set(three.at(2, 0), 'both are needed');
      await three.settled();
      assert.ok(measured() >= before + 2);
      assert.ok(slack(one) < 200 && slack(two) < 200);
      restores.pop()!();

      await loosen();
      before = measured();
      tighten(slack(one) + slack(two) + 5_000);
      three.cells.set(three.at(3, 0), 'not even then');
      assert.equal((await three.client.waitClosed(3000)).code, 4429);
      assert.ok(measured() >= before + 2, 'measured before the refusal');
      assert.ok(slack(one) < 200 && slack(two) < 200);
      restores.pop()!();
      assert.deepEqual([one.client.closes, two.client.closes], [[], []]);
    } finally {
      for (const restore of restores.reverse()) restore();
      for (const sheet of sheets) sheet.client.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
    assert.equal(collabStateForTest().reservedBytes, 0);
  });
});

test('a sheet above the warning size that does not carry the warning yet is measured without a copy, and once', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    await collabStateForTest().unloadIdle(5000);
    const large = await openSheet('Above The Warning Size', fx!.people.member);
    const small = await openSheet('Beside It', fx!.people.member);
    const other = rawCollab(srv!.url);
    const restores: Array<() => void> = [];
    try {
      const measured = () => collabStateForTest().sheetMeasurements;
      large.client.ydoc.transact(() => { for (let i = 0; i < 60; i += 1) large.cells.set(large.at(i, 2), i); });
      await large.settled();
      restores.push(setCollabLimitsForTest({ docWarnBytes: 100 }));
      const { memoryBudgetBytes } = COLLAB_LIMITS;
      const refuse = async (sheet: OpenSheet) => {
        restores.push(setCollabLimitsForTest({ memoryBudgetBytes: 1 }));
        sheet.cells.set(sheet.at(1, 0), 'no room');
        assert.equal((await sheet.client.waitClosed(3000)).code, 4429);
        restores.pop()!();
        assert.equal(COLLAB_LIMITS.memoryBudgetBytes, memoryBudgetBytes);
      };
      let before = measured();
      const fullChecks = collabStateForTest().sheetFullChecks;
      await refuse(small);
      assert.ok(measured() > before);
      assert.equal(large.client.ydoc.getMap('deft_meta').get('size_warning'), undefined);
      assert.equal(large.bound(), large.bytes() + SIZE_WARNING_BYTES);
      assert.equal(collabStateForTest().sheetFullChecks, fullChecks);

      // A full check counts the warning's few bytes exactly. After a frame that brings nothing,
      // measuring can't lower the bound, and happens once.
      large.client.ydoc.getMap(SHEET_YDOC_KEYS.meta).set('frozenRows', 2);
      await large.settled();
      assert.ok(large.bound() < large.bytes() + SIZE_WARNING_BYTES);
      await other.authenticate(`doc:${large.id}`, await tokenFor(fx!.people.admin, fx!.orgId));
      const bound = large.bound();
      other.send(collabFrames.update(`doc:${large.id}`, Uint8Array.of(0, 0)));
      await pollUntil(() => large.bound() > bound, 'the frame is charged');
      before = measured();
      await refuse(large);
      assert.equal(measured(), before + 1);
      restores.push(setCollabLimitsForTest({ memoryBudgetBytes: 1 }));
      const settled = large.bound();
      other.send(collabFrames.update(`doc:${large.id}`, Uint8Array.of(0, 0)));
      await pollUntil(() => large.bound() > settled, 'a frame that adds nothing is taken without room');
      assert.equal(measured(), before + 1, 'nothing was applied since');
      restores.pop()!();
    } finally {
      for (const restore of restores.reverse()) restore();
      other.ws.terminate();
      large.client.destroy();
      small.client.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
  });
});

test('spreadsheet scratch memory budget refuses socket updates with 4429 when memory is tight and releases reservations', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    await collabStateForTest().unloadIdle(5000);
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Tight Memory Budget Sheet',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    const token = await tokenFor(fx!.people.member, fx!.orgId);
    const client = connectCollab({ url: srv!.url, documentId: doc.id, token });
    let restoreBudget: (() => void) | undefined;
    try {
      await client.waitSynced();
      const loadedReserved = collabStateForTest().reservedBytes;
      assert.ok(loadedReserved > 0);

      // Tighten memoryBudgetBytes so the spreadsheet fits loaded, but its scratch
      // validation copy (another SHEET_HEAP_FACTOR × state) cannot fit.
      restoreBudget = setCollabLimitsForTest({ memoryBudgetBytes: Math.floor(loadedReserved * 1.2) });

      // An edit of the sheet's settings is only ever checked on a copy (an edit of a cell needs none).
      client.ydoc.getMap(SHEET_YDOC_KEYS.meta).set('frozenRows', 2);
      const closed = await client.waitClosed(3000);
      assert.equal(closed.code, 4429);
    } finally {
      restoreBudget?.();
      client.destroy();
    }
    await collabStateForTest().unloadIdle(5000);
    assert.equal(collabStateForTest().reservedBytes, 0);
  });
});

test('large 40,000-cell spreadsheet meets Y.applyUpdate load budget (< 150 ms) and concurrent cold REST reads (§12.3)', async (t) => {
  if (!fx || !srv) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
    const [c0, c1, c2, c3, c4, c5, c6, c7] = snap.cols as [
      string, string, string, string, string, string, string, string,
    ];
    for (let r = 0; r < SHEET_LIMITS.maxRows; r += 1) {
      const rId = snap.rows[r]!;
      snap.cells[cellKey(rId, c0)] = r + 1;
      snap.cells[cellKey(rId, c1)] = (r % 50) + 1;
      snap.cells[cellKey(rId, c2)] = r % 2 === 0;
      snap.cells[cellKey(rId, c3)] = `Row ${r}`;
      snap.cells[cellKey(rId, c4)] = (r % 10) + 1;
      snap.cells[cellKey(rId, c5)] = r * 2;
      snap.cells[cellKey(rId, c6)] = r < 2_000
        ? `=#{${rId}:${c0}}*#{${rId}:${c1}}+#{${rId}:${c4}}`
        : r * 3;
      snap.cells[cellKey(rId, c7)] = r === 0
        ? `=SUM(#{${snap.rows[0]!}:${c0}}:#{${snap.rows[4999]!}:${c0}})`
        : r * 4;
    }

    // 1. Measure Y.applyUpdate load time for 40,000-cell encoded Yjs state (p95 < 150 ms)
    const srcDoc = snapshotToYDoc(snap);
    const encoded = encodeSheetYDoc(srcDoc);
    srcDoc.destroy();
    assert.ok(encoded.byteLength < 2 * 1024 * 1024);

    // Warmup + 7 samples
    for (let w = 0; w < 2; w += 1) {
      const d = new Y.Doc();
      Y.applyUpdate(d, encoded);
      d.destroy();
    }
    const loadSamples: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const d = new Y.Doc();
      const t0 = performance.now();
      Y.applyUpdate(d, encoded);
      loadSamples.push(performance.now() - t0);
      d.destroy();
    }
    loadSamples.sort((a, b) => a - b);
    const loadP95 = loadSamples[Math.min(loadSamples.length - 1, Math.ceil(0.95 * loadSamples.length) - 1)]!;
    assert.ok(loadP95 < 150, `40k-cell Y.applyUpdate p95=${loadP95.toFixed(1)} ms exceeded 150 ms budget`);

    // 2. Persist a 2,000-formula sheet and exercise concurrent cold REST reads (including stale-cache fallback)
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Concurrent Cold Read Sheet',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    let sumKey = '';
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'import',
      mutate: (ydoc) => {
        const rows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
        const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
        const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        for (let r = 0; r < rows.length; r += 1) {
          cells.set(cellKey(rows[r]!, cols[0]!), r + 1);
          cells.set(cellKey(rows[r]!, cols[1]!), `=#{${rows[r]!}:${cols[0]!}}*2`);
        }
        sumKey = cellKey(rows[0]!, cols[2]!);
        cells.set(sumKey, `=SUM(#{${rows[0]!}:${cols[1]!}}:#{${rows[rows.length - 1]!}:${cols[1]!}})`);
      },
    });

    // Fire 4 concurrent cold GET /sheet requests (hitting cached computed_json)
    const tReads = performance.now();
    const responses = await Promise.all([
      fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`),
      fx!.request(fx!.people.admin, 'GET', `/api/documents/${doc.id}/sheet`),
      fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`),
      fx!.request(fx!.people.admin, 'GET', `/api/documents/${doc.id}/sheet`),
    ]);
    const readsMs = performance.now() - tReads;
    assert.ok(readsMs < 2000, `4 concurrent cold reads took ${readsMs.toFixed(1)} ms`);
    for (const r of responses) {
      assert.equal(r.status, 200);
      const body = (await r.json()) as { sheet: { computed: SheetComputedV1 } };
      assert.equal((body.sheet.computed.values[sumKey] as { v: number }).v, 100 * 101);
    }
  });
});
