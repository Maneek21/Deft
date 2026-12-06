/**
 * Spreadsheets v1 PR 1 integration tests: schema (`documents.kind`,
 * `document_spreadsheets`, kind trigger), `DEFT_SHEETS_ENABLED` off switch,
 * Drive/document permissions (including guests), and rich-text isolation.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-access-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { SPREADSHEET_SHELL_CONTENT } from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { runDocumentReadTool } from '../src/lib/agent-document-tools.js';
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
  fx = await setupDrivesFixture('sheets-access', {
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

test('creating a spreadsheet creates both documents (kind=spreadsheet) and document_spreadsheets; DB trigger refuses doc rows', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const capRes = await fx!.request(fx!.people.member, 'GET', '/api/documents/capabilities');
    assert.equal(capRes.status, 200);
    assert.deepEqual(await capRes.json(), { sheets_enabled: true });

    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Q1 Revenue Plan',
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { document: { id: string; kind: string; title: string } };
    assert.equal(created.document.kind, 'spreadsheet');
    assert.equal(created.document.title, 'Q1 Revenue Plan');

    // Verify DB isolation: documents.ydoc_state is NULL, content_json is shell sentinel,
    // and document_spreadsheets holds the 1:1 payload row.
    const { rows: [docRow] } = await fx!.client.query(
      'SELECT kind, ydoc_state, content_json, use_in_knowledge FROM documents WHERE id = $1',
      [created.document.id],
    );
    assert.equal(docRow.kind, 'spreadsheet');
    assert.equal(docRow.ydoc_state, null);
    assert.deepEqual(docRow.content_json, SPREADSHEET_SHELL_CONTENT);
    assert.equal(docRow.use_in_knowledge, false);

    const { rows: [sheetRow] } = await fx!.client.query(
      'SELECT format_version, row_count, col_count, populated_cell_count FROM document_spreadsheets WHERE document_id = $1 AND org_id = $2',
      [created.document.id, fx!.orgId],
    );
    assert.equal(sheetRow.format_version, 1);
    assert.equal(sheetRow.row_count, 100);
    assert.equal(sheetRow.col_count, 10);
    assert.equal(sheetRow.populated_cell_count, 0);

    // Trigger must refuse inserting a document_spreadsheets row for a plain rich-text document.
    const plainDocId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Plain Doc' });
    await assert.rejects(
      fx!.client.query(
        `INSERT INTO document_spreadsheets (document_id, org_id, snapshot_json, computed_json)
         VALUES ($1, $2, '{}'::jsonb, '{}'::jsonb)`,
        [plainDocId, fx!.orgId],
      ),
      /not a spreadsheet/,
    );

    // Trigger must refuse mutating documents.kind after creation.
    await assert.rejects(
      fx!.client.query(`UPDATE documents SET kind = 'document' WHERE id = $1`, [created.document.id]),
      /immutable/,
    );

    // GET /:id?content=1 returns sheet payload and never leaks shell sentinel as content_json.
    const getRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${created.document.id}?content=1`);
    assert.equal(getRes.status, 200);
    const loaded = (await getRes.json()) as { document: { kind: string; content_json?: unknown; sheet?: { row_count: number; col_count: number } } };
    assert.equal(loaded.document.kind, 'spreadsheet');
    assert.equal(loaded.document.content_json, undefined);
    assert.equal(loaded.document.sheet?.row_count, 100);
    assert.equal(loaded.document.sheet?.col_count, 10);
  });
});

test('spreadsheets obey Drive permissions, guest isolation, and rich-text kind guards', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    const res = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Forecast Sheet',
    });
    assert.equal(res.status, 201);
    const { document: sheet } = (await res.json()) as { document: { id: string } };

    // Guest is excluded from open drive until explicitly shared; outsider is always 404.
    assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheet.id}`)).status, 404);
    assert.equal((await fx!.request(fx!.people.outsider, 'GET', `/api/documents/${sheet.id}`)).status, 404);

    // Share view with guest -> guest can open, cannot edit title, cannot view history (G2).
    await fx!.share(sheet.id, { user: fx!.people.guest }, 'view');
    const guestGet = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheet.id}`);
    assert.equal(guestGet.status, 200);
    assert.equal((await fx!.request(fx!.people.guest, 'PATCH', `/api/documents/${sheet.id}`, { title: 'Hacked' })).status, 403);
    assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheet.id}/versions`)).status, 403);

    // Rich-text-only endpoints reject spreadsheets cleanly.
    const authorsRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheet.id}/authors`);
    assert.equal(authorsRes.status, 400);
    assert.equal(((await authorsRes.json()) as { code: string }).code, 'WRONG_DOCUMENT_KIND');

    const tplRes = await fx!.request(fx!.people.member, 'PATCH', `/api/documents/${sheet.id}`, { is_template: true });
    assert.equal(tplRes.status, 400);
    assert.equal(((await tplRes.json()) as { code: string }).code, 'WRONG_DOCUMENT_KIND');

    const subpageRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      parent_document_id: sheet.id,
      title: 'Subpage under sheet',
    });
    assert.equal(subpageRes.status, 400);
    assert.equal(((await subpageRes.json()) as { code: string }).code, 'WRONG_DOCUMENT_KIND');

    const agentRead = await runDocumentReadTool('read_document', { document_id: sheet.id }, fx!.orgId, fx!.people.member);
    assert.equal((agentRead.result as { code: string }).code, 'WRONG_DOCUMENT_KIND');
  });
});

test('DEFT_SHEETS_ENABLED=false hides spreadsheets fail-closed across every route without deleting data', async (t) => {
  if (!fx) return t.skip(SKIP);

  let sheetId = '';
  let docId = '';
  await withSheetsFlag('true', async () => {
    const s = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'FlagSwitchBudget',
    });
    assert.equal(s.status, 201);
    sheetId = ((await s.json()) as { document: { id: string } }).document.id;

    const d = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      title: 'FlagSwitchMemo',
    });
    assert.equal(d.status, 201);
    docId = ((await d.json()) as { document: { id: string } }).document.id;
  });

  await withSheetsFlag('false', async () => {
    const capRes = await fx!.request(fx!.people.member, 'GET', '/api/documents/capabilities');
    assert.equal(capRes.status, 200);
    assert.deepEqual(await capRes.json(), { sheets_enabled: false });

    // Creation refused.
    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: fx!.workspaceDriveId,
      kind: 'spreadsheet',
      title: 'Blocked Sheet',
    });
    assert.equal(createRes.status, 404);
    assert.equal(((await createRes.json()) as { code: string }).code, 'FEATURE_DISABLED');

    // Direct reads/writes on existing spreadsheet return 404 NOT_FOUND.
    assert.equal((await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}`)).status, 404);
    assert.equal((await fx!.request(fx!.people.member, 'PATCH', `/api/documents/${sheetId}`, { title: 'Nope' })).status, 404);
    assert.equal((await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/versions`)).status, 404);

    // Tree, recent, cards, and search hide the spreadsheet while keeping the plain document visible.
    const tree = (await (await fx!.request(fx!.people.member, 'GET', `/api/drives/${fx!.workspaceDriveId}/tree`)).json()) as {
      documents: Array<{ id: string }>;
    };
    assert.equal(tree.documents.some((d) => d.id === sheetId), false);
    assert.equal(tree.documents.some((d) => d.id === docId), true);

    const recent = (await (await fx!.request(fx!.people.member, 'GET', '/api/documents/recent')).json()) as {
      documents: Array<{ id: string }>;
    };
    assert.equal(recent.documents.some((d) => d.id === sheetId), false);
    assert.equal(recent.documents.some((d) => d.id === docId), true);

    const cards = (await (await fx!.request(fx!.people.member, 'POST', '/api/documents/cards', { ids: [sheetId, docId] })).json()) as {
      cards: Record<string, unknown>;
    };
    assert.equal(cards.cards[sheetId], null);
    assert.notEqual(cards.cards[docId], null);

    const search = (await (await fx!.request(fx!.people.member, 'GET', '/api/search?q=FlagSwitch')).json()) as {
      documents: Array<{ id: string }>;
    };
    assert.equal(search.documents.some((d) => d.id === sheetId), false);
    assert.equal(search.documents.some((d) => d.id === docId), true);
  });

  // Turning flag back ON restores full access with data intact.
  await withSheetsFlag('true', async () => {
    const restored = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}`);
    assert.equal(restored.status, 200);
    assert.equal(((await restored.json()) as { document: { title: string } }).document.title, 'FlagSwitchBudget');
  });
});
