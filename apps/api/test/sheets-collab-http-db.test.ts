/**
 * Spreadsheets v1 PR 2 integration tests: live collab persistence into
 * `document_spreadsheets`, server-side formula evaluation (`computed_json`),
 * `GET /api/documents/:id/sheet`, `writeDocument` on live & cold sheets,
 * awareness `sheetSelection` allowlist, and `DEFT_SHEETS_ENABLED=false` refusal.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-collab-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  a1ToCanonical,
  cellKey,
  SHEET_YDOC_KEYS,
  SPREADSHEET_SHELL_CONTENT,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { relayedAwarenessState } from '../src/collab/awareness.js';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { closeDb } from '../src/lib/db.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import {
  connectCollab,
  pollUntil,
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

    const tokenA = await tokenFor(fx!.people.member.id, fx!.orgId);
    const tokenB = await tokenFor(fx!.people.admin.id, fx!.orgId);
    const clientA = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenA });
    const clientB = connectCollab({ url: srv!.url, documentId: doc.id, token: tokenB });

    try {
      await Promise.all([clientA.waitSynced(), clientB.waitSynced()]);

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
        'SELECT populated_cell_count, ydoc_state IS NOT NULL AS has_state, computed_json FROM document_spreadsheets WHERE document_id = $1',
        [doc.id],
      );
      return row?.populated_cell_count === 4 && row?.has_state === true;
    }, 'spreadsheet persisted to document_spreadsheets', 5000);

    // Verify documents shell invariants: ydoc_state stays NULL, content_json stays sentinel, content_text indexed!
    const { rows: [docRow] } = await fx!.client.query(
      'SELECT ydoc_state, content_json, content_text, size_bytes FROM documents WHERE id = $1',
      [doc.id],
    );
    assert.equal(docRow.ydoc_state, null);
    assert.deepEqual(docRow.content_json, SPREADSHEET_SHELL_CONTENT);
    assert.ok(String(docRow.content_text).includes('QuarterlyTarget'));
    assert.ok(String(docRow.content_text).includes('400'));
    assert.ok(Number(docRow.size_bytes) > 0);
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
      actor: { kind: 'user', userId: fx!.people.member.id },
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
    const token = await tokenFor(fx!.people.member.id, fx!.orgId);
    const client = connectCollab({ url: srv!.url, documentId: doc.id, token });
    try {
      await client.waitSynced();
      await writeDocument({
        documentId: doc.id,
        orgId: fx!.orgId,
        actor: { kind: 'user', userId: fx!.people.member.id },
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
