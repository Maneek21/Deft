/**
 * Where a comment sits is read from the ids alone: the top-level blocks of a
 * document, the rows and columns of a spreadsheet. The answers are the ones a
 * full read gives (liveDocumentState, readCurrentSheet), open or closed, and
 * no text or cell is read and the live copy isn't changed.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-comment-targets-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import * as Y from 'yjs';
import { ensureBlockIds, jsonToYDoc } from '@deft/doc-schema';
import { cellKey, SHEET_YDOC_KEYS } from '@deft/sheet-schema';
import { topLevelBlockIds } from '../src/collab/block-ids.js';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { deriveContent, writeStore } from '../src/collab/persistence.js';
import { collabStateForTest } from '../src/collab/server.js';
import { liveDocumentState } from '../src/lib/agent-document-write-tools.js';
import { closeDb, db } from '../src/lib/db.js';
import { resolveSheetCommentA1Target } from '../src/lib/sheet-agent-tools.js';
import { readCurrentSheet, readCurrentSheetAxes } from '../src/lib/sheets.js';
import { documentCommentRoutes } from '../src/routes/document-comments.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture;
let srv: CollabTestServer;
let restoreLimits: (() => void) | undefined;
const sheetsFlag = process.env.DEFT_SHEETS_ENABLED;

before(async () => {
  if (skip) return;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  fx = await setupDrivesFixture('comment-targets', { routes: [
    { path: '/api/documents/:id/comments', app: documentCommentRoutes }, { path: '/api/documents', app: documentRoutes },
  ] });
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

type Listed = { block_id: string | null; orphaned: boolean; anchor: { label?: string } | null };
const say = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function list(documentId: string): Promise<Listed[]> {
  const res = await fx.request(fx.people.member, 'GET', `/api/documents/${documentId}/comments`);
  assert.equal(res.status, 200);
  return await res.json() as Listed[];
}

async function comment(documentId: string, target: object): Promise<number> {
  return (await fx.request(fx.people.member, 'POST', `/api/documents/${documentId}/comments`, { ...target, body_json: say('A note') })).status;
}

async function open(documentId: string) {
  const client = connectCollab({ url: srv.url, documentId, token: await tokenFor(fx.people.member, fx.orgId) });
  await client.waitSynced();
  return client;
}

/** What `work` reads of any document: runs of text, and walks over a map (a sheet's cells are one). */
async function contentReads(t: TestContext, work: () => Promise<void>): Promise<number> {
  const mocks = [t.mock.method(Y.Text.prototype, 'toDelta'), t.mock.method(Y.Map.prototype, 'forEach')];
  await work();
  const reads = mocks.reduce((sum, mock) => sum + mock.mock.callCount(), 0);
  for (const mock of mocks) mock.mock.restore();
  return reads;
}

const element = (name: string, attrs: Record<string, unknown> = {}, ...children: Array<Y.XmlElement | Y.XmlText>) => {
  const node = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value as string);
  node.insert(0, children);
  return node;
};
const inFragment = (...nodes: Array<Y.XmlElement | Y.XmlText>) => {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').push(nodes);
  return doc;
};
const formatted = (attributes: object) => {
  const text = new Y.XmlText('plain');
  text.insert(5, ' marked', attributes);
  return text;
};

test('block ids read from the tree are the ids a derive gives, and what a derive would replace or refuse is left to it', () => {
  const full = jsonToYDoc(ensureBlockIds({ type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
    { type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com' } }], text: 'bold' },
      { type: 'hardBreak' }, { type: 'nativeMention', attrs: { kind: 'person', id: 'someone' } }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }] },
    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph' }] }] }] },
    { type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] }, { type: 'horizontalRule' },
  ] }));
  const before = Y.encodeStateAsUpdate(full);
  const ids = topLevelBlockIds(full);
  assert.deepEqual(Y.encodeStateAsUpdate(full), before, 'nothing was changed');
  assert.equal(ids?.size, 6);
  assert.deepEqual([...ids!], deriveContent(full).json.content!.map((node) => node.attrs!.id));

  // A block typed a moment ago has no id: nothing can name the one a derive will give it.
  const fresh = inFragment(element('paragraph', { id: 'first' }, new Y.XmlText('a')), element('paragraph', {}, new Y.XmlText('b')), element('paragraph', { id: 'third' }));
  assert.deepEqual([...topLevelBlockIds(fresh)!], ['first', 'third']);
  const derived = deriveContent(fresh).json.content!.map((node) => node.attrs!.id);
  assert.deepEqual([derived[0], derived[2]], ['first', 'third']);

  // Marks that were taken off again, and deleted text, count for nothing.
  const cleared = formatted({ bold: {} });
  const plain = inFragment(element('paragraph', { id: 'a' }, cleared));
  cleared.format(0, cleared.length, { bold: null });
  cleared.delete(0, 3);
  assert.deepEqual([...topLevelBlockIds(plain)!], ['a']);

  const p = (id: string) => element('paragraph', { id });
  for (const [what, doc] of Object.entries({
    'an empty document': new Y.Doc(),
    'a repeated id': inFragment(p('same'), p('same')),
    'an id a nested block holds first': inFragment(element('blockquote', { id: 'q' }, p('same')), p('same')),
    'an invalid id': inFragment(p('has space')),
    'an unknown block': inFragment(p('a'), element('gallery', { id: 'g' })),
    'an unknown block inside another': inFragment(element('blockquote', { id: 'q' }, element('gallery'))),
    'an unknown mark': inFragment(element('paragraph', { id: 'a' }, formatted({ sparkle: {} }))),
    'text beside the blocks': inFragment(p('a'), new Y.XmlText('loose')),
    'a node called text': inFragment(element('paragraph', { id: 'a' }, element('text'))),
    'something else inside a text': (() => { const text = new Y.XmlText('a'); text.insertEmbed(1, { image: 'x' }); return inFragment(element('paragraph', { id: 'a' }, text)); })(),
  })) assert.equal(topLevelBlockIds(doc), null, what);
});

test('the comments of an open document say which blocks are gone, without reading its text', { skip }, async (t) => {
  const [kept, removed] = [randomUUID(), randomUUID()];
  const block = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Open', json: { type: 'doc', content: [block(kept, 'one'), block(removed, 'two')] } });
  const client = await open(doc);
  try {
    assert.equal(await contentReads(t, async () => { assert.deepEqual(await list(doc), []); }), 0);
    const encoded = collabStateForTest().encodedBytes(doc);
    assert.equal(await contentReads(t, async () => {
      assert.equal(await comment(doc, { block_id: kept }), 201);
      assert.equal(await comment(doc, { block_id: removed }), 201);
      assert.equal(await comment(doc, { block_id: 'elsewhere' }), 400);
      assert.deepEqual((await list(doc)).map((thread) => thread.orphaned), [false, false]);
    }), 0);
    assert.equal(collabStateForTest().encodedBytes(doc), encoded, 'the live copy is as it was');
    client.ydoc.getXmlFragment('default').delete(1, 1);
    await pollUntil(() => !client.provider.hasUnsyncedChanges, 'the deletion arrives');
    const threads = await list(doc);
    const { blockIds } = (await liveDocumentState(fx.orgId, doc))!;
    assert.deepEqual(threads.map((thread) => thread.orphaned), [false, true]);
    assert.deepEqual(threads.map((thread) => !blockIds.includes(thread.block_id!)), [false, true]);

    // Emptied: a comment can sit on the paragraph an empty document reads as.
    client.ydoc.getXmlFragment('default').delete(0, 1);
    await pollUntil(() => !client.provider.hasUnsyncedChanges, 'the second deletion arrives');
    const [empty] = (await liveDocumentState(fx.orgId, doc))!.blockIds;
    assert.equal(await comment(doc, { block_id: empty }), 201);
    assert.deepEqual((await list(doc)).map((thread) => thread.orphaned), [true, true, false]);
  } finally {
    client.destroy();
  }
  await collabStateForTest().unloadIdle(5_000);
  assert.deepEqual((await list(doc)).map((thread) => thread.orphaned), [true, true, false], 'the same once it is closed');
});

test('the comments of a spreadsheet follow its rows and columns without reading a cell, open, closed and with a newer stored state', { skip }, async (t) => {
  const created = await fx.request(fx.people.member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, kind: 'spreadsheet', title: 'Open sheet' });
  assert.equal(created.status, 201);
  const { document: { id: doc } } = await created.json() as { document: { id: string } };
  const same = async () => {
    const { snapshot } = (await readCurrentSheet(fx.orgId, doc))!;
    assert.deepEqual(await readCurrentSheetAxes(fx.orgId, doc), { rows: snapshot.rows, cols: snapshot.cols });
  };
  await same();
  const client = await open(doc);
  const rowIds = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
  const rows = rowIds.toArray();
  const cols = client.ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray();
  const cells = client.ydoc.getMap(SHEET_YDOC_KEYS.cells);
  const settled = () => pollUntil(() => !client.provider.hasUnsyncedChanges, 'the server takes the edits');
  const range = (from: number, to: number) => ({
    block_id: cellKey(rows[from]!, cols[0]!),
    anchor: { kind: 'sheet_range', startRowId: rows[from], endRowId: rows[to], startColId: cols[0], endColId: cols[1] },
  });
  try {
    // An edit, stored: the server has nothing left to check or store while the reads are counted.
    cells.set(cellKey(rows[0]!, cols[0]!), 7);
    await pollUntil(async () => {
      const { rows: [row] } = await fx.client.query(`SELECT d.revision > 0 AND s.computed_revision = d.revision AS stored
        FROM documents d JOIN document_spreadsheets s ON s.document_id = d.id WHERE d.id = $1`, [doc]);
      return (row as { stored: boolean }).stored;
    }, 'the edit is stored', 10_000);
    assert.equal(await contentReads(t, async () => {
      assert.deepEqual(await list(doc), []);
      assert.equal(await comment(doc, range(1, 2)), 201);
      assert.equal(await comment(doc, range(4, 4)), 201);
      assert.equal(await comment(doc, { block_id: cellKey(rows[5]!, cols[2]!) }), 201);
      assert.equal(await comment(doc, { block_id: 'rNOPE:cNOPE' }), 400);
      assert.equal((await resolveSheetCommentA1Target(fx.orgId, doc, 'B3'))?.blockId, cellKey(rows[2]!, cols[1]!));
      assert.deepEqual((await list(doc)).map((thread) => [thread.orphaned, thread.anchor?.label]), [[false, 'A2:B3'], [false, 'A5:B5'], [false, 'C6']]);
    }), 0);
    // A row added above moves the labels. A row marked deleted counts as gone, though its id is still in the list.
    client.ydoc.transact(() => {
      rowIds.insert(0, ['rAdded']);
      client.ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(rows[4]!, true);
    });
    await settled();
    await same();
    assert.deepEqual((await list(doc)).map((thread) => [thread.orphaned, thread.anchor?.label]), [[false, 'A3:B4'], [true, 'A5:B5'], [false, 'C6']]);
  } finally {
    client.destroy();
  }
  await collabStateForTest().unloadIdle(5_000);
  await same();
  const closed = await list(doc);

  // A state stored without its derived copies: the snapshot is behind.
  const newer = new Y.Doc();
  const { rows: [row] } = await fx.client.query('SELECT ydoc_state FROM document_spreadsheets WHERE document_id = $1', [doc]);
  Y.applyUpdate(newer, new Uint8Array((row as { ydoc_state: Buffer }).ydoc_state));
  newer.getMap(SHEET_YDOC_KEYS.deletedRows).set(rows[1]!, true);
  newer.getMap(SHEET_YDOC_KEYS.deletedRows).set(rows[2]!, true);
  await writeStore(db, { documentId: doc, orgId: fx.orgId, kind: 'spreadsheet', state: Y.encodeStateAsUpdate(newer), derived: null, editedBy: null, editedAt: null });
  await same();
  assert.deepEqual(closed.map((thread) => thread.orphaned), [false, true, false]);
  assert.deepEqual((await list(doc)).map((thread) => thread.orphaned), [true, true, false]);

  // Switched off, a sheet's comments are not found, also when it has none.
  process.env.DEFT_SHEETS_ENABLED = 'false';
  try {
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/documents/${doc}/comments`)).status, 404);
    assert.equal(await readCurrentSheetAxes(fx.orgId, doc), null);
  } finally {
    process.env.DEFT_SHEETS_ENABLED = 'true';
  }
  assert.equal(await readCurrentSheetAxes(randomUUID(), doc), null, 'nothing for another workspace');
});
