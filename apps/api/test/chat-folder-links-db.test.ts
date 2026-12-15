/**
 * A chat's folder (doc_folder_links; lib/chat-folder-links.ts and the folder
 * branch of the one access check, lib/document-access-sql.ts): the chat's
 * members hold the link's role on the folder and everything under it, and on
 * nothing else in its drive.
 *
 * Each test makes its own private drive held only by the owner (full), and
 * its own chat (the owner, a member, a guest and an agent user), so the
 * folder link is the only way the others reach anything in it.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-folder-links-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { authorizeAttachmentDownload, AttachmentDownloadAuthorityError } from '../src/lib/attachment-access.js';
import { closeDb, db } from '../src/lib/db.js';
import { documentRoleFor, driveFileRoleFor, driveRoleFor, folderLinkRoleFor } from '../src/lib/document-access.js';
import { onDocumentAccessChanged, type DocumentAccessChange } from '../src/lib/document-access-events.js';
import { accessLossInTx, finishAccessLoss, onAccessLossInTx } from '../src/lib/document-access-change.js';
import '../src/lib/document-suggestions.js';
import { mentionReach } from '../src/lib/mention-reach.js';
import { createWebSession, verifyWebAccess } from '../src/lib/web-sessions.js';
import { docFolderRoutes } from '../src/routes/doc-folders.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { driveRoutes } from '../src/routes/drives.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture | undefined;

const lossesInTx: DocumentAccessChange[] = [];
const accessChanges: DocumentAccessChange[] = [];
const unsubscribe: Array<() => void> = [];

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('chat-folder-links', {
    routes: [
      { path: '/api/spaces', app: spaceRoutes },
      { path: '/api/drives', app: driveRoutes },
      { path: '/api/documents', app: documentRoutes },
      { path: '/api/doc-folders', app: docFolderRoutes },
      { path: '/api/drive-files', app: driveFileRoutes },
    ],
  });
  onAccessLossInTx(async (_tx, change) => { lossesInTx.push(change); return []; });
  unsubscribe.push(onDocumentAccessChanged((change) => { accessChanges.push(change); }));
});

after(async () => {
  for (const stop of unsubscribe) stop();
  try {
    // What these tests add beyond the fixture's own rows: drive files, their bytes, and web sessions.
    if (fx) {
      const orgs = [fx.orgId, fx.otherOrgId];
      for (const table of ['drive_file_versions', 'drive_files', 'document_attachments', 'files', 'web_sessions']) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    }
    await fx?.teardown();
  } finally {
    await closeDb();
  }
});

function resetEvents() {
  lossesInTx.length = 0;
  accessChanges.length = 0;
}

async function call(userId: string, method: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await fx!.request(userId, method, path, body);
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* plain text */ }
  assert.equal(res.status, status, `${method} ${path}: ${text}`);
  return parsed;
}

/** A private drive only the owner holds (full), and a chat of the owner, the member, the guest and the agent user. */
async function setting() {
  const f = fx!;
  const { owner, member, guest, agentUser } = f.people;
  const drive = await f.insertDrive({ kind: 'private', name: 'Team files' });
  await f.addDriveMember(drive, { user: owner }, 'full');
  const chat = randomUUID();
  await f.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [chat, f.orgId, `general-${chat.slice(0, 6)}`, 'public', owner]);
  for (const user of [owner, member, guest, agentUser]) {
    await f.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, user]);
  }
  return { drive, chat };
}

/** Links a new folder named `name` in `drive` to `chat` over HTTP, as the owner; answers the folder's id. */
async function linkNewFolder(drive: string, chat: string, role: string, name = 'general'): Promise<string> {
  const body = await call(fx!.people.owner, 'POST', `/api/spaces/${chat}/folder-link`, { drive_id: drive, name, role }, 201);
  assert.equal(body.linked_folder.name, name);
  assert.equal(body.linked_folder.drive_id, drive);
  assert.equal(body.linked_folder.role, role);
  return body.linked_folder.id as string;
}

test('a chat folder gives its members the role on documents in it and under it, and nothing else in the drive', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, guest, agentUser, owner } = fx.people;
  const { drive, chat } = await setting();
  resetEvents();
  const folder = await linkNewFolder(drive, chat, 'edit');
  assert.deepEqual(accessChanges, [{ orgId: fx.orgId, driveId: drive, spaceId: chat }], 'linking emits the gain');

  const direct = await fx.insertDocument({ driveId: drive, folderId: folder, title: 'Direct' });
  const sub = await fx.insertFolder({ driveId: drive, parentFolderId: folder });
  const subSub = await fx.insertFolder({ driveId: drive, parentFolderId: sub });
  const deep = await fx.insertDocument({ driveId: drive, folderId: subSub, title: 'Two folders down' });
  const subPage = await fx.insertDocument({ driveId: drive, parentDocumentId: deep, title: 'Sub-page of the deep one' });
  const sibling = await fx.insertFolder({ driveId: drive });
  const outside = await fx.insertDocument({ driveId: drive, folderId: sibling, title: 'Sibling folder' });
  const root = await fx.insertDocument({ driveId: drive, title: 'Drive root' });

  for (const person of [member, guest, agentUser]) {
    for (const doc of [direct, deep, subPage]) assert.equal(await documentRoleFor(person, fx.orgId, doc), 'edit', `${person} on ${doc}`);
    for (const doc of [outside, root]) assert.equal(await documentRoleFor(person, fx.orgId, doc), null, 'nothing outside the folder');
    assert.equal(await driveRoleFor(person, fx.orgId, drive), null, 'no role on the drive');
    assert.equal(await folderLinkRoleFor(person, fx.orgId, subSub), 'edit');
    assert.equal(await folderLinkRoleFor(person, fx.orgId, sibling), null);
  }
  // The drive isn't listed to them as a drive they can open.
  const listed = await call(member, 'GET', '/api/drives', undefined, 200);
  assert.ok(!listed.drives.some((d: { id: string }) => d.id === drive), 'the drive is not in their list');

  // The Docs tab: the folder is the chat's home, with the drive's name hidden from someone who can't view the drive.
  const tab = await call(member, 'GET', `/api/spaces/${chat}/documents`, undefined, 200);
  const { link_id: linkId, ...shown } = tab.linked_folder;
  assert.equal(typeof linkId, 'string');
  assert.deepEqual(shown, { id: folder, name: 'general', drive_id: drive, drive_name: null, role: 'edit', can_unlink: false, can_create: true });
  assert.equal(tab.linked_drive, null);
  assert.equal(tab.can_link, false, 'a chat with a folder is offered no other link');
  const ownerTab = await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200);
  assert.equal(ownerTab.linked_folder.drive_name, 'Team files');
  assert.equal(ownerTab.linked_folder.can_unlink, true);
  assert.equal(ownerTab.linked_folder.link_id, linkId);

  // The tree lists the folder's own contents, never the sibling folder or the root.
  const tree = await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200);
  assert.equal(tree.folder.id, folder, 'the tree names its folder');
  assert.equal(tree.folder.link_id, linkId);
  assert.deepEqual(tree.folders.map((f: { id: string }) => f.id).sort(), [sub, subSub].sort());
  assert.equal(tree.folders.find((f: { id: string }) => f.id === sub).parent_folder_id, null, 'the folder is the top');
  assert.deepEqual(tree.documents.map((d: { id: string }) => d.id).sort(), [direct, deep, subPage].sort());
  assert.equal(tree.documents.find((d: { id: string }) => d.id === direct).folder_id, null);
  // Someone outside the chat can't read it.
  await call(fx.people.outsider, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 403);

  // A member makes a document in the folder from the chat (no role on the drive); not in the sibling folder.
  const made = await call(member, 'POST', '/api/documents', { drive_id: drive, folder_id: subSub, title: 'Made from the chat' }, 201);
  assert.equal(await documentRoleFor(member, fx.orgId, made.document.id), 'edit');
  await call(member, 'POST', '/api/documents', { drive_id: drive, folder_id: sibling, title: 'Nope' }, 404);
  await call(member, 'POST', '/api/documents', { drive_id: drive, title: 'Nope' }, 404);
});

test('a guest or agent outside the chat gets nothing; a view link gives view; one who leaves the chat loses it', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, guest } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'view');
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  const otherGuest = await fx.addPerson({ role: 'guest' });
  assert.equal(await documentRoleFor(otherGuest, fx.orgId, doc), null, 'a guest not in the chat');
  assert.equal(await documentRoleFor(guest, fx.orgId, doc), 'view', 'a guest in the chat');
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'view');
  await call(member, 'POST', '/api/documents', { drive_id: drive, folder_id: folder }, 403);

  resetEvents();
  await call(fx.people.owner, 'DELETE', `/api/spaces/${chat}/members/${guest}`, undefined, 200);
  assert.equal(await documentRoleFor(guest, fx.orgId, doc), null, 'gone with the seat');
  assert.ok(lossesInTx.some((c) => c.spaceId === chat), 'through the chat’s access-loss path');
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'view', 'the others keep it');
});

test('moving a document or a subfolder in gives access at once, and out takes it away at once', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, owner } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const elsewhere = await fx.insertFolder({ driveId: drive });
  const doc = await fx.insertDocument({ driveId: drive, folderId: elsewhere });
  const page = await fx.insertDocument({ driveId: drive, parentDocumentId: doc });
  assert.equal(await documentRoleFor(member, fx.orgId, doc), null);

  resetEvents();
  await call(owner, 'POST', `/api/documents/${doc}/move`, { drive_id: drive, folder_id: folder }, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'edit', 'moved in');
  assert.equal(await documentRoleFor(member, fx.orgId, page), 'edit', 'its sub-page with it');
  assert.ok(accessChanges.some((c) => c.driveId === drive), 'live sessions hear of it');

  resetEvents();
  await call(owner, 'POST', `/api/documents/${doc}/move`, { drive_id: drive, folder_id: elsewhere }, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'moved out');
  assert.equal(await documentRoleFor(member, fx.orgId, page), null);
  assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive, documentIds: [doc, page].sort() }], 'through the access-loss path');

  // A subfolder, with what is in it.
  const sub = await fx.insertFolder({ driveId: drive });
  const inSub = await fx.insertDocument({ driveId: drive, folderId: sub });
  resetEvents();
  await call(owner, 'PATCH', `/api/doc-folders/${sub}`, { parent_folder_id: folder }, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, inSub), 'edit', 'subfolder moved in');
  resetEvents();
  await call(owner, 'PATCH', `/api/doc-folders/${sub}`, { parent_folder_id: null }, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, inSub), null, 'subfolder moved out');
  assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive, documentIds: [inSub] }], 'only what is under the folder is re-checked');
  assert.deepEqual(accessChanges, [{ orgId: fx.orgId, driveId: drive, documentIds: [inSub] }], 'one access event, not two');
});

test('deleting the folder, unlinking it or deleting the drive ends it; a share to the chat made by hand stays', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, owner } = fx.people;
  {
    const { drive, chat } = await setting();
    const folder = await linkNewFolder(drive, chat, 'edit');
    const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
    resetEvents();
    await call(owner, 'DELETE', `/api/doc-folders/${folder}`, undefined, 200);
    assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'folder deleted: its documents move up, out of it');
    assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive, documentIds: [doc] }]);
    const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM doc_folder_links WHERE principal_id = $1', [chat]);
    assert.equal(rows[0].n, 0, 'the link goes with the folder');
    assert.equal((await call(member, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder, null);
  }
  {
    const { drive, chat } = await setting();
    const folder = await linkNewFolder(drive, chat, 'edit');
    const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
    const shared = await fx.insertDocument({ driveId: drive, folderId: folder, title: 'Shared by hand' });
    await fx.share(shared, { space: chat }, 'comment');
    const linkId = (await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.link_id as string;
    // Unlinking needs a seat and edit on the drive: the member (no drive role) can't.
    assert.equal((await call(member, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 403)).code, 'FORBIDDEN_ROLE');
    // The link is named: no body is refused.
    assert.equal((await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, undefined, 400)).code, 'VALIDATION_ERROR');
    resetEvents();
    await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 200);
    assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive, spaceId: chat }], 'through the access-loss path');
    assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'unlinked');
    assert.equal(await documentRoleFor(member, fx.orgId, shared), 'comment', 'the share made by hand stays');
    const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM document_shares WHERE document_id = $1', [shared]);
    assert.equal(rows[0].n, 1);
    await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 404);
  }
  {
    const { drive, chat } = await setting();
    const folder = await linkNewFolder(drive, chat, 'edit');
    const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
    await call(owner, 'DELETE', `/api/drives/${drive}`, undefined, 200);
    assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'drive deleted');
    const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM doc_folder_links WHERE principal_id = $1', [chat]);
    assert.equal(rows[0].n, 0, 'the chat is free to link again');
  }
});

test('a frozen drive gives nothing through it; a chat moved to another workspace gives nothing; an archived chat keeps granting', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'edit');

  await fx.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [drive]);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'frozen');
  assert.equal(await folderLinkRoleFor(member, fx.orgId, folder), null);
  await fx.client.query('UPDATE drives SET frozen_at = NULL WHERE id = $1', [drive]);

  await fx.client.query('UPDATE spaces SET is_archived = true WHERE id = $1', [chat]);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'edit', 'archived');
  await fx.client.query('UPDATE spaces SET is_archived = false WHERE id = $1', [chat]);

  await fx.client.query('UPDATE spaces SET org_id = $2 WHERE id = $1', [chat, fx.otherOrgId]);
  try {
    assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'the chat is no longer in the drive’s workspace');
  } finally {
    await fx.client.query('UPDATE spaces SET org_id = $2 WHERE id = $1', [chat, fx.orgId]);
  }
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'edit');
});

test('the role: never full, and the linker needs edit on the drive; one home per chat', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, owner } = fx.people;
  const { drive, chat } = await setting();
  assert.equal((await call(owner, 'POST', `/api/spaces/${chat}/folder-link`, { drive_id: drive, name: 'x', role: 'full' }, 400)).code, 'ROLE_TOO_HIGH');
  // The member can view the drive (a view grant) but not edit it: no link, even at view.
  await fx.addDriveMember(drive, { user: member }, 'view');
  const existing = await fx.insertFolder({ driveId: drive });
  assert.equal((await call(member, 'POST', `/api/spaces/${chat}/folder-link`, { folder_id: existing, role: 'view' }, 403)).code, 'FORBIDDEN_ROLE');
  assert.equal((await call(member, 'POST', `/api/spaces/${chat}/folder-link`, { drive_id: drive, name: 'x', role: 'edit' }, 403)).code, 'FORBIDDEN_ROLE');
  // Someone outside the chat can't link it.
  const { chat: otherChat } = await setting();
  await fx.client.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [otherChat, owner]);
  assert.equal((await call(owner, 'POST', `/api/spaces/${otherChat}/folder-link`, { drive_id: drive, name: 'x', role: 'edit' }, 403)).code,
    'SPACE_MEMBERSHIP_REQUIRED');
  const { rows: none } = await fx.client.query('SELECT count(*)::int AS n FROM doc_folders WHERE drive_id = $1 AND name = $2', [drive, 'x']);
  assert.equal(none[0].n, 0, 'a refused link makes no folder');

  // An existing folder links at the role asked.
  const linked = await call(owner, 'POST', `/api/spaces/${chat}/folder-link`, { folder_id: existing, role: 'comment' }, 201);
  assert.equal(linked.linked_folder.role, 'comment');
  // One home: no second folder, no drive.
  assert.equal((await call(owner, 'POST', `/api/spaces/${chat}/folder-link`, { drive_id: drive, name: 'y', role: 'edit' }, 409)).code, 'SPACE_ALREADY_LINKED');
  assert.equal((await call(owner, 'POST', `/api/drives/${drive}/link-space`, { space_id: chat, role: 'view' }, 409)).code, 'SPACE_ALREADY_LINKED');
  // And a chat with a linked drive gets no folder.
  const { drive: drive2, chat: chat2 } = await setting();
  await call(owner, 'POST', `/api/drives/${drive2}/link-space`, { space_id: chat2, role: 'view' }, 201);
  assert.equal((await call(owner, 'POST', `/api/spaces/${chat2}/folder-link`, { drive_id: drive2, name: 'z', role: 'edit' }, 409)).code, 'SPACE_ALREADY_LINKED');
  assert.equal((await call(member, 'GET', `/api/spaces/${chat2}/documents`, undefined, 200)).can_link, false);
  // A chat with neither, for someone with edit on some drive (the open Workspace drive), may link.
  const { chat: chat3 } = await setting();
  assert.equal((await call(member, 'GET', `/api/spaces/${chat3}/documents`, undefined, 200)).can_link, true);
});

/** A files row (an image) uploaded by the owner. */
async function insertFile(name = 'picture.png'): Promise<{ id: string; row: any }> {
  const id = randomUUID();
  const { rows: [row] } = await fx!.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key,
    attachment_kind, processing_status) VALUES ($1, $2, $3, $4, 'image/png', 4, $5, 'image', 'ready') RETURNING *`,
  [id, fx!.orgId, fx!.people.owner, name, `k20/${id}`]);
  return { id, row };
}

/** A drive file in `folderId` of `driveId` (one version), as the owner. */
async function insertDriveFile(driveId: string, folderId: string | null, name = 'notes.pdf'): Promise<string> {
  const { id: fileId } = await insertFile(name);
  const driveFileId = randomUUID();
  await fx!.client.query(`INSERT INTO drive_files (id, org_id, drive_id, folder_id, name, current_file_id, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [driveFileId, fx!.orgId, driveId, folderId, name, fileId, fx!.people.owner]);
  await fx!.client.query(`INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by)
    VALUES ($1, $2, $3, $4, 1, $5)`, [randomUUID(), fx!.orgId, driveFileId, fileId, fx!.people.owner]);
  return driveFileId;
}

/** A chat of `type` holding `people`. */
async function chatOf(type: string, people: string[]): Promise<string> {
  const chat = randomUUID();
  await fx!.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [chat, fx!.orgId, `${type}-${chat.slice(0, 6)}`, type, fx!.people.owner]);
  for (const user of people) {
    await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, user]);
  }
  return chat;
}

test('an agent holds it only while active and in the chat: a paused agent sees no folder, an outside agent nothing', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { agentUser } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  assert.equal(await documentRoleFor(agentUser, fx.orgId, doc), 'edit', 'an active agent in the chat');
  assert.equal((await call(agentUser, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.id, folder);

  // An agent of the workspace that isn't in the chat.
  const employee = randomUUID();
  const outsideAgent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
  assert.equal(await documentRoleFor(outsideAgent, fx.orgId, doc), null, 'an agent outside the chat');
  assert.equal(await folderLinkRoleFor(outsideAgent, fx.orgId, folder), null);
  await call(outsideAgent, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 403);

  // Paused: the folder is neither shown nor listed (the not-found answer), and nothing under it opens.
  await fx.client.query('UPDATE agent_employees SET is_active = false WHERE user_id = $1', [agentUser]);
  try {
    assert.equal(await documentRoleFor(agentUser, fx.orgId, doc), null, 'paused');
    assert.equal((await call(agentUser, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder, null);
    assert.equal((await call(agentUser, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 404)).code, 'NOT_FOUND');
    // Both writes answer a paused agent as someone outside the chat, before reading the link: the same 403 whether
    // the link it names is this chat's, another one, or there is none at all.
    const { rows: [held] } = await fx.client.query<{ id: string }>('SELECT id FROM doc_folder_links WHERE principal_id = $1', [chat]);
    const refusedWith = new Set<string>();
    for (const linkId of [held!.id, randomUUID()]) {
      const body = await call(agentUser, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 403);
      refusedWith.add(`${body.code}: ${body.error}`);
    }
    const bare = await setting();
    for (const target of [chat, bare.chat]) {
      const body = await call(agentUser, 'DELETE', `/api/spaces/${target}/folder-link`, { link_id: randomUUID() }, 403);
      refusedWith.add(`${body.code}: ${body.error}`);
      const made = await call(agentUser, 'POST', `/api/spaces/${target}/folder-link`, { drive_id: bare.drive, name: 'x', role: 'view' }, 403);
      refusedWith.add(`${made.code}: ${made.error}`);
    }
    assert.deepEqual([...refusedWith], ['SPACE_MEMBERSHIP_REQUIRED: You can only change the folder of a chat you are in']);
  } finally {
    await fx.client.query('UPDATE agent_employees SET is_active = true WHERE user_id = $1', [agentUser]);
  }
  assert.equal(await documentRoleFor(agentUser, fx.orgId, doc), 'edit', 'active again');
});

test('the folder home and tree need the grant through this chat, not just a seat', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, owner } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'view');
  const member2 = fx.people.member2;
  // Another member joins: the tree is theirs at once. A frozen drive then gives no one anything, seat or not.
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, member2]);
  assert.equal((await call(member2, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200)).folder.id, folder);
  await fx.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [drive]);
  try {
    assert.equal((await call(member, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder, null, 'frozen: nothing to show');
    assert.equal((await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 404)).code, 'NOT_FOUND');
  } finally {
    await fx.client.query('UPDATE drives SET frozen_at = NULL WHERE id = $1', [drive]);
  }
  // A view link: no "New document" for the member, and the owner (edit on the drive) may.
  assert.equal((await call(member, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.can_create, false);
  assert.equal((await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.can_create, true);
});

test('someone outside the chat gets the same refusal whatever is linked', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, outsider } = fx.people;
  const { drive, chat } = await setting();
  const existing = await fx.insertFolder({ driveId: drive });
  const outsiderId = await fx.addPerson({ role: 'member' });
  await fx.addDriveMember(drive, { user: outsiderId }, 'full');
  // No folder linked yet: a real folder, a made-up one, a made-up link.
  const refusals: unknown[] = [];
  for (const [method, body] of [
    ['POST', { folder_id: existing, role: 'view' }], ['POST', { folder_id: randomUUID(), role: 'view' }],
    ['POST', { drive_id: drive, name: 'x', role: 'view' }], ['DELETE', { link_id: randomUUID() }],
  ] as const) {
    refusals.push(await call(outsiderId, method, `/api/spaces/${chat}/folder-link`, body, 403));
  }
  // Linked: the real link's id gets the same answer.
  await linkNewFolder(drive, chat, 'edit');
  const linkId = (await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.link_id as string;
  refusals.push(await call(outsiderId, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 403));
  refusals.push(await call(outsiderId, 'POST', `/api/spaces/${chat}/folder-link`, { folder_id: existing, role: 'view' }, 403));
  for (const refusal of refusals) {
    assert.deepEqual(refusal, { error: 'You can only change the folder of a chat you are in', code: 'SPACE_MEMBERSHIP_REQUIRED' });
  }
  // The workspace outsider too (no membership at all).
  assert.equal((await call(outsider, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: linkId }, 403)).code, 'SPACE_MEMBERSHIP_REQUIRED');
  const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM doc_folder_links WHERE principal_id = $1', [chat]);
  assert.equal(rows[0].n, 1, 'still linked');
});

test('unlink names the link it saw: a replaced one answers 409 and removes nothing', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member } = fx.people;
  const { drive, chat } = await setting();
  const first = await linkNewFolder(drive, chat, 'edit', 'first');
  const firstLink = (await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.link_id as string;
  await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: firstLink }, 200);
  const second = await linkNewFolder(drive, chat, 'view', 'second');
  const doc = await fx.insertDocument({ driveId: drive, folderId: second });
  // Someone still looking at the first home unlinks it: the second stays.
  const stale = await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, { link_id: firstLink }, 409);
  assert.equal(stale.code, 'LINK_CHANGED');
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'view', 'the new home still gives access');
  assert.notEqual(first, second);
});

test('a link to a chat folder elsewhere in the drive is not this document’s: mention reach looks at its own folders only', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member, member2 } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Reach' });
  await fx.addDriveMember(drive, { user: owner }, 'full');
  // A private chat the owner isn't in holds a folder of the drive.
  const hidden = await chatOf('private', [member2]);
  const hiddenFolder = await fx.insertFolder({ driveId: drive });
  await fx.linkFolder(hiddenFolder, hidden, 'view');
  const sibling = await fx.insertFolder({ driveId: drive });
  const unrelated = await fx.insertDocument({ driveId: drive, folderId: sibling, title: 'Unrelated sibling' });
  const underHidden = await fx.insertDocument({ driveId: drive, folderId: hiddenFolder, title: 'Under the hidden chat’s folder' });
  const nested = await fx.insertDocument({ driveId: drive, parentDocumentId: underHidden, title: 'A page under it' });
  const ask = (documentId: string) => mentionReach({ orgId: fx!.orgId, userId: owner },
    { context: { kind: 'document', id: documentId }, person_ids: [member] });
  const answer = await ask(unrelated);
  assert.equal(answer?.length, 1, 'the sibling folder’s link is not this document’s grant');
  assert.equal(answer?.[0]?.will_notify, false);
  assert.deepEqual(await ask(underHidden), [], 'a grant the tagger can’t see: no answer');
  assert.deepEqual(await ask(nested), [], 'a nested page sits under it too');
});

test('who has access lists the chat folders, naming only what the viewer can see', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member, member2 } = fx.people;
  const { drive, chat } = await setting();
  await linkNewFolder(drive, chat, 'edit', 'general');
  const folder = (await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder.id as string;
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  const ownerView = await call(owner, 'GET', `/api/documents/${doc}/shares`, undefined, 200);
  assert.equal(ownerView.folder_links.length, 1);
  assert.equal(ownerView.folder_links[0].space_id, chat);
  assert.match(ownerView.folder_links[0].space_name, /^general-/);
  assert.equal(ownerView.folder_links[0].role, 'edit');
  assert.equal(ownerView.folder_links[0].folder_name, 'general');
  // The member reaches it through the folder: the chat and the folder are theirs to see.
  const memberView = await call(member, 'GET', `/api/documents/${doc}/shares`, undefined, 200);
  assert.equal(memberView.folder_links[0].space_id, chat);
  assert.equal(memberView.folder_links[0].folder_name, 'general');
  // An editor by a share, outside the private chat and the drive: the grant shows, its names don't.
  const privateChat = await chatOf('private', [owner, member]);
  const drive2 = await fx.insertDrive({ kind: 'private', name: 'Quiet' });
  await fx.addDriveMember(drive2, { user: owner }, 'full');
  const folder2 = await fx.insertFolder({ driveId: drive2 });
  await fx.linkFolder(folder2, privateChat, 'view');
  const doc2 = await fx.insertDocument({ driveId: drive2, folderId: folder2 });
  await fx.share(doc2, { user: member2 }, 'edit');
  const outsiderView = await call(member2, 'GET', `/api/documents/${doc2}/shares`, undefined, 200);
  assert.deepEqual(outsiderView.folder_links, [{ space_id: null, space_name: null, role: 'view', folder_name: null }]);
});

test('drive files under the folder: read through it, listed in the tree, gone once moved out', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const sub = await fx.insertFolder({ driveId: drive, parentFolderId: folder });
  const inside = await insertDriveFile(drive, sub, 'inside.pdf');
  const outside = await insertDriveFile(drive, null, 'outside.pdf');
  // The link's role; every write to a drive file still needs a role on the drive (lib/drive-files.ts).
  assert.equal(await driveFileRoleFor(member, fx.orgId, inside), 'edit', 'a chat folder reaches its files');
  assert.equal(await driveFileRoleFor(member, fx.orgId, outside), null);
  const tree = await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200);
  assert.deepEqual(tree.files.map((f: { id: string }) => f.id), [inside]);
  await fx.client.query('UPDATE drive_files SET folder_id = NULL WHERE id = $1', [inside]);
  assert.equal(await driveFileRoleFor(member, fx.orgId, inside), null, 'moved out');
  assert.deepEqual((await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200)).files, []);
});

test('a file reached only through a chat folder: the drive is its id alone; a drive member gets its name and kind', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'view');
  const file = await insertDriveFile(drive, folder, 'brief.pdf');
  const throughFolder = await call(member, 'GET', `/api/drive-files/${file}`, undefined, 200);
  assert.deepEqual(throughFolder.drive, { id: drive, name: null, kind: null });
  const asMember = await call(owner, 'GET', `/api/drive-files/${file}`, undefined, 200);
  assert.deepEqual(asMember.drive, { id: drive, name: 'Team files', kind: 'private' });
});

test('files in drives switched off: the folder’s tree lists none of its stored files', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const file = await insertDriveFile(drive, folder, 'stored.pdf');
  assert.deepEqual((await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200)).files.map((f: { id: string }) => f.id), [file]);
  const before = process.env.DEFT_DRIVE_FILES_ENABLED;
  process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
  try {
    const tree = await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200);
    assert.deepEqual(tree.files, []);
    assert.equal(tree.folder.id, folder, 'the folder itself is still there');
  } finally {
    if (before === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED;
    else process.env.DEFT_DRIVE_FILES_ENABLED = before;
  }
});

test('an access loss over a very large subtree: the open suggestions are found with one typed array, not one bind per document', async (t) => {
  if (!fx) return t.skip(SKIP);
  // More ids than PostgreSQL takes as binds in one statement (65535): one bind each would fail the transaction.
  const documentIds = Array.from({ length: 70_000 }, () => randomUUID());
  const change = { orgId: fx.orgId, documentIds, userIds: [fx.people.member] };
  const pending = await db.transaction((tx) => accessLossInTx(tx, change));
  await finishAccessLoss(change, pending.result);
});

test('a picture in a document reached only through a chat folder downloads', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'view');
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  const { id: fileId, row } = await insertFile();
  await fx.client.query('INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current, added_by) VALUES ($1, $2, $3, $4, true, $5)',
    [randomUUID(), fx.orgId, doc, fileId, fx.people.owner]);
  const authorize = async (userId: string) => {
    const current = await verifyWebAccess((await createWebSession({ id: userId, email: `${userId}@drives.test`, org_id: fx!.orgId })).accessToken);
    try {
      const result = await authorizeAttachmentDownload({
        org_id: current.org_id, user_id: current.id, sid: current.sid, jwt_expires_at: current.exp * 1000, file: row, signal: new AbortController().signal,
      });
      return result.file.id;
    } catch (error) {
      if (error instanceof AttachmentDownloadAuthorityError) return error.code;
      throw error;
    }
  };
  assert.equal(await authorize(member), fileId, 'the chat’s member downloads it');
  await fx.removeSpaceMember(chat, member);
  assert.equal(await authorize(member), 'NOT_FOUND', 'not after leaving the chat');
});

test('a DM and a private chat get a folder; their members only', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member, member2 } = fx.people;
  for (const type of ['dm', 'private']) {
    const drive = await fx.insertDrive({ kind: 'private', name: `For a ${type}` });
    await fx.addDriveMember(drive, { user: owner }, 'full');
    const chat = await chatOf(type, [owner, member]);
    const folder = await linkNewFolder(drive, chat, 'comment', `${type}-folder`);
    const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
    assert.equal(await documentRoleFor(member, fx.orgId, doc), 'comment', `${type}: a member`);
    assert.equal(await documentRoleFor(member2, fx.orgId, doc), null, `${type}: not a member`);
  }
});

test('a drive link and a folder link racing for one chat: one wins', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner } = fx.people;
  for (let round = 0; round < 3; round += 1) {
    const { drive, chat } = await setting();
    const [folderRes, driveRes]: [Response, Response] = await Promise.all([
      fx.request(owner, 'POST', `/api/spaces/${chat}/folder-link`, { drive_id: drive, name: `race-${round}`, role: 'edit' }),
      fx.request(owner, 'POST', `/api/drives/${drive}/link-space`, { space_id: chat, role: 'view' }),
    ]);
    const statuses = [folderRes.status, driveRes.status].sort();
    assert.deepEqual(statuses, [201, 409], `round ${round}: ${await folderRes.text()} / ${await driveRes.text()}`);
    const countRows: { rows: Array<{ folders: number; drives: number }> } = await fx.client.query(`SELECT
      (SELECT count(*)::int FROM doc_folder_links WHERE principal_id = $1) AS folders,
      (SELECT count(*)::int FROM drive_members WHERE principal_id = $1 AND is_link) AS drives`, [chat]);
    const counts = countRows.rows[0]!;
    assert.equal(counts.folders + counts.drives, 1, 'one home');
  }
});

test('a deleted document under the folder comes back with the folder’s access; a deleted folder takes its link', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { owner, member } = fx.people;
  const { drive, chat } = await setting();
  const folder = await linkNewFolder(drive, chat, 'edit');
  const doc = await fx.insertDocument({ driveId: drive, folderId: folder });
  await call(owner, 'DELETE', `/api/documents/${doc}`, undefined, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'in the trash');
  await call(owner, 'POST', `/api/documents/${doc}/restore`, undefined, 200);
  assert.equal(await documentRoleFor(member, fx.orgId, doc), 'edit', 'restored into the folder');
  // Folders have no restore: deleting one removes its link for good.
  await call(owner, 'DELETE', `/api/doc-folders/${folder}`, undefined, 200);
  assert.equal(await folderLinkRoleFor(member, fx.orgId, folder), null);
  assert.equal((await call(member, 'GET', `/api/spaces/${chat}/documents`, undefined, 200)).linked_folder, null);
});

test('a fresh workspace: the Docs tab makes the Workspace drive first, so linking is offered', async (t) => {
  if (!fx) return t.skip(SKIP);
  const org = fx.otherOrgId;
  const person = randomUUID();
  const chat = randomUUID();
  await fx.client.query("INSERT INTO users (id, email, name, kind) VALUES ($1, $2, 'Fresh', 'human')", [person, `fresh-${person}@drives.test`]);
  await fx.client.query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')", [randomUUID(), org, person]);
  await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)", [chat, org, `fresh-${chat.slice(0, 6)}`, person]);
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, person]);
  try {
    const { rows: before } = await fx.client.query("SELECT count(*)::int AS n FROM drives WHERE org_id = $1 AND system_key = 'workspace'", [org]);
    assert.equal(before[0].n, 0, 'no Workspace drive yet');
    const tab = await call(person, 'GET', `/api/spaces/${chat}/documents`, undefined, 200);
    assert.equal(tab.can_link, true, 'edit on the new Workspace drive');
  } finally {
    await fx.client.query('DELETE FROM space_members WHERE space_id = $1', [chat]);
    await fx.client.query('DELETE FROM spaces WHERE id = $1', [chat]);
    await fx.client.query('DELETE FROM drive_members WHERE org_id = $1', [org]);
    await fx.client.query('DELETE FROM drives WHERE org_id = $1', [org]);
    await fx.client.query('DELETE FROM org_members WHERE user_id = $1', [person]);
    await fx.client.query('DELETE FROM users WHERE id = $1', [person]);
  }
});
