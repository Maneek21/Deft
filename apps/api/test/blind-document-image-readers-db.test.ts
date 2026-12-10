import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { documentRoutes } from '../src/routes/documents.js';
import { closeDb } from '../src/lib/db.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
let fx: DrivesFixture;
const src = 'https://invented.example.test/image?token=invented-private-token';
const fileId = randomUUID();
const json = { type: 'doc', content: [{ type: 'image', attrs: { fileId, src } }] };
before(async () => { fx = await setupDrivesFixture('blind-images', { routes: [{ path: '/api/documents', app: documentRoutes }] }); });
after(async () => { if (fx) await fx.teardown(); await closeDb(); });
test('DEFECT: GET content must redact a file image source already present in an older row', async () => {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, json });
  const response = await fx.request(fx.people.member2, 'GET', `/api/documents/${id}?content=1`);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  const image = body.document.content_json.content.find((n: any) => n.type === 'image');
  assert.equal(image.attrs.fileId, fileId);
  assert.ok(image.attrs.src == null, 'reader received the older file image src');
});
test('DEFECT: version read must redact sources saved before normalization existed', async () => {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId });
  const named = await fx.request(fx.people.member, 'POST', `/api/documents/${id}/versions`, { name: 'Invented historical version' });
  assert.equal(named.status, 201);
  const { version } = await named.json() as any;
  await fx.client.query('UPDATE document_versions SET content_json = $2::jsonb WHERE id = $1', [version.id, JSON.stringify(json)]);
  const response = await fx.request(fx.people.member2, 'GET', `/api/documents/${id}/versions/${version.id}`);
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.version.content_json.content[0].attrs.fileId, fileId);
  assert.ok(body.version.content_json.content[0].attrs.src == null, 'version reader received the older file image src');
});
test('REST write strips file src while preserving an external-only image source', async () => {
  const response = await fx.request(fx.people.member, 'POST', '/api/documents', {
    drive_id: fx.workspaceDriveId, title: 'Invented mixed images',
    json: { type: 'doc', content: [...json.content, { type: 'image', attrs: { src } }] },
  });
  assert.equal(response.status, 201);
  const { document } = await response.json() as any;
  const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [document.id]);
  assert.ok(row.content_json.content[0].attrs.src == null);
  assert.equal(row.content_json.content[1].attrs.src, src);
});
