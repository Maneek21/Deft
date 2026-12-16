/**
 * Spreadsheets v1 PR 5 integration tests:
 * - CSV Import (new spreadsheet + existing replace/append) & Export (CWE-1236
 *   neutralization, ?strict_neutralize=1, safe Content-Disposition, headers,
 *   leading-apostrophe escaping, import_formulas, fail-closed limits & 413).
 * - Agent & MCP tools: document_create(kind='spreadsheet', columns, initial_rows),
 *   sheet_read_range / read_sheet_range (A1 slicing, 2,000-cell cap, shared-chat
 *   audience withholding, WRONG_DOCUMENT_KIND), document_comment(cell_ref, range).
 * - sheet_write_cells Direct mode + one-click Undo (cell conflicts, agent-added
 *   column ColumnMeta conflict preservation, deleted row restoration, idempotent
 *   repeat undo, G2 guest refusal).
 * - sheet_write_cells Suggest mode + review live conflicts + G2 guest redaction
 *   + partial apply with structural dependency closure + 403 NOT_REQUESTER +
 *   DEFT_SHEETS_ENABLED=false fail-closed behavior.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheets-agents-csv-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import {
  cellKey,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  type ColumnMeta,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { closeDb } from '../src/lib/db.js';
import { executeAction, executeActionDirect } from '../src/lib/agent-actions.js';
import { createDocumentFromParams, mcpSheetEditRequestKey, personEditPath, runMcpSheetEditCall } from '../src/lib/agent-document-write-tools.js';
import { commentAsPerson } from '../src/lib/document-comments.js';
import { holdDocumentToolResponse } from '../src/lib/document-audience.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { HUMAN_TOOLS, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { readSheetRangeForAgent } from '../src/lib/sheet-agent-tools.js';
import { documentCommentRoutes } from '../src/routes/document-comments.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { startCollabTestServer, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const run = randomUUID().slice(0, 8);

let fx: DrivesFixture | undefined;
let srv: CollabTestServer | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('sheets-p5', {
    routes: [
      { path: '/api/documents/:id/comments', app: documentCommentRoutes },
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
    ],
  });
  srv = await startCollabTestServer(fx);
});

after(async () => {
  await srv?.close();
  if (fx) {
    const q = (text: string) => fx!.client.query(text, [[fx!.orgId, fx!.otherOrgId]]);
    for (const table of [
      'attention_events', 'attention_items', 'document_suggestions', 'document_user_settings',
      'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_channel_events',
      'job_queue', 'agent_mcp_call_audit', 'mcp_tokens',
    ]) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`).catch(() => undefined);
    }
    await fx.teardown();
  }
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

async function setTrust(level: 'conservative' | 'standard' | 'autonomous'): Promise<void> {
  await fx!.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx!.orgId]);
}

async function setEditMode(userId: string, mode: 'direct' | 'suggest' | 'suggest_when_open' | null): Promise<void> {
  await fx!.client.query('DELETE FROM document_user_settings WHERE org_id = $1 AND user_id = $2', [fx!.orgId, userId]);
  if (mode) {
    await fx!.client.query(
      'INSERT INTO document_user_settings (id, org_id, user_id, agent_edit_mode) VALUES ($1, $2, $3, $4)',
      [randomUUID(), fx!.orgId, userId, mode],
    );
  }
}

function humanCtx(
  userId: string,
  role: 'owner' | 'admin' | 'member' | 'guest' = 'member',
  scopes = ['read:workspace', 'write:workspace'],
): HumanToolContext {
  return {
    org_id: fx!.orgId,
    user_id: userId,
    role,
    scopes,
    token_id: `sheets-p5-${role}-${run}`,
    principal_kind: 'human',
  };
}

async function callHuman(tool: string, args: Record<string, unknown>, ctx: HumanToolContext) {
  const result = await HUMAN_TOOLS[tool]!(args, ctx);
  const text = result.content[0]?.text ?? '';
  let content: any = text;
  try { content = JSON.parse(text); } catch { /* plain text */ }
  return { isError: result.isError === true, content, text };
}

test('CSV import/export enforces CWE-1236 neutralization, literal escaping, import_formulas, replace/append, versions, and fail-closed limits', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    // 1. Import new spreadsheet from CSV (default neutralizes leading =/+/-/@)
    const csvInput = [
      'Item,Amount,FormulaLike,Note',
      'Widget,100,=1+1,\'keep-quote',
      'Gadget,250,+CMD|calc,@SUM(A1)',
    ].join('\r\n');

    const importNewRes = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', {
      drive_id: fx!.workspaceDriveId,
      title: 'Q4 "Sales" / Report',
      csv: csvInput,
      has_header: true,
    });
    assert.equal(importNewRes.status, 201);
    const importedNew = (await importNewRes.json()) as {
      document: { id: string; kind: string };
      sheet: { row_count: number; col_count: number; populated_cell_count: number };
    };
    assert.equal(importedNew.document.kind, 'spreadsheet');
    assert.equal(importedNew.sheet.col_count, 4);
    assert.ok(importedNew.sheet.populated_cell_count >= 8);
    const sheetId = importedNew.document.id;

    // Verify raw cells: `=1+1` became `'=1+1` (literal, not formula), `'keep-quote` became `''keep-quote`
    const sRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet`);
    assert.equal(sRes.status, 200);
    const { sheet } = (await sRes.json()) as { sheet: { snapshot: SheetSnapshotV1 } };
    const r0 = sheet.snapshot.rows[0]!;
    const c2 = sheet.snapshot.cols[2]!;
    const c3 = sheet.snapshot.cols[3]!;
    assert.equal(sheet.snapshot.cells[cellKey(r0, c2)], "'=1+1");
    assert.equal(sheet.snapshot.cells[cellKey(r0, c3)], "''keep-quote");

    // 2. Export CSV: check security headers, ASCII Content-Disposition, and CWE-1236 neutralization
    const exportRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet/export.csv`);
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-type') ?? '', /^text\/csv/i);
    assert.equal(exportRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(exportRes.headers.get('cache-control'), 'no-store');
    assert.match(exportRes.headers.get('content-disposition') ?? '', /^attachment; filename="[A-Za-z0-9._-]+\.csv"$/);
    const exportedText = await exportRes.text();
    assert.match(exportedText, /Item,Amount,FormulaLike,Note/);
    // Leading = and + and @ neutralized with apostrophe prefix in exported CSV
    assert.match(exportedText, /'=1\+1/);
    assert.match(exportedText, /'\+CMD\|calc/);
    assert.match(exportedText, /'@SUM\(A1\)/);

    // 3. Re-import with import_formulas: true and mode: 'replace', then test strict_neutralize=1 on negative number
    const replaceRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sheetId}/sheet/import-csv`, {
      // The file counts its header line as row 1, so the Loss row's Val is B2.
      csv: 'Metric,Val,Calc\nLoss,-42,=B2*2\n',
      mode: 'replace',
      has_header: true,
      import_formulas: true,
    });
    assert.equal(replaceRes.status, 200);

    // Append a row containing an absolute-ref formula (=$B$1+10 -> must remap cleanly without #REF!)
    const appendRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sheetId}/sheet/import-csv`, {
      csv: 'Gain,100,=$B$1+10\n',
      mode: 'append',
      has_header: false,
      import_formulas: true,
    });
    assert.equal(appendRes.status, 200);

    // Default export keeps signed negative numbers unprefixed; ?strict_neutralize=1 prefixes -42 too
    const defaultExport = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet/export.csv`)).text();
    assert.match(defaultExport, /Loss,-42,-84/);
    assert.match(defaultExport, /Gain,100,110/);
    const strictExport = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet/export.csv?strict_neutralize=1`)).text();
    assert.match(strictExport, /Loss,'-42,'-84/);

    // Verify pre- and post-import 'import' versions were recorded
    const versionsRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/versions`);
    assert.equal(versionsRes.status, 200);
    const { versions } = (await versionsRes.json()) as { versions: Array<{ kind: string }> };
    assert.ok(versions.filter((v) => v.kind === 'import').length >= 3);

    // 4. Fail-closed limits: malformed quotes (400 INVALID_CSV), >50 cols (400 SHEET_LIMIT_EXCEEDED), >2 MiB (413 PAYLOAD_TOO_LARGE)
    const badQuoteRes = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', {
      drive_id: fx!.workspaceDriveId,
      title: 'Bad CSV',
      csv: 'a,b\n"unterminated,2',
    });
    assert.equal(badQuoteRes.status, 400);
    assert.equal(((await badQuoteRes.json()) as { code: string }).code, 'INVALID_CSV');

    const tooWideHeader = Array.from({ length: SHEET_LIMITS.maxCols + 1 }, (_, i) => `C${i + 1}`).join(',');
    const tooWideRes = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', {
      drive_id: fx!.workspaceDriveId,
      title: 'Too Wide',
      csv: `${tooWideHeader}\n`,
    });
    assert.equal(tooWideRes.status, 400);
    assert.equal(((await tooWideRes.json()) as { code: string }).code, 'SHEET_LIMIT_EXCEEDED');

    const oversizedCsv = 'a\n' + 'x'.repeat(SHEET_LIMITS.maxCsvImportBytes + 64);
    const oversizedRes = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', {
      drive_id: fx!.workspaceDriveId,
      title: 'Too Big',
      csv: oversizedCsv,
    });
    assert.equal(oversizedRes.status, 413);
    assert.equal(((await oversizedRes.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE');

    // 5. Feature flag disabled -> 404 FEATURE_DISABLED
    await withSheetsFlag('false', async () => {
      const disabledImport = await fx!.request(fx!.people.member, 'POST', '/api/documents/import-csv', {
        drive_id: fx!.workspaceDriveId,
        title: 'Disabled',
        csv: 'A,B\n1,2',
      });
      assert.equal(disabledImport.status, 404);
      const disabledExport = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet/export.csv`);
      assert.equal(disabledExport.status, 404);
    });
  });
});

async function seedSheet(params: Record<string, unknown>) {
  const created = await createDocumentFromParams({ orgId: fx!.orgId, creatorId: fx!.people.member, params });
  assert.ok(created.ok, JSON.stringify(created));
  return created.documentId;
}

async function assertUnavailable(name: 'sheet_write_cells' | 'document_comment', args: Record<string, unknown>, ctx: HumanToolContext) {
  const snapshot = async () => {
    const { rows } = await fx!.client.query(`SELECT d.revision, s.computed_revision, s.snapshot_json, s.ydoc_state
      FROM document_spreadsheets s JOIN documents d ON d.org_id = s.org_id AND d.id = s.document_id
      WHERE s.org_id = $1 AND s.document_id = $2`, [ctx.org_id, args.document_id]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].snapshot_json.cells);
    const effects = await Promise.all(['document_versions', 'document_suggestions', 'document_comments',
      'agent_actions', 'action_receipts', 'native_create_requests', 'job_queue', 'notifications'].map(async table =>
      (await fx!.client.query('SELECT count(*) FROM ' + table + ' WHERE org_id = $1', [ctx.org_id])).rows));
    return { sheet: rows[0], effects };
  };
  const before = await snapshot();
  const result = await callHuman(name, args, ctx);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' });
  assert.deepEqual(await snapshot(), before, 'cells, revision, effects and receipts unchanged before independent setup');
}

// Web undo/review requires an actual committed action from the independent sheet writer.
async function domainSheetEdit(input: Record<string, unknown>, ctx: HumanToolContext) {
  const key = mcpSheetEditRequestKey(ctx.org_id, ['fixture', ctx.user_id, String(input.idempotency_key)], input);
  assert.ok(key);
  const outcome = await runMcpSheetEditCall({
    orgId: ctx.org_id, askerId: ctx.user_id, input, askerMessageText: null, key, path: personEditPath(),
    executeDirect: executeActionDirect, executeExisting: executeAction,
  });
  assert.equal(outcome.failed, false, JSON.stringify(outcome.reply));
  return outcome.reply;
}

function budgetSheet() {
  return {
    title: 'Budget Plan',
    kind: 'spreadsheet',
    drive_id: fx!.workspaceDriveId,
    columns: [
      { name: 'Category', type: 'text' },
      { name: 'Q1', type: 'currency', format: { currency: 'USD', decimals: 0 } },
      { name: 'Q2', type: 'currency', format: { currency: 'USD', decimals: 0 } },
      { name: 'Total', type: 'currency', format: { currency: 'USD', decimals: 0 } },
    ],
    initial_rows: [
      ['Infra', 1000, 1200, '=B1+C1'],
      ['People', 5000, 5200, '=B2+C2'],
    ],
  };
}

async function sheetCreator() {
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const ctx = humanCtx(fx!.people.member);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: ctx.org_id, userId: ctx.user_id, createdBy: ctx.user_id, name: 'Sheet fixture', scopes: ctx.scopes,
  });
  return { ...ctx, token_id: tokenId };
}

async function assertCreateHeld(input: Record<string, unknown>, ctx?: HumanToolContext) {
  const actor = ctx ?? await sheetCreator();
  const counts = () => Promise.all(['documents', 'document_spreadsheets', 'document_versions', 'document_shares',
    'agent_actions', 'job_queue', 'notifications', 'native_create_requests'].map(async table =>
    (await fx!.client.query('SELECT count(*) FROM ' + table + ' WHERE org_id = $1', [actor.org_id])).rows));
  const before = await counts();
  const result = await callHuman('document_create', input, actor);
  assert.equal(result.isError, true);
  assert.equal(result.content.code, 'UNKNOWN_COMPLETION');
  assert.deepEqual(await counts(), before);
}

test('MCP spreadsheet creation holds keyed attempts and permits private unkeyed creation', async (t) => {
  if (!fx) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const memberCtx = await sheetCreator();
    const idempotency_key = `p5-create-${run}`;
    const input = { ...budgetSheet(), idempotency_key };
    await assertCreateHeld(input, memberCtx);
    await assertCreateHeld(input, memberCtx);
    await assertCreateHeld({ title: input.title, kind: input.kind, drive_id: input.drive_id, idempotency_key }, memberCtx);

    const { drive_id: _workspace, ...privateInput } = budgetSheet();
    const created = await callHuman('document_create', privateInput, memberCtx);
    assert.equal(created.isError, false, created.text);
    assert.equal(created.content.created, true);
    assert.equal(created.content.kind, 'spreadsheet');
    assert.ok(created.content.document_id);
  });
});

test('sheet reads, Defty withholding and independently posted range comments', async (t) => {
  if (!fx) return t.skip(SKIP);
  await withSheetsFlag('true', async () => {
    const memberCtx = humanCtx(fx!.people.member);
    const sheetId = await seedSheet(budgetSheet());

    // 2. sheet_read_range returns evaluated formula + A1 formula + formatted display
    const readRes = await callHuman('sheet_read_range', { document_id: sheetId, range: 'A1:D2' }, memberCtx);
    assert.equal(readRes.isError, false, readRes.text);
    assert.equal(readRes.content.kind, 'spreadsheet');
    assert.equal(readRes.content.truncated, false);
    assert.equal(readRes.content.rows[0].cells.D.raw, '=B1+C1');
    assert.equal(readRes.content.rows[0].cells.D.value, 2200);
    assert.equal(readRes.content.rows[0].cells.D.display, '$2,200');

    // 3. 2,000-cell truncation cap when reading a wide/deep range (e.g. 500 rows × 10 cols = 5,000 cells -> capped at 200 rows)
    const bigSheetIdInput = {
      title: 'Large Sheet',
      kind: 'spreadsheet',
      drive_id: fx!.workspaceDriveId,
      initial_rows: Array.from({ length: 300 }, (_, i) => [i + 1, i * 2, i * 3, i * 4, i * 5, i * 6, i * 7, i * 8, i * 9, i * 10]),
    };
    await assertCreateHeld({ ...bigSheetIdInput, idempotency_key: `p5-big-${run}` });
    const bigSheetId = await seedSheet(bigSheetIdInput);
    const bigRead = await callHuman('sheet_read_range', { document_id: bigSheetId, range: 'A1:J300' }, memberCtx);
    assert.equal(bigRead.isError, false, bigRead.text);
    assert.equal(bigRead.content.truncated, true);
    assert.equal(bigRead.content.rows.length, 200); // 200 * 10 = 2,000 cells

    // 4. WRONG_DOCUMENT_KIND cross-checks: document_get on spreadsheet, sheet_read_range on rich-text doc
    const docGetOnSheet = await callHuman('document_get', { document_id: sheetId }, memberCtx);
    assert.equal(docGetOnSheet.isError, true);
    assert.equal(docGetOnSheet.content.code, 'WRONG_DOCUMENT_KIND');

    const richDocId = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Rich Doc' });
    const sheetReadOnDoc = await callHuman('sheet_read_range', { document_id: richDocId }, memberCtx);
    assert.equal(sheetReadOnDoc.isError, true);
    assert.equal(sheetReadOnDoc.content.code, 'WRONG_DOCUMENT_KIND');

    // 5. Shared-chat audience withholding for read_sheet_range: private My Drive sheet withheld in team chat
    const privateSheetIdInput = {
      title: 'Secret Compensation',
      kind: 'spreadsheet',
      initial_rows: [['CEO', 999999]],
    };
    await assertCreateHeld({ ...privateSheetIdInput, idempotency_key: `p5-priv-${run}` });
    const privateSheetId = await seedSheet(privateSheetIdInput);

    const rawAgentRead = await readSheetRangeForAgent(fx!.orgId, fx!.people.member, { document_id: privateSheetId, range: 'A1:B1' });
    const held = await holdDocumentToolResponse({
      orgId: fx!.orgId,
      askerId: fx!.people.member,
      conversationId: fx!.spaces.team,
      toolName: 'read_sheet_range',
      response: rawAgentRead,
    });
    assert.deepEqual(held.result, { id: privateSheetId, withheld: true });
    assert.equal(held.withheld.length, 1);
    assert.equal(held.citations.length, 0);

    // 6. document_comment with A1 range on spreadsheet derives server-side SheetCommentAnchor
    const rangeComment = {
      document_id: sheetId,
      range: 'B1:D2',
      body_markdown: 'Double-check Q2 assumptions',
      idempotency_key: `p5-cmt-${run}`,
    };
    await assertUnavailable('document_comment', rangeComment, memberCtx);
    await commentAsPerson(memberCtx.user_id, memberCtx.org_id, rangeComment, randomUUID());

    const listCommentsRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/comments`);
    assert.equal(listCommentsRes.status, 200);
    const threads = (await listCommentsRes.json()) as Array<{ id: string; anchor: { kind: string; label: string; rowIds: string[]; colIds: string[] } }>;
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.anchor.kind, 'sheet_range');
    assert.equal(threads[0]!.anchor.label, 'B1:D2');
    assert.equal(threads[0]!.anchor.rowIds.length, 2);
    assert.equal(threads[0]!.anchor.colIds.length, 3);
  });
});

test('sheet_write_cells Direct mode + one-click Undo: clean revert, ColumnMeta conflict preservation, idempotent repeat undo, and G2 guest refusal', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    await setTrust('standard');
    await setEditMode(fx!.people.member, 'direct');
    const memberCtx = humanCtx(fx!.people.member, 'member');

    const sheetIdInput = {
      title: 'Direct Edit Sheet',
      kind: 'spreadsheet',
      drive_id: fx!.workspaceDriveId,
      columns: [
        { name: 'Name', type: 'text' },
        { name: 'Value', type: 'number' },
      ],
      initial_rows: [
        ['Alpha', 10],
        ['Beta', 20],
        ['Gamma', 30],
      ],
    };
    await assertCreateHeld({ ...sheetIdInput, idempotency_key: `p5-dir-create-${run}` });
    const sheetId = await seedSheet(sheetIdInput);

    // 1. Direct edit: update cell B1, add a column C, add a row, delete row index 2 (Gamma)
    const canaryValue = 998877661;
    const edit1Input = {
      document_id: sheetId,
      summary: 'Adjust Alpha and add Notes column',
      ops: [
        { op: 'set_cells', cells: [{ cell: 'B1', raw: canaryValue }] },
        { op: 'insert_cols', columns: [{ name: 'Notes', type: 'text' }] },
        { op: 'delete_rows', row_indices: [2] },
      ],
      idempotency_key: `p5-dir-edit1-${run}`,
    };
    await assertUnavailable('sheet_write_cells', edit1Input, memberCtx);
    const edit1 = await domainSheetEdit(edit1Input, memberCtx);
    assert.equal(edit1.landing, 'direct');
    const actionId1 = (edit1.undo as { action_id: string }).action_id;
    assert.ok(actionId1, 'direct edit returns undo.action_id');

    // Verify agent_actions row uses action='edit_document' and keeps ZERO cell values in params
    const { rows: [actionRow] } = await fx!.client.query(
      'SELECT action, params FROM agent_actions WHERE id = $1 AND org_id = $2',
      [actionId1, fx!.orgId],
    );
    assert.equal(actionRow.action, 'edit_document');
    assert.equal(JSON.stringify(actionRow.params).includes(String(canaryValue)), false);

    // Verify mutation landed
    const afterEdit1 = await callHuman('sheet_read_range', { document_id: sheetId, range: 'A1:C3' }, memberCtx);
    assert.equal(afterEdit1.content.rows[0].cells.B.value, canaryValue);
    assert.equal(afterEdit1.content.columns[2].name, 'Notes');

    // 2. Clean Undo reverts B1 to 10, removes Notes col, restores Gamma row; repeat Undo is idempotent
    const undo1 = await fx!.request(fx!.people.member, 'POST', `/api/documents/agent-edits/${actionId1}/undo`);
    assert.equal(undo1.status, 200);
    const undo1Json = (await undo1.json()) as { restored_block_ids: string[]; conflicted_block_ids: string[] };
    assert.ok(undo1Json.restored_block_ids.length >= 3);
    assert.deepEqual(undo1Json.conflicted_block_ids, []);

    const afterUndo1 = await callHuman('sheet_read_range', { document_id: sheetId, range: 'A1:C3' }, memberCtx);
    assert.equal(afterUndo1.content.rows[0].cells.B.value, 10);
    assert.equal(afterUndo1.content.col_count, 2);
    assert.equal(afterUndo1.content.rows[2].cells.A.value, 'Gamma');

    const undoRepeat = await fx!.request(fx!.people.member, 'POST', `/api/documents/agent-edits/${actionId1}/undo`);
    assert.equal(undoRepeat.status, 200);
    const undoRepeatJson = (await undoRepeat.json()) as { restored_block_ids: string[]; conflicted_block_ids: string[] };
    assert.deepEqual(undoRepeatJson.restored_block_ids, []);
    assert.deepEqual(undoRepeatJson.conflicted_block_ids, []);

    // 3. Agent-added column ColumnMeta conflict test:
    //    Agent inserts a column "Priority"; human renames it to "Urgency"; Undo MUST preserve the column & report conflict!
    const edit2Input = {
      document_id: sheetId,
      summary: 'Add Priority column',
      ops: [{ op: 'insert_cols', columns: [{ name: 'Priority', type: 'text' }] }],
      idempotency_key: `p5-dir-edit2-${run}`,
    };
    await assertUnavailable('sheet_write_cells', edit2Input, memberCtx);
    const edit2 = await domainSheetEdit(edit2Input, memberCtx);
    assert.equal(edit2.landing, 'direct');
    const actionId2 = (edit2.undo as { action_id: string }).action_id;

    const beforeRename = await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet`)).json() as {
      sheet: { snapshot: SheetSnapshotV1 };
    };
    const addedColId = beforeRename.sheet.snapshot.cols[2]!;
    await writeDocument({
      documentId: sheetId,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'restore',
      mutate: (ydoc) => {
        const colMeta = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
        const cur = colMeta.get(addedColId)!;
        colMeta.set(addedColId, { ...cur, name: 'Urgency' });
      },
    });

    const undo2 = await fx!.request(fx!.people.member, 'POST', `/api/documents/agent-edits/${actionId2}/undo`);
    assert.equal(undo2.status, 200);
    const undo2Json = (await undo2.json()) as { restored_block_ids: string[]; conflicted_block_ids: string[] };
    assert.ok(undo2Json.conflicted_block_ids.includes(`col_add:${addedColId}`));

    const afterConflictUndo = await callHuman('sheet_read_range', { document_id: sheetId, range: 'A1:C2' }, memberCtx);
    assert.equal(afterConflictUndo.content.col_count, 3);
    assert.equal(afterConflictUndo.content.columns[2].name, 'Urgency');

    // 4. G2 guest refusal on Undo: share sheet with guest (edit role), guest cannot call undo
    const shareRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sheetId}/shares`, {
      principal_type: 'user',
      principal_id: fx!.people.guest,
      role: 'edit',
    });
    assert.equal(shareRes.status, 201);

    const guestUndo = await fx!.request(fx!.people.guest, 'POST', `/api/documents/agent-edits/${actionId2}/undo`);
    assert.equal(guestUndo.status, 403);
  });
});

test('sheet_write_cells Suggest mode: live conflicts, partial apply with dependency closure, 403 NOT_REQUESTER, and G2 guest redaction', async (t) => {
  if (!fx) return t.skip(SKIP);

  await withSheetsFlag('true', async () => {
    await setTrust('standard');
    await setEditMode(fx!.people.member, 'suggest');
    const memberCtx = humanCtx(fx!.people.member, 'member');

    const sheetIdInput = {
      title: 'Suggest Mode Sheet',
      kind: 'spreadsheet',
      drive_id: fx!.workspaceDriveId,
      columns: [
        { name: 'Task', type: 'text' },
        { name: 'Hours', type: 'number' },
      ],
      initial_rows: [
        ['Design', 8],
        ['Build', 16],
      ],
    };
    await assertCreateHeld({ ...sheetIdInput, idempotency_key: `p5-sug-create-${run}` });
    const sheetId = await seedSheet(sheetIdInput);

    // 1. Propose suggestion: update B1 (8 -> 12), insert 1 row at index 2, set cells in the newly added row (A3='Test', B3=6)
    const sug1Input = {
      document_id: sheetId,
      summary: 'Update Design hours and add Test row',
      mode: 'suggest',
      ops: [
        { op: 'set_cells', cells: [{ cell: 'B1', raw: 12 }] },
        { op: 'insert_rows', after_row_index: 1, count: 1 },
        { op: 'set_cells', cells: [{ cell: 'A3', raw: 'Test' }, { cell: 'B3', raw: 6 }] },
      ],
      idempotency_key: `p5-sug-1-${run}`,
    };
    await assertUnavailable('sheet_write_cells', sug1Input, memberCtx);
    const sug1 = await domainSheetEdit(sug1Input, memberCtx);
    assert.equal(sug1.landing, 'suggest');

    // List suggestions and fetch full review
    const listRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/suggestions`);
    assert.equal(listRes.status, 200);
    const { mine } = (await listRes.json()) as { mine: Array<{ id: string }> };
    assert.equal(mine.length, 1);
    const sid1 = mine[0]!.id;

    // Non-requester gets 403 NOT_REQUESTER
    const otherReview = await fx!.request(fx!.people.member2, 'GET', `/api/documents/${sheetId}/suggestions/${sid1}`);
    assert.equal(otherReview.status, 403);
    assert.equal(((await otherReview.json()) as { code: string }).code, 'NOT_REQUESTER');

    // Requester reviews suggestion; mutate B1 concurrently to verify live conflict detection
    const snapBefore = (await (await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/sheet`)).json() as {
      sheet: { snapshot: SheetSnapshotV1 };
    }).sheet.snapshot;
    await writeDocument({
      documentId: sheetId,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'restore',
      mutate: (ydoc) => {
        ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(snapBefore.rows[0]!, snapBefore.cols[1]!), 999);
      },
    });

    const reviewRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/suggestions/${sid1}`);
    assert.equal(reviewRes.status, 200);
    const { suggestion: rev1 } = (await reviewRes.json()) as {
      suggestion: {
        revision: number;
        blocks: Array<{ block_id: string; conflict: boolean; before: unknown; after: unknown; current: unknown }>;
      };
    };
    const b1Block = rev1.blocks.find((b) => b.block_id === `cell:${snapBefore.rows[0]!}:${snapBefore.cols[1]!}`);
    assert.ok(b1Block && b1Block.conflict === true, 'live edit on B1 flagged as conflict');

    // 2. Partial apply with structural dependency closure:
    //    Select ONLY the cell inside the newly added row (`cell:<newRowId>:<col0>`), WITHOUT explicitly listing `row_add:<newRowId>`!
    const newRowBlock = rev1.blocks.find((b) => b.block_id.startsWith('row_add:'));
    assert.ok(newRowBlock, 'row_add block present');
    const newRowId = newRowBlock.block_id.slice('row_add:'.length);
    const newRowCellA = rev1.blocks.find((b) => b.block_id === `cell:${newRowId}:${snapBefore.cols[0]!}`);
    assert.ok(newRowCellA, 'cell inside newly added row present');

    const applyRes = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sheetId}/suggestions/${sid1}/apply`, {
      block_ids: [newRowCellA.block_id],
      revision: rev1.revision,
    });
    assert.equal(applyRes.status, 200);

    // Verify closure pulled in the new row AND left conflicted B1 at human value 999!
    const afterPartial = await callHuman('sheet_read_range', { document_id: sheetId, range: 'A1:B3' }, memberCtx);
    assert.equal(afterPartial.content.rows[0].cells.B.value, 999);
    assert.equal(afterPartial.content.rows[2].row_id, newRowId);
    assert.equal(afterPartial.content.rows[2].cells.A.value, 'Test');

    // 3. G2 Guest Redaction: share sheet with guest (edit role), create a suggestion requested by guest,
    //    then overwrite cell A1 with a new value so base_json holds historical secret "PRE_SHARE_SECRET".
    //    Guest reviewing the suggestion must NEVER receive historical "PRE_SHARE_SECRET"!
    await writeDocument({
      documentId: sheetId,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'restore',
      mutate: (ydoc) => {
        ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(snapBefore.rows[0]!, snapBefore.cols[0]!), 'HISTORICAL_SECRET_G2');
      },
    });
    const shareGuest = await fx!.request(fx!.people.member, 'POST', `/api/documents/${sheetId}/shares`, {
      principal_type: 'user',
      principal_id: fx!.people.guest,
      role: 'edit',
    });
    assert.equal(shareGuest.status, 201);

    await setEditMode(fx!.people.guest, 'suggest');
    const guestCtx = humanCtx(fx!.people.guest, 'guest');
    const guestSugInput = {
      document_id: sheetId,
      summary: 'Guest proposed edit',
      mode: 'suggest',
      ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Guest Proposal' }] }],
      idempotency_key: `p5-guest-sug-${run}`,
    };
    await assertUnavailable('sheet_write_cells', guestSugInput, guestCtx);
    const guestSug = await domainSheetEdit(guestSugInput, guestCtx);
    assert.equal(guestSug.landing, 'suggest');

    // Member replaces HISTORICAL_SECRET_G2 with LIVE_CURRENT_VALUE
    await writeDocument({
      documentId: sheetId,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'restore',
      mutate: (ydoc) => {
        ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(snapBefore.rows[0]!, snapBefore.cols[0]!), 'LIVE_CURRENT_VALUE');
      },
    });

    const guestList = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheetId}/suggestions`);
    assert.equal(guestList.status, 200);
    const { mine: guestMine } = (await guestList.json()) as { mine: Array<{ id: string }> };
    assert.equal(guestMine.length, 1);
    const guestSid = guestMine[0]!.id;

    const guestReviewRes = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheetId}/suggestions/${guestSid}`);
    assert.equal(guestReviewRes.status, 200);
    const guestReviewText = await guestReviewRes.text();
    assert.equal(guestReviewText.includes('HISTORICAL_SECRET_G2'), false, 'G2: guest review must never leak historical base_json values');
    assert.equal(guestReviewText.includes('LIVE_CURRENT_VALUE'), true, 'guest review shows live current value');

    // Reject guest suggestion and verify settled review also withholds proposed `after` text for guest
    const rejectGuest = await fx!.request(fx!.people.guest, 'POST', `/api/documents/${sheetId}/suggestions/${guestSid}/reject`);
    assert.equal(rejectGuest.status, 200);
    const settledGuestRes = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheetId}/suggestions/${guestSid}`);
    assert.equal(settledGuestRes.status, 200);
    const settledGuestText = await settledGuestRes.text();
    assert.equal(settledGuestText.includes('HISTORICAL_SECRET_G2'), false);
    assert.equal(settledGuestText.includes('Guest Proposal'), false, 'G2: settled guest review must not echo historical proposed text');

    // Also verify G2 column-name redaction: propose deleting column B ("Hours"), rename B -> "Effort_Live",
    // and assert guest review shows "Effort_Live" and NEVER historical "Hours"
    const guestColSugInput = {
      document_id: sheetId,
      summary: 'Guest column delete proposal',
      mode: 'suggest',
      ops: [{ op: 'delete_cols', cols: ['B'] }],
      idempotency_key: `p5-guest-col-sug-${run}`,
    };
    await assertUnavailable('sheet_write_cells', guestColSugInput, guestCtx);
    const guestColSug = await domainSheetEdit(guestColSugInput, guestCtx);
    assert.equal(guestColSug.landing, 'suggest');

    await writeDocument({
      documentId: sheetId,
      orgId: fx!.orgId,
      actor: { kind: 'user', userId: fx!.people.member },
      reason: 'restore',
      mutate: (ydoc) => {
        const colMeta = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
        const cur = colMeta.get(snapBefore.cols[1]!)!;
        colMeta.set(snapBefore.cols[1]!, { ...cur, name: 'Effort_Live' });
      },
    });

    const guestColList = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheetId}/suggestions`);
    const { mine: guestColMine } = (await guestColList.json()) as { mine: Array<{ id: string }> };
    const guestColSid = guestColMine[0]!.id;
    const guestColReviewText = await (await fx!.request(fx!.people.guest, 'GET', `/api/documents/${sheetId}/suggestions/${guestColSid}`)).text();
    assert.equal(guestColReviewText.includes('Hours'), false, 'G2: guest col_del review must not leak old column name');
    assert.equal(guestColReviewText.includes('Effort_Live'), true, 'G2: guest col_del review derives live column name');
  });
});
