/**
 * Reading a spreadsheet range for an agent calculates the sheet once on the
 * server's own thread, whether it is stored, open, newer than its stored
 * values, dated or cut off, and checks access after the read.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/sheet-read-once-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before, mock } from 'node:test';
import * as Y from 'yjs';
import type { SheetComputedV1, SheetSnapshotV1 } from '@deft/sheet-schema';
import type { AgentSheetRangeRead } from '../src/lib/sheet-agent-tools.js';
import type { CollabTestServer } from './fixtures/collab-client.js';
import type { DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const actualSheetSchema = await import('@deft/sheet-schema');
let evalCalls = 0;
mock.module('@deft/sheet-schema', {
  namedExports: {
    ...actualSheetSchema,
    evaluateSheet: (...args: Parameters<typeof actualSheetSchema.evaluateSheet>) => {
      evalCalls += 1;
      return actualSheetSchema.evaluateSheet(...args);
    },
  },
});

const actualSheetValues = await import('../src/lib/sheet-values.js');
let onFinishValues: (() => Promise<void>) | null = null;
mock.module(new URL('../src/lib/sheet-values.ts', import.meta.url).href, {
  namedExports: {
    ...actualSheetValues,
    finishedValues: async (...args: Parameters<typeof actualSheetValues.finishedValues>) => {
      if (onFinishValues) {
        const hook = onFinishValues;
        onFinishValues = null;
        await hook();
      }
      return actualSheetValues.finishedValues(...args);
    },
  },
});

const { cellKey, createEmptySnapshot, SHEET_LIMITS, SHEET_YDOC_KEYS, snapshotToYDoc } = actualSheetSchema;
const { collabStateForTest } = await import('../src/collab/server.js');
const { setCollabLimitsForTest } = await import('../src/collab/limits.js');
const { closeDb } = await import('../src/lib/db.js');
const { createDocument } = await import('../src/lib/documents.js');
const { readSheetRangeForAgent } = await import('../src/lib/sheet-agent-tools.js');
const { documentRoutes } = await import('../src/routes/documents.js');
const { driveRoutes } = await import('../src/routes/drives.js');
const { connectCollab, startCollabTestServer, tokenFor } = await import('./fixtures/collab-client.js');
const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');

const options = { skip: safeTestDatabaseUrl() ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const ROWS = 5_000;

let fx: DrivesFixture;
let srv: CollabTestServer;
let restoreLimits: () => void;
let flagBefore: string | undefined;

function smallFormulaSheet(): SheetSnapshotV1 {
  const s = createEmptySnapshot(4, 4);
  const [a, b, c, d] = s.cols as [string, string, string, string];
  s.colMeta[a]!.name = 'Item';
  s.colMeta[b]!.name = 'Qty';
  s.colMeta[c]!.name = 'Price';
  s.colMeta[d]!.name = 'Total';
  const r = s.rows as [string, string, string, string];
  s.cells[cellKey(r[0], a)] = 'Alpha';
  s.cells[cellKey(r[0], b)] = 3;
  s.cells[cellKey(r[0], c)] = 15;
  s.cells[cellKey(r[0], d)] = `=#{${r[0]}:${b}}*#{${r[0]}:${c}}`;
  s.cells[cellKey(r[1], a)] = 'Beta';
  s.cells[cellKey(r[1], b)] = 8;
  s.cells[cellKey(r[1], c)] = 20;
  s.cells[cellKey(r[1], d)] = `=IF(#{${r[1]}:${b}}>5,#{${r[1]}:${b}}*#{${r[1]}:${c}},0)`;
  s.cells[cellKey(r[2], a)] = 'Total';
  s.cells[cellKey(r[2], d)] = `=SUM(#{${r[0]}:${d}}:#{${r[1]}:${d}})`;
  return s;
}

function largeFormulaSheet(): SheetSnapshotV1 {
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
  fx = await setupDrivesFixture('sheet-read-once', {
    routes: [{ path: '/api/drives', app: driveRoutes }, { path: '/api/documents', app: documentRoutes }],
  });
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200, memoryBudgetBytes: 1_000_000_000, docWarnBytes: 4_000_000 });
  srv = await startCollabTestServer(fx);
});

after(async () => {
  if (options.skip) return;
  onFinishValues = null;
  restoreLimits();
  await srv.close();
  await fx.teardown();
  await closeDb();
  if (flagBefore === undefined) delete process.env.DEFT_SHEETS_ENABLED;
  else process.env.DEFT_SHEETS_ENABLED = flagBefore;
});

const makeSheet = async (sheet: SheetSnapshotV1, driveId = fx.workspaceDriveId, title = 'Sheet') => (await createDocument({
  orgId: fx.orgId, userId: fx.people.member, driveId, kind: 'spreadsheet', title, sheet,
})).id;

test('a stored sheet is calculated once, also when its stored values are older or missing', options, async () => {
  const id = await makeSheet(smallFormulaSheet());

  evalCalls = 0;
  const stored = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:D4' });
  assert.equal(evalCalls, 1);
  const storedResult = stored.result as AgentSheetRangeRead;
  assert.equal(storedResult.rows[0]!.cells.D!.value, 45);
  assert.equal(storedResult.rows[1]!.cells.D!.value, 160);
  assert.equal(storedResult.rows[2]!.cells.D!.value, 205);

  // Values an earlier version calculated differently are not what the agent gets.
  await fx.client.query(`UPDATE document_spreadsheets SET computed_json = replace(computed_json::text, '205', '7')::jsonb WHERE document_id = $1`, [id]);
  evalCalls = 0;
  assert.equal(JSON.stringify(await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:D4' })), JSON.stringify(stored));
  assert.equal(evalCalls, 1);

  await fx.client.query(`UPDATE document_spreadsheets SET computed_json = '{}'::jsonb WHERE document_id = $1`, [id]);
  evalCalls = 0;
  const fresh = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:D4' });
  assert.equal(evalCalls, 1, 'missing computed format evaluates once');
  assert.equal(JSON.stringify(stored), JSON.stringify(fresh));
});

test('live sheet and newer persisted ydoc state each evaluate once on read', options, async () => {
  const base = smallFormulaSheet();
  const id = await makeSheet(base);
  const [r0] = base.rows as [string];
  const [, b, , d] = base.cols as [string, string, string, string];

  const client = connectCollab({ url: srv.url, documentId: id, token: await tokenFor(fx.people.member, fx.orgId) });
  await client.waitSynced();
  try {
    client.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(r0, d), `=#{${r0}:${b}}*10`);
    while (client.provider.unsyncedChanges > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 50));

    evalCalls = 0;
    const liveRead = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:D4' });
    assert.equal(evalCalls, 1, 'live collab sheet should evaluate once');
    const liveResult = liveRead.result as AgentSheetRangeRead;
    assert.equal(liveResult.rows[0]!.cells.D!.value, 30);
    assert.equal(liveResult.rows[2]!.cells.D!.value, 190);
  } finally {
    client.destroy();
  }
  await collabStateForTest().unloadIdle(5_000);

  // Newer persisted ydoc_state with computed_revision < documents.revision.
  const newer = structuredClone(base);
  newer.cells[cellKey(r0, d)] = `=#{${r0}:${b}}*20`;
  const ydoc = snapshotToYDoc(newer);
  const bytes = Buffer.from(Y.encodeStateAsUpdate(ydoc));
  ydoc.destroy();
  await fx.client.query('UPDATE document_spreadsheets SET ydoc_state = $2 WHERE document_id = $1', [id, bytes]);
  await fx.client.query('UPDATE documents SET revision = revision + 1 WHERE id = $1', [id]);

  evalCalls = 0;
  const staleRead = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'A1:D4' });
  assert.equal(evalCalls, 1, 'newer persisted ydoc state should evaluate once');
  const staleResult = staleRead.result as AgentSheetRangeRead;
  assert.equal(staleResult.rows[0]!.cells.D!.value, 60);
  assert.equal(staleResult.rows[2]!.cells.D!.value, 220);
});

test('TODAY() returns today in the workspace time zone and evaluates once', options, async (t) => {
  const s = createEmptySnapshot(2, 2);
  const [r0] = s.rows as [string];
  const [a, b] = s.cols as [string, string];
  s.cells[cellKey(r0, a)] = '=TODAY()';
  s.cells[cellKey(r0, b)] = '=TEXT(TODAY(),"YYYY-MM-DD")';
  const id = await makeSheet(s);

  const { rows: [org] } = await fx.client.query('SELECT timezone FROM orgs WHERE id = $1', [fx.orgId]);
  t.after(() => fx.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx.orgId, org.timezone]));

  for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago'] as const) {
    await fx.client.query('UPDATE orgs SET timezone = $2 WHERE id = $1', [fx.orgId, zone]);
    const todayInZone = () => new Date().toLocaleDateString('en-CA', { timeZone: zone });
    const beforeDay = todayInZone();
    evalCalls = 0;
    const read = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'B1' });
    if (beforeDay !== todayInZone()) continue;
    assert.equal(evalCalls, 1, `volatile TODAY() sheet in ${zone} should evaluate once`);
    const result = read.result as AgentSheetRangeRead;
    assert.equal(result.rows[0]!.cells.B!.display, beforeDay, zone);
  }
});

test('values stored cut off, with and without the incomplete mark, return finished values', options, async () => {
  const full = largeFormulaSheet();
  const expected = actualSheetSchema.evaluateSheet(full);
  assert.equal(expected.incomplete, undefined);
  const targetKey = cellKey(full.rows[4_000]!, full.cols[3]!);
  const want = expected.values[targetKey]!.d;

  const id = await makeSheet(full);
  const limits = SHEET_LIMITS as { maxServerEvalMs: number };
  const normal = limits.maxServerEvalMs;

  // 1. Cut off with the incomplete: 'time' mark while server thread time budget is exhausted.
  try {
    limits.maxServerEvalMs = -1;
    const markedCut = actualSheetSchema.evaluateSheet(full, { maxDurationMs: -1 });
    assert.equal(markedCut.incomplete, 'time');
    assert.equal(markedCut.values[targetKey]?.d, '#LIMIT!');
    await fx.client.query('UPDATE document_spreadsheets SET computed_json = $2 WHERE document_id = $1', [id, JSON.stringify(markedCut)]);

    evalCalls = 0;
    const readMarked = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'D4001' });
    assert.equal(evalCalls, 1, 'marked cut-off sheet re-evaluates once inline before worker finishes');
    const markedResult = readMarked.result as AgentSheetRangeRead;
    assert.equal(markedResult.incomplete, undefined);
    assert.equal(markedResult.rows[0]!.cells.D!.display, want);

    // 2. Cut off without the incomplete mark (legacy stored #LIMIT! without incomplete field).
    const { incomplete: _drop, ...unmarkedCut } = actualSheetSchema.evaluateSheet(full, { maxSteps: 9_000 });
    assert.equal((unmarkedCut as SheetComputedV1).incomplete, undefined);
    assert.ok(Object.values(unmarkedCut.values).some((v) => v.t === 'error' && v.e === '#LIMIT!'));
    await fx.client.query('UPDATE document_spreadsheets SET computed_json = $2 WHERE document_id = $1', [id, JSON.stringify(unmarkedCut)]);

    evalCalls = 0;
    const readUnmarked = await readSheetRangeForAgent(fx.orgId, fx.people.member, { document_id: id, range: 'D4001' });
    assert.equal(evalCalls, 1, 'unmarked cut-off sheet re-evaluates once inline before worker finishes');
    const unmarkedResult = readUnmarked.result as AgentSheetRangeRead;
    assert.equal(unmarkedResult.incomplete, undefined);
    assert.equal(unmarkedResult.rows[0]!.cells.D!.display, want);
  } finally {
    limits.maxServerEvalMs = normal;
  }
});

test('access lost while reading a sheet refuses with DOCUMENT_NOT_FOUND', options, async () => {
  const drive = await fx.insertDrive({ kind: 'private', name: 'Revoke Read' });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'edit');
  const id = await makeSheet(smallFormulaSheet(), drive, 'Private Sheet');
  await fx.share(id, { user: fx.people.member2 }, 'view');

  onFinishValues = async () => {
    await fx.client.query('DELETE FROM document_shares WHERE document_id = $1 AND principal_id = $2', [id, fx.people.member2]);
  };
  const read = await readSheetRangeForAgent(fx.orgId, fx.people.member2, { document_id: id, range: 'A1:D4' });
  assert.deepEqual(read.citations, []);
  assert.equal((read.result as { code?: string }).code, 'DOCUMENT_NOT_FOUND');
});
