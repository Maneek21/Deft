/**
 * An image of a Deft file never hands a stored `src` to another reader.
 *
 * A writer can send an image with both a `fileId` and a `src` (REST, MCP or
 * live editing). The one normaliser (withoutFileImageSources, @deft/doc-schema)
 * drops the `src` on every write, so what other people read carries only the
 * file id: the document JSON, a named version, a copy made from the document,
 * the old notes client's HTML, and the live document other editors sync.
 * All names, files and URLs here are invented.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import { closeDb } from '../src/lib/db.js';
import { dailyNoteRoutes } from '../src/routes/daily-notes.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = safeTestDatabaseUrl();
const opts = { skip: !enabled && 'Requires disposable DEFT_TEST_DATABASE_URL' };
let fx: DrivesFixture;
let server: CollabTestServer;

const fileId = randomUUID();
const outsideSrc = 'https://invented-image-host.example.test/pixel.png?token=invented-token-5521';
const imageDoc = () => ({ type: 'doc', content: [{ type: 'image', attrs: { fileId, src: outsideSrc, alt: 'Invented chart' } }] });

before(async () => {
  if (!enabled) return;
  fx = await setupDrivesFixture('image-src-readers', {
    routes: [{ path: '/api/documents', app: documentRoutes }, { path: '/api/daily-notes', app: dailyNoteRoutes }],
  });
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key)
    VALUES ($1, $2, $3, 'invented-chart.png', 'image/png', 1, 'invented-chart-key')`, [fileId, fx.orgId, fx.people.member]);
  server = await startCollabTestServer(fx);
});

after(async () => {
  await server?.close();
  if (fx) {
    await fx.client.query('DELETE FROM note_document_map WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM notes WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM document_attachments WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM files WHERE id = $1 AND org_id = $2', [fileId, fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

/** The text names the file and carries none of the writer's URL. */
function assertNoSource(text: string, where: string) {
  assert.ok(text.includes(fileId), `${where}: the image keeps its file id`);
  assert.doesNotMatch(text, /invented-image-host|invented-token|https?:\/\//, `${where}: no stored src reaches the reader`);
}

/** Links the file to a document, as an upload into it does; a copy keeps only images its source links. */
async function attach(documentId: string) {
  await fx.client.query('INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current, added_by) VALUES ($1, $2, $3, $4, true, $5)',
    [randomUUID(), fx.orgId, documentId, fileId, fx.people.member]);
}

async function readAs(userId: string, path: string): Promise<string> {
  const res = await fx.request(userId, 'GET', path);
  const text = await res.text();
  assert.equal(res.status, 200, `${path}: ${text}`);
  return text;
}

test('a document written with src beside fileId reads without it: JSON, named version and copy', opts, async () => {
  const { member, member2 } = fx.people;
  const created = await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Invented chart page', json: imageDoc() });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 201, JSON.stringify(createdBody));
  const doc: string = createdBody.document.id;

  assertNoSource(await readAs(member2, `/api/documents/${doc}?content=1`), 'document JSON, another member');
  const { rows: [stored] } = await fx.client.query('SELECT content_json::text AS json, ydoc_state FROM documents WHERE id = $1', [doc]);
  assertNoSource(stored.json, 'stored content_json');
  if (stored.ydoc_state) {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, new Uint8Array(stored.ydoc_state));
    assert.doesNotMatch(ydoc.getXmlFragment('default').toString(), /invented-image-host/, 'stored live state');
    ydoc.destroy();
  }

  const named = await fx.request(member, 'POST', `/api/documents/${doc}/versions`, { name: 'Invented snapshot' });
  const namedBody = await named.json() as any;
  assert.equal(named.status, 201, JSON.stringify(namedBody));
  assertNoSource(await readAs(member2, `/api/documents/${doc}/versions/${namedBody.version.id}`), 'version read, another member');

  await attach(doc);
  const copied = await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: doc } });
  const copiedBody = await copied.json() as any;
  assert.equal(copied.status, 201, JSON.stringify(copiedBody));
  assertNoSource(await readAs(member2, `/api/documents/${copiedBody.document.id}?content=1`), 'copy of the document');
});

test('a copy drops a src that an older row still stores beside fileId', opts, async () => {
  const { member, member2 } = fx.people;
  const clean = { type: 'doc', content: [{ type: 'image', attrs: { fileId, alt: 'Invented chart' } }] };
  const created = await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Invented older page', json: clean });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 201, JSON.stringify(createdBody));
  const source: string = createdBody.document.id;
  await attach(source);
  // The stored JSON as content saved before the normaliser was: the src written straight into the row.
  await fx.client.query('UPDATE documents SET content_json = $2::jsonb, ydoc_state = NULL WHERE id = $1', [source, JSON.stringify(imageDoc())]);
  const { rows: [older] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [source]);
  assert.match(older.json, /invented-image-host/, 'the older row holds the src');
  const copied = await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: source } });
  const body = await copied.json() as any;
  assert.equal(copied.status, 201, JSON.stringify(body));
  assertNoSource(await readAs(member2, `/api/documents/${body.document.id}?content=1`), 'copy of an older row');
});

test('the old notes client HTML for a moved note carries the file id and no src', opts, async () => {
  const { member, member2 } = fx.people;
  const personal = await fx.insertDrive({ kind: 'personal', ownerUserId: member, name: 'My drive' });
  // An older row as stored, src and all, so the HTML rule itself is what is tested.
  const documentId = await fx.insertDocument({ driveId: personal, title: 'Invented moved note', json: imageDoc() });
  await fx.share(documentId, { user: member2 }, 'view');
  const noteId = randomUUID();
  await fx.client.query(`INSERT INTO notes (id, org_id, user_id, title, content, visibility) VALUES ($1, $2, $3, 'Invented moved note', '<p>old</p>', 'private')`,
    [noteId, fx.orgId, member]);
  await fx.client.query(`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id) VALUES ($1, $2, 'note', $3, 'document', $4)`,
    [randomUUID(), fx.orgId, noteId, documentId]);

  const text = await readAs(member2, `/api/daily-notes/${noteId}`);
  const html: string = JSON.parse(text).content;
  assert.match(html, new RegExp(`data-file-id="${fileId}"`), 'the image names its file');
  assert.doesNotMatch(html, /\ssrc=|invented-image-host|invented-token/, 'no src in the HTML');
});

test('a src a live client puts beside fileId is removed from the live document other editors sync', opts, async (t) => {
  const { member, member2 } = fx.people;
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Invented live page' });
  const writer = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member, fx.orgId) });
  t.after(() => writer.destroy());
  await writer.waitSynced();
  // Raw Yjs, as a client could send it: no conversion of ours runs on it.
  writer.ydoc.transact(() => {
    const image = new Y.XmlElement('image');
    image.setAttribute('fileId', fileId);
    image.setAttribute('src', outsideSrc);
    image.setAttribute('alt', 'Invented chart');
    writer.ydoc.getXmlFragment('default').insert(0, [image]);
  });

  const reader = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member2, fx.orgId) });
  t.after(() => reader.destroy());
  await reader.waitSynced();
  const imageOf = (ydoc: Y.Doc) => ydoc.getXmlFragment('default').toArray()
    .find((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'image');
  await pollUntil(() => {
    const image = imageOf(reader.ydoc);
    return image?.getAttribute('fileId') === fileId && image.getAttribute('src') === undefined;
  }, 'the reader holds the image without src', 15000);
  await pollUntil(() => imageOf(writer.ydoc)?.getAttribute('src') === undefined, 'the writer loses the src too', 15000);
  await pollUntil(async () => {
    const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
    return row.json.includes(fileId);
  }, 'the image is stored', 15000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
  assertNoSource(row.json, 'stored content_json after live editing');
  assertNoSource(await readAs(member2, `/api/documents/${doc}?content=1`), 'document JSON after live editing');

  // Review round 1: a second edit right after a derived save (inside the derive throttle) sets the src again on the
  // image that is already there. The stored live state must never hold it, and no reader keeps it.
  const marker = `invented-marker-${randomUUID().slice(0, 8)}`;
  writer.ydoc.transact(() => {
    imageOf(writer.ydoc)!.setAttribute('src', outsideSrc);
    writer.typeText(marker);
  });
  await pollUntil(async () => {
    const state = await storedLiveState(doc);
    return state.includes(marker);
  }, 'the second edit is stored', 20000);
  assert.doesNotMatch(await storedLiveState(doc), /invented-image-host/, 'the stored live state never holds the src');
  await pollUntil(() => imageOf(reader.ydoc)?.getAttribute('src') === undefined && imageOf(writer.ydoc)?.getAttribute('src') === undefined,
    'both editors lose the second src', 15000);
});

/** The document's stored Yjs state, as XML text ('' when none). */
async function storedLiveState(documentId: string): Promise<string> {
  const { rows: [row] } = await fx.client.query('SELECT ydoc_state FROM documents WHERE id = $1', [documentId]);
  if (!row?.ydoc_state) return '';
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, new Uint8Array(row.ydoc_state));
    return ydoc.getXmlFragment('default').toString();
  } finally {
    ydoc.destroy();
  }
}

test('stored live state that already holds a src beside fileId is cleaned when the document loads', opts, async (t) => {
  const { member2 } = fx.people;
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Invented older live page' });
  // Live state as a store could have left it before this fix: the image with its src, written straight into the row.
  const older = new Y.Doc();
  const image = new Y.XmlElement('image');
  image.setAttribute('fileId', fileId);
  image.setAttribute('src', outsideSrc);
  older.getXmlFragment('default').insert(0, [image]);
  await fx.client.query('UPDATE documents SET ydoc_state = $2 WHERE id = $1', [doc, Buffer.from(Y.encodeStateAsUpdate(older))]);
  older.destroy();
  assert.match(await storedLiveState(doc), /invented-image-host/, 'the stored state holds the src to begin with');

  const reader = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member2, fx.orgId) });
  t.after(() => reader.destroy());
  await reader.waitSynced();
  const loaded = reader.ydoc.getXmlFragment('default').toArray()
    .find((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'image');
  assert.equal(loaded?.getAttribute('fileId'), fileId, 'the reader has the image');
  assert.equal(loaded?.getAttribute('src'), undefined, 'the reader never receives the src');
  await pollUntil(async () => !(await storedLiveState(doc)).includes('invented-image-host'), 'the cleaned state is stored', 20000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
  assertNoSource(row.json, 'derived content_json after the load');
});
