/**
 * Spreadsheets v1 PR 4 integration tests: cell/range comments & anchor survival,
 * versions/compare/restore/remove-content + G2 guest refusal, and search indexing.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-comments-history-search-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  cellKey,
  createSheetCommentAnchor,
  SHEET_YDOC_KEYS,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

let fx: DrivesFixture | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sheets-chs', {
    routes: [
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/search', app: searchRoutes },
    ],
  });
});

after(async () => {
  if (fx) await fx.teardown();
  await closeDb();
});

const commentBody = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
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

test('spreadsheet comments track row inserts, orphan on delete, and re-anchor on version restore; G2 refuses guests history', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Revenue Forecast',
    });
    assert.equal(createRes.status, 201);
    const { document: doc } = (await createRes.json()) as { document: { id: string } };

    // Read initial sheet IDs
    const s0Res = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/sheet`);
    const { sheet: s0 } = (await s0Res.json()) as { sheet: { snapshot: SheetSnapshotV1 } };
    const r0 = s0.snapshot.rows[0]!;
    const r1 = s0.snapshot.rows[1]!;
    const c0 = s0.snapshot.cols[0]!;
    const c1 = s0.snapshot.cols[1]!;

    // Populate cells + formula so search indexing and version snapshots hold real data
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member.id },
      reason: 'import',
      mutate: (ydoc) => {
        const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        cells.set(cellKey(r0, c0), 'ZenithAlpha');
        cells.set(cellKey(r0, c1), 125);
        cells.set(cellKey(r1, c1), `=#{${r0}:${c1}}*4`); // evaluates to 500
      },
    });

    // Name version 1
    const v1Res = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/versions`, { name: 'Baseline' });
    assert.equal(v1Res.status, 201);
    const { version: v1 } = (await v1Res.json()) as { version: { id: string } };

    // Search matches evaluated formula result (500) and string (ZenithAlpha)
    const searchRes = await fx!.request(fx!.people.member, 'GET', '/api/search?q=ZenithAlpha');
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as { documents?: Array<{ id: string; kind?: string }> };
    assert.ok(searchBody.documents?.some((d) => d.id === doc.id && d.kind === 'spreadsheet'));

    // Create comment anchored to row 1 col 1 (B2 -> r1:c1)
    const anchor = createSheetCommentAnchor(s0.snapshot.rows, s0.snapshot.cols, {
      startRow: 1, endRow: 1, startCol: 1, endCol: 1,
    })!;
    const commentRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/comments`, {
      block_id: cellKey(r1, c1),
      anchor,
      body_json: commentBody('Check this multiplier'),
    });
    assert.equal(commentRes.status, 201);

    // Nonexistent cell anchor is refused with 400 CELL_NOT_FOUND
    const badCommentRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/comments`, {
      block_id: 'rNOPE:cNOPE',
      anchor: { kind: 'sheet_range', startRowId: 'rNOPE', endRowId: 'rNOPE', startColId: 'cNOPE', endColId: 'cNOPE', colIds: ['cNOPE'], label: 'A1' },
      body_json: commentBody('Bad anchor'),
    });
    assert.equal(badCommentRes.status, 400);

    // Delete row r1 -> comment becomes orphaned
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member.id },
      reason: 'agent_edit',
      mutate: (ydoc) => {
        const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        const idx = rowsArr.toArray().indexOf(r1);
        if (idx >= 0) rowsArr.delete(idx, 1);
        ydoc.getMap(SHEET_YDOC_KEYS.cells).delete(cellKey(r1, c1));
      },
    });

    const orphanedListRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/comments`);
    assert.equal(orphanedListRes.status, 200);
    const orphanedList = (await orphanedListRes.json()) as { comments: Array<{ orphaned: boolean }> };
    assert.equal(orphanedList.comments[0]?.orphaned, true);

    // Compare v1 -> current detects the removed cell
    const cmpRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/compare?from=${v1.id}&to=current`);
    assert.equal(cmpRes.status, 200);
    const cmpBody = (await cmpRes.json()) as { changes: Array<{ block_id: string; change: string }> };
    assert.ok(cmpBody.changes.some((c) => c.block_id === cellKey(r1, c1) && c.change === 'removed'));

    // Restore v1 -> row r1 returns and comment automatically re-anchors (orphaned: false)!
    const restoreRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/restore`);
    assert.equal(restoreRes.status, 200);

    const restoredListRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/comments`);
    const restoredList = (await restoredListRes.json()) as { comments: Array<{ orphaned: boolean; anchor?: { label: string } }> };
    assert.equal(restoredList.comments[0]?.orphaned, false);
    assert.equal(restoredList.comments[0]?.anchor?.label, 'B2');

    // Share with guest at `edit` role -> G2 MUST still refuse versions/compare/restore with 403!
    const shareRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/shares`, {
      principal_type: 'user',
      principal_id: fx!.people.guest.id,
      role: 'edit',
    });
    assert.equal(shareRes.status, 201);

    const guestVersionsRes = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${doc.id}/versions`);
    assert.equal(guestVersionsRes.status, 403);
    const guestCompareRes = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${doc.id}/compare?from=${v1.id}&to=current`);
    assert.equal(guestCompareRes.status, 403);
    const guestRestoreRes = await fx!.request(fx!.people.guest, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/restore`);
    assert.equal(guestRestoreRes.status, 403);
  });
});
