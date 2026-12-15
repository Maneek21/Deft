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
import { closeDb } from '../src/lib/db.js';
import { documentRoleFor, driveRoleFor, folderLinkRoleFor } from '../src/lib/document-access.js';
import { onDocumentAccessChanged, type DocumentAccessChange } from '../src/lib/document-access-events.js';
import { onAccessLossInTx } from '../src/lib/document-access-change.js';
import { docFolderRoutes } from '../src/routes/doc-folders.js';
import { documentRoutes } from '../src/routes/documents.js';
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
    ],
  });
  onAccessLossInTx(async (_tx, change) => { lossesInTx.push(change); return []; });
  unsubscribe.push(onDocumentAccessChanged((change) => { accessChanges.push(change); }));
});

after(async () => {
  for (const stop of unsubscribe) stop();
  try {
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
  assert.deepEqual(tab.linked_folder, { id: folder, name: 'general', drive_id: drive, drive_name: null, role: 'edit', can_unlink: false });
  assert.equal(tab.linked_drive, null);
  assert.equal(tab.can_link, false, 'a chat with a folder is offered no other link');
  const ownerTab = await call(owner, 'GET', `/api/spaces/${chat}/documents`, undefined, 200);
  assert.equal(ownerTab.linked_folder.drive_name, 'Team files');
  assert.equal(ownerTab.linked_folder.can_unlink, true);

  // The tree lists the folder's own contents, never the sibling folder or the root.
  const tree = await call(member, 'GET', `/api/spaces/${chat}/folder-link/tree`, undefined, 200);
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
  assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive }]);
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
    assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive }]);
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
    // Unlinking needs a seat and edit on the drive: the member (no drive role) can't.
    assert.equal((await call(member, 'DELETE', `/api/spaces/${chat}/folder-link`, undefined, 404)).code, 'NOT_FOUND');
    resetEvents();
    await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, undefined, 200);
    assert.deepEqual(lossesInTx, [{ orgId: fx.orgId, driveId: drive, spaceId: chat }], 'through the access-loss path');
    assert.equal(await documentRoleFor(member, fx.orgId, doc), null, 'unlinked');
    assert.equal(await documentRoleFor(member, fx.orgId, shared), 'comment', 'the share made by hand stays');
    const { rows } = await fx.client.query('SELECT count(*)::int AS n FROM document_shares WHERE document_id = $1', [shared]);
    assert.equal(rows[0].n, 1);
    await call(owner, 'DELETE', `/api/spaces/${chat}/folder-link`, undefined, 404);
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
