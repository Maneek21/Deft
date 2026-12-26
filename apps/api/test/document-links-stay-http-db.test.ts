/**
 * The links to a copy of a doc made by a person who left keep working until
 * their end date, as the links to files do (links-stay-http-db.test.ts).
 *
 * Run: pnpm --filter @deft/api test test/document-links-stay-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { keptLinkPicture } from '../src/lib/attachment-access.js';
import { closeDb } from '../src/lib/db.js';
import { MAX_LIVE_FILE_LINKS, sweepEndedFileLinks } from '../src/lib/drive-file-links.js';
import { env } from '../src/lib/env.js';
import { localFileStore } from '../src/lib/file-store.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createFileLinkRateLimits } from '../src/middleware/rate-limit.js';
import { documentOutsideLinkRoutes } from '../src/routes/document-outside-links.js';
import { documentRoutes } from '../src/routes/documents.js';
import { createPublicFileLinkRoutes, driveFileLinkRoutes, fileLinkAdminRoutes } from '../src/routes/drive-file-links.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { driveRoutes } from '../src/routes/drives.js';
import { memberRoutes } from '../src/routes/members.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

const app = new Hono();
app.route('/api/file-links', createPublicFileLinkRoutes(createFileLinkRateLimits({ addressLimit: 100_000, linkLimit: 100_000 }), undefined, 0));
app.use('/api/*', authMiddleware);
app.route('/api/drive-files', driveFileLinkRoutes);
app.route('/api/drive-files', driveFileRoutes);
app.route('/api/file-links', fileLinkAdminRoutes);
app.route('/api/documents/:id/outside-links', documentOutsideLinkRoutes);
app.route('/api/documents', documentRoutes);
app.route('/api/drives', driveRoutes);
app.route('/api/members', memberRoutes);

let fx: DrivesFixture;
const tokens = new Map<string, string>();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
const OWNER = () => fx.people.owner;

async function signIn(userId: string, orgId = fx.orgId) {
  tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@links.test`, org_id: orgId })).accessToken);
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('doc-links-stay');
  for (const id of [fx.people.owner, fx.people.admin, fx.people.member, fx.people.member2]) await signIn(id);
  await signIn(fx.people.outsider, fx.otherOrgId);
});

beforeEach(async () => {
  if (url) await q('DELETE FROM drive_file_link_settings WHERE org_id = $1', [fx.orgId]);
});

after(async () => {
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await q('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['document_outside_links', 'document_attachments', 'drive_file_links', 'drive_file_link_settings', 'drive_file_versions', 'drive_files', 'attachment_derivatives', 'message_attachments', 'task_attachments', 'files', 'web_sessions', 'invites', 'org_member_privilege_history']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

async function call(userId: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { origin: 'https://work.example.com', ...(userId ? { Authorization: `Bearer ${tokens.get(userId)}` } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function ok(userId: string, method: string, path: string, body?: unknown) {
  const res = await call(userId, method, path, body);
  assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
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
  await q(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, detected_mime_type, size_bytes, storage_key, content_sha256, processing_status, attachment_kind)
    VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, 'ready', 'image')`,
  [id, fx.orgId, fx.people.member, name, type, bytes.byteLength, key, `sha256:${createHash('sha256').update(bytes).digest('hex')}`]);
  if (documentId) await q('INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current) VALUES ($1, $2, $3, $4, true)', [randomUUID(), fx.orgId, documentId, id]);
  return id;
}

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const baseOf = (documentId: string) => `/api/documents/${documentId}/outside-links`;

async function person() {
  const id = await fx.addPerson();
  await signIn(id);
  return id;
}
async function makeLink(userId: string, documentId: string) {
  const { fingerprint } = await ok(userId, 'POST', `${baseOf(documentId)}/preview`);
  const body = await ok(userId, 'POST', baseOf(documentId), { days: 7, fingerprint });
  return { id: body.link.id as string, token: String(body.path).split('#')[1]! };
}
/** A doc with a picture in `driveId`. */
async function docWithPicture(driveId: string) {
  const documentId = await fx.insertDocument({ driveId, title: 'Depot plan', json: { type: 'doc', content: [para('Hello outside')] } as never });
  const fileId = await addFile(documentId, 'plan.png', png(4, 3));
  await q('UPDATE documents SET content_json = $2::jsonb WHERE id = $1', [documentId, JSON.stringify({ type: 'doc', content: [para('Hello outside'), { type: 'image', attrs: { fileId, alt: 'Plan' } }] })]);
  return { documentId, fileId };
}
/** A private drive `member` runs, with one doc and a link to it by a new person who may edit there. */
async function shared() {
  const driveId = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  const maker = await person();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  const doc = await docWithPicture(driveId);
  return { driveId, maker, ...doc, ...await makeLink(maker, doc.documentId) };
}
const remove = (id: string, body: object = {}) => ok(OWNER(), 'DELETE', `/api/members/${id}`, body);
const comeBack = (id: string, role = 'member') => q('UPDATE org_members SET is_active = true, role = $3 WHERE org_id = $1 AND user_id = $2', [fx.orgId, id, role]);
const promised = async (id: string) => (await ok(OWNER(), 'GET', `/api/members/${id}/offboarding-preview`)).links_outside;
async function keptLink() {
  const x = await shared();
  await remove(x.maker);
  await works(x.token);
  return x;
}

const open = (token: string) => call(null, 'POST', '/api/file-links/document', { token });
const image = async (token: string, number = 0) => {
  const res = await app.request('/api/file-links/document-image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, image: number }) });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
};
async function works(token: string, why = 'works') {
  const page = await open(token);
  assert.equal(page.status, 200, why);
  assert.ok(JSON.stringify(page.body.content).includes('Hello outside'), why);
  const picture = await image(token);
  assert.equal(picture.status, 200, `${why}: its picture`);
  assert.deepEqual(picture.bytes, png(4, 3), why);
}
async function stopped(token: string, why: string) {
  assert.equal((await open(token)).status, 404, why);
  assert.equal((await image(token)).status, 404, `${why}: its picture`);
}
const row = async (id: string) => (await q('SELECT * FROM document_outside_links WHERE id = $1', [id])).rows[0];
const audited = async (id: string) => (await q(
  `SELECT action, actor_type, entity_id, metadata FROM audit_log WHERE org_id = $1 AND metadata->>'link_id' = $2 AND action IN ('document.link_kept', 'document.link_turned_off') ORDER BY created_at`,
  [fx.orgId, id])).rows;
const listed = async (x: { documentId: string; id: string }, as = fx.people.member) => (await ok(as, 'GET', baseOf(x.documentId))).links.find((link: any) => link.id === x.id);
const inWorkspace = async (id: string) => (await ok(fx.people.admin, 'GET', '/api/file-links?documents=1')).links.find((link: any) => link.id === id);
const move = (x: { documentId: string }, drive_id: string) => ok(fx.people.member, 'POST', `/api/documents/${x.documentId}/move`, { drive_id });

test('someone removed: their link and its picture keep working, and the audit log says so', opts, async () => {
  const x = await shared();
  assert.deepEqual(await promised(x.maker), { kept: 1, waiting: 0, on: true });
  await remove(x.maker);
  await works(x.token);
  assert.equal((await row(x.id)).kept_in_drive_id, x.driveId);
  assert.deepEqual(await audited(x.id), [{
    action: 'document.link_kept', actor_type: 'system', entity_id: x.documentId, metadata: { link_id: x.id, reason: 'maker_left', maker_id: x.maker },
  }]);
});

test('revoking the invitation of someone who has a link to a doc keeps it', opts, async () => {
  const x = await shared();
  const { rows: [{ email }] } = await q('SELECT email FROM users WHERE id = $1', [x.maker]);
  const inviteId = randomUUID();
  const token = jwt.sign({ purpose: 'invite-accept', user_id: x.maker, org_id: fx.orgId, email, role: 'member' }, env.JWT_SECRET, { expiresIn: '1h' });
  await q(`INSERT INTO invites (id, org_id, email, token, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`, [inviteId, fx.orgId, email, token, OWNER()]);
  await ok(OWNER(), 'DELETE', `/api/members/invites/${inviteId}`);
  assert.equal((await q('SELECT is_active FROM org_members WHERE user_id = $1', [x.maker])).rows[0].is_active, false);
  await works(x.token);
  assert.equal((await row(x.id)).kept_in_drive_id, x.driveId);
});

test('a link to a doc in a deleted drive, or in somebody else’s frozen My drive, ends for good', opts, async () => {
  const inDeleted = await shared();
  await ok(fx.people.member, 'DELETE', `/api/drives/${inDeleted.driveId}`);
  const holder = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: holder });
  const maker = await person();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  const inFrozen = { maker, ...await makeLink(maker, (await docWithPicture(driveId)).documentId) };
  await remove(holder);
  for (const x of [inDeleted, inFrozen]) {
    assert.deepEqual(await promised(x.maker), { kept: 0, waiting: 0, on: true });
    await remove(x.maker);
    assert.equal(await row(x.id), undefined);
  }
  await q('UPDATE drives SET is_deleted = false, deleted_at = NULL WHERE id = $1', [inDeleted.driveId]);
  await stopped(inDeleted.token, 'the drive is restored');
  await ok(OWNER(), 'POST', `/api/drives/${driveId}/handover`, { user_id: fx.people.member2 });
  await stopped(inFrozen.token, 'the drive is handed on');
});

test('a doc shared with its maker alone, or with a chat they are in: the link stays', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  const maker = await person();
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, maker]);
  const links = [];
  for (const to of [{ user: maker }, { space: fx.spaces.team }]) {
    const { documentId } = await docWithPicture(driveId);
    await fx.share(documentId, to, 'edit');
    links.push(await makeLink(maker, documentId));
  }
  assert.deepEqual(await promised(maker), { kept: 2, waiting: 0, on: true });
  await remove(maker);
  for (const link of links) await works(link.token);
});

test('a link that had stopped before is gone for good: edit lost, or the doc moved where its maker can’t edit', opts, async () => {
  const lost = await shared();
  await q(`UPDATE drive_members SET role = 'comment' WHERE drive_id = $1 AND principal_id = $2`, [lost.driveId, lost.maker]);
  const moved = await shared();
  const other = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(other, { user: fx.people.member }, 'full');
  await move(moved, other);
  for (const x of [lost, moved]) {
    assert.deepEqual(await promised(x.maker), { kept: 0, waiting: 0, on: true });
    await remove(x.maker);
    await stopped(x.token, 'after');
    assert.equal(await row(x.id), undefined);
    assert.deepEqual((await audited(x.id)).map((entry) => [entry.action, entry.metadata.reason]), [['document.link_turned_off', 'maker_left']]);
  }
  await move(moved, moved.driveId);
  await comeBack(moved.maker);
  await stopped(moved.token, 'moved back, and its maker is back');
});

test('links off for the workspace at that moment: the link is kept, and works when they are on again', opts, async () => {
  const x = await shared();
  await ok(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false });
  assert.deepEqual(await promised(x.maker), { kept: 1, waiting: 0, on: false });
  await remove(x.maker);
  await stopped(x.token, 'off');
  await ok(fx.people.admin, 'PATCH', '/api/file-links', { enabled: true });
  await works(x.token);
});

test('My drive: its links work while it is frozen, after it is handed on, and when the removal hands it on', opts, async () => {
  for (const body of [{}, { replacement_user_id: fx.people.member2, personal_drive: 'hand_over' }]) {
    const maker = await person();
    const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: maker });
    const { documentId } = await docWithPicture(driveId);
    const link = await makeLink(maker, documentId);
    await remove(maker, body);
    await works(link.token, 'after the removal');
    if (!('personal_drive' in body)) {
      assert.ok((await q('SELECT frozen_at FROM drives WHERE id = $1', [driveId])).rows[0].frozen_at);
      await ok(OWNER(), 'POST', `/api/drives/${driveId}/handover`, { user_id: fx.people.member2 });
      await works(link.token, 'handed on');
    }
    // Its new holder may update the copy.
    const { fingerprint } = await ok(fx.people.member2, 'POST', `${baseOf(documentId)}/preview`);
    await ok(fx.people.member2, 'PUT', `${baseOf(documentId)}/${link.id}/copy`, { fingerprint });
    await works(link.token, 'updated by its holder');
  }
});

test('the doc moved to another drive stops it, moved back it works, and the list says why', opts, async () => {
  const x = await keptLink();
  assert.deepEqual([(await listed(x)).works, (await listed(x)).maker_left, (await listed(x)).moved], [true, true, false]);
  const other = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(other, { user: fx.people.member }, 'full');
  await fx.addDriveMember(other, { user: fx.people.admin }, 'view');
  await comeBack(x.maker);
  await fx.addDriveMember(other, { user: x.maker }, 'edit');
  await move(x, other);
  await stopped(x.token, 'moved');
  assert.deepEqual([(await listed(x)).works, (await listed(x)).moved, (await listed(x)).maker_left], [false, true, false]);
  assert.equal((await inWorkspace(x.id)).moved, true);
  await q('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [other, fx.people.admin]);
  const hidden = await inWorkspace(x.id);
  assert.deepEqual([hidden.document_id, hidden.moved], [null, false], 'nothing about a doc they can’t open');
  assert.equal((await call(fx.people.member, 'POST', `${baseOf(x.documentId)}/${x.id}/copy`)).status, 409);
  assert.equal((await move(x, x.driveId)).links_work_again, true);
  await works(x.token);
});

test('the trash and a restore, before and after its maker left; the drive deleted', opts, async () => {
  const after = await keptLink();
  const before = await shared();
  await ok(fx.people.member, 'DELETE', `/api/documents/${before.documentId}`);
  assert.deepEqual(await promised(before.maker), { kept: 0, waiting: 1, on: true }, 'it does not work, and is counted apart');
  await remove(before.maker);
  await ok(fx.people.member, 'DELETE', `/api/documents/${after.documentId}`);
  for (const x of [after, before]) {
    await stopped(x.token, 'in the trash');
    assert.equal((await ok(fx.people.member, 'POST', `/api/documents/${x.documentId}/restore`)).links_work_again, true);
    await works(x.token);
  }
  await q('UPDATE drives SET is_deleted = true, deleted_at = now() WHERE id = $1', [after.driveId]);
  await stopped(after.token, 'drive deleted');
});

test('its picture is only a file of that doc, live in that drive, and never a blocked one', opts, async () => {
  const x = await keptLink();
  const y = await keptLink();
  const mine = { orgId: fx.orgId, fileId: x.fileId, documentId: x.documentId, driveId: x.driveId };
  assert.equal(await keptLinkPicture(mine), true);
  for (const [why, other] of [['another doc', { documentId: y.documentId }], ['another drive', { driveId: y.driveId }], ['another file', { fileId: y.fileId }], ['another workspace', { orgId: fx.otherOrgId }]] as const) {
    assert.equal(await keptLinkPicture({ ...mine, ...other }), false, why);
  }
  await q(`UPDATE files SET processing_status = 'blocked' WHERE id = $1`, [x.fileId]);
  assert.equal(await keptLinkPicture(mine), false, 'blocked');
  assert.equal((await image(x.token)).status, 404, 'blocked');
  assert.equal((await open(x.token)).status, 200, 'the text stays');
  await q(`UPDATE files SET processing_status = 'ready' WHERE id = $1`, [x.fileId]);
  await works(x.token);
  assert.equal((await image(x.token, 1)).status, 404, 'no other number');
  await q('DELETE FROM document_attachments WHERE document_id = $1', [x.documentId]);
  assert.equal((await image(x.token)).status, 404, 'no longer the doc’s');
});

test('its picture is nobody’s once the same file is in a chat message, on a task or a version of a drive file', opts, async () => {
  const x = await keptLink();
  const picture = { orgId: fx.orgId, fileId: x.fileId, documentId: x.documentId, driveId: x.driveId };
  const [messageId, projectId, taskId] = [randomUUID(), randomUUID(), randomUUID()];
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'here')`, [messageId, fx.orgId, fx.spaces.team, fx.people.member]);
  await q(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Depot', 'DEP')`, [projectId, fx.orgId]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Paint it', $4)`, [taskId, fx.orgId, projectId, fx.people.member]);
  const res = await app.request(`/api/drive-files?drive_id=${x.driveId}`, {
    method: 'POST', body: Buffer.from('hi'), headers: { Authorization: `Bearer ${tokens.get(fx.people.member)}`, 'Content-Type': 'text/plain', 'Content-Length': '2', 'X-Deft-File-Name': 'a.txt' },
  });
  const driveFileId = (await res.json() as any).file.id as string;
  // The database refuses a version that is already in a doc, so the doc's row is written after it.
  const unlinked = `DELETE FROM document_attachments WHERE file_id = $1`;
  const linked = `INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current) SELECT gen_random_uuid()::text, org_id, $2, id, true FROM files WHERE id = $1`;
  try {
    for (const [where, put, take, id] of [
      ['message_attachments', 'INSERT INTO message_attachments (org_id, message_id, file_id) SELECT org_id, $2, id FROM files WHERE id = $1', 'DELETE FROM message_attachments WHERE file_id = $1', messageId],
      ['task_attachments', 'INSERT INTO task_attachments (org_id, task_id, file_id) SELECT org_id, $2, id FROM files WHERE id = $1', 'DELETE FROM task_attachments WHERE file_id = $1', taskId],
      ['files.message_id', 'UPDATE files SET message_id = $2 WHERE id = $1', 'UPDATE files SET message_id = NULL WHERE id = $1', messageId],
      ['files.task_id', 'UPDATE files SET task_id = $2 WHERE id = $1', 'UPDATE files SET task_id = NULL WHERE id = $1', taskId],
      ['drive_file_versions', `INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by) SELECT gen_random_uuid()::text, org_id, $2, id, 2, uploaded_by FROM files WHERE id = $1`, 'DELETE FROM drive_file_versions WHERE file_id = $1', driveFileId],
    ] as const) {
      assert.equal(await keptLinkPicture(picture), true, `before ${where}`);
      if (where === 'drive_file_versions') await q(unlinked, [x.fileId]);
      await q(put, [x.fileId, id]);
      if (where === 'drive_file_versions') await q(linked, [x.fileId, x.documentId]);
      assert.equal(await keptLinkPicture(picture), false, where);
      await q(take, [x.fileId]);
    }
    await works(x.token);
  } finally {
    await q('UPDATE files SET message_id = NULL, task_id = NULL WHERE id = $1', [x.fileId]);
    await q('DELETE FROM tasks WHERE id = $1', [taskId]);
    await q('DELETE FROM projects WHERE id = $1', [projectId]);
    await q('DELETE FROM messages WHERE id = $1', [messageId]);
  }
});

test('one that waits for its doc in the trash is in Links outside, and is turned off there for good', opts, async () => {
  const x = await shared();
  await ok(fx.people.member, 'DELETE', `/api/documents/${x.documentId}`);
  assert.deepEqual(await promised(x.maker), { kept: 0, waiting: 1, on: true });
  await remove(x.maker);
  const { works: runs, kept, maker_left } = await inWorkspace(x.id);
  assert.deepEqual([runs, kept, maker_left], [false, true, true]);
  await ok(fx.people.admin, 'DELETE', `/api/file-links/${x.id}`);
  assert.equal(await inWorkspace(x.id), undefined);
  await ok(fx.people.member, 'POST', `/api/documents/${x.documentId}/restore`);
  await stopped(x.token, 'turned off');
});

test('another editor copies, updates and turns it off; an admin turns it off; its end ends it', opts, async () => {
  const [byEditor, byAdmin, ends] = [await keptLink(), await keptLink(), await keptLink()];
  await fx.addDriveMember(byEditor.driveId, { user: fx.people.member2 }, 'edit');
  const at = `${baseOf(byEditor.documentId)}/${byEditor.id}`;
  assert.ok((await ok(fx.people.member2, 'POST', `${at}/copy`)).path.endsWith(byEditor.token));
  await ok(fx.people.member2, 'DELETE', at);
  assert.deepEqual([(await inWorkspace(byAdmin.id)).works, (await inWorkspace(byAdmin.id)).maker_left], [true, true]);
  await ok(fx.people.admin, 'DELETE', `/api/file-links/${byAdmin.id}`);
  await q(`UPDATE document_outside_links SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`, [ends.id]);
  for (const x of [byEditor, byAdmin, ends]) await stopped(x.token, 'ended');
  await sweepEndedFileLinks();
  assert.equal(await row(ends.id), undefined);
});

test('its maker coming back, as a member or a guest, or leaving again changes nothing about it', opts, async () => {
  const x = await keptLink();
  await comeBack(x.maker);
  await works(x.token, 'a member again, without the drive');
  await fx.addDriveMember(x.driveId, { user: x.maker }, 'edit');
  await signIn(x.maker);
  const newer = await makeLink(x.maker, x.documentId);
  await q('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [x.driveId, x.maker]);
  await works(x.token, 'lost the drive');
  await stopped(newer.token, 'their newer link hangs on them');
  await ok(OWNER(), 'PATCH', `/api/members/${x.maker}`, { role: 'guest' });
  await works(x.token, 'a guest');
  assert.equal(await row(newer.id), undefined);
  await remove(x.maker);
  await works(x.token, 'left again');
  assert.equal((await audited(x.id)).length, 1, 'kept once');
});

test('another workspace neither sees it nor turns it off; kept links count towards the limit', opts, async () => {
  const x = await shared();
  const { fingerprint } = await ok(x.maker, 'POST', `${baseOf(x.documentId)}/preview`);
  for (let i = 1; i < MAX_LIVE_FILE_LINKS; i += 1) await ok(x.maker, 'POST', baseOf(x.documentId), { days: 7, fingerprint });
  await remove(x.maker);
  const more = await call(fx.people.member, 'POST', baseOf(x.documentId), { days: 7, fingerprint });
  assert.deepEqual([more.status, more.body.code], [409, 'TOO_MANY_LINKS']);
  await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [fx.people.outsider]);
  try {
    assert.deepEqual((await ok(fx.people.outsider, 'GET', '/api/file-links?documents=1')).links, []);
    assert.equal((await call(fx.people.outsider, 'DELETE', `/api/file-links/${x.id}`)).status, 404);
  } finally { await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [fx.people.outsider]); }
  await works(x.token);
});

test('the numbers in the removal question count links to files and to docs: how many then work, and how many wait', opts, async () => {
  const x = await shared();
  const uploadTo = async ({ driveId, maker }: { driveId: string; maker: string }): Promise<string> => {
    const res = await app.request(`/api/drive-files?drive_id=${driveId}`, {
      method: 'POST', body: Buffer.from('hi'), headers: { Authorization: `Bearer ${tokens.get(maker)}`, 'Content-Type': 'text/plain', 'Content-Length': '2', 'X-Deft-File-Name': 'a.txt' },
    });
    return (await res.json() as any).file.id;
  };
  const file = await uploadTo(x);
  const fileToken = String((await ok(x.maker, 'POST', `/api/drive-files/${file}/links`, { days: 7, version: 1 })).path).split('#')[1]!;
  const lost = await docWithPicture(await (async () => { const id = await fx.insertDrive({ kind: 'private' }); await fx.addDriveMember(id, { user: x.maker }, 'edit'); return id; })());
  const dead = await makeLink(x.maker, lost.documentId);
  await q(`DELETE FROM drive_members WHERE principal_id = $1 AND drive_id = (SELECT drive_id FROM documents WHERE id = $2)`, [x.maker, lost.documentId]);
  // One more of each kind, whose file and doc are in the trash.
  const [trashedFile, trashedDoc] = [await uploadTo(x), await docWithPicture(x.driveId)];
  await ok(x.maker, 'POST', `/api/drive-files/${trashedFile}/links`, { days: 7, version: 1 });
  await makeLink(x.maker, trashedDoc.documentId);
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${trashedFile}`);
  await ok(fx.people.member, 'DELETE', `/api/documents/${trashedDoc.documentId}`);
  const { kept, waiting } = await promised(x.maker);
  await remove(x.maker);
  const statuses = [(await open(x.token)).status, (await call(null, 'POST', '/api/file-links/open', { token: fileToken })).status, (await open(dead.token)).status];
  assert.deepEqual([kept, waiting, statuses], [2, 2, [200, 200, 404]]);
});

// ---------------------------------------------------------------------------
// Two changes at once

/** Runs `pair` 20 times with `removal` first and 20 with it second; both must be answered, and PostgreSQL may count no deadlock. */
async function together(setUp: () => Promise<{ maker: string; token: string; other: () => Promise<{ status: number; body: any }>; body?: object }>, check: (x: { token: string }) => Promise<void>) {
  const deadlocks = async () => Number((await q('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
  const before = await deadlocks();
  for (let round = 0; round < 40; round += 1) {
    const x = await setUp();
    const leave = () => call(OWNER(), 'DELETE', `/api/members/${x.maker}`, x.body ?? {});
    const wait = () => new Promise((resolve) => setTimeout(resolve, (round >> 1) % 10));
    const [a, b] = round % 2 === 0
      ? await Promise.all([leave(), wait().then(x.other)])
      : await Promise.all([wait().then(leave), x.other()]);
    assert.equal(a.status, 200, `round ${round}: the removal answered ${a.status} ${JSON.stringify(a.body)}`);
    assert.ok(b.status < 300, `round ${round}: the other answered ${b.status} ${JSON.stringify(b.body)}`);
    await check(x);
  }
  await q('SELECT pg_stat_clear_snapshot()');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(await deadlocks(), before, 'no deadlock');
}

test('a removal at the same moment as turning the link off', opts, () => together(async () => {
  const x = await shared();
  return { ...x, other: () => call(fx.people.member, 'DELETE', `${baseOf(x.documentId)}/${x.id}`) };
}, (x) => stopped(x.token, 'turned off')));

test('a removal at the same moment as deleting the doc', opts, () => together(async () => {
  const x = await shared();
  return { ...x, other: () => call(fx.people.member, 'DELETE', `/api/documents/${x.documentId}`) };
}, (x) => stopped(x.token, 'in the trash')));

test('a removal at the same moment as moving the doc', opts, () => together(async () => {
  const x = await shared();
  const to = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(to, { user: fx.people.member }, 'full');
  return { ...x, other: () => call(fx.people.member, 'POST', `/api/documents/${x.documentId}/move`, { drive_id: to }) };
}, (x) => stopped(x.token, 'moved')));

test('a removal that hands on My drive at the same moment as an admin turns its link off', opts, () => together(async () => {
  const maker = await person();
  const { documentId } = await docWithPicture(await fx.insertDrive({ kind: 'personal', ownerUserId: maker }));
  const link = await makeLink(maker, documentId);
  return {
    maker, token: link.token, body: { replacement_user_id: fx.people.member2, personal_drive: 'hand_over' },
    other: () => call(fx.people.admin, 'DELETE', `/api/file-links/${link.id}`),
  };
}, (x) => stopped(x.token, 'turned off')));
