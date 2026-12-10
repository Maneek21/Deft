/**
 * Spreadsheets v1 PR 4 integration tests:
 * - Server-derived cell/range comment anchors (corners-only submission, <=500 row cap,
 *   CELL_NOT_FOUND, pure member-set semantics, orphan on delete, re-anchor on restore).
 * - History versions (`{ format: 'sheet.v1', sheet }`), on-demand version evaluation,
 *   structured compare (`changes` + `sheet_diff`), `remove-content` scrub & `409 VERSION_CONTENT_REMOVED`,
 *   and G2 guest refusal across versions/compare/restore.
 * - Full-text search indexing of headers and evaluated formula values (`kind: 'spreadsheet'`).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-comments-history-search-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  cellKey,
  generateRowId,
  MAX_ANCHOR_ROW_IDS,
  SHEET_YDOC_KEYS,
  type SheetComputedV1,
  type SheetSnapshotDiff,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { documentCommentRoutes } from '../src/routes/document-comments.js';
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
      { path: '/api/documents/:id/comments', app: documentCommentRoutes },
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

test('spreadsheet comments derive member sets server-side, refuse >500 rows, orphan on delete, and re-anchor on restore; versions/compare/remove-content & G2 hold', async (t) => {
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
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'import',
      mutate: (ydoc) => {
        const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        cells.set(cellKey(r0, c0), 'ZenithAlpha');
        cells.set(cellKey(r0, c1), 125);
        cells.set(cellKey(r1, c1), `=#{${r0}:${c1}}*4`); // evaluates to 500
      },
    });

    // Name version 1 -> must store { format: 'sheet.v1', sheet } (NOT shell sentinel!)
    const v1Res = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/versions`, { name: 'Baseline' });
    assert.equal(v1Res.status, 201);
    const { version: v1 } = (await v1Res.json()) as { version: { id: string } };

    // GET /versions/:vid evaluates stored SheetSnapshotV1 on demand
    const v1ReadRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/versions/${v1.id}`);
    assert.equal(v1ReadRes.status, 200);
    const v1Read = (await v1ReadRes.json()) as {
      version: { content_json: { format: string; sheet: SheetSnapshotV1; computed: SheetComputedV1 } };
    };
    assert.equal(v1Read.version.content_json.format, 'sheet.v1');
    assert.equal((v1Read.version.content_json.computed.values[cellKey(r1, c1)] as { v: number }).v, 500);

    // Search matches string (ZenithAlpha) AND evaluated formula result (500)
    const searchRes = await fx!.request(fx!.people.member, 'GET', '/api/search?q=ZenithAlpha');
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as { documents?: Array<{ id: string; kind?: string }> };
    assert.ok(searchBody.documents?.some((d) => d.id === doc.id && d.kind === 'spreadsheet'));

    const formulaSearchRes = await fx!.request(fx!.people.member, 'GET', '/api/search?q=500');
    assert.equal(formulaSearchRes.status, 200);
    const formulaSearchBody = (await formulaSearchRes.json()) as { documents?: Array<{ id: string; kind?: string }> };
    assert.ok(formulaSearchBody.documents?.some((d) => d.id === doc.id && d.kind === 'spreadsheet'));

    // Create comment with corners-only anchor on B2 (r1:c1); server derives rowIds/colIds/label
    const commentRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/comments`, {
      block_id: cellKey(r1, c1),
      anchor: {
        kind: 'sheet_range',
        startRowId: r1,
        endRowId: r1,
        startColId: c1,
        endColId: c1,
      },
      body_json: commentBody('Check this multiplier'),
    });
    assert.equal(commentRes.status, 201);

    // Nonexistent cell corner is refused with 400 CELL_NOT_FOUND
    const badCommentRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/comments`, {
      block_id: 'rNOPE:cNOPE',
      anchor: { kind: 'sheet_range', startRowId: 'rNOPE', endRowId: 'rNOPE', startColId: 'cNOPE', endColId: 'cNOPE' },
      body_json: commentBody('Bad anchor'),
    });
    assert.equal(badCommentRes.status, 400);
    assert.equal(((await badCommentRes.json()) as { code: string }).code, 'CELL_NOT_FOUND');

    // Delete row r1 -> comment becomes orphaned
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'agent_edit',
      mutate: (ydoc) => {
        const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        const idx = rowsArr.toArray().indexOf(r1);
        if (idx >= 0) rowsArr.delete(idx, 1);
        ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(r1, true);
        ydoc.getMap(SHEET_YDOC_KEYS.cells).delete(cellKey(r1, c1));
      },
    });

    const orphanedListRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/comments`);
    assert.equal(orphanedListRes.status, 200);
    const orphanedList = (await orphanedListRes.json()) as Array<{ orphaned: boolean; anchor?: { rowIds?: string[] } }>;
    assert.equal(orphanedList[0]?.orphaned, true);
    assert.deepEqual(orphanedList[0]?.anchor?.rowIds, [r1]);

    // Compare v1 -> current detects the removed cell & returns structured sheet_diff
    const cmpRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/compare?from=${v1.id}&to=current`);
    assert.equal(cmpRes.status, 200);
    const cmpBody = (await cmpRes.json()) as {
      changes: Array<{ block_id: string; change: string }>;
      sheet_diff?: SheetSnapshotDiff;
    };
    assert.ok(cmpBody.changes.some((c) => c.block_id === cellKey(r1, c1) && c.change === 'removed'));
    assert.ok(cmpBody.sheet_diff?.removedRows.includes(r1));

    // Restore v1 -> row r1 returns and comment automatically re-anchors (orphaned: false)!
    const restoreRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/restore`);
    assert.equal(restoreRes.status, 200);

    const restoredListRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${doc.id}/comments`);
    const restoredList = (await restoredListRes.json()) as Array<{ orphaned: boolean; anchor?: { label: string } }>;
    assert.equal(restoredList[0]?.orphaned, false);
    assert.equal(restoredList[0]?.anchor?.label, 'B2');

    // Expand sheet past 500 rows and verify >500-row comment is refused with 400 COMMENT_RANGE_TOO_LARGE
    let firstRowId = '';
    let over500RowId = '';
    await writeDocument({
      documentId: doc.id,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'import',
      mutate: (ydoc) => {
        const yRows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        const existing = new Set(yRows.toArray());
        const toAdd: string[] = [];
        while (existing.size < MAX_ANCHOR_ROW_IDS + 2) {
          const next = generateRowId(existing);
          existing.add(next);
          toAdd.push(next);
        }
        if (toAdd.length > 0) yRows.push(toAdd);
        const all = yRows.toArray();
        firstRowId = all[0]!;
        over500RowId = all[MAX_ANCHOR_ROW_IDS]!; // 501st row (index 500 -> span 501 rows)
      },
    });
    const tooLargeCommentRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/comments`, {
      block_id: cellKey(firstRowId, c0),
      anchor: {
        kind: 'sheet_range',
        startRowId: firstRowId,
        endRowId: over500RowId,
        startColId: c0,
        endColId: c0,
      },
      body_json: commentBody('Too many rows'),
    });
    assert.equal(tooLargeCommentRes.status, 400);
    assert.equal(((await tooLargeCommentRes.json()) as { code: string }).code, 'COMMENT_RANGE_TOO_LARGE');

    // Share with guest at `edit` role -> G2 MUST still refuse versions/compare/restore with 403!
    const shareRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${doc.id}/shares`, {
      principal_type: 'user',
      principal_id: fx!.people.guest,
      role: 'edit',
    });
    assert.equal(shareRes.status, 201);

    assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${doc.id}/versions`)).status, 403);
    assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${doc.id}/versions/${v1.id}`)).status, 403);
    assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${doc.id}/compare?from=${v1.id}&to=current`)).status, 403);
    assert.equal((await fx!.request(fx!.people.guest, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/restore`)).status, 403);

    // Full-access removeVersionContent scrubs content_json to { format: 'sheet.v1', removed: true };
    // GET /:vid returns removed envelope without invoking evaluateSheet, and compare/restore return 409!
    const removeRes = await fx!.request(fx!.people.owner, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/remove-content`);
    assert.equal(removeRes.status, 200);

    const afterRemoveRead = await fx!.request(fx!.people.owner, 'GET', `/api/documents/${doc.id}/versions/${v1.id}`);
    assert.equal(afterRemoveRead.status, 200);
    const afterRemoveBody = (await afterRemoveRead.json()) as { version: { content_json: { format: string; removed?: boolean } } };
    assert.deepEqual(afterRemoveBody.version.content_json, { format: 'sheet.v1', removed: true });

    const cmpRemoved = await fx!.request(fx!.people.owner, 'GET', `/api/documents/${doc.id}/compare?from=${v1.id}&to=current`);
    assert.equal(cmpRemoved.status, 409);
    assert.equal(((await cmpRemoved.json()) as { code: string }).code, 'VERSION_CONTENT_REMOVED');

    const restoreRemoved = await fx!.request(fx!.people.owner, 'POST', `/api/documents/${doc.id}/versions/${v1.id}/restore`);
    assert.equal(restoreRemoved.status, 409);
    assert.equal(((await restoreRemoved.json()) as { code: string }).code, 'VERSION_CONTENT_REMOVED');
  });
});
