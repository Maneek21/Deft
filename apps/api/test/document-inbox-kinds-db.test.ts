/**
 * S2: the Inbox kinds and attention items of comments and mentions on
 * documents (plan Task S2).
 *
 * - `document_comment` and `document_mention` both show in the Inbox's
 *   Mentions tab.
 * - Their attention items are document items (source type `document`, the
 *   document's id), so they are shown only while the reader can open the
 *   document. `document_comment`'s collapse to one per thread and person;
 *   `document_mention`'s key on the thread, or on the document when there is
 *   no thread (a mention in a document's body, S3).
 * - A notice of either kind naming no document stays a notification item.
 * - Once the reader loses access, the notification leaves the Inbox list and
 *   its unread count, and the attention item leaves the attention list.
 *
 * Runs against a disposable DB:
 *   pnpm --filter @deft/api test test/document-inbox-kinds-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { notificationToAttentionDraft } from '../src/lib/attention.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { documentCommentRoutes } from '../src/routes/document-comments.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture | undefined;

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('s2-inbox-kinds', {
    routes: [
      { path: '/api/inbox', app: inboxRoutes },
      { path: '/api/attention', app: attentionRoutes },
      { path: '/api/documents/:id/comments', app: documentCommentRoutes },
    ],
  });
});

after(async () => {
  if (fx) {
    const q = (text: string) => fx!.client.query(text, [[fx!.orgId, fx!.otherOrgId]]);
    // The comments go before the fixture's own teardown.
    for (const table of ['document_comment_replies', 'document_comments', 'attention_events', 'attention_items']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

const commentBody = (body: string, mentions: string[] = []) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: body }, ...mentions.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }],
});

async function call(userId: string, method: string, path: string, body?: unknown, status = 200): Promise<any> {
  const response = await fx!.request(userId, method, path, body);
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}

/**
 * A private drive with the member on full and member2 on comment, and a
 * document in it of one paragraph. Its creator, the drive's (the owner),
 * can't open it, so the comments tell only the two of them.
 */
async function commentableDocument(title: string): Promise<{ drive: string; document: string; block: string }> {
  const drive = await fx!.insertDrive({ kind: 'private', name: `${title} drive` });
  await fx!.addDriveMember(drive, { user: fx!.people.member }, 'full');
  await fx!.addDriveMember(drive, { user: fx!.people.member2 }, 'comment');
  const block = `s2-${randomUUID().slice(0, 8)}`;
  const document = await fx!.insertDocument({ driveId: drive, title, json: {
    type: 'doc', content: [{ type: 'paragraph', attrs: { id: block }, content: [{ type: 'text', text: 'Body' }] }],
  } });
  return { drive, document, block };
}

/** member2 starts a thread mentioning the member, and the member replies twice. */
async function threadWithReplies(document: string, block: string, secret: string): Promise<string> {
  const { member, member2 } = fx!.people;
  const thread = await call(member2, 'POST', `/api/documents/${document}/comments`,
    { block_id: block, body_json: commentBody(`Please check ${secret}`, [member]) }, 201);
  for (const reply of ['First look.', 'Second look.']) {
    await call(member, 'POST', `/api/documents/${document}/comments/${thread.id}/replies`, { body_json: commentBody(`${reply} ${secret}`) }, 201);
  }
  return thread.id as string;
}

async function noticesFor(userId: string, commentId: string): Promise<Array<{ id: string; type: string }>> {
  const { rows } = await fx!.client.query(`SELECT id, type::text AS type FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND metadata->>'comment_id' = $3 ORDER BY created_at, id`, [fx!.orgId, userId, commentId]);
  return rows;
}

async function attentionRowsFor(userId: string, document: string): Promise<Array<Record<string, any>>> {
  const { rows } = await fx!.client.query(`SELECT id, kind, lane, source_type, source_id, dedupe_key, title, body FROM attention_items
    WHERE org_id = $1 AND user_id = $2 AND source_id = $3 ORDER BY dedupe_key`, [fx!.orgId, userId, document]);
  return rows;
}

const notice = (type: string, metadata: Record<string, unknown>) => ({
  id: randomUUID(), org_id: 'org', user_id: 'reader', type, title: 'New comment on Plan', body: 'Open the document to read it.',
  link: '/d/doc', metadata, is_read: false, created_at: new Date('2026-12-04T00:00:00Z'),
}) as unknown as Parameters<typeof notificationToAttentionDraft>[0];

test('a comment or mention notice is a document item keyed as ruled; one naming no document stays a notification item', () => {
  const comment = notificationToAttentionDraft(notice('document_comment', { document_id: 'doc', comment_id: 'thread', reply_id: 'reply' }));
  assert.deepEqual([comment.sourceType, comment.sourceId, comment.dedupeKey, comment.lane],
    ['document', 'doc', 'document_comment:thread:reader', 'updates']);
  const mention = notificationToAttentionDraft(notice('document_mention', { document_id: 'doc', comment_id: 'thread' }));
  assert.deepEqual([mention.sourceType, mention.sourceId, mention.dedupeKey, mention.lane],
    ['document', 'doc', 'document_mention:thread:reader', 'needs_you']);
  // A mention in a document's body (S3) names the document and no thread: keyed on the document.
  const bodyMention = notificationToAttentionDraft(notice('document_mention', { document_id: 'doc' }));
  assert.deepEqual([bodyMention.sourceType, bodyMention.sourceId, bodyMention.dedupeKey], ['document', 'doc', 'document_mention:doc:reader']);
  // An explicit key in the metadata is ignored: the key always names the thread or document, and the reader.
  for (const key of ['dedupe_key', 'attention_dedupe_key']) {
    const comment = notificationToAttentionDraft(notice('document_comment', { document_id: 'doc', comment_id: 'thread', [key]: 'given' }));
    assert.deepEqual([comment.sourceType, comment.sourceId, comment.dedupeKey], ['document', 'doc', 'document_comment:thread:reader'], key);
    const mention = notificationToAttentionDraft(notice('document_mention', { document_id: 'doc', comment_id: 'thread', [key]: 'given' }));
    assert.equal(mention.dedupeKey, 'document_mention:thread:reader', key);
    const body = notificationToAttentionDraft(notice('document_mention', { document_id: 'doc', [key]: 'given' }));
    assert.equal(body.dedupeKey, 'document_mention:doc:reader', key);
  }
  // Other kinds keep honouring it.
  assert.equal(notificationToAttentionDraft(notice('document_shared', { document_id: 'doc', dedupe_key: 'given' })).dedupeKey, 'given');
  // Naming no document, neither kind skips the notification rule.
  for (const type of ['document_comment', 'document_mention']) {
    const orphan = notice(type, { comment_id: 'thread' });
    const draft = notificationToAttentionDraft(orphan);
    assert.deepEqual([draft.sourceType, draft.sourceId, draft.dedupeKey], ['notification', orphan.id, `notification:${orphan.id}`], type);
  }
});

test('a comment notification shows in the inbox Mentions tab and as an attention item', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const secret = `s2secret${randomUUID().slice(0, 8)}`;
  const { document, block } = await commentableDocument('Inbox plan');
  const thread = await threadWithReplies(document, block, secret);

  const comments = await noticesFor(member2, thread);
  assert.deepEqual(comments.map((row) => row.type), ['document_comment', 'document_comment'], 'member2 is told of both replies');
  const [mention] = await noticesFor(member, thread);
  assert.equal(mention?.type, 'document_mention', 'the member is told of the mention');

  // The Inbox's Mentions tab lists both kinds.
  const member2Inbox = await call(member2, 'GET', '/api/inbox?kind=mention');
  for (const row of comments) {
    assert.ok((member2Inbox.items as any[]).some((item) => item.id === `notif:${row.id}` && item.kind === 'mention'), 'a comment is a mention');
  }
  const memberInbox = await call(member, 'GET', '/api/inbox?kind=mention');
  assert.ok((memberInbox.items as any[]).some((item) => item.id === `notif:${mention!.id}` && item.kind === 'mention'), 'a mention is a mention');
  const system = await call(member2, 'GET', '/api/inbox?kind=system');
  assert.ok(!(system.items as any[]).some((item) => comments.some((row) => item.id === `notif:${row.id}`)), 'not a system item');

  // One document item per thread and person: the two replies collapse into one.
  const member2Items = await attentionRowsFor(member2, document);
  assert.deepEqual(member2Items.map((row) => [row.kind, row.source_type, row.dedupe_key]),
    [['document_comment', 'document', `document_comment:${thread}:${member2}`]]);
  const memberItems = await attentionRowsFor(member, document);
  assert.deepEqual(memberItems.map((row) => [row.kind, row.source_type, row.dedupe_key]),
    [['document_mention', 'document', `document_mention:${thread}:${member}`]]);
  for (const row of [...member2Items, ...memberItems]) {
    assert.ok(!JSON.stringify(row).includes(secret), 'no comment text in the item');
    assert.ok(String(row.title).includes('Inbox plan'), 'the item names the document');
  }
  // Each reader is shown their own item.
  const member2Attention = await call(member2, 'GET', '/api/attention');
  assert.ok((member2Attention.items as any[]).some((row) => row.id === member2Items[0]!.id), 'member2 sees the comment item');
  const memberAttention = await call(member, 'GET', '/api/attention');
  assert.ok((memberAttention.items as any[]).some((row) => row.id === memberItems[0]!.id), 'the member sees the mention item');
});

test('the attention item disappears once the person loses access to the document', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const { drive, document, block } = await commentableDocument('Access plan');
  await threadWithReplies(document, block, 'x');
  const [item] = await attentionRowsFor(member2, document);
  assert.ok(item, 'an attention item');
  const shown = async () => ((await call(member2, 'GET', '/api/attention')).items as any[]).some((row) => row.id === item.id);
  assert.equal(await shown(), true, 'shown while member2 can open the document');
  await fx.client.query('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [drive, member2]);
  assert.equal(await shown(), false, 'gone once member2 loses access');
});

test('a comment notification leaves the list and the unread count once its reader loses access', async (t) => {
  if (!fx) return t.skip(SKIP);
  const { member2 } = fx.people;
  const { drive, document, block } = await commentableDocument('Count plan');
  const thread = await threadWithReplies(document, block, 'x');
  const comments = await noticesFor(member2, thread);
  assert.equal(comments.length, 2);
  const state = async () => {
    const list = await call(member2, 'GET', '/api/inbox?kind=mention');
    const count = await call(member2, 'GET', '/api/inbox?kind=mention&count_only=1');
    return {
      listed: comments.filter((row) => (list.items as any[]).some((item) => item.id === `notif:${row.id}`)).length,
      unread: count.unread_count as number,
    };
  };
  const before = await state();
  assert.equal(before.listed, 2, 'both listed while member2 can open the document');
  await fx.client.query('DELETE FROM drive_members WHERE drive_id = $1 AND principal_id = $2', [drive, member2]);
  const lost = await state();
  assert.equal(lost.listed, 0, 'neither listed once access is lost');
  assert.equal(lost.unread, before.unread - 2, 'the unread count drops by both');
});

