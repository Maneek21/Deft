/**
 * Links to a copy of a document (upgrade 0.3.0-preview.172.14), over HTTP with
 * the real session middleware and request gate.
 *
 * - Someone who may share the document and is not a guest previews, makes,
 *   updates, copies and turns off links; everyone else can't.
 * - A link shows the previewed copy to anyone who sends its token, with
 *   nothing of the workspace in it, and the images of that copy only.
 * - It stops when it is turned off or past its end, when the document is in
 *   the trash, when its maker may no longer share it, and when links are off
 *   for the workspace, always with the answer a wrong token gets. When its
 *   maker leaves: document-links-stay-http-db.test.ts.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-outside-links-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import { setCollabLimitsForTest } from '../src/collab/limits.js';
import { closeDb } from '../src/lib/db.js';
import { COPY_IMAGE_LIMITS } from '../src/lib/document-outside-links.js';
import { LINK_REFUSAL_MS, MAX_LIVE_FILE_LINKS, sweepEndedFileLinks } from '../src/lib/drive-file-links.js';
import { localFileStore } from '../src/lib/file-store.js';
import { _resetStorageSumsForTest, storageSums } from '../src/lib/storage-use.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { _setVolumeStatsForTest, _setWorkspaceLimitsForTest, DEFAULT_WORKSPACE_LIMITS } from '../src/lib/workspace-limits.js';
import { authMiddleware, authenticateWebRequest, releaseWebRequest } from '../src/middleware/auth.js';
import { createFileLinkRateLimits } from '../src/middleware/rate-limit.js';
import { installRequestGate, isPublicApiRequest } from '../src/middleware/request-gate.js';
import { auditRoutes } from '../src/routes/audit.js';
import { documentOutsideLinkRoutes } from '../src/routes/document-outside-links.js';
import { documentRoutes } from '../src/routes/documents.js';
import { createPublicFileLinkRoutes, driveFileLinkRoutes, fileLinkAdminRoutes } from '../src/routes/drive-file-links.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { memberRoutes } from '../src/routes/members.js';
import { hideDisabledSpreadsheetsMiddleware } from '../src/lib/sheets-flag.js';
import { fileServingRoutes } from '../src/routes/upload.js';
import { ALL_NODES } from '../../../packages/doc-schema/test/fixtures.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const GONE = { error: 'This link doesn’t work any more', code: 'LINK_NOT_WORKING' };
const ORIGIN = 'https://work.example.com';

function buildApp(limits = createFileLinkRateLimits({ addressLimit: 10_000, linkLimit: 10_000 }), refusalMs: number | null = 0) {
  const app = new Hono();
  // null: the time the server itself uses.
  app.route('/api/file-links', refusalMs === null
    ? createPublicFileLinkRoutes(limits) : createPublicFileLinkRoutes(limits, undefined, refusalMs));
  app.use('/api/*', authMiddleware);
  app.route('/api/drive-files', driveFileLinkRoutes);
  app.route('/api/drive-files', driveFileRoutes);
  app.route('/api/file-links', fileLinkAdminRoutes);
  app.use('/api/documents/:id/*', hideDisabledSpreadsheetsMiddleware);
  app.route('/api/documents/:id/outside-links', documentOutsideLinkRoutes);
  app.route('/api/documents', documentRoutes);
  app.route('/api/files', fileServingRoutes);
  app.route('/api/audit', auditRoutes);
  app.route('/api/members', memberRoutes);
  installRequestGate(app, { isPublic: isPublicApiRequest, authenticate: authenticateWebRequest, release: releaseWebRequest });
  return app;
}
const app = buildApp();

let fx: DrivesFixture;
const tokens = new Map<string, string>();
let viewer: string;
let editGuest: string;

async function signIn(userId: string, orgId = fx.orgId) {
  tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@links.test`, org_id: orgId })).accessToken);
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('document-links');
  viewer = await fx.addPerson();
  editGuest = await fx.addPerson({ role: 'guest' });
  for (const id of [fx.people.owner, fx.people.admin, fx.people.member, fx.people.member2, fx.people.guest, viewer, editGuest]) await signIn(id);
  await signIn(fx.people.outsider, fx.otherOrgId);
});

beforeEach(async () => {
  if (url) await fx.client.query('DELETE FROM drive_file_link_settings WHERE org_id = $1', [fx.orgId]);
});

after(async () => {
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['document_outside_links', 'document_attachments', 'drive_file_links', 'drive_file_link_settings', 'drive_file_versions', 'drive_files', 'attachment_derivatives', 'files', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const auth = (userId: string) => ({ Authorization: `Bearer ${tokens.get(userId)}` });
async function call(userId: string | null, method: string, path: string, body?: unknown, on = app): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { origin: ORIGIN, ...(userId ? auth(userId) : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await on.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

function png(width = 2, height = 2): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

async function addFile(documentId: string | null, name: string, bytes: Buffer, type = 'image/png'): Promise<string> {
  const id = randomUUID();
  const key = `${randomUUID()}-${name}`;
  await localFileStore.put(key, bytes);
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, detected_mime_type, size_bytes, storage_key, content_sha256, processing_status, attachment_kind)
    VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, 'ready', 'image')`,
  [id, fx.orgId, fx.people.member, name, type, bytes.byteLength, key, `sha256:${createHash('sha256').update(bytes).digest('hex')}`]);
  if (documentId) await fx.client.query('INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current) VALUES ($1, $2, $3, $4, true)', [randomUUID(), fx.orgId, documentId, id]);
  return id;
}

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
/** A private drive where member and member2 edit, viewer views and editGuest (a guest) edits, holding one document. */
async function driveWithDocument(content: unknown[] = [para('Hello outside')], title = 'Depot plan') {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Secret drive name' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  await fx.addDriveMember(driveId, { user: fx.people.member2 }, 'edit');
  await fx.addDriveMember(driveId, { user: viewer }, 'view');
  await fx.addDriveMember(driveId, { user: editGuest }, 'edit');
  const documentId = await fx.insertDocument({ driveId, title, json: { type: 'doc', content } as never });
  return { driveId, documentId, base: `/api/documents/${documentId}/outside-links` };
}
const setContent = (documentId: string, content: unknown[]) => fx.client.query('UPDATE documents SET content_json = $2::jsonb WHERE id = $1', [documentId, JSON.stringify({ type: 'doc', content })]);

async function preview(userId: string, base: string) {
  const res = await call(userId, 'POST', `${base}/preview`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}
async function makeLink(userId: string, base: string, days: unknown = 7) {
  const { fingerprint } = await preview(userId, base);
  const res = await call(userId, 'POST', base, { days, fingerprint });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { id: res.body.link.id as string, link: res.body.link, path: res.body.path as string, token: String(res.body.path).split('#')[1]! };
}
const open = (token: unknown, on = app) => call(null, 'POST', '/api/file-links/document', { token }, on);
const image = (token: unknown, number: unknown, on = app) => on.request('/api/file-links/document-image', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, image: number }),
});
async function assertGone(token: string, why: string) {
  const [opened, wrong, picture] = await Promise.all([open(token), open('A'.repeat(43)), image(token, 0)]);
  assert.equal(opened.status, 404, why);
  assert.deepEqual(opened.body, GONE, why);
  assert.deepEqual([...opened.headers].sort(), [...wrong.headers].sort(), why);
  assert.equal(picture.status, 404, why);
  assert.deepEqual(await picture.json(), GONE, why);
}

test('the preview is the page a link shows, and it is a copy: later changes don’t show', opts, async () => {
  const { base, documentId, driveId } = await driveWithDocument([para('Hello outside')], 'Depot plan é');
  const seen = await preview(fx.people.member, base);
  const { path, token, link } = await makeLink(fx.people.member, base);
  assert.match(path, /^\/d-shared#[A-Za-z0-9_-]{43}$/);
  const opened = await open(token);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get('cache-control'), 'private, no-store');
  const { rows: [org] } = await fx.client.query('SELECT name FROM orgs WHERE id = $1', [fx.orgId]);
  assert.deepEqual(opened.body, { ...seen.page, expires_at: link.expires_at });
  assert.deepEqual(opened.body, {
    workspace_name: org.name, title: 'Depot plan é', expires_at: link.expires_at,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello outside' }] }] },
  });
  for (const secret of [documentId, driveId, 'Secret drive name', fx.people.member, fx.orgId, link.id]) assert.ok(!JSON.stringify(opened.body).includes(secret), secret);

  await setContent(documentId, [para('Changed inside')]);
  await fx.client.query(`UPDATE documents SET title = 'New title' WHERE id = $1`, [documentId]);
  assert.deepEqual((await open(token)).body, opened.body);
});

test('the copy holds every block; what points into the workspace is left out and listed', opts, async () => {
  const other = await driveWithDocument([para('x')], 'Payroll 2027');
  const content = structuredClone(ALL_NODES.content!) as any[];
  const { base, documentId } = await driveWithDocument();
  const fileId = await addFile(documentId, 'roadmap.png', png(8, 6));
  const picture = content.find((node) => node.type === 'image');
  Object.assign(picture.attrs, { fileId, alt: 'roadmap.png', title: 'roadmap.png' });
  const mention = (kind: string, id: string) => ({ type: 'nativeMention', attrs: { kind, id } });
  content.push({ type: 'paragraph', content: [
    mention('person', fx.people.member2), mention('document', other.documentId), mention('task', 'task_9'),
    { type: 'text', text: 'Payroll 2027', marks: [{ type: 'link', attrs: { href: `/d/${other.documentId}` } }] },
    { type: 'text', text: ` see ${ORIGIN}/chat/space_9?message=m_9` },
  ] });
  await setContent(documentId, content);
  const seen = await preview(fx.people.member, base);
  assert.deepEqual(seen.left_out, [{ kind: 'task', count: 1 }, { kind: 'document', count: 2 }, { kind: 'task_view', count: 1 }, { kind: 'message', count: 1 }]);
  assert.deepEqual(seen.images, [fileId]);
  const { token } = await makeLink(fx.people.member, base);
  const text = JSON.stringify((await open(token)).body);
  assert.ok(text.includes('member2'));
  for (const secret of ['Payroll', other.documentId, 'task_9', 'space_9', 'm_9', ORIGIN, fileId, 'roadmap', fx.people.member2, 'proj_1', documentId]) assert.ok(!text.includes(secret), secret);
});

test('images: the copy’s own, by number, as pictures; anything else is left out', opts, async () => {
  const { base, documentId } = await driveWithDocument();
  const elsewhere = await driveWithDocument();
  const bytes = png(4, 3);
  const good = await addFile(documentId, 'site plan.png', bytes);
  const drawing = await addFile(documentId, 'drawing.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml');
  const page = await addFile(documentId, 'fake.png', Buffer.from('<html><script>alert(1)</script></html>'));
  const notHere = await addFile(elsewhere.documentId, 'other.png', png(5, 5));
  const loose = await addFile(null, 'loose.png', png(6, 6));
  await setContent(documentId, [good, drawing, page, notHere, loose, randomUUID(), good].map((fileId) => ({ type: 'image', attrs: { fileId, alt: 'Drawing' } })));
  const seen = await preview(fx.people.member, base);
  assert.deepEqual(seen.images, [good]);
  assert.deepEqual(seen.left_out, [{ kind: 'image', count: 5 }]);
  assert.deepEqual(seen.page.content.content.filter((node: any) => node.type === 'image').map((node: any) => node.attrs), Array(2).fill({ image: 0, width: 4, height: 3, alt: 'Drawing' }));

  const { token, id } = await makeLink(fx.people.member, base);
  const got = await image(token, 0);
  assert.equal(got.status, 200);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), bytes);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(got.headers.get('cache-control'), 'private, no-store');
  assert.match(got.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.ok(!got.headers.get('content-disposition')!.includes('site'), 'no file name');
  assert.equal((await image(token, 1)).status, 404);
  for (const number of [-1, 1.5, '0', null, 1e9, good]) assert.equal((await image(token, number)).status, 400, String(number));
  assert.equal((await fx.client.query('SELECT open_count FROM document_outside_links WHERE id = $1', [id])).rows[0].open_count, 0, 'an image is not an opening');

  await fx.client.query(`UPDATE files SET processing_status = 'blocked' WHERE id = $1`, [good]);
  assert.equal((await image(token, 0)).status, 404, 'blocked since');
  await fx.client.query(`UPDATE files SET processing_status = 'ready' WHERE id = $1`, [good]);
  const { rows: [file] } = await fx.client.query('SELECT storage_key FROM files WHERE id = $1', [good]);
  await localFileStore.put(file.storage_key, Buffer.concat([bytes, Buffer.from('<script>')]));
  assert.equal((await image(token, 0)).status, 404, 'other bytes than the copy’s');
});

test('a picture that Update the copy replaced while it was being opened is not sent', opts, async (t) => {
  for (const [what, bytes, sent] of [['another picture', png(9, 9), 404], ['the same picture', png(2, 2), 200]] as const) {
    const { base, documentId } = await driveWithDocument();
    const first = await addFile(documentId, 'a.png', png(2, 2));
    const second = await addFile(documentId, 'b.png', bytes);
    await setContent(documentId, [para('One'), { type: 'image', attrs: { fileId: first } }]);
    const { id, token } = await makeLink(fx.people.member, base);
    // The other text makes it another copy; for the same picture, the file stays too.
    await setContent(documentId, [para('Two'), { type: 'image', attrs: { fileId: sent === 200 ? first : second } }]);
    const { fingerprint } = await preview(fx.people.member, base);
    const openVerified = localFileStore.openVerified.bind(localFileStore);
    let updated = false;
    const opening = t.mock.method(localFileStore, 'openVerified', async (...args: Parameters<typeof openVerified>) => {
      const stream = await openVerified(...args);
      if (!updated) { updated = true; assert.equal((await call(fx.people.member, 'PUT', `${base}/${id}/copy`, { fingerprint })).status, 200); }
      return stream;
    });
    try {
      const got = await image(token, 0);
      assert.equal(updated, true);
      assert.equal(got.status, sent, what);
      if (sent === 404) assert.deepEqual(await got.json(), GONE); else await got.arrayBuffer();
    } finally { opening.mock.restore(); }
    // Asked again, it is the new copy's own.
    assert.deepEqual(Buffer.from(await (await image(token, 0)).arrayBuffer()), bytes);
  }
});

test('no more images than a copy holds', opts, async () => {
  const { base, documentId } = await driveWithDocument();
  const ids = [await addFile(documentId, 'a.png', png(2, 2)), await addFile(documentId, 'b.png', png(3, 3)), await addFile(documentId, 'c.png', png(40, 40))];
  await setContent(documentId, ids.map((fileId) => ({ type: 'image', attrs: { fileId } })));
  const before = { ...COPY_IMAGE_LIMITS };
  try {
    COPY_IMAGE_LIMITS.count = 2;
    assert.deepEqual((await preview(fx.people.member, base)).left_out, [{ kind: 'image', count: 1 }]);
    Object.assign(COPY_IMAGE_LIMITS, before, { bytes: 78 });
    assert.deepEqual((await preview(fx.people.member, base)).images, ids.slice(0, 2));
  } finally { Object.assign(COPY_IMAGE_LIMITS, before); }
});

test('only the copy that was seen is shared', opts, async () => {
  const { base, documentId } = await driveWithDocument();
  const { fingerprint } = await preview(fx.people.member, base);
  await setContent(documentId, [para('A line added since')]);
  const refused = await call(fx.people.member, 'POST', base, { days: 7, fingerprint });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'COPY_CHANGED');
  assert.equal((await fx.client.query('SELECT 1 FROM document_outside_links WHERE document_id = $1', [documentId])).rowCount, 0);
  for (const body of [{ days: 7 }, { days: 7, fingerprint: 'x' }, { days: 0, fingerprint }, { days: 91, fingerprint }, { days: '7', fingerprint }, { days: 7, fingerprint, extra: 1 }, null]) {
    const res = await call(fx.people.member, 'POST', base, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, 'VALIDATION_ERROR');
  }
  for (const days of [1, 7, 30, 90]) {
    const { link } = await makeLink(fx.people.member, base, days);
    assert.ok(Math.abs((Date.parse(link.expires_at) - Date.now()) / 86_400_000 - days) < 0.01);
  }
});

test('Update the copy puts the previewed copy in place; the address and the end stay', opts, async () => {
  const { base, documentId } = await driveWithDocument();
  const first = await addFile(documentId, 'a.png', png(2, 2));
  const second = await addFile(documentId, 'b.png', png(9, 9));
  await setContent(documentId, [para('One'), { type: 'image', attrs: { fileId: first } }]);
  const { id, token, link } = await makeLink(fx.people.member, base);
  await setContent(documentId, [para('Two'), { type: 'image', attrs: { fileId: second } }]);
  const stale = await call(fx.people.member, 'PUT', `${base}/${id}/copy`, { fingerprint: 'a'.repeat(64) });
  assert.equal(stale.body.code, 'COPY_CHANGED');
  assert.match(JSON.stringify((await open(token)).body), /One/);
  // The other editor may do it too.
  const { fingerprint } = await preview(fx.people.member2, base);
  assert.equal((await call(fx.people.member2, 'PUT', `${base}/${id}/copy`, { fingerprint })).status, 200);
  const opened = await open(token);
  assert.match(JSON.stringify(opened.body), /Two/);
  assert.equal(opened.body.expires_at, link.expires_at);
  assert.deepEqual(Buffer.from(await (await image(token, 0)).arrayBuffer()), png(9, 9));
  assert.equal((await fx.client.query('SELECT 1 FROM document_outside_link_images WHERE link_id = $1', [id])).rowCount, 1);
  assert.equal((await call(fx.people.member, 'PUT', `${base}/${randomUUID()}/copy`, { fingerprint })).status, 404);
  const { links } = (await call(fx.people.member, 'GET', base)).body;
  assert.ok(Date.parse(links[0].copied_at) > Date.parse(links[0].created_at));
});

test('a link that doesn’t work now can’t be updated', opts, async () => {
  const { base, driveId, documentId } = await driveWithDocument();
  const { id, token } = await makeLink(fx.people.member2, base);
  await fx.client.query(`UPDATE drive_members SET role = 'comment' WHERE drive_id = $1 AND principal_id = $2`, [driveId, fx.people.member2]);
  await setContent(documentId, [para('Written since')]);
  const { fingerprint } = await preview(fx.people.member, base);
  const refused = await call(fx.people.member, 'PUT', `${base}/${id}/copy`, { fingerprint });
  assert.deepEqual([refused.status, refused.body.code], [409, 'LINK_NOT_WORKING']);
  await fx.client.query(`UPDATE drive_members SET role = 'edit' WHERE drive_id = $1 AND principal_id = $2`, [driveId, fx.people.member2]);
  assert.match(JSON.stringify((await open(token)).body), /Hello outside/, 'its copy is the one it had');
});

test('full storage: links that are off say so and nobody is told of storage; a copy no larger than the one it replaces fits', opts, async (t) => {
  const { base, documentId } = await driveWithDocument();
  const fileId = await addFile(documentId, 'a.png', png());
  await setContent(documentId, [para('y'.repeat(9000)), { type: 'image', attrs: { fileId } }]);
  const { id, token } = await makeLink(fx.people.member, base);
  const notices: string[] = [];
  // Blocks of 1 kB. `room` is what is left under the limit.
  let room = 0;
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, storageFreeMb: 1 }, (kind) => notices.push(kind));
  _setVolumeStatsForTest(async () => ({ bsize: 1024, blocks: 100_000, bfree: 10_000 + room, bavail: 10_000 + room }));
  t.after(() => { _setWorkspaceLimitsForTest(undefined); _setVolumeStatsForTest(null); });
  const put = async () => {
    const { fingerprint } = await preview(fx.people.member, base);
    return call(fx.people.member, 'PUT', `${base}/${id}/copy`, { fingerprint });
  };

  // Links off: no picture is read and no storage asked for.
  const { fingerprint } = await preview(fx.people.member, base);
  const reads = t.mock.method(localFileStore, 'get');
  await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false });
  for (const [method, path, body] of [['POST', base, { days: 7, fingerprint }], ['PUT', `${base}/${id}/copy`, { fingerprint }]] as const) {
    const res = await call(fx.people.member, method, path, body);
    assert.deepEqual([res.status, res.body.code], [403, 'LINKS_OFF'], method);
  }
  await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: true });
  assert.deepEqual([notices, reads.mock.callCount()], [[], 0]);
  reads.mock.restore();

  await setContent(documentId, [para('y'.repeat(4000))]);
  assert.equal((await put()).status, 200, 'smaller');
  assert.deepEqual(notices, []);
  // Larger again, by 5 kB: refused with no room, and only those 5 kB need to fit.
  await setContent(documentId, [para('y'.repeat(9000))]);
  const full = await put();
  assert.deepEqual([full.status, full.body.code], [413, 'WORKSPACE_STORAGE_FULL']);
  assert.deepEqual(notices, ['storage']);
  assert.equal((await open(token)).body.content.content[0].content[0].text.length, 4000);
  room = 6;
  assert.equal((await put()).status, 200);
  assert.equal((await call(fx.people.member, 'POST', base, { days: 7, fingerprint: (await preview(fx.people.member, base)).fingerprint })).status, 413, 'a new link needs room for all of it');
});

test('who may preview, make, see, update, copy and turn off a document’s links', opts, async () => {
  const { base, driveId, documentId } = await driveWithDocument();
  const { id } = await makeLink(fx.people.member, base);
  const { fingerprint } = await preview(fx.people.member, base);
  const left = await fx.addPerson();
  await fx.addDriveMember(driveId, { user: left }, 'edit');
  await signIn(left);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [left]);
  const commenter = await fx.addPerson();
  await fx.addDriveMember(driveId, { user: commenter }, 'comment');
  await signIn(commenter);
  const asked = [['GET', base], ['POST', `${base}/preview`], ['POST', base, { days: 7, fingerprint }], ['PUT', `${base}/${id}/copy`, { fingerprint }], ['POST', `${base}/${id}/copy`], ['DELETE', `${base}/${id}`]] as const;
  const refusals: Array<[string, string | null, number]> = [
    ['a viewer', viewer, 403], ['a commenter', commenter, 403], ['a guest with edit', editGuest, 403], ['a guest elsewhere', fx.people.guest, 404],
    ['an owner outside the drive', fx.people.owner, 404], ['an admin outside the drive', fx.people.admin, 404],
    ['another workspace', fx.people.outsider, 404], ['someone who left', left, 403], ['nobody', null, 401],
  ];
  for (const [who, userId, status] of refusals) {
    for (const [method, path, body] of asked) {
      const res = await call(userId, method, path, body);
      assert.equal(res.status, status, `${who}: ${method} ${path} ${JSON.stringify(res.body)}`);
      assert.ok(res.body.error && res.body.code, who);
      assert.ok(!/d-shared|Hello|Depot/.test(JSON.stringify(res.body)), who);
    }
  }
  // An agent's key is no session, and an agent's own user is refused even where it edits.
  for (const key of ['deft_agent_key', `sk-${randomUUID()}`]) {
    for (const [method, path, body] of asked) {
      const res = await app.request(path, { method, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      assert.equal(res.status, 401);
    }
  }
  await fx.addDriveMember(driveId, { user: fx.people.agentUser }, 'edit');
  const { createDocumentLink, previewDocumentCopy } = await import('../src/lib/document-outside-links.js');
  const agent = { id: fx.people.agentUser, org_id: fx.orgId };
  await assert.rejects(previewDocumentCopy(agent, documentId, undefined), { status: 403 });
  await assert.rejects(createDocumentLink(agent, documentId, { days: 7, fingerprint }), { status: 403 });

  const list = await call(fx.people.member2, 'GET', base);
  assert.equal(list.status, 200);
  assert.equal(list.body.enabled, true);
  assert.deepEqual(list.body.links.map((l: any) => [l.id, l.created_by_name, l.works, l.open_count]), [[id, 'member', true, 0]]);
  assert.ok(!/token|hash|d-shared|Hello/.test(JSON.stringify(list.body)));
  assert.equal((await call(fx.people.member2, 'POST', `${base}/${id}/copy`)).status, 200);
  assert.equal((await call(fx.people.member2, 'DELETE', `${base}/${id}`)).status, 200);
  assert.equal((await call(fx.people.member2, 'DELETE', `${base}/${id}`)).status, 404);
  assert.deepEqual((await call(fx.people.member2, 'GET', base)).body.links, []);
});

test('whoever the document is shared with to edit may share it outside; a link id of another document is not found', opts, async () => {
  const a = await driveWithDocument();
  const b = await driveWithDocument();
  await fx.share(a.documentId, { user: fx.people.owner }, 'edit');
  const { id, token } = await makeLink(fx.people.owner, a.base);
  assert.equal((await open(token)).status, 200);
  for (const [method, path] of [['POST', `${b.base}/${id}/copy`], ['DELETE', `${b.base}/${id}`]] as const) assert.equal((await call(fx.people.member, method, path)).status, 404);
  const { fingerprint } = await preview(fx.people.member, b.base);
  assert.equal((await call(fx.people.member, 'PUT', `${b.base}/${id}/copy`, { fingerprint })).status, 404);
  // The share lowered: the link stops.
  await fx.share(a.documentId, { user: fx.people.owner }, 'comment');
  await assertGone(token, 'share lowered');
});

test('a spreadsheet has no links', opts, async () => {
  const { driveId } = await driveWithDocument();
  const made = await call(fx.people.member, 'POST', '/api/documents', { drive_id: driveId, kind: 'spreadsheet', title: 'Budget' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const res = await call(fx.people.member, 'POST', `/api/documents/${(made.body.document ?? made.body).id}/outside-links/preview`);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'WRONG_DOCUMENT_KIND');
});

test('at most 20 live links a document, also when they are made at once; one turned off makes room', opts, async () => {
  const { base } = await driveWithDocument();
  const { fingerprint } = await preview(fx.people.member, base);
  const results: number[] = [];
  // Two at a time: more preparations than that at once are asked to wait.
  for (let i = 0; i < MAX_LIVE_FILE_LINKS + 2; i += 2) {
    results.push(...(await Promise.all([0, 1].map(() => call(fx.people.member, 'POST', base, { days: 7, fingerprint })))).map((r) => r.status));
  }
  assert.equal(results.filter((status) => status === 201).length, MAX_LIVE_FILE_LINKS);
  assert.deepEqual([...new Set(results)].sort(), [201, 409]);
  const { links } = (await call(fx.people.member, 'GET', base)).body;
  await call(fx.people.member, 'DELETE', `${base}/${links[0].id}`);
  await makeLink(fx.people.member, base);
});

test('a copy larger than a document may be is refused', opts, async () => {
  const { base } = await driveWithDocument([para('x'.repeat(5000))]);
  const restore = setCollabLimitsForTest({ docMaxBytes: 4000 });
  try {
    const res = await call(fx.people.member, 'POST', `${base}/preview`);
    assert.equal(res.status, 413);
    assert.equal(res.body.code, 'TOO_LARGE');
  } finally { restore(); }
});

test('it stops at once, always with the answer a wrong token gets', opts, async (t) => {
  const q = (text: string, values: unknown[]) => fx.client.query(text, values);
  const fresh = async () => {
    const at = await driveWithDocument();
    const fileId = await addFile(at.documentId, 'a.png', png());
    await setContent(at.documentId, [para('Hi'), { type: 'image', attrs: { fileId } }]);
    const made = await makeLink(fx.people.member2, at.base);
    assert.equal((await open(made.token)).status, 200);
    const picture = await image(made.token, 0);
    assert.equal(picture.status, 200);
    // Read to its end, which frees its download slot.
    await picture.arrayBuffer();
    return { ...at, ...made };
  };
  await t.test('a cut-off, overlong or empty token', async () => {
    const { token } = await fresh();
    for (const wrong of [token.slice(0, -1), token.repeat(20), '']) await assertGone(wrong, wrong.slice(0, 5));
  });
  await t.test('turned off: the copy goes with it', async () => {
    const x = await fresh();
    await call(fx.people.member, 'DELETE', `${x.base}/${x.id}`);
    await assertGone(x.token, 'off');
    assert.equal((await q('SELECT 1 FROM document_outside_links WHERE id = $1 UNION ALL SELECT 1 FROM document_outside_link_images WHERE link_id = $1', [x.id])).rowCount, 0);
  });
  await t.test('past its end: the cleanup deletes the copy', async () => {
    const x = await fresh();
    const kept = await fresh();
    await q(`UPDATE document_outside_links SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`, [x.id]);
    await assertGone(x.token, 'ended');
    assert.deepEqual((await call(fx.people.member, 'GET', x.base)).body.links, []);
    assert.equal((await call(fx.people.member, 'POST', `${x.base}/${x.id}/copy`)).status, 404);
    await sweepEndedFileLinks();
    assert.equal((await q('SELECT 1 FROM document_outside_links WHERE id = $1', [x.id])).rowCount, 0);
    assert.equal((await open(kept.token)).status, 200);
  });
  await t.test('the document in the trash; restored, its maker is told it works again', async () => {
    const x = await fresh();
    assert.equal((await call(fx.people.member, 'DELETE', `/api/documents/${x.documentId}`)).status, 200);
    await assertGone(x.token, 'trashed');
    const restored = await call(fx.people.member, 'POST', `/api/documents/${x.documentId}/restore`);
    assert.equal(restored.body.links_work_again, true);
    assert.equal((await open(x.token)).status, 200);
    await call(fx.people.member, 'DELETE', `${x.base}/${x.id}`);
    await call(fx.people.member, 'DELETE', `/api/documents/${x.documentId}`);
    assert.equal((await call(fx.people.member, 'POST', `/api/documents/${x.documentId}/restore`)).body.links_work_again, false);
  });
  await t.test('the document in a drive its maker can’t edit; moved back, who moved it is told it works again', async () => {
    const x = await fresh();
    const elsewhere = await fx.insertDrive({ kind: 'private', name: 'Elsewhere' });
    await fx.addDriveMember(elsewhere, { user: fx.people.member }, 'full');
    const move = async (drive_id: string) => {
      const res = await call(fx.people.member, 'POST', `/api/documents/${x.documentId}/move`, { drive_id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    assert.deepEqual(await move(elsewhere), { moved_ids: [x.documentId], links_work_again: false });
    await assertGone(x.token, 'moved');
    assert.equal((await move(x.driveId)).links_work_again, true);
    assert.equal((await open(x.token)).status, 200);
    assert.equal((await move(x.driveId)).links_work_again, false, 'it worked all along');
    // A page under it moves with it.
    const parent = await fx.insertDocument({ driveId: x.driveId, title: 'Parent', json: { type: 'doc', content: [para('p')] } as never });
    await q('UPDATE documents SET parent_document_id = $2 WHERE id = $1', [x.documentId, parent]);
    for (const [drive_id, again] of [[elsewhere, false], [x.driveId, true]] as const) {
      assert.equal((await call(fx.people.member, 'POST', `/api/documents/${parent}/move`, { drive_id })).body.links_work_again, again);
    }
  });
  await t.test('the document deleted for good', async () => {
    const x = await fresh();
    await q('DELETE FROM document_attachments WHERE document_id = $1', [x.documentId]);
    await q('DELETE FROM documents WHERE id = $1', [x.documentId]);
    await assertGone(x.token, 'deleted');
  });
  await t.test('the drive deleted or frozen', async () => {
    for (const set of ['is_deleted = true, deleted_at = now()', 'frozen_at = now()']) {
      const x = await fresh();
      await q(`UPDATE drives SET ${set} WHERE id = $1`, [x.driveId]);
      await assertGone(x.token, set);
    }
  });
  await t.test('its maker lost edit', async () => {
    const x = await fresh();
    await q(`UPDATE drive_members SET role = 'comment' WHERE drive_id = $1 AND principal_id = $2`, [x.driveId, fx.people.member2]);
    await assertGone(x.token, 'comment only');
    const { links } = (await call(fx.people.member, 'GET', x.base)).body;
    assert.equal(links[0].works, false, 'still listed, so it can be turned off');
    assert.equal((await call(fx.people.member, 'POST', `${x.base}/${x.id}/copy`)).body.code, 'LINK_NOT_WORKING');
  });
  await t.test('its maker inactive, or a guest, and the link not kept', async () => {
    for (const [set, undo] of [['is_active = false', 'is_active = true'], [`role = 'guest'`, `role = 'member'`]]) {
      const x = await fresh();
      await q(`UPDATE org_members SET ${set} WHERE user_id = $1 AND org_id = $2`, [fx.people.member2, fx.orgId]);
      try { await assertGone(x.token, set!); } finally { await q(`UPDATE org_members SET ${undo} WHERE user_id = $1 AND org_id = $2`, [fx.people.member2, fx.orgId]); }
    }
  });
  await t.test('links off for the workspace, and on again', async () => {
    const x = await fresh();
    const { fingerprint } = await preview(fx.people.member, x.base);
    assert.equal((await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false })).status, 200);
    await assertGone(x.token, 'workspace off');
    for (const [method, path, body] of [['POST', `${x.base}/preview`], ['POST', x.base, { days: 7, fingerprint }], ['PUT', `${x.base}/${x.id}/copy`, { fingerprint }]] as const) {
      const res = await call(fx.people.member, method, path, body);
      assert.deepEqual([res.status, res.body.code], [403, 'LINKS_OFF'], path);
    }
    const list = await call(fx.people.member, 'GET', x.base);
    assert.deepEqual([list.body.enabled, list.body.links[0].works], [false, false]);
    await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: true });
    assert.equal((await open(x.token)).status, 200);
  });
});

test('the links of someone who becomes a guest are gone for good', opts, async () => {
  for (const [method, body] of [['PATCH', { role: 'guest' }]] as const) {
    const person = await fx.addPerson();
    const { base, driveId, documentId } = await driveWithDocument();
    await fx.addDriveMember(driveId, { user: person }, 'edit');
    await signIn(person);
    const { id, token } = await makeLink(person, base);
    const res = await call(fx.people.owner, method, `/api/members/${person}`, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await assertGone(token, method);
    assert.equal((await fx.client.query('SELECT 1 FROM document_outside_links WHERE id = $1', [id])).rowCount, 0);
    const { rows } = await fx.client.query(`SELECT metadata FROM audit_log WHERE entity_id = $1 AND action = 'document.link_turned_off'`, [documentId]);
    assert.deepEqual(rows.map((row) => row.metadata), [{ link_id: id, reason: 'maker_became_guest', maker_id: person }]);
  }
});

test('Links outside lists files and documents together, a page at a time; a title only to someone who can open it', opts, async () => {
  await fx.client.query('DELETE FROM document_outside_links WHERE org_id = $1', [fx.orgId]);
  await fx.client.query('DELETE FROM drive_file_links WHERE org_id = $1', [fx.orgId]);
  const { base, driveId, documentId } = await driveWithDocument([para('x')], 'Merger notes');
  const upload = await app.request(`/api/drive-files?drive_id=${driveId}`, { method: 'POST', body: Buffer.from('hi'), headers: { ...auth(fx.people.member), 'Content-Type': 'text/plain', 'Content-Length': '2', 'X-Deft-File-Name': 'a.txt' } });
  const file = (await upload.json() as any).file;
  const made: string[] = [];
  const { fingerprint } = await preview(fx.people.member, base);
  for (let i = 0; i < 3; i += 1) {
    made.unshift((await call(fx.people.member, 'POST', base, { days: 7, fingerprint })).body.link.id);
    made.unshift((await call(fx.people.member, 'POST', `/api/drive-files/${file.id}/links`, { days: 7, version: 1 })).body.link.id);
  }
  const hidden = await call(fx.people.owner, 'GET', '/api/file-links?documents=1');
  assert.deepEqual(hidden.body.links.map((l: any) => l.id), made);
  assert.deepEqual(hidden.body.links.map((l: any) => l.kind), ['file', 'document', 'file', 'document', 'file', 'document']);
  assert.deepEqual([hidden.body.links[1].document_title, hidden.body.links[1].document_id, hidden.body.links[1].works], [null, null, true]);
  assert.ok(!/Merger|micros|token|"content"/.test(JSON.stringify(hidden.body)));
  await fx.addDriveMember(driveId, { user: fx.people.admin }, 'view');
  const shown = (await call(fx.people.admin, 'GET', '/api/file-links?documents=1')).body.links[1];
  assert.deepEqual([shown.document_title, shown.document_id], ['Merger notes', documentId]);
  // A page from before links to documents asks without the parameter, and gets the links it can show.
  const older = (await call(fx.people.admin, 'GET', '/api/file-links')).body;
  assert.deepEqual(older.links.map((l: any) => [l.id, l.kind]), made.filter((_, i) => i % 2 === 0).map((id) => [id, 'file']));
  assert.equal(older.next, null);
  assert.equal((await call(fx.people.admin, 'GET', '/api/file-links?documents=yes')).status, 400);
  // Pages over both kinds: nothing twice, nothing missed.
  await fx.client.query(`INSERT INTO document_outside_links (id, org_id, document_id, token_hash, token_encrypted, title, content, copy_bytes, created_by, created_at, expires_at)
    SELECT gen_random_uuid(), $1, $2, md5(n::text) || md5('b' || n), 'x', 't', '{}', 2, $3, now() - n * interval '1 minute', now() + interval '1 day' FROM generate_series(1, 60) n`, [fx.orgId, documentId, fx.people.member]);
  const first = (await call(fx.people.owner, 'GET', '/api/file-links?documents=1')).body;
  const second = (await call(fx.people.owner, 'GET', `/api/file-links?documents=1&after=${first.next}`)).body;
  assert.equal(first.links.length, 50);
  assert.equal(new Set([...first.links, ...second.links].map((l: any) => l.id)).size, 66);
  assert.equal(second.next, null);

  for (const who of [fx.people.member, viewer, editGuest]) {
    for (const [method, path] of [['GET', '/api/file-links'], ['DELETE', `/api/file-links/${made[1]}`]] as const) assert.equal((await call(who, method, path)).status, 403);
  }
  await fx.client.query('UPDATE org_members SET role = $2 WHERE user_id = $1', [fx.people.outsider, 'owner']);
  assert.equal((await call(fx.people.outsider, 'DELETE', `/api/file-links/${made[1]}`)).status, 404, 'another workspace');
  assert.deepEqual((await call(fx.people.outsider, 'GET', '/api/file-links?documents=1')).body.links, []);
  await fx.client.query('UPDATE org_members SET role = $2 WHERE user_id = $1', [fx.people.outsider, 'member']);
  for (const id of made.slice(0, 2)) assert.equal((await call(fx.people.owner, 'DELETE', `/api/file-links/${id}`)).status, 200);
  assert.equal((await call(fx.people.owner, 'DELETE', `/api/file-links/${randomUUID()}`)).status, 404);
  await fx.client.query('DELETE FROM document_outside_links WHERE org_id = $1', [fx.orgId]);
});

test('the audit log says who made, updated, copied, opened and turned off a link, and never holds the token', opts, async () => {
  const { base, documentId } = await driveWithDocument();
  const { id, token } = await makeLink(fx.people.member, base);
  const { fingerprint } = await preview(fx.people.member, base);
  await call(fx.people.member2, 'PUT', `${base}/${id}/copy`, { fingerprint });
  assert.equal((await call(fx.people.member2, 'POST', `${base}/${id}/copy`)).body.path, `/d-shared#${token}`);
  await open(token);
  await open(token);
  assert.equal((await call(fx.people.member, 'GET', base)).body.links[0].open_count, 2);
  const { rows: [row] } = await fx.client.query('SELECT row_to_json(l)::text AS text, token_hash, token_encrypted FROM document_outside_links l WHERE id = $1', [id]);
  assert.ok(!row.text.includes(token));
  await assertGone(row.token_hash, 'the hash is not a token');
  await assertGone(row.token_encrypted, 'nor is the encrypted token');
  await call(fx.people.member, 'DELETE', `${base}/${id}`);
  const { rows } = await fx.client.query('SELECT actor_type, actor_id, action, metadata FROM audit_log WHERE entity_id = $1 ORDER BY created_at, action', [documentId]);
  assert.deepEqual(rows.map((entry) => [entry.actor_type, entry.actor_id, entry.action]), [
    ['user', fx.people.member, 'document.link_made'], ['user', fx.people.member2, 'document.link_updated'], ['user', fx.people.member2, 'document.link_copied'],
    ['someone_with_a_link', id, 'document.link_opened'], ['someone_with_a_link', id, 'document.link_opened'], ['user', fx.people.member, 'document.link_turned_off'],
  ]);
  assert.ok(!JSON.stringify(rows).includes(token));
  await fx.share(documentId, { user: fx.people.owner }, 'view');
  const { body } = await call(fx.people.owner, 'GET', `/api/audit?entity_type=document&entity_id=${documentId}`);
  assert.equal(body.find((entry: any) => entry.action === 'document.link_opened').actor_name, 'Someone with a link');
});

test('refusals take the same time; bad bodies are refused; the limits per link and per address hold', opts, async () => {
  const { base } = await driveWithDocument();
  const off = await makeLink(fx.people.member, base);
  await call(fx.people.member, 'DELETE', `${base}/${off.id}`);
  const timed = buildApp(undefined, null);
  for (const token of [off.token, 'C'.repeat(43), 'short']) {
    const started = performance.now();
    assert.equal((await open(token, timed)).status, 404);
    assert.ok(performance.now() - started >= LINK_REFUSAL_MS - 5);
  }
  for (const path of ['/api/file-links/document', '/api/file-links/document-image']) {
    for (const body of [{}, { token: 5, image: 0 }, []]) assert.equal((await call(null, 'POST', path, body)).status, 400);
    assert.equal((await call(null, 'POST', path, { token: 'x'.repeat(10_000), image: 0 })).status, 413);
    assert.equal((await app.request(path)).status, 401);
  }
  const { token } = await makeLink(fx.people.member, base);
  const perLink = buildApp(createFileLinkRateLimits({ addressLimit: 100, linkLimit: 2, resolveIp: () => '192.0.2.1' }));
  assert.deepEqual([(await open(token, perLink)).status, (await open(token, perLink)).status, (await open(token, perLink)).status], [200, 200, 429]);
  const perAddress = buildApp(createFileLinkRateLimits({ addressLimit: 1, linkLimit: 100, resolveIp: () => '192.0.2.1' }));
  assert.deepEqual([(await open(token, perAddress)).status, (await open(token, perAddress)).status], [200, 429]);
  const images: number[] = [];
  for (let i = 0; i < 11; i += 1) images.push((await image('short', 0, perAddress)).status);
  assert.deepEqual([images.slice(0, 10).every((status) => status === 404), images[10]], [true, 429]);
});

test('a link’s token opens nothing else', opts, async () => {
  const { base, documentId, driveId } = await driveWithDocument();
  const { token } = await makeLink(fx.people.member, base);
  assert.equal((await call(null, 'POST', '/api/file-links/open', { token })).status, 404);
  assert.equal((await call(null, 'POST', '/api/file-links/download', { token })).status, 404);
  for (const path of [`/api/documents/${documentId}`, `/api/drive-files?drive_id=${driveId}`, base]) {
    assert.equal((await app.request(path, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  }
});

test('copies count in the workspace’s storage', opts, async () => {
  await fx.client.query('DELETE FROM document_outside_links WHERE org_id = $1', [fx.orgId]);
  _resetStorageSumsForTest();
  const without = await storageSums(fx.orgId);
  const { base } = await driveWithDocument([para('y'.repeat(3000))]);
  const { id } = await makeLink(fx.people.member, base);
  _resetStorageSumsForTest();
  const { rows: [row] } = await fx.client.query('SELECT copy_bytes FROM document_outside_links WHERE id = $1', [id]);
  assert.ok(row.copy_bytes > 3000);
  assert.deepEqual(await storageSums(fx.orgId), { ...without, other: without.other + row.copy_bytes });
});
