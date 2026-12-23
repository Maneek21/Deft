/**
 * Embeds through the API and live editing: only a well-formed reference is
 * stored, whoever sends it; only someone who may edit can add one; readers,
 * copies, versions and exports get it as the document's access allows.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import * as Y from 'yjs';
import { closeDb } from '../src/lib/db.js';
import { readDocumentForAgent } from '../src/lib/agent-document-tools.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = safeTestDatabaseUrl();
const opts = { skip: !enabled && 'Requires disposable DEFT_TEST_DATABASE_URL' };
let fx: DrivesFixture;
let server: CollabTestServer;

const VIDEO = 'dQw4w9WgXcQ';
const GOOD = `deft-embed:youtube/${VIDEO}/90`;
const LINK = `https://www.youtube.com/watch?v=${VIDEO}&t=90s`;
const BAD = 'deft-embed:youtube/https://invented-host.example.test/x';
const image = (src: string, alt: string) => ({ type: 'image', attrs: { src, alt, title: 'https://invented-host.example.test/pasted' } });
const content = () => ({ type: 'doc', content: [image(GOOD, 'Demo'), image(BAD, 'Bad')] });

before(async () => {
  if (!enabled) return;
  fx = await setupDrivesFixture('document-embeds', { routes: [{ path: '/api/documents', app: documentRoutes }] });
  server = await startCollabTestServer(fx);
});

after(async () => {
  await server?.close();
  if (fx) await fx.teardown();
  await closeDb();
});

const images = (json: any) => json.content.filter((node: any) => node.type === 'image').map((node: any) => [node.attrs.src, node.attrs.alt]);
async function body(res: Response, status: number): Promise<any> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text);
}

test('a created document, its version and its copy keep the good reference and never the bad one', opts, async () => {
  const { member, member2 } = fx.people;
  const doc = (await body(await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Page', json: content() }), 201)).document.id;
  const read = await body(await fx.request(member2, 'GET', `/api/documents/${doc}?content=1`), 200);
  assert.deepEqual(images(read.document.content_json), [[GOOD, 'Demo'], [null, 'Bad']]);
  assert.doesNotMatch(JSON.stringify(read), /invented-host/);

  const named = await body(await fx.request(member, 'POST', `/api/documents/${doc}/versions`, { name: 'One' }), 201);
  const version = await body(await fx.request(member2, 'GET', `/api/documents/${doc}/versions/${named.version.id}`), 200);
  assert.deepEqual(images(version.version.content_json), [[GOOD, 'Demo'], [null, 'Bad']]);

  const copy = (await body(await fx.request(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, template: { document_id: doc } }), 201)).document.id;
  const copied = await body(await fx.request(member, 'GET', `/api/documents/${copy}?content=1`), 200);
  assert.deepEqual(images(copied.document.content_json), [[GOOD, 'Demo']]);

  const exported = await fx.request(member2, 'GET', `/api/documents/${doc}/export?format=markdown`);
  assert.equal(exported.status, 200);
  assert.ok((await exported.text()).includes(`[Demo](${LINK})`));
  const forAgent = await readDocumentForAgent(fx.orgId, member2, doc);
  assert.ok(JSON.stringify(forAgent).includes(`[Demo](${LINK})`));
  assert.doesNotMatch(JSON.stringify(forAgent), /deft-embed|<iframe/);
});

test('live editing keeps a good reference and takes a bad one out for everyone', opts, async (t) => {
  const { member, member2 } = fx.people;
  const doc = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Live page' });
  const writer = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member, fx.orgId) });
  t.after(() => writer.destroy());
  await writer.waitSynced();
  writer.ydoc.transact(() => {
    writer.ydoc.getXmlFragment('default').insert(0, content().content.map((node) => {
      const element = new Y.XmlElement('image');
      for (const [name, value] of Object.entries(node.attrs)) element.setAttribute(name, value);
      return element;
    }));
  });
  const reader = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member2, fx.orgId) });
  t.after(() => reader.destroy());
  await reader.waitSynced();
  const live = () => reader.ydoc.getXmlFragment('default').toArray()
    .filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'image')
    .map((node) => [node.getAttribute('src'), node.getAttribute('alt'), node.getAttribute('title')]);
  await pollUntil(() => JSON.stringify(live()) === JSON.stringify([[GOOD, 'Demo', undefined], [undefined, 'Bad', undefined]]), 'the reader has only the good one', 15000);
  await pollUntil(async () => {
    const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [doc]);
    return JSON.stringify(images(row.content_json)) === JSON.stringify([[GOOD, 'Demo'], [null, 'Bad']]);
  }, 'it is stored', 15000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json, content_text FROM documents WHERE id = $1', [doc]);
  assert.doesNotMatch(row.json, /invented-host/);
  assert.ok(row.content_text.includes(`Demo: ${LINK}`));
});

test('only someone who may edit adds one, and only someone who may open the document reads it', opts, async (t) => {
  const { owner, admin, member, member2, guest, agentUser, outsider } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Closed' });
  await fx.addDriveMember(drive, { user: member }, 'full');
  const gone = await fx.addPerson({ active: false });
  await fx.addDriveMember(drive, { user: gone }, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, title: 'Closed page', json: { type: 'doc', content: [image(GOOD, 'Demo')] } });
  await fx.share(doc, { user: member2 }, 'view');
  await fx.share(doc, { user: guest }, 'view');

  for (const id of [member, member2, guest]) {
    const read = await body(await fx.request(id, 'GET', `/api/documents/${doc}?content=1`), 200);
    assert.deepEqual(images(read.document.content_json), [[GOOD, 'Demo']]);
  }
  for (const id of [owner, admin, agentUser, outsider]) {
    assert.equal((await fx.request(id, 'GET', `/api/documents/${doc}?content=1`)).status, 404);
    assert.equal((await fx.request(id, 'GET', `/api/documents/${doc}/export?format=markdown`)).status, 404);
  }
  assert.ok((await fx.request(gone, 'GET', `/api/documents/${doc}?content=1`)).status >= 400);

  // A viewer's own update to the live document is not taken.
  for (const id of [member2, guest]) {
    const viewer = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(id, fx.orgId) });
    t.after(() => viewer.destroy());
    await viewer.waitSynced();
    const element = new Y.XmlElement('image');
    element.setAttribute('src', `deft-embed:youtube/${VIDEO}`);
    element.setAttribute('alt', 'Added by a viewer');
    viewer.ydoc.getXmlFragment('default').push([element]);
  }
  const editor = connectCollab({ url: server.url, documentId: doc, token: await tokenFor(member, fx.orgId) });
  t.after(() => editor.destroy());
  await editor.waitSynced();
  editor.typeText('typed by the editor');
  await pollUntil(async () => {
    const { rows: [row] } = await fx.client.query('SELECT content_text FROM documents WHERE id = $1', [doc]);
    return row.content_text.includes('typed by the editor');
  }, 'the editor is stored', 15000);
  const { rows: [row] } = await fx.client.query('SELECT content_json::text AS json FROM documents WHERE id = $1', [doc]);
  assert.doesNotMatch(row.json, /Added by a viewer/);
});
