/**
 * "Shared with you" as a proper Inbox row (Connected Docs B4): the
 * `document_shared` notices record who shared, which role, and how the
 * reader was reached, so the Inbox can compose the row for its reader
 * (apps/web/src/lib/shared-with-you.ts). The stored titles stay as they
 * were: the fallback for push and older clients. Ids only, never a name: the
 * web names the sharer through the reader's own members list (rule C4).
 *
 * Also: A5's expired-suggestion notice is now its own notification type,
 * `document_suggestion_expired`, mapped as A5's `system` subtype was.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-shared-notice-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { notificationToAttentionDraft } from '../src/lib/attention.js';
import { tellAskersSuggestionsExpired } from '../src/lib/document-suggestions.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const ROUTES = [
  { path: '/api/documents', app: documentRoutes },
  { path: '/api/drives', app: driveRoutes },
  { path: '/api/notifications', app: notificationRoutes },
  { path: '/api/inbox', app: inboxRoutes },
  { path: '/api/attention', app: attentionRoutes },
];
let fx: DrivesFixture | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('document-shared-notice', { routes: ROUTES });
});

after(async () => {
  try {
    await fx?.teardown();
  } finally {
    await closeDb();
  }
});

async function call(userId: string, method: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await fx!.request(userId, method, path, body);
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch { /* text */ }
  assert.equal(res.status, status, `${method} ${path}: ${text}`);
  return parsed;
}

/** A private drive with `manager` holding full access, and a document in it. */
async function documentOf(manager: string, title: string): Promise<{ drive: string; document: string }> {
  const drive = await fx!.insertDrive({ kind: 'private', name: `${title} drive` });
  await fx!.addDriveMember(drive, { user: manager }, 'full');
  return { drive, document: await fx!.insertDocument({ driveId: drive, title }) };
}

const share = (actor: string, document: string, principal: { user?: string; space?: string }, role: string) =>
  call(actor, 'POST', `/api/documents/${document}/shares`, {
    principal_type: principal.user ? 'user' : 'space', principal_id: principal.user ?? principal.space, role,
  }, 201);

type Notice = { id: string; user_id: string; type: string; title: string; body: string | null; metadata: Record<string, unknown> };

async function noticesWhere(column: 'document_id' | 'drive_id', id: string, userId: string): Promise<Notice[]> {
  const { rows } = await fx!.client.query(`SELECT id, user_id, type::text AS type, title, body, metadata FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'${column}' = $3 ORDER BY created_at`, [fx!.orgId, userId, id]);
  return rows;
}

/** The notice's metadata without the delivery bookkeeping notification-policy adds. */
function written(notice: Notice): Record<string, unknown> {
  const { delivery_policy: _policy, ...rest } = notice.metadata;
  return rest;
}

async function spaceName(spaceId: string): Promise<string> {
  const { rows: [row] } = await fx!.client.query('SELECT name FROM spaces WHERE id = $1', [spaceId]);
  return row.name as string;
}

async function personName(userId: string): Promise<string> {
  const { rows: [row] } = await fx!.client.query('SELECT name FROM users WHERE id = $1', [userId]);
  return row.name as string;
}

test('a share to a person records shared_by, role, shared_via \'user\' and document_title in the notice\'s metadata', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const { document } = await documentOf(member, 'Board deck');
  await share(member, document, { user: member2 }, 'comment');
  const [notice] = await noticesWhere('document_id', document, member2);
  assert.ok(notice, 'a notice for the person shared with');
  assert.equal(notice.type, 'document_shared');
  // The stored title and body stay as they were: the fallback for push and older clients.
  assert.equal(notice.title, 'Document shared with you: Board deck');
  assert.equal(notice.body, 'You can now open this document.');
  assert.deepEqual(written(notice), {
    subtype: 'document_share', document_id: document, document_title: 'Board deck', shared_by: member, role: 'comment', shared_via: 'user',
  });
  // An id, never a name.
  assert.ok(!JSON.stringify(notice.metadata).includes(`"${await personName(member)}"`), 'the sharer\'s name is not stored');
  // The Inbox reads the same metadata from the attention item.
  const attention = await call(member2, 'GET', '/api/attention?lane=updates', undefined, 200);
  const item = (attention.items as any[]).find((row) => row.source_type === 'document' && row.source_id === document);
  assert.ok(item, 'the attention item is shown');
  assert.equal(item.kind, 'document_shared');
  assert.equal(item.metadata.shared_by, member);
  assert.equal(item.metadata.role, 'comment');
  assert.equal(item.metadata.shared_via, 'user');
  assert.equal(item.metadata.document_title, 'Board deck');
});

test('a share to a chat records shared_via \'space\' and the chat\'s name; a drive grant records added_by, role and added_via', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const team = fx.spaces.team;
  const teamName = await spaceName(team);

  // A document shared with a chat.
  const { document } = await documentOf(member, 'Design brief');
  await share(member, document, { space: team }, 'view');
  const [chatNotice] = await noticesWhere('document_id', document, member2);
  assert.ok(chatNotice, 'a notice for someone in the chat');
  assert.equal(chatNotice.title, 'Document shared with you: Design brief');
  assert.deepEqual(written(chatNotice), {
    subtype: 'document_share', document_id: document, document_title: 'Design brief', shared_by: member, role: 'view',
    shared_via: 'space', space_name: teamName,
  });

  // A drive shared with a person.
  const byPerson = (await call(member, 'POST', '/api/drives', { name: 'Launch drive', kind: 'private' }, 201)).drive.id as string;
  await call(member, 'POST', `/api/drives/${byPerson}/members`, { principal_type: 'user', principal_id: member2, role: 'edit' }, 201);
  const [personNotice] = await noticesWhere('drive_id', byPerson, member2);
  assert.ok(personNotice);
  assert.equal(personNotice.title, 'Drive shared with you: Launch drive');
  assert.deepEqual(written(personNotice), {
    subtype: 'drive_member', drive_id: byPerson, drive_name: 'Launch drive', added_by: member, role: 'edit', added_via: 'user',
  });

  // A drive shared with a chat, as a member and as a link.
  const byChat = (await call(member, 'POST', '/api/drives', { name: 'Chat drive', kind: 'private' }, 201)).drive.id as string;
  await call(member, 'POST', `/api/drives/${byChat}/members`, { principal_type: 'space', principal_id: team, role: 'comment' }, 201);
  const [chatDriveNotice] = await noticesWhere('drive_id', byChat, member2);
  assert.ok(chatDriveNotice);
  assert.deepEqual(written(chatDriveNotice), {
    subtype: 'drive_member', drive_id: byChat, drive_name: 'Chat drive', added_by: member, role: 'comment', added_via: 'space', space_name: teamName,
  });
  const byLink = (await call(member, 'POST', '/api/drives', { name: 'Linked drive', kind: 'private' }, 201)).drive.id as string;
  await call(member, 'POST', `/api/drives/${byLink}/link-space`, { space_id: team, role: 'view' }, 201);
  const [linkNotice] = await noticesWhere('drive_id', byLink, member2);
  assert.ok(linkNotice);
  assert.deepEqual(written(linkNotice), {
    subtype: 'drive_member', drive_id: byLink, drive_name: 'Linked drive', added_by: member, role: 'view', added_via: 'space', space_name: teamName,
  });
  await call(member, 'DELETE', `/api/drives/${byLink}/link-space/${team}`, undefined, 200);
});

test('a person who can\'t open a document never sees its title: after losing access, the notice leaves their list and the Inbox', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const title = `Private memo ${randomUUID()}`;
  const { document } = await documentOf(member, title);
  await share(member, document, { user: member2 }, 'view');
  const [notice] = await noticesWhere('document_id', document, member2);
  assert.ok(notice);
  assert.equal(notice.metadata.document_title, title);
  const state = async () => {
    const list = await call(member2, 'GET', '/api/notifications', undefined, 200);
    const inbox = await call(member2, 'GET', '/api/inbox?kind=system', undefined, 200);
    const attention = await call(member2, 'GET', '/api/attention?lane=updates', undefined, 200);
    return {
      listed: (list.notifications as any[]).some((row) => row.id === notice.id),
      inInbox: (inbox.items as any[]).some((item) => item.id === `notif:${notice.id}`),
      attention: (attention.items as any[]).some((item) => item.source_type === 'document' && item.source_id === document),
      titleShown: [list, inbox, attention].some((body) => JSON.stringify(body).includes(title)),
    };
  };
  assert.deepEqual(await state(), { listed: true, inInbox: true, attention: true, titleShown: true }, 'shown while member2 can open it');
  const { rows: [row] } = await fx.client.query('SELECT id FROM document_shares WHERE document_id = $1 AND principal_id = $2', [document, member2]);
  await call(member, 'DELETE', `/api/documents/${document}/shares/${row.id}`, undefined, 200);
  assert.deepEqual(await state(), { listed: false, inInbox: false, attention: false, titleShown: false },
    'gone from the list, the Inbox and the attention list, and the title (stored or in metadata) appears in no response');
});

test('A5\'s notice is now document_suggestion_expired, a document item in the updates lane; older system-subtype rows still map the same way', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member } = fx.people;
  const { document } = await documentOf(member, 'Expiring plan');
  const actionId = randomUUID();
  await tellAskersSuggestionsExpired(fx.orgId, [{ actionId, suggestionId: null, documentId: document, askerId: member, byDefty: true }]);
  const [notice] = await noticesWhere('document_id', document, member);
  assert.ok(notice, 'the asker is told');
  assert.equal(notice.type, 'document_suggestion_expired');
  assert.equal(notice.title, 'Suggested edit expired: Expiring plan');
  assert.equal(notice.metadata.subtype, 'document_suggestion_expired');
  const key = `document_suggestion_expired:${actionId}:${member}`;
  const { rows: items } = await fx.client.query(`SELECT kind, source_type, source_id, lane, dedupe_key FROM attention_items
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'legacy_notification_id' = $3`, [fx.orgId, member, notice.id]);
  assert.deepEqual(items, [{ kind: 'document_suggestion_expired', source_type: 'document', source_id: document, lane: 'updates', dedupe_key: key }]);
  // In the Inbox's system tab, as before.
  const inbox = await call(member, 'GET', '/api/inbox?kind=system', undefined, 200);
  assert.ok((inbox.items as any[]).some((item) => item.id === `notif:${notice.id}` && item.kind === 'system'));

  // A row written before B4 (type system, the subtype) maps to the same document item.
  const base = {
    id: randomUUID(), org_id: fx.orgId, user_id: member, title: 'Suggested edit expired: Expiring plan', body: null, link: `/d/${document}`,
    is_read: false, created_at: new Date(), updated_at: new Date(),
    metadata: { subtype: 'document_suggestion_expired', document_id: document, action_id: actionId, attention_dedupe_key: key },
  };
  const pick = (draft: ReturnType<typeof notificationToAttentionDraft>) =>
    ({ lane: draft.lane, sourceType: draft.sourceType, sourceId: draft.sourceId, dedupeKey: draft.dedupeKey });
  const older = pick(notificationToAttentionDraft({ ...base, type: 'system' } as never));
  const newer = pick(notificationToAttentionDraft({ ...base, type: 'document_suggestion_expired' } as never));
  assert.deepEqual(older, { lane: 'updates', sourceType: 'document', sourceId: document, dedupeKey: key });
  assert.deepEqual(newer, older);
});
