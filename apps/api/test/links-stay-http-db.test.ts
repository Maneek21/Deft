/**
 * The links of a person who left keep working until their end date.
 *
 * - Every way out keeps the links the person could still make at that moment;
 *   one that had stopped because they lost the right to share ends for good.
 * - A kept link stands on its own: nothing about its maker changes it. It
 *   gives its file while the file is live in the drive it was in then.
 * - The people who could turn it off before still can.
 * - A removal at the same moment as another change to the same rows ends
 *   without a deadlock.
 *
 * Run: pnpm --filter @deft/api test test/links-stay-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { keptLinkFile } from '../src/lib/attachment-access.js';
import { closeDb } from '../src/lib/db.js';
import { fileLinkBytes, MAX_LIVE_FILE_LINKS, openFileLink, sweepEndedFileLinks } from '../src/lib/drive-file-links.js';
import { env } from '../src/lib/env.js';
import { localFileStore } from '../src/lib/file-store.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createFileLinkRateLimits } from '../src/middleware/rate-limit.js';
import { createPublicFileLinkRoutes, driveFileLinkRoutes, fileLinkAdminRoutes } from '../src/routes/drive-file-links.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { driveRoutes } from '../src/routes/drives.js';
import { memberRoutes } from '../src/routes/members.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const BYTES = Buffer.from('the plan\n');

const app = new Hono();
app.route('/api/file-links', createPublicFileLinkRoutes(createFileLinkRateLimits({ addressLimit: 100_000, linkLimit: 100_000 }), undefined, 0));
app.use('/api/*', authMiddleware);
app.route('/api/drive-files', driveFileLinkRoutes);
app.route('/api/drive-files', driveFileRoutes);
app.route('/api/file-links', fileLinkAdminRoutes);
app.route('/api/drives', driveRoutes);
app.route('/api/members', memberRoutes);

let fx: DrivesFixture;
const tokens = new Map<string, string>();
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

async function signIn(userId: string, orgId = fx.orgId) {
  tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@links.test`, org_id: orgId })).accessToken);
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('links-stay');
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
    for (const table of ['drive_file_links', 'drive_file_link_settings', 'drive_file_versions', 'drive_files', 'attachment_derivatives', 'message_attachments', 'task_attachments', 'document_attachments', 'files', 'web_sessions', 'invites', 'org_member_privilege_history']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const OWNER = () => fx.people.owner;

async function call(userId: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = userId ? { Authorization: `Bearer ${tokens.get(userId)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function ok(userId: string, method: string, path: string, body?: unknown) {
  const res = await call(userId, method, path, body);
  assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function person(role: 'member' | 'admin' | 'guest' = 'member') {
  const id = await fx.addPerson({ role });
  await signIn(id);
  return id;
}

async function upload(userId: string, driveId: string, bytes = BYTES): Promise<string> {
  const res = await app.request(`/api/drive-files?drive_id=${driveId}`, {
    method: 'POST', body: bytes,
    headers: { Authorization: `Bearer ${tokens.get(userId)}`, 'Content-Type': 'text/plain', 'Content-Length': String(bytes.byteLength), 'X-Deft-File-Name': 'plan.txt' },
  });
  assert.equal(res.status, 201);
  return (await res.json() as any).file.id;
}

async function makeLink(userId: string, fileId: string) {
  const body = await ok(userId, 'POST', `/api/drive-files/${fileId}/links`, { days: 7, version: 1 });
  return { id: body.link.id as string, token: String(body.path).split('#')[1]! };
}

/** A private drive `member` runs, with one file and a link to it by a new person who may edit there. */
async function shared() {
  const driveId = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  const maker = await person();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  const fileId = await upload(fx.people.member, driveId);
  return { driveId, maker, fileId, ...await makeLink(maker, fileId) };
}

const remove = (id: string, body: object = {}) => ok(OWNER(), 'DELETE', `/api/members/${id}`, body);
const comeBack = (id: string, role = 'member') => q('UPDATE org_members SET is_active = true, role = $3 WHERE org_id = $1 AND user_id = $2', [fx.orgId, id, role]);
const kept = async (id: string) => (await ok(OWNER(), 'GET', `/api/members/${id}/offboarding-preview`)).links_outside;

const open = (token: string) => call(null, 'POST', '/api/file-links/open', { token });
async function works(token: string, why = 'works') {
  assert.equal((await open(token)).status, 200, why);
  const got = await app.request('/api/file-links/download', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  assert.equal(got.status, 200, why);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), BYTES, why);
}
async function stopped(token: string, why: string) {
  assert.equal((await open(token)).status, 404, why);
  const got = await app.request('/api/file-links/download', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  assert.equal(got.status, 404, why);
  await got.arrayBuffer();
}
const row = async (id: string) => (await q('SELECT * FROM drive_file_links WHERE id = $1', [id])).rows[0];
const audited = async (id: string) => (await q(
  `SELECT action, actor_type, entity_id, metadata FROM audit_log WHERE org_id = $1 AND metadata->>'link_id' = $2 AND action IN ('drive_file.link_kept', 'drive_file.link_turned_off') ORDER BY created_at`,
  [fx.orgId, id])).rows;

// ---------------------------------------------------------------------------
// Who leaves, and how

test('someone removed: their link keeps working, stands on its own, and the audit log says so', opts, async () => {
  const x = await shared();
  assert.deepEqual(await kept(x.maker), { kept: 1, waiting: 0, on: true });
  await remove(x.maker);
  await works(x.token);
  const link = await row(x.id);
  assert.equal(link.kept_in_drive_id, x.driveId);
  assert.equal(link.turned_off_at, null);
  assert.deepEqual(await audited(x.id), [{
    action: 'drive_file.link_kept', actor_type: 'system', entity_id: x.fileId, metadata: { link_id: x.id, reason: 'maker_left', maker_id: x.maker },
  }]);
});

test('revoking the invitation of someone who has links keeps them', opts, async () => {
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

test('rights that end with the removal count: an edit through a chat, and through the workspace drive', opts, async () => {
  const maker = await person();
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, maker]);
  const driveId = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  await fx.addDriveMember(driveId, { space: fx.spaces.team }, 'edit');
  const links = [await makeLink(maker, await upload(fx.people.member, driveId)), await makeLink(maker, await upload(fx.people.member, fx.workspaceDriveId))];
  assert.deepEqual(await kept(maker), { kept: 2, waiting: 0, on: true });
  await remove(maker);
  for (const link of links) await works(link.token);
});

test('a link that had stopped before stays dead: edit lost, or the file moved where its maker can’t edit', opts, async () => {
  const lost = await shared();
  await q(`UPDATE drive_members SET role = 'comment' WHERE drive_id = $1 AND principal_id = $2`, [lost.driveId, lost.maker]);
  const moved = await shared();
  const other = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(other, { user: fx.people.member }, 'edit');
  await ok(fx.people.member, 'PATCH', `/api/drive-files/${moved.fileId}`, { drive_id: other });
  for (const x of [lost, moved]) {
    assert.deepEqual(await kept(x.maker), { kept: 0, waiting: 0, on: true });
    await stopped(x.token, 'before');
    await remove(x.maker);
    await stopped(x.token, 'after');
    const link = await row(x.id);
    assert.ok(link.turned_off_at);
    assert.equal(link.token_encrypted, null);
    assert.equal(link.kept_in_drive_id, null);
    assert.deepEqual((await audited(x.id)).map((entry) => [entry.action, entry.metadata.reason, entry.metadata.maker_id]), [['drive_file.link_turned_off', 'maker_left', x.maker]]);
    await comeBack(x.maker);
  }
  await ok(fx.people.member, 'PATCH', `/api/drive-files/${moved.fileId}`, { drive_id: moved.driveId });
  await fx.addDriveMember(moved.driveId, { user: moved.maker }, 'edit').catch(() => undefined);
  await stopped(moved.token, 'moved back, and its maker is back');
});

test('links off for the workspace at that moment: the link is kept, and works when they are on again', opts, async () => {
  const x = await shared();
  await ok(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false });
  assert.deepEqual(await kept(x.maker), { kept: 1, waiting: 0, on: false });
  await remove(x.maker);
  await stopped(x.token, 'off');
  await ok(fx.people.admin, 'PATCH', '/api/file-links', { enabled: true });
  await works(x.token);
});

test('a link to a file in a deleted drive, or in somebody else’s frozen My drive, ends for good', opts, async () => {
  const inDeleted = await shared();
  await ok(fx.people.member, 'DELETE', `/api/drives/${inDeleted.driveId}`);
  const holder = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: holder });
  const maker = await person();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  const inFrozen = { maker, ...await makeLink(maker, await upload(holder, driveId)) };
  await remove(holder);
  for (const x of [inDeleted, inFrozen]) {
    assert.deepEqual(await kept(x.maker), { kept: 0, waiting: 0, on: true });
    await remove(x.maker);
    const link = await row(x.id);
    assert.ok(link.turned_off_at);
    assert.equal(link.kept_in_drive_id, null);
  }
  await q('UPDATE drives SET is_deleted = false, deleted_at = NULL WHERE id = $1', [inDeleted.driveId]);
  await stopped(inDeleted.token, 'the drive is restored');
  await ok(OWNER(), 'POST', `/api/drives/${driveId}/handover`, { user_id: fx.people.member2 });
  await stopped(inFrozen.token, 'the drive is handed on');
});

test('My drive: its links work while it is frozen, and after it is handed on', opts, async () => {
  const maker = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: maker });
  const link = await makeLink(maker, await upload(maker, driveId));
  await remove(maker);
  assert.ok((await q('SELECT frozen_at FROM drives WHERE id = $1', [driveId])).rows[0].frozen_at);
  await works(link.token, 'frozen');
  await ok(OWNER(), 'POST', `/api/drives/${driveId}/handover`, { user_id: fx.people.member2 });
  await works(link.token, 'handed on');
  // Its new holder sees it and turns it off.
  const { rows: [{ drive_file_id }] } = await q('SELECT drive_file_id FROM drive_file_links WHERE id = $1', [link.id]);
  const { links } = await ok(fx.people.member2, 'GET', `/api/drive-files/${drive_file_id}/links`);
  assert.deepEqual(links.map((l: any) => [l.id, l.works, l.maker_left]), [[link.id, true, true]]);
  await ok(fx.people.member2, 'DELETE', `/api/drive-files/${drive_file_id}/links/${link.id}`);
  await stopped(link.token, 'turned off by the holder');
});

test('My drive handed on by the removal itself: its links work', opts, async () => {
  const maker = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: maker });
  const link = await makeLink(maker, await upload(maker, driveId));
  await remove(maker, { replacement_user_id: fx.people.member2, personal_drive: 'hand_over' });
  assert.equal((await q('SELECT kind FROM drives WHERE id = $1', [driveId])).rows[0].kind, 'private');
  await works(link.token);
});

test('making someone a guest ends their links for good', opts, async () => {
  const x = await shared();
  await ok(OWNER(), 'PATCH', `/api/members/${x.maker}`, { role: 'guest' });
  await stopped(x.token, 'guest');
  assert.ok((await row(x.id)).turned_off_at);
});

// ---------------------------------------------------------------------------
// A kept link

async function keptLink() {
  const x = await shared();
  await remove(x.maker);
  await works(x.token);
  return x;
}
const listed = async (x: { fileId: string; id: string }, as = fx.people.member) =>
  (await ok(as, 'GET', `/api/drive-files/${x.fileId}/links`)).links.find((link: any) => link.id === x.id);
const inWorkspace = async (id: string) => (await ok(fx.people.admin, 'GET', '/api/file-links')).links.find((link: any) => link.id === id);

test('the file moved to another drive stops it, moved back it works, and the list says why', opts, async () => {
  const x = await keptLink();
  assert.deepEqual([(await listed(x)).maker_left, (await listed(x)).moved], [true, false]);
  const other = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(other, { user: fx.people.member }, 'full');
  await fx.addDriveMember(other, { user: fx.people.admin }, 'view');
  // Even where its maker could edit once.
  await comeBack(x.maker);
  await fx.addDriveMember(other, { user: x.maker }, 'edit');
  await ok(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: other });
  await stopped(x.token, 'moved');
  const { works: runs, moved } = await listed(x);
  assert.deepEqual([runs, moved], [false, true]);
  assert.equal((await inWorkspace(x.id)).moved, true, 'an admin who can open it');
  await q('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [other, fx.people.admin]);
  const hidden = await inWorkspace(x.id);
  assert.deepEqual([hidden.file_id, hidden.moved], [null, false], 'nothing about a file they can’t open');
  assert.equal((await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/links/${x.id}/copy`)).status, 409);
  const back = await ok(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: x.driveId });
  assert.equal(back.links_work_again, true);
  await works(x.token);
});

test('the trash stops it and a restore starts it, also when the file was in the trash as its maker left', opts, async () => {
  const after = await keptLink();
  const before = await shared();
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${before.fileId}`);
  assert.deepEqual(await kept(before.maker), { kept: 0, waiting: 1, on: true }, 'it does not work, and is counted apart');
  await remove(before.maker);
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${after.fileId}`);
  for (const x of [after, before]) {
    await stopped(x.token, 'in the trash');
    assert.equal((await ok(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/restore`)).links_work_again, true);
    await works(x.token);
  }
});

test('blocked bytes and a deleted drive stop it', opts, async () => {
  const x = await keptLink();
  const { rows: [{ file_id }] } = await q('SELECT file_id FROM drive_file_links WHERE id = $1', [x.id]);
  const opened = await openFileLink(x.token);
  await q(`UPDATE files SET processing_status = 'blocked' WHERE id = $1`, [file_id]);
  await stopped(x.token, 'blocked');
  assert.equal(await fileLinkBytes(opened!), null, 'blocked after it was opened');
  await q(`UPDATE files SET processing_status = 'ready' WHERE id = $1`, [file_id]);
  await works(x.token);
  await q('UPDATE drives SET is_deleted = true, deleted_at = now() WHERE id = $1', [x.driveId]);
  await stopped(x.token, 'drive deleted');
  assert.equal(await fileLinkBytes(opened!), null);
});

test('its bytes are only the linked version of the live file in that drive', opts, async () => {
  const x = await keptLink();
  const y = await keptLink();
  const mine = (await openFileLink(x.token))!;
  const other = (await openFileLink(y.token))!;
  assert.equal((await fileLinkBytes(mine))?.id, mine.file.id);
  assert.equal(await fileLinkBytes({ ...mine, file: other.file }), null, 'another file');
  assert.equal(await fileLinkBytes({ ...mine, kept_in_drive_id: y.driveId }), null, 'another drive');
  assert.equal(await fileLinkBytes({ ...mine, org_id: fx.otherOrgId }), null, 'another workspace');
  await q('UPDATE drive_files SET is_deleted = true, deleted_at = now() WHERE id = $1', [x.fileId]);
  assert.equal(await fileLinkBytes(mine), null, 'in the trash');
});

test('its bytes are nobody’s once the same file is in a chat message, on a task or in a doc', opts, async () => {
  const x = await keptLink();
  const { file } = (await openFileLink(x.token))!;
  const link = { orgId: fx.orgId, fileId: file.id, driveFileId: x.fileId, driveId: x.driveId };
  const [messageId, projectId, taskId] = [randomUUID(), randomUUID(), randomUUID()];
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'here')`, [messageId, fx.orgId, fx.spaces.team, fx.people.member]);
  await q(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Depot', 'DEP')`, [projectId, fx.orgId]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Paint it', $4)`, [taskId, fx.orgId, projectId, fx.people.member]);
  const documentId = await fx.insertDocument({ driveId: x.driveId });
  try {
    for (const [where, put, take, id] of [
      ['message_attachments', 'INSERT INTO message_attachments (org_id, message_id, file_id) SELECT org_id, $2, id FROM files WHERE id = $1', 'DELETE FROM message_attachments WHERE file_id = $1', messageId],
      ['task_attachments', 'INSERT INTO task_attachments (org_id, task_id, file_id) SELECT org_id, $2, id FROM files WHERE id = $1', 'DELETE FROM task_attachments WHERE file_id = $1', taskId],
      ['document_attachments', `INSERT INTO document_attachments (id, org_id, document_id, file_id) SELECT gen_random_uuid()::text, org_id, $2, id FROM files WHERE id = $1`, 'DELETE FROM document_attachments WHERE file_id = $1', documentId],
      ['files.message_id', 'UPDATE files SET message_id = $2 WHERE id = $1', 'UPDATE files SET message_id = NULL WHERE id = $1', messageId],
      ['files.task_id', 'UPDATE files SET task_id = $2 WHERE id = $1', 'UPDATE files SET task_id = NULL WHERE id = $1', taskId],
    ] as const) {
      assert.equal((await keptLinkFile(link))?.id, file.id, `before ${where}`);
      await q(put, [file.id, id]);
      assert.equal(await keptLinkFile(link), null, where);
      await q(take, [file.id]);
    }
    await works(x.token);
  } finally {
    await q('UPDATE files SET message_id = NULL, task_id = NULL WHERE id = $1', [file.id]);
    await q('DELETE FROM tasks WHERE id = $1', [taskId]);
    await q('DELETE FROM projects WHERE id = $1', [projectId]);
    await q('DELETE FROM messages WHERE id = $1', [messageId]);
  }
});

test('one that waits for its file, in the trash or blocked, is in Links outside, and is turned off there for good', opts, async () => {
  const setBlocked = (id: string, status: string) => q('UPDATE files SET processing_status = $2 WHERE id = (SELECT file_id FROM drive_file_links WHERE id = $1)', [id, status]);
  const trashed = await shared();
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${trashed.fileId}`);
  const blocked = await shared();
  await setBlocked(blocked.id, 'blocked');
  for (const x of [trashed, blocked]) {
    assert.deepEqual(await kept(x.maker), { kept: 0, waiting: 1, on: true });
    await remove(x.maker);
    const { works: runs, kept: stays, maker_left } = await inWorkspace(x.id);
    assert.deepEqual([runs, stays, maker_left], [false, true, true]);
    await ok(fx.people.admin, 'DELETE', `/api/file-links/${x.id}`);
    assert.equal(await inWorkspace(x.id), undefined);
  }
  await ok(fx.people.member, 'POST', `/api/drive-files/${trashed.fileId}/restore`);
  await setBlocked(blocked.id, 'ready');
  for (const x of [trashed, blocked]) await stopped(x.token, 'turned off');
});

test('while files in drives are switched off, the question counts no link to a file', opts, async () => {
  const x = await shared();
  process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
  try { assert.deepEqual(await kept(x.maker), { kept: 0, waiting: 0, on: true }); } finally { delete process.env.DEFT_DRIVE_FILES_ENABLED; }
  assert.deepEqual(await kept(x.maker), { kept: 1, waiting: 0, on: true });
});

test('another editor turns it off, an admin turns it off, and its end date ends it', opts, async () => {
  const [byEditor, byAdmin, ends] = [await keptLink(), await keptLink(), await keptLink()];
  await fx.addDriveMember(byEditor.driveId, { user: fx.people.member2 }, 'edit');
  assert.ok((await ok(fx.people.member2, 'POST', `/api/drive-files/${byEditor.fileId}/links/${byEditor.id}/copy`)).path.endsWith(byEditor.token), 'an editor copies it');
  await ok(fx.people.member2, 'DELETE', `/api/drive-files/${byEditor.fileId}/links/${byEditor.id}`);
  assert.deepEqual([(await inWorkspace(byAdmin.id)).works, (await inWorkspace(byAdmin.id)).maker_left], [true, true]);
  await ok(fx.people.admin, 'DELETE', `/api/file-links/${byAdmin.id}`);
  await q(`UPDATE drive_file_links SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`, [ends.id]);
  for (const x of [byEditor, byAdmin, ends]) {
    await stopped(x.token, 'ended');
    assert.equal(await inWorkspace(x.id), undefined);
  }
  await sweepEndedFileLinks();
  assert.equal((await row(ends.id)).token_encrypted, null, 'the cleanup clears its token');
  await q(`UPDATE drive_file_links SET created_at = now() - interval '98 days', expires_at = now() - interval '91 days' WHERE id = $1`, [ends.id]);
  await sweepEndedFileLinks();
  assert.equal(await row(ends.id), undefined, 'and deletes it later');
});

test('its maker coming back, as a member or a guest, losing the drive or leaving again changes nothing about it', opts, async () => {
  const x = await keptLink();
  await comeBack(x.maker);
  await works(x.token, 'a member again, without the drive');
  assert.equal((await listed(x)).maker_left, false, 'they are here');
  await fx.addDriveMember(x.driveId, { user: x.maker }, 'edit').catch(() => undefined);
  await q('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [x.driveId, x.maker]);
  await works(x.token, 'lost the drive');
  // A new link of theirs hangs on them, as anyone's.
  await fx.addDriveMember(x.driveId, { user: x.maker }, 'edit');
  await signIn(x.maker);
  const newer = await makeLink(x.maker, x.fileId);
  await ok(OWNER(), 'PATCH', `/api/members/${x.maker}`, { role: 'guest' });
  await works(x.token, 'a guest');
  await stopped(newer.token, 'the newer link of a guest');
  assert.deepEqual(await kept(x.maker), { kept: 0, waiting: 0, on: true }, 'it is not theirs any more');
  await remove(x.maker);
  await works(x.token, 'left again');
  assert.equal((await audited(x.id)).length, 1, 'kept once');
});

test('another workspace neither sees it nor turns it off', opts, async () => {
  const x = await keptLink();
  await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [fx.people.outsider]);
  try {
    assert.deepEqual((await ok(fx.people.outsider, 'GET', '/api/file-links')).links, []);
    assert.equal((await call(fx.people.outsider, 'DELETE', `/api/file-links/${x.id}`)).status, 404);
    assert.equal((await call(fx.people.outsider, 'GET', `/api/drive-files/${x.fileId}/links`)).status, 404);
    assert.equal((await call(fx.people.outsider, 'GET', `/api/members/${x.maker}/offboarding-preview`)).status, 404);
  } finally { await q(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [fx.people.outsider]); }
  await works(x.token);
});

test('kept links count towards a file’s limit', opts, async () => {
  const x = await shared();
  for (let i = 1; i < MAX_LIVE_FILE_LINKS; i += 1) await makeLink(x.maker, x.fileId);
  await remove(x.maker);
  const more = await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/links`, { days: 7, version: 1 });
  assert.deepEqual([more.status, more.body.code], [409, 'TOO_MANY_LINKS']);
});

test('the numbers in the removal question are how many links then work, and how many wait for their file', opts, async () => {
  const x = await shared();
  const all = [x.token];
  for (let i = 0; i < 2; i += 1) all.push((await makeLink(x.maker, x.fileId)).token);
  const lost = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(lost, { user: fx.people.member }, 'full');
  await fx.addDriveMember(lost, { user: x.maker }, 'edit');
  all.push((await makeLink(x.maker, await upload(fx.people.member, lost))).token);
  await q('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [lost, x.maker]);
  const off = await makeLink(x.maker, x.fileId);
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}/links/${off.id}`);
  const ended = await makeLink(x.maker, x.fileId);
  await q(`UPDATE drive_file_links SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`, [ended.id]);
  const trashed = await upload(fx.people.member, x.driveId);
  all.push((await makeLink(x.maker, trashed)).token, off.token, ended.token);
  await ok(fx.people.member, 'DELETE', `/api/drive-files/${trashed}`);
  const { kept: promised, waiting } = await kept(x.maker);
  await remove(x.maker);
  let working = 0;
  for (const token of all) if ((await open(token)).status === 200) working += 1;
  assert.deepEqual([promised, working], [3, 3]);
  await ok(fx.people.member, 'POST', `/api/drive-files/${trashed}/restore`);
  let again = -working;
  for (const token of all) if ((await open(token)).status === 200) again += 1;
  assert.deepEqual([waiting, again], [1, 1]);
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
  return { ...x, other: () => call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}/links/${x.id}`) };
}, (x) => stopped(x.token, 'turned off')));

test('a removal at the same moment as deleting the file', opts, () => together(async () => {
  const x = await shared();
  return { ...x, other: () => call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}`) };
}, (x) => stopped(x.token, 'in the trash')));

test('a removal at the same moment as moving the file', opts, () => together(async () => {
  const x = await shared();
  const to = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(to, { user: fx.people.member }, 'full');
  return { ...x, other: () => call(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: to }) };
}, (x) => stopped(x.token, 'moved')));

test('a removal that hands on My drive at the same moment as an admin turns its link off', opts, () => together(async () => {
  const maker = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: maker });
  const link = await makeLink(maker, await upload(maker, driveId));
  return {
    maker, token: link.token, body: { replacement_user_id: fx.people.member2, personal_drive: 'hand_over' },
    other: () => call(fx.people.admin, 'DELETE', `/api/file-links/${link.id}`),
  };
}, (x) => stopped(x.token, 'turned off')));

test('handing on a drive somebody left at the same moment as the next removal, whose link is to a file in it', opts, () => together(async () => {
  const first = await person();
  const driveId = await fx.insertDrive({ kind: 'personal', ownerUserId: first });
  const maker = await person();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  const fileId = await upload(first, driveId);
  const link = await makeLink(maker, fileId);
  await remove(first);
  return { maker, token: link.token, other: () => call(OWNER(), 'POST', `/api/drives/${driveId}/handover`, { user_id: fx.people.member2 }) };
}, async () => undefined));
