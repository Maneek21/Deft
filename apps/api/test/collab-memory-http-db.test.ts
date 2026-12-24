/**
 * The live-editing memory budget (collab/server.ts, Capacity): a document
 * counts what its stored size takes until it has loaded, then what it holds.
 * What an open document grows by counts too: documents nobody has open are let
 * go of first, then the edit is refused as busy; deleting always works.
 * Limits are lowered per test; the budget's share is 13 bytes per encoded byte.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/collab-memory-http-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToYDoc } from '@deft/doc-schema';
import { cellKey, createEmptySnapshot, SHEET_YDOC_KEYS, snapshotToYDoc } from '@deft/sheet-schema';
import { GROWTH_ROOM, HEAP_FACTOR, MIN_RESERVED_BYTES, setCollabLimitsForTest, SHEET_HEAP_FACTOR } from '../src/collab/limits.js';
import { deriveContent, readStoredSize } from '../src/collab/persistence.js';
import { collabStateForTest, collabTestSeams } from '../src/collab/server.js';
import { onlyTakesAway } from '../src/collab/size-account.js';
import { closeDb } from '../src/lib/db.js';
import { DocumentWriteRefused, writeDocument } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, connectOutcome, pollUntil, startCollabTestServer, tokenFor, type CollabTestClient, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = safeTestDatabaseUrl() ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture;
let srv: CollabTestServer;
let restoreLimits: (() => void) | undefined;
const sheetsFlag = process.env.DEFT_SHEETS_ENABLED;

before(async () => {
  if (skip) return;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  fx = await setupDrivesFixture('collab-memory', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  restoreLimits = setCollabLimitsForTest({ unloadAfterMs: 200 });
  srv = await startCollabTestServer(fx);
});

after(async () => {
  if (sheetsFlag === undefined) delete process.env.DEFT_SHEETS_ENABLED;
  else process.env.DEFT_SHEETS_ENABLED = sheetsFlag;
  restoreLimits?.();
  await srv?.close();
  await fx?.teardown();
  await closeDb();
});

const MB = 1024 * 1024;
const text = (n: number) => { let s = ''; for (let i = 0; s.length < n; i += 1) s += `${i.toString(36)} `; return s.slice(0, n); };
const json = (n: number) => ensureBlockIds({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: text(n) }] }] });
const state = () => collabStateForTest();
const settled = (client: CollabTestClient) => pollUntil(() => !client.provider.hasUnsyncedChanges || client.closes.length > 0, 'the edit is handled', 10_000);

async function empty(): Promise<void> {
  await pollUntil(() => state().heldDocuments === 0, 'nothing is held', 10_000);
  await state().unloadIdle(10_000);
  assert.equal(state().reservedBytes, 0);
}
const insert = (n: number) => fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Room', ...(n ? { json: json(n) } : {}) });
async function outcomeOf(t: TestContext, documentId: string, userId = fx.people.member) {
  const { client, outcome } = await connectOutcome({ url: srv.url, documentId, token: await tokenFor(userId, fx.orgId) });
  t.after(() => client.destroy());
  if (outcome === 'ok') await client.waitSynced();
  return { client, outcome };
}
async function open(t: TestContext, documentId: string): Promise<CollabTestClient> {
  const { client, outcome } = await outcomeOf(t, documentId);
  assert.equal(outcome, 'ok');
  return client;
}
async function storedText(documentId: string): Promise<string> {
  const { rows: [row] } = await fx.client.query('SELECT content_text FROM documents WHERE id = $1', [documentId]);
  return (row as { content_text: string }).content_text;
}

test('the size a document is opened by is that of its stored state, or an upper estimate from its content before the first opening', { skip }, async (t) => {
  await empty();
  const doc = await insert(50_000);
  await fx.client.query('UPDATE documents SET size_bytes = 0 WHERE id = $1', [doc]);
  const estimate = (await readStoredSize(doc, fx.orgId))!;
  (await open(t, doc)).destroy();
  await empty();
  const exact = (await readStoredSize(doc, fx.orgId))!;
  const { rows: [row] } = await fx.client.query('SELECT octet_length(ydoc_state) AS n FROM documents WHERE id = $1', [doc]);
  assert.deepEqual(exact, { kind: 'document', bytes: (row as { n: number }).n });
  assert.ok(estimate.bytes >= exact.bytes && estimate.bytes < exact.bytes * 2, `${estimate.bytes} for ${exact.bytes}`);

  // The same for a sheet, whose state is larger than its JSON.
  const created = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, kind: 'spreadsheet', title: 'Sheet' });
  const { document: { id: sheet } } = await created.json() as { document: { id: string } };
  const snapshot = createEmptySnapshot(500, 10);
  for (const row of snapshot.rows) for (const col of snapshot.cols) snapshot.cells[cellKey(row, col)] = 1;
  await fx.client.query('UPDATE document_spreadsheets SET ydoc_state = NULL, size_bytes = 0, snapshot_json = $2 WHERE document_id = $1', [sheet, JSON.stringify(snapshot)]);
  const ydoc = snapshotToYDoc(snapshot);
  const { kind, bytes } = (await readStoredSize(sheet, fx.orgId))!;
  assert.equal(kind, 'spreadsheet');
  assert.ok(bytes >= Y.encodeStateAsUpdate(ydoc).byteLength);
  assert.equal(await readStoredSize(doc, 'another-workspace'), null);
});

test('documents open at once while their stored sizes fit, and the budget is never passed', { skip }, async (t) => {
  await empty();
  // Room for the least four documents can count, and for the growth of what is open: far less than one of the largest size.
  const budget = Math.ceil((4.5 * MIN_RESERVED_BYTES) / (1 - GROWTH_ROOM));
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: budget }));
  state().resetPeak();
  const docs = await Promise.all(Array.from({ length: 8 }, () => insert(200)));
  const all = await Promise.all(docs.map((doc) => outcomeOf(t, doc)));
  const opened = all.filter(({ outcome }) => outcome === 'ok');
  assert.ok(opened.length >= 4, `${opened.length} opened`);
  assert.ok(all.every(({ outcome }) => outcome === 'ok' || outcome === 4429));
  assert.ok(state().peakReservedBytes <= budget);
  // Loaded, they count what they hold, so the rest open now.
  for (const [i, { outcome }] of all.entries()) if (outcome !== 'ok') await open(t, docs[i]!);
  assert.ok(state().reservedBytes < MB);
  // One whose stored size doesn't fit is refused.
  const large = await insert(Math.ceil(budget / HEAP_FACTOR));
  assert.equal((await outcomeOf(t, large)).outcome, 4429);
});

test('someone who may not open a document is told so, also while there is no room for it', { skip }, async (t) => {
  await empty();
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, title: 'Closed' });
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: 1_000 }));
  assert.equal((await outcomeOf(t, doc)).outcome, 4429);
  assert.equal((await outcomeOf(t, doc, fx.people.member2)).outcome, 4403);
});

test('two people opening a document at once share it, and one who left meanwhile holds nothing', { skip }, async (t) => {
  await empty();
  t.after(() => { collabTestSeams.afterAuthenticate = null; });
  const doc = await insert(1_000);
  const both = await Promise.all([outcomeOf(t, doc), outcomeOf(t, doc, fx.people.member2)]);
  assert.deepEqual(both.map(({ outcome }) => outcome), ['ok', 'ok']);
  assert.equal(state().reservedDocuments, 1);
  for (const { client } of both) client.destroy();
  await empty();
  const leaving = connectCollab({ url: srv.url, documentId: doc, token: await tokenFor(fx.people.member, fx.orgId) });
  leaving.provider.on('open', () => setImmediate(() => leaving.destroy()));
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  leaving.destroy();
  await empty();
});

test('ten documents opened empty and then grown: edits past the budget are refused as busy, none of them is applied, and deleting goes on', { skip }, async (t) => {
  await empty();
  const budget = 12 * MB;
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: budget }));
  const docs = await Promise.all(Array.from({ length: 10 }, () => insert(0)));
  const clients: CollabTestClient[] = [];
  for (const doc of docs) clients.push(await open(t, doc));
  state().resetPeak();
  // 10 × 5 × 40 kB × 13 is more than twice the budget.
  const accepted = docs.map(() => [] as string[]);
  const refused: Array<{ at: number; mark: string }> = [];
  for (let round = 0; round < 5; round += 1) {
    for (const [at, client] of clients.entries()) {
      if (client.closes.length > 0) continue;
      const mark = `mark-${at}-${round}`;
      client.typeText(`${mark} ${text(40_000)}`);
      await settled(client);
      if (client.closes.length === 0) accepted[at]!.push(mark);
      else {
        assert.equal(client.closes[0]!.code, 4429);
        refused.push({ at, mark });
      }
      assert.ok(state().reservedBytes <= budget, `${state().reservedBytes} within ${budget}`);
    }
    if (refused.length > 0) break;
  }
  assert.ok(accepted.flat().length >= 15, `${accepted.flat().length} edits fit`);
  assert.ok(refused.length > 0, 'the budget was reached');

  // With no room to add anything, what is there can be deleted, joined and typed over.
  const at = clients.findIndex((client) => client.closes.length === 0);
  const client = clients[at]!;
  const restore = setCollabLimitsForTest({ memoryBudgetBytes: 1 });
  const fragment = client.ydoc.getXmlFragment('default');
  const last = () => fragment.get(fragment.length - 1) as Y.XmlElement;
  const run = () => last().get(0) as Y.XmlText;
  run().delete(run().length - 100, 100);
  await settled(client);
  client.ydoc.transact(() => { run().delete(run().length - 1, 1); run().insert(run().length, 'x'); });
  await settled(client);
  client.ydoc.transact(() => {
    const [into, from] = [fragment.get(fragment.length - 2) as Y.XmlElement, last()];
    (into.get(0) as Y.XmlText).insert((into.get(0) as Y.XmlText).length, (from.get(0) as Y.XmlText).toString());
    fragment.delete(fragment.length - 1, 1);
  });
  await settled(client);
  fragment.delete(fragment.length - 1, 1);
  await settled(client);
  assert.deepEqual(client.closes, []);
  client.typeText('one more word');
  await settled(client);
  assert.equal(client.closes[0]?.code, 4429);
  restore();

  for (const other of clients) other.destroy();
  await empty();
  for (const [i, marks] of accepted.entries()) {
    const stored = await storedText(docs[i]!);
    if (i !== at) for (const mark of marks) assert.ok(stored.includes(mark), `${mark} was accepted and is stored`);
    assert.ok(!stored.includes('one more word'));
  }
  for (const { at: i, mark } of refused) assert.ok(!(await storedText(docs[i]!)).includes(mark), `${mark} was refused and is not stored`);
});

test('a document grows to the largest size while others are open, and one near it is typed in without room for a copy', { skip }, async (t) => {
  await empty();
  const docMaxBytes = 400_000;
  t.after(setCollabLimitsForTest({ docMaxBytes, memoryBudgetBytes: 12 * MB }));
  const others = [];
  for (let i = 0; i < 3; i += 1) others.push(await open(t, await insert(100_000)));
  const doc = await insert(0);
  const client = await open(t, doc);
  for (let i = 0; i < 9; i += 1) { client.typeText(text(42_000)); await settled(client); }
  assert.deepEqual(client.closes, []);
  assert.ok(state().encodedBytes(doc)! > docMaxBytes * 0.9, 'past the size that passes unmeasured');
  assert.ok(state().reservedBytes + state().encodedBytes(doc)! * HEAP_FACTOR > 12 * MB, 'no room for a copy');
  for (let i = 0; i < 5; i += 1) { client.typeText(`word ${i}`); await settled(client); }
  assert.deepEqual(client.closes, []);
  for (const [i, other] of others.entries()) { other.typeText(`still ${i}`); await settled(other); assert.deepEqual(other.closes, []); }
  // The size cap still holds, whatever the answer says.
  client.typeText(text(60_000));
  await settled(client);
  assert.ok([4413, 4429].includes(client.closes[0]!.code));
  assert.ok(state().encodedBytes(doc)! <= docMaxBytes);
});

test('a document nobody has open is stored and let go of before an edit is refused', { skip }, async (t) => {
  await empty();
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: 6 * MB, unloadAfterMs: 60_000 }));
  const idle = await insert(0);
  const leaving = await open(t, idle);
  leaving.typeText(`left behind ${text(300_000)}`);
  await settled(leaving);
  leaving.destroy();
  await pollUntil(() => state().heldDocuments === 0, 'nobody holds it');
  const doc = await insert(0);
  const client = await open(t, doc);
  assert.ok(state().loadedDocumentIds.includes(idle), 'it stays loaded for now');
  client.typeText(text(200_000));
  await settled(client);
  assert.deepEqual(client.closes, []);
  assert.ok(!state().loadedDocumentIds.includes(idle));
  assert.ok((await storedText(idle)).includes('left behind'));
});

test('documents nobody has open make room for one that is opened and for a write', { skip }, async (t) => {
  await empty();
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: 6 * MB, unloadAfterMs: 60_000 }));
  const wanted = await insert(200_000);
  const leaveBehind = async () => {
    const id = await insert(0);
    const client = await open(t, id);
    client.typeText(`left behind ${text(300_000)}`);
    await settled(client);
    assert.deepEqual(client.closes, []);
    client.destroy();
    await pollUntil(() => state().heldDocuments === 0, 'nobody holds it');
    assert.ok(state().loadedDocumentIds.includes(id), 'it stays loaded for now');
    return id;
  };
  const first = await leaveBehind();
  await writeDocument({
    orgId: fx.orgId, documentId: wanted, actor: { kind: 'user', userId: fx.people.member }, reason: 'import',
    mutate: (ydoc) => {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('written')]);
      ydoc.getXmlFragment('default').push([paragraph]);
    },
  });
  assert.ok(!state().loadedDocumentIds.includes(first));
  const second = await leaveBehind();
  await open(t, wanted);
  assert.ok(!state().loadedDocumentIds.includes(second));
  for (const id of [first, second]) assert.ok((await storedText(id)).includes('left behind'));
  assert.ok((await storedText(wanted)).endsWith('written'));
});

test('with as many documents loaded as may be, one nobody has open gives its place to the one that is opened', { skip }, async (t) => {
  await empty();
  t.after(setCollabLimitsForTest({ maxLoadedDocuments: 2, unloadAfterMs: 60_000 }));
  const [left, kept, wanted, refused] = await Promise.all(Array.from({ length: 4 }, () => insert(100))) as [string, string, string, string];
  const leaving = await open(t, left);
  leaving.typeText('left behind');
  await settled(leaving);
  leaving.destroy();
  await pollUntil(() => state().heldDocuments === 0, 'nobody holds it');
  await open(t, kept);
  await open(t, wanted);
  assert.deepEqual([...state().loadedDocumentIds].sort(), [kept, wanted].sort());
  assert.ok((await storedText(left)).includes('left behind'));
  assert.equal((await outcomeOf(t, refused)).outcome, 4429, 'both places are in use');
});

test('a write to a document nobody has open counts what it adds', { skip }, async (t) => {
  await empty();
  t.after(setCollabLimitsForTest({ memoryBudgetBytes: 3 * MB }));
  const doc = await insert(0);
  const write = (n: number) => writeDocument({
    orgId: fx.orgId, documentId: doc, actor: { kind: 'user', userId: fx.people.member }, reason: 'import',
    mutate: (ydoc) => {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text(n))]);
      ydoc.getXmlFragment('default').push([paragraph]);
    },
  });
  await write(100_000);
  await assert.rejects(write(300_000), (error: unknown) => error instanceof DocumentWriteRefused && error.code === 'BUSY');
  assert.equal((await storedText(doc)).length, 100_000, 'the refused write changed nothing');
  assert.equal(state().reservedBytes, 0);
  // Open, the same holds, and the person editing isn't disturbed.
  const client = await open(t, doc);
  await assert.rejects(write(300_000), (error: unknown) => error instanceof DocumentWriteRefused && error.code === 'BUSY');
  assert.deepEqual(client.closes, []);
  client.typeText('goes on');
  await settled(client);
  assert.deepEqual(client.closes, []);
});

test('with no room for a copy, a sheet that was just opened is edited, and an edit that needs a copy is refused', { skip }, async (t) => {
  await empty();
  const created = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, kind: 'spreadsheet', title: 'Full' });
  const { document: { id: doc } } = await created.json() as { document: { id: string } };
  await writeDocument({
    orgId: fx.orgId, documentId: doc, actor: { kind: 'user', userId: fx.people.member }, reason: 'import',
    mutate: (ydoc) => {
      const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
      for (const row of ydoc.getArray<string>(SHEET_YDOC_KEYS.rows)) for (const col of ydoc.getArray<string>(SHEET_YDOC_KEYS.cols)) cells.set(cellKey(row, col), 'filled');
    },
  });
  const { bytes } = (await readStoredSize(doc, fx.orgId))!;
  // An editor's first frames after opening are checked too, so the budget is lowered before it opens.
  t.after(setCollabLimitsForTest({ docMaxBytes: bytes * 1.5, memoryBudgetBytes: Math.ceil((bytes * SHEET_HEAP_FACTOR * 1.6) / (1 - GROWTH_ROOM)) }));
  const client = await open(t, doc);
  const other = await outcomeOf(t, doc, fx.people.member2);
  const before = state().sheetFullChecks;
  const rows = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray();
  const cols = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
  const cells = client.ydoc.getMap(SHEET_YDOC_KEYS.cells);
  for (let i = 0; i < 5; i += 1) { cells.set(cellKey(rows[i]!, cols[0]!), i); await settled(client); }
  assert.deepEqual(client.closes, []);
  assert.equal(state().sheetFullChecks, before, 'no copy was made');
  assert.equal(other.client.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(cellKey(rows[4]!, cols[0]!)), 4);
  // sheet_meta is only ever checked in full; so is a value no cell may hold.
  client.ydoc.getMap(SHEET_YDOC_KEYS.meta).set('frozenRows', 2);
  assert.equal((await client.waitClosed()).code, 4429);
  other.client.ydoc.getMap(SHEET_YDOC_KEYS.cells).set(cellKey(rows[5]!, cols[0]!), { nested: true });
  assert.equal((await other.client.waitClosed()).code, 4429);
  const last = await open(t, doc);
  assert.equal(last.ydoc.getMap(SHEET_YDOC_KEYS.meta).get('frozenRows'), 1);
  assert.equal(last.ydoc.getMap(SHEET_YDOC_KEYS.cells).get(cellKey(rows[5]!, cols[0]!)), 'filled');
});

test('an update only takes away when it deletes, or brings no more than it deletes', () => {
  const live = jsonToYDoc(ensureBlockIds({ type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'First paragraph' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph' }] },
  ] }));
  deriveContent(live);
  const update = (change: (doc: Y.Doc, first: Y.XmlText, second: Y.XmlText) => void) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    const vector = Y.encodeStateVector(doc);
    const run = (i: number) => (doc.getXmlFragment('default').get(i) as Y.XmlElement).get(0) as Y.XmlText;
    const [first, second] = [run(0), run(1)];
    doc.transact(() => change(doc, first, second));
    return Y.encodeStateAsUpdate(doc, vector);
  };
  const takes = (bytes: Uint8Array) => onlyTakesAway(bytes, live, Y.decodeUpdate(bytes));
  assert.ok(takes(Uint8Array.of(0, 0)));
  assert.ok(takes(update((_, first) => first.delete(0, 4))));
  assert.ok(takes(update((_, first) => { first.delete(0, 1); first.insert(0, 'f'); })));
  assert.ok(takes(update((doc, first, second) => { first.insert(first.length, second.toString()); doc.getXmlFragment('default').delete(1, 1); })));
  assert.ok(!takes(update((_, first) => first.insert(0, 'a'))));
  assert.ok(!takes(update((_, first) => { first.delete(0, 1); first.insert(0, 'two'); })));
  assert.ok(!takes(update((_, first) => { first.delete(0, 1); first.insertEmbed(0, { data: 'x'.repeat(500) }); })), 'one element of any size');
  // Deletions of text this document has not received: kept until it arrives, so only a few pass.
  const deletions = (every: number) => {
    const other = new Y.Doc();
    const run = other.getText('elsewhere');
    run.insert(0, 'x'.repeat(1_000));
    const vector = Y.encodeStateVector(other);
    other.transact(() => { for (let at = 999; at > 0; at -= every) run.delete(at, 1); });
    return Y.encodeStateAsUpdate(other, vector);
  };
  assert.ok(takes(deletions(500)));
  assert.ok(!takes(deletions(2)));
});
