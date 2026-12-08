import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { closeDb } from '../src/lib/db.js';
import { writeDocument } from '../src/lib/document-writer.js';
import { documentRoutes } from '../src/routes/documents.js';
import { connectCollab, pollUntil, startCollabTestServer, tokenFor, type CollabTestServer } from './fixtures/collab-client.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';

let fx: DrivesFixture, server: CollabTestServer;
const src = 'https://finch.example.test/invented.png';
before(async () => { fx = await setupDrivesFixture('blind-nested-images', { routes: [{ path: '/api/documents', app: documentRoutes }] }); server = await startCollabTestServer(fx); });
after(async () => { await server?.close(); await fx?.teardown(); await closeDb(); });
function images(doc: Y.Doc): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  const visit = (node: any) => {
    if (node instanceof Y.XmlElement && node.nodeName === 'image') found.push(node);
    if (node instanceof Y.XmlFragment || node instanceof Y.XmlElement) node.toArray().forEach(visit);
  };
  visit(doc.getXmlFragment('default')); return found;
}
test('nested images converge quickly after src-only edits and adding fileId later; remote images survive', async (t) => {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const a = connectCollab({ url: server.url, documentId: id, token: await tokenFor(fx.people.member, fx.orgId) });
  const b = connectCollab({ url: server.url, documentId: id, token: await tokenFor(fx.people.member2, fx.orgId) });
  t.after(() => { a.destroy(); b.destroy(); });
  await a.waitSynced(); await b.waitSynced();
  a.ydoc.transact(() => {
    for (const path of [['bulletList', 'listItem'], ['table', 'tableRow', 'tableCell'], ['details', 'detailsContent']]) {
      const root = new Y.XmlElement(path[0]!); let parent = root;
      for (const name of path.slice(1)) { const child = new Y.XmlElement(name); parent.insert(0, [child]); parent = child; }
      const image = new Y.XmlElement('image'); image.setAttribute('src', src);
      parent.insert(0, [image]); a.ydoc.getXmlFragment('default').push([root]);
    }
  });
  await pollUntil(() => images(b.ydoc).length === 3, 'all external images reach the peer');
  assert.ok(images(b.ydoc).every(i => i.getAttribute('src') === src));
  // Change only fileId, after the src has already been synced.
  a.ydoc.transact(() => images(a.ydoc).slice(0, 2).forEach((i, n) => i.setAttribute('fileId', `invented-file-${n}`)));
  const clean = (doc: Y.Doc) => images(doc).length === 3 && images(doc).every(i => i.getAttribute('fileId') ? i.getAttribute('src') === undefined : i.getAttribute('src') === src);
  await pollUntil(() => clean(a.ydoc) && clean(b.ydoc), 'both clients clean nested file images', 2000);
  images(a.ydoc)[0]!.setAttribute('src', src); // existing image, attribute-only transaction
  await pollUntil(() => clean(a.ydoc) && clean(b.ydoc), 'attribute-only edit is cleaned', 2000);
  await pollUntil(async () => {
    const row = (await fx.client.query('SELECT ydoc_state FROM documents WHERE id=$1', [id])).rows[0];
    if (!row.ydoc_state) return false;
    const stored = new Y.Doc();
    try { Y.applyUpdate(stored, row.ydoc_state); return clean(stored); } finally { stored.destroy(); }
  }, 'stored nested state is clean', 15000);
});

test('writeDocument and restoring an older version retain image ids and external sources without leaking file sources', async () => {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  await writeDocument({ documentId: id, orgId: fx.orgId, actor: { kind: 'user', userId: fx.people.member }, reason: 'import',
    mutate(doc) {
      for (const fileId of ['invented-writer-file', null]) {
        const image = new Y.XmlElement('image');
        image.setAttribute('src', src);
        if (fileId) image.setAttribute('fileId', fileId);
        doc.getXmlFragment('default').push([image]);
      }
    } });
  async function stored() {
    const row = (await fx.client.query('SELECT ydoc_state FROM documents WHERE id=$1', [id])).rows[0];
    const doc = new Y.Doc(); Y.applyUpdate(doc, row.ydoc_state);
    try { return images(doc).map(i => i.getAttributes()); } finally { doc.destroy(); }
  }
  const attrs = await stored();
  assert.equal(attrs.find(i => i.fileId)?.src, undefined);
  assert.equal(attrs.find(i => !i.fileId)?.src, src);
  const response = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/versions`, { name: 'Invented older image snapshot' });
  const body = await response.json() as any;
  assert.equal(response.status, 201, JSON.stringify(body));
  const versionId = body.version.id;
  // Reproduce a pre-hardening version, without going through a normalizer.
  const older = { type: 'doc', content: [
    { type: 'image', attrs: { fileId: 'invented-writer-file', src } },
    { type: 'image', attrs: { src } },
  ] };
  await fx.client.query('UPDATE document_versions SET content_json=$2::jsonb WHERE id=$1', [versionId, JSON.stringify(older)]);
  const read = await fx.request(fx.people.member2, 'GET', `/api/documents/${id}/versions/${versionId}`);
  const version = await read.json() as any;
  assert.equal(read.status, 200, JSON.stringify(version));
  const serialized = JSON.stringify(version);
  assert.ok(serialized.includes('invented-writer-file'));
  let checked = 0;
  function checkVersion(node: any) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'image') {
      checked++;
      assert.equal(node.attrs.src ?? undefined, node.attrs.fileId ? undefined : src, 'version reads preserve only external sources');
    }
    Object.values(node).forEach(value => { if (value && typeof value === 'object') checkVersion(value); });
  }
  checkVersion(version);
  assert.equal(checked, 2);
  const restore = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/versions/${versionId}/restore`);
  assert.equal(restore.status, 200, await restore.text());
  const restored = await stored();
  assert.equal(restored.find(i => i.fileId)?.src, undefined);
  assert.equal(restored.find(i => !i.fileId)?.src, src);
});

test('300 keystrokes in 3000 blocks reach a live peer within a rough latency budget', async (t) => {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, json: { type: 'doc', content: Array.from({ length: 3000 }, (_, i) =>
    ({ type: 'paragraph', content: [{ type: 'text', text: `Invented survey block ${i}.` }] })) } });
  const a = connectCollab({ url: server.url, documentId: id, token: await tokenFor(fx.people.member, fx.orgId) });
  const b = connectCollab({ url: server.url, documentId: id, token: await tokenFor(fx.people.member2, fx.orgId) });
  t.after(() => { a.destroy(); b.destroy(); });
  await a.waitSynced(); await b.waitSynced();
  const paragraph = a.ydoc.getXmlFragment('default').get(0) as Y.XmlElement;
  const text = paragraph.get(0) as Y.XmlText;
  const started = performance.now();
  for (let i = 0; i < 300; i++) text.insert(text.length, 'x');
  const localMs = performance.now() - started;
  await pollUntil(() => ((b.ydoc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).toString().endsWith('x'.repeat(300)), 'all keystrokes reach peer', 5000);
  t.diagnostic(`3000 blocks, 300 keystrokes: local=${localMs.toFixed(0)}ms, peer=${(performance.now() - started).toFixed(0)}ms`);
  assert.ok(localMs < 3000, `local typing took ${localMs}ms`);
});
