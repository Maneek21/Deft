/**
 * S3: mentions in documents, "Mentioned in", and task keys (spec 5.5, 5.10;
 * plan Task S3).
 *
 * - A document mentioned in a chat message (or another document) lists that
 *   source in its "Mentioned in" list, only for people who can see the
 *   source: a message for members of its chat, a document for people who can
 *   open it. No source's text is ever returned.
 * - A person mentioned in a document body gets one document_mention, not one
 *   per save; never the author, an agent, or someone who can't open it. Its
 *   Inbox item is keyed on the document and shown only while they can open it.
 * - A task key in a document records the cross reference and writes no task
 *   comment, in an open drive or a private one; a public-space message still
 *   leaves its generic comment. A guest on the task never sees a reference to
 *   an open-drive document they can't open.
 * - A document chip shows its title only to someone who can open it.
 * - Editors taking turns saving the same mentions never tell each other
 *   twice; a store holding only an employee's edits is published as that
 *   employee (fix round 1).
 * - A guest's document mention (G1, the owner's ruling of 4 Dec 2026) tells
 *   the mentioned person only when they can open the document AND the guest
 *   can see them; anyone else is told nothing and doesn't resolve for the
 *   guest. A guest's mention in a task comment still tells nobody.
 *   Fix round 1: the delivery checks again that the guest can still see the
 *   person; a guest's mention in a document COMMENT (S1) tells only people
 *   the guest can see, and a hidden person in the thread still gets the
 *   document_comment they'd get without the mention.
 * - With DEFT_NATIVE_MENTIONS_ENABLED off, nothing is scanned or delivered.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-mentions-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { jsonToText } from '@deft/doc-schema';
import { nativeMentionRef, nativeMentionToken, NativeMentionSourceSchema } from '@deft/shared';
import { attentionItems } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import {
  deliverNativeMention, handleNativeMentionPublication, loadNativeSource, nativeContentHash, publishNativeMentions,
  reconcileNativeMentions, resolveNativeMentions, searchNativeMentions,
} from '../src/lib/native-mentions.js';
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import { visibleAttentionCondition } from '../src/lib/attention.js';
import { documentRoutes } from '../src/routes/documents.js';
import { crossReferenceRoutes } from '../src/routes/cross-references.js';
import { handleCrossReference } from '../src/workers/handlers/cross-reference.js';
import { _getScheduledJobHandlerForTest } from '../src/workers/index.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/** The store listeners; null before S3 (a RED run). */
const mentions = await import('../src/lib/document-mentions.js').catch(() => null) as null | {
  scanStoredDocumentMentions(e: unknown): Promise<void>;
  reconcileDocumentLifecycle(e: unknown): Promise<void>;
};

/** S1's comment writes, for the guest comment-mention tests (G1 fix round 1). */
const comments = await import('../src/lib/document-comments.js').catch(() => null) as null | {
  createComment(userId: string, orgId: string, documentId: string, input: { block_id: string | null; body_json: unknown }): Promise<{ id: string }>;
  replyToComment(userId: string, orgId: string, documentId: string, commentId: string, body: unknown): Promise<{ id: string }>;
};

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let fx: DrivesFixture;
let projectId: string;
let taskId: string;
let prefix: string;

type Json = Parameters<typeof jsonToText>[0];
const text = (value: string) => ({ type: 'text', text: value });
const mention = (kind: 'person' | 'document', id: string) => ({ type: 'nativeMention', attrs: { kind, id } });
const doc = (...inline: unknown[]): Json => ({ type: 'doc', content: [{ type: 'paragraph', content: inline }] }) as Json;
/** A comment body: one paragraph of `body`, then the people `mentions` names as mention nodes. */
const commentBody = (body: string, mentions: string[] = []) => doc(text(body), ...mentions.map((id) => mention('person', id)));

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fx = await setupDrivesFixture('doc-mentions', {
    routes: [{ path: '/api/documents', app: documentRoutes }, { path: '/api', app: crossReferenceRoutes }],
  });
  prefix = `DM${randomUUID().replace(/[^a-f]/g, '').slice(0, 4).toUpperCase()}`;
  projectId = randomUUID();
  taskId = randomUUID();
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, $5, 1)`,
    [projectId, fx.orgId, `Mentions ${prefix}`, prefix, fx.people.owner]);
  // The guest is in the team chat, so the guest sees this project's task.
  await fx.client.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)`, [randomUUID(), projectId, fx.spaces.team]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    VALUES ($1, $2, $3, 1, 'Mentions target', 'todo', 'p2', $4)`, [taskId, fx.orgId, projectId, fx.people.owner]);
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (skip) return;
  if (fx) {
    const q = (statement: string) => fx.client.query(statement, [fx.orgId]);
    await q('DELETE FROM cross_references WHERE org_id = $1');
    await q('DELETE FROM task_comments WHERE org_id = $1');
    await q('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)');
    await q('DELETE FROM tasks WHERE org_id = $1');
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)');
    await q('DELETE FROM projects WHERE org_id = $1');
    await q('DELETE FROM messages WHERE org_id = $1');
    await q('DELETE FROM native_reference_states WHERE org_id = $1');
    await q('DELETE FROM job_queue WHERE org_id = $1');
    await fx.teardown();
  }
  await closeDb();
});

/** A person's own drive (one each), made on first use. */
const personalDrives = new Map<string, string>();
async function personalDrive(ownerUserId: string): Promise<string> {
  if (!personalDrives.has(ownerUserId)) personalDrives.set(ownerUserId, await fx.insertDrive({ kind: 'personal', ownerUserId, name: 'My drive' }));
  return personalDrives.get(ownerUserId)!;
}

let revision = 0;
/**
 * A derived store of `json` by `by` (a person's id, or the event's editors and agents): the row is written, then
 * the stored listener runs, as F7 does.
 */
async function store(documentId: string, json: Json, by: string | { editorIds?: string[]; agentUserIds?: string[] }): Promise<void> {
  const { editorIds = [], agentUserIds = [] } = typeof by === 'string' ? { editorIds: [by] } : by;
  const { rows: [row] } = await fx.client.query('SELECT content_json FROM documents WHERE id = $1', [documentId]);
  revision += 1;
  await fx.client.query('UPDATE documents SET content_json = $2::jsonb, content_text = $3, revision = $4 WHERE id = $1',
    [documentId, JSON.stringify(json), jsonToText(json), revision]);
  assert.ok(mentions, 'lib/document-mentions.ts exists');
  await mentions.scanStoredDocumentMentions({
    orgId: fx.orgId, documentId, editorIds, agentUserIds, actionIds: [], askerIds: [],
    previousJson: row.content_json, json, sizeBytes: 0, at: new Date(), revision,
  });
}

/** Runs the queued publications and deliveries, as the worker would. */
async function drain(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const { rows } = await fx.client.query(`SELECT id, name, data FROM job_queue WHERE org_id = $1 AND status = 'pending'
      AND name IN ('native-mention-publish', 'native-mention-deliver') ORDER BY created_at, id`, [fx.orgId]);
    if (rows.length === 0) return;
    for (const job of rows) {
      await fx.client.query(`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = $1`, [job.id]);
      if (job.name === 'native-mention-publish') await handleNativeMentionPublication(job.data);
      else await deliverNativeMention(job.data.orgId, job.data.deliveryId);
    }
  }
}

async function documentMentions(userId?: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT user_id, title, body, link, metadata FROM notifications
    WHERE org_id = $1 AND type = 'document_mention' ${userId ? 'AND user_id = $2' : ''} ORDER BY created_at`,
  userId ? [fx.orgId, userId] : [fx.orgId]);
  return rows;
}

async function mentionedIn(userId: string, documentId: string): Promise<{ status: number; body: string; rows: any[] }> {
  const res = await fx.request(userId, 'GET', `/api/documents/${documentId}/mentioned-in`);
  const body = await res.text();
  return { status: res.status, body, rows: res.status === 200 ? JSON.parse(body).mentioned_in : [] };
}

async function insertMessage(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [id, fx.orgId, spaceId, userId, content]);
  return id;
}

test("mentioning a document in a chat message lists that message in the document's Mentions panel for chat members only", { skip }, async () => {
  const { member, member2, owner, guest } = fx.people;
  const target = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Target doc' });
  const token = nativeMentionToken(nativeMentionRef('document', target));
  // `other` is private to member2; `team` is public (member, member2, guest and the agent).
  const inOther = await insertMessage(fx.spaces.other, member2, `Look at ${token} secret-chat-words`);
  const inTeam = await insertMessage(fx.spaces.team, member, `Team, see ${token} team-chat-words`);
  for (const id of [inOther, inTeam]) await reconcileNativeMentions(fx.orgId, { kind: 'message', id });
  // A document in member2's own drive mentions it too.
  const myDrive = await personalDrive(member2);
  const notes = await fx.insertDocument({ driveId: myDrive, title: 'Member2 notes' });
  await store(notes, doc(text('private-doc-words '), mention('document', target)), member2);

  const asMember2 = await mentionedIn(member2, target);
  assert.equal(asMember2.status, 200, asMember2.body);
  assert.deepEqual(asMember2.rows.map((row) => row.source_id).sort(), [inOther, inTeam, notes].sort());
  const fromOther = asMember2.rows.find((row) => row.source_id === inOther);
  assert.deepEqual(Object.keys(fromOther).sort(), ['at', 'link', 'source_id', 'source_kind', 'title']);
  assert.equal(fromOther.source_kind, 'message');
  assert.equal(fromOther.title, 'Chat message');
  assert.equal(fromOther.link, `/chat?space=${fx.spaces.other}&message=${inOther}`);
  const fromNotes = asMember2.rows.find((row) => row.source_id === notes);
  assert.deepEqual([fromNotes.source_kind, fromNotes.title, fromNotes.link], ['document', 'Member2 notes', `/d/${notes}`]);
  for (const words of ['secret-chat-words', 'team-chat-words', 'private-doc-words']) assert.equal(asMember2.body.includes(words), false, words);

  // member is in `team` only, and can't open member2's drive.
  const asMember = await mentionedIn(member, target);
  assert.deepEqual(asMember.rows.map((row) => row.source_id), [inTeam]);
  assert.equal(asMember.body.includes('Member2 notes'), false);
  // The owner can open the document but is in neither chat: a public chat they haven't joined isn't listed.
  assert.deepEqual((await mentionedIn(owner, target)).rows, []);
  // A guest can't open the document at all.
  assert.equal((await mentionedIn(guest, target)).status, 404);
  // Leaving the chat takes the message off the list.
  await fx.removeSpaceMember(fx.spaces.other, member2);
  assert.equal((await mentionedIn(member2, target)).rows.some((row) => row.source_id === inOther), false);
});

test('mentioning a person in a document sends document_mention once, not on every save', { skip }, async () => {
  const { member, member2, admin, guest, agentUser } = fx.people;
  const plan = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Launch plan' });
  const body = (...more: unknown[]) => doc(text('Secret body words '), mention('person', member2), mention('person', member),
    mention('person', agentUser), mention('person', guest), ...more);
  await store(plan, body(), member);
  await drain();
  // member2 only: not the author, not the agent, not the guest (who can't open an open drive's document).
  const told = await documentMentions();
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.equal(told[0].user_id, member2);
  assert.equal(told[0].link, `/d/${plan}`);
  assert.equal(told[0].metadata.document_id, plan);
  assert.equal(Object.hasOwn(told[0].metadata, 'comment_id'), false);
  assert.match(told[0].title, /Launch plan/);
  assert.equal(`${told[0].title} ${told[0].body}`.includes('Secret body words'), false);

  // Saving again, with more text and the same people, tells nobody again.
  await store(plan, body(text(' and more words')), member);
  await drain();
  assert.equal((await documentMentions()).length, 1);
  // A newly mentioned person is told once; member2 still once.
  await store(plan, body(text(' and more words'), mention('person', admin)), member);
  await drain();
  await store(plan, body(text(' and even more'), mention('person', admin)), member);
  await drain();
  assert.equal((await documentMentions(admin)).length, 1);
  assert.equal((await documentMentions(member2)).length, 1);

  // Its Inbox item is S2's, keyed on the document, and shown only while member2 can open it.
  const key = `document_mention:${plan}:${member2}`;
  const visible = async () => (await db.select({ id: attentionItems.id }).from(attentionItems).where(and(
    eq(attentionItems.org_id, fx.orgId), eq(attentionItems.user_id, member2), eq(attentionItems.dedupe_key, key),
    visibleAttentionCondition(member2, ['document']),
  ))).length;
  const [item] = await db.select().from(attentionItems).where(and(eq(attentionItems.user_id, member2), eq(attentionItems.dedupe_key, key)));
  assert.equal(item?.source_type, 'document');
  assert.equal(await visible(), 1);
  await fx.client.query('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = $1', [plan]);
  assert.equal(await visible(), 0);
  await fx.client.query('UPDATE documents SET is_deleted = false, deleted_at = NULL WHERE id = $1', [plan]);

  // Someone who can't open the document isn't told; once it is shared with them, the next save tells them.
  const myDrive = await personalDrive(member);
  const mine = await fx.insertDocument({ driveId: myDrive, title: 'Private plan' });
  await store(mine, doc(mention('person', member2)), member);
  await drain();
  assert.equal((await documentMentions(member2)).length, 1);
  await fx.share(mine, { user: member2 }, 'view');
  await store(mine, doc(mention('person', member2), text(' shared now')), member);
  await drain();
  assert.equal((await documentMentions(member2)).length, 2);

  // A reader can't publish a document's mentions; only an editor can.
  const source = { kind: 'document' as const, id: mine };
  const current = await loadNativeSource({ orgId: fx.orgId, userId: member2 }, source);
  assert.ok(current);
  await assert.rejects(publishNativeMentions({ orgId: fx.orgId, userId: member2 }, source, nativeContentHash(current.content)), /Only an editor/);
});

test('a document mention links to the block that holds the tag, not the top of the document (168 M4)', { skip }, async () => {
  const { member, member2, admin, owner } = fx.people;
  const block = (type: string, id: string | null, content: unknown[], attrs: Record<string, unknown> = {}) =>
    ({ type, attrs: { ...attrs, ...(id === null ? {} : { id }) }, content });
  const anchored = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Anchored plan' });
  await store(anchored, {
    type: 'doc', content: [
      block('heading', 'h-intro', [text('Intro')], { level: 2 }),
      block('paragraph', 'p-intro', [text('Nothing to see')]),
      // member2's tag sits in a paragraph inside a list item: the link names that paragraph, the nearest block.
      block('bulletList', 'l-tasks', [{ type: 'listItem', content: [block('paragraph', 'p-member2', [text('Ask '), mention('person', member2)])] }]),
      // admin is tagged twice: the first tag in reading order wins.
      block('paragraph', 'p-admin', [text('Then '), mention('person', admin)]),
      block('paragraph', 'p-admin-again', [mention('person', admin)]),
      // owner's tag is in a paragraph whose id isn't a block id: the link falls back to the list around it.
      block('bulletList', 'l-owner', [{ type: 'listItem', content: [block('paragraph', 'bad"id', [mention('person', owner)])] }]),
    ],
  } as Json, member);
  await drain();
  const linkFor = async (userId: string) => (await toldAbout(userId, anchored)).map((row) => row.link);
  assert.deepEqual(await linkFor(member2), [`/d/${anchored}?block=p-member2`]);
  assert.deepEqual(await linkFor(admin), [`/d/${anchored}?block=p-admin`]);
  assert.deepEqual(await linkFor(owner), [`/d/${anchored}?block=l-owner`]);
  // The metadata still names the document only (delivery_policy is the notification layer's own record).
  const [row] = await toldAbout(member2, anchored);
  const { delivery_policy: _policy, ...mentionMetadata } = row.metadata;
  assert.deepEqual(mentionMetadata, { document_id: anchored });

  // A tag in a block with no usable id (or none at all) links to the top, as before.
  const plain = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Plain plan' });
  await store(plain, { type: 'doc', content: [block('paragraph', `${'x'.repeat(65)}`, [mention('person', member2)])] } as Json, member);
  await drain();
  assert.deepEqual((await toldAbout(member2, plain)).map((r) => r.link), [`/d/${plain}`]);
});

test('a task key in a document creates a cross reference and no task comment, in an open drive or a private one', { skip }, async () => {
  const { member } = fx.people;
  const job = (data: Record<string, unknown>) => handleCrossReference({ id: randomUUID(), name: 'cross-reference',
    data: { content: '', orgId: fx.orgId, userId: member, ...data } } as never);
  const open = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Open spec', json: doc(text(`${prefix}-1 is next`)) });
  const myDrive = await personalDrive(member);
  const hidden = await fx.insertDocument({ driveId: myDrive, title: 'Private spec', json: doc(text(`and ${prefix}-1 again`)) });
  for (const id of [open, hidden]) await job({ sourceType: 'document', sourceId: id });
  const { rows: refs } = await fx.client.query(`SELECT source_type, source_id, context FROM cross_references
    WHERE org_id = $1 AND target_id = $2 ORDER BY source_id`, [fx.orgId, taskId]);
  assert.deepEqual(refs.filter((row) => row.source_type === 'document').map((row) => row.source_id).sort(), [open, hidden].sort());
  assert.ok(refs.every((row) => row.context === null));
  const comments = async () => (await fx.client.query('SELECT content FROM task_comments WHERE task_id = $1', [taskId])).rows;
  assert.deepEqual(await comments(), []);
  // A public-space message still leaves its generic comment, as before.
  const message = await insertMessage(fx.spaces.team, member, `Working on ${prefix}-1`);
  await job({ sourceType: 'message', sourceId: message, messageId: message, spaceId: fx.spaces.team });
  assert.deepEqual(await comments(), [{ content: 'Referenced from a public-space message' }]);
});

test("a guest on the task doesn't see a reference to an open-drive document", { skip }, async () => {
  const { rows: [ref] } = await fx.client.query(`SELECT d.id, d.title FROM cross_references x JOIN documents d ON d.id = x.source_id
    JOIN drives dr ON dr.id = d.drive_id WHERE x.org_id = $1 AND x.target_id = $2 AND dr.kind = 'open'`, [fx.orgId, taskId]);
  assert.ok(ref, 'the open-drive document references the task');
  const references = async (userId: string) => {
    const res = await fx.request(userId, 'GET', `/api/tasks/${taskId}/references`);
    const body = await res.text();
    assert.equal(res.status, 200, body);
    return { body, rows: JSON.parse(body).references as any[] };
  };
  const asGuest = await references(fx.people.guest);
  assert.equal(asGuest.rows.some((row) => row.source_id === ref.id), false);
  assert.equal(asGuest.body.includes(ref.title), false);
  // A member who can open it sees it.
  const asMember = await references(fx.people.member);
  assert.equal(asMember.rows.find((row) => row.source_id === ref.id)?.document_title, ref.title);
});

test('a document chip shows its title only to someone who can open it; document_comment sources fail closed', { skip }, async () => {
  const { member, member2, owner } = fx.people;
  const myDrive = await personalDrive(member2);
  const secret = await fx.insertDocument({ driveId: myDrive, title: 'Chip secret' });
  const ref = nativeMentionRef('document', secret);
  const [forOwner] = await resolveNativeMentions({ orgId: fx.orgId, userId: member2 }, [ref]);
  assert.deepEqual([forOwner?.state, forOwner?.label, forOwner?.href, forOwner?.group], ['available', 'Chip secret', `/d/${secret}`, 'Documents']);
  const [forMember] = await resolveNativeMentions({ orgId: fx.orgId, userId: member }, [ref]);
  assert.deepEqual(forMember, { ref, state: 'unavailable' });
  // The @ menu offers it to the people who can open it, and to no one else.
  assert.deepEqual((await searchNativeMentions({ orgId: fx.orgId, userId: member2 }, 'Chip secret')).map((item) => item.ref), [ref]);
  assert.deepEqual(await searchNativeMentions({ orgId: fx.orgId, userId: member }, 'Chip secret'), []);

  assert.equal(NativeMentionSourceSchema.safeParse({ kind: 'document_comment', id: 'comment-1' }).success, true);
  assert.equal(await loadNativeSource({ orgId: fx.orgId, userId: owner }, { kind: 'document_comment', id: secret }), null);
  const [row] = (await db.execute(sql`SELECT ${nativeSourceAccessSql(owner, sql`'document_comment'`, sql`${secret}`, sql`${fx.orgId}`)} AS visible`)).rows;
  assert.equal(row?.visible, false);
});

/** The publication jobs queued for a document, and their data. */
async function publishJobs(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT data FROM job_queue WHERE org_id = $1 AND name = 'native-mention-publish'
    AND data->'source'->>'id' = $2 ORDER BY created_at, id`, [fx.orgId, documentId]);
  return rows.map((row) => row.data);
}

test('editors taking turns saving the same mentions tell each other once, not on every turn', { skip }, async () => {
  const { member: a, member2: b } = fx.people;
  const shared = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Turns doc' });
  const body = doc(text('Both of us: '), mention('person', a), mention('person', b));
  const toldIn = async (userId: string) => (await documentMentions(userId)).filter((row) => row.metadata.document_id === shared);
  for (const editor of [a, b, a, b, a, b]) {
    await store(shared, body, editor);
    await drain();
  }
  // A's first save tells B. A put their own tag in, so nobody tells A (169); after that nothing is queued.
  assert.equal((await toldIn(b)).length, 1);
  assert.equal((await toldIn(a)).length, 0);
  assert.equal((await publishJobs(shared)).length, 1);
  const { rows: [state] } = await fx.client.query(`SELECT published_person_ids FROM native_reference_states
    WHERE org_id = $1 AND source_kind = 'document' AND source_id = $2`, [fx.orgId, shared]);
  assert.deepEqual([...state.published_person_ids].sort(), [a, b].sort());
});

/** The document_mention notifications `userId` has for `documentId`. */
const toldAbout = async (userId: string, documentId: string) =>
  (await documentMentions(userId)).filter((row) => row.metadata.document_id === documentId);

/** A document in `driveId` that the guest can edit (G1: the owner's ruling of 4 Dec 2026). */
async function guestDocument(driveId: string, title: string): Promise<string> {
  const id = await fx.insertDocument({ driveId, title });
  await fx.share(id, { user: fx.people.guest }, 'edit');
  return id;
}

test("a guest's document mention of a member who can open the document notifies that member once (one document_mention notification)", { skip }, async () => {
  const { guest, member } = fx.people;
  // member can open the document (an open drive) and shares the team chat with the guest.
  const draft = await guestDocument(fx.workspaceDriveId, 'Guest draft');
  await store(draft, doc(text('Hello '), mention('person', member), mention('person', guest)), guest);
  await drain();
  const [job] = await publishJobs(draft);
  assert.equal(job?.actorUserId, guest, 'the publication is queued as the guest');
  assert.equal(Object.hasOwn(job, 'actorEmployeeId'), false);
  const told = await toldAbout(member, draft);
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.equal(told[0].link, `/d/${draft}`);
  assert.match(told[0].title, /Guest draft/);
  // The guest, the author, is never told.
  assert.equal((await toldAbout(guest, draft)).length, 0);
  // Saving again with the same people tells nobody again.
  await store(draft, doc(text('Hello again '), mention('person', member), mention('person', guest)), guest);
  await drain();
  assert.equal((await toldAbout(member, draft)).length, 1);
});

test("a guest's document mention of a member who can't open the document notifies no one", { skip }, async () => {
  const { guest, member, member2 } = fx.people;
  // member2's own drive: member2 can open it; member, whom the guest sees in the team chat, can't.
  const notes = await guestDocument(await personalDrive(member2), 'Guest notes in a private drive');
  await store(notes, doc(mention('person', member), text(' and '), mention('person', member2)), guest);
  await drain();
  assert.equal((await toldAbout(member, notes)).length, 0, 'someone who cannot open the document is not told');
  assert.equal((await toldAbout(member2, notes)).length, 1, 'someone who can open it, and whom the guest sees, is told');
  const { rows: deliveries } = await fx.client.query(`SELECT d.recipient_user_id FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, notes]);
  assert.deepEqual(deliveries.map((row) => row.recipient_user_id), [member2]);
});

test("a guest's document mention of someone the guest can't see notifies no one, and that person doesn't resolve as a mention for the guest", { skip }, async () => {
  const { guest, member, owner } = fx.people;
  // The owner can open an open drive's document but shares no chat with the guest.
  const draft = await guestDocument(fx.workspaceDriveId, 'Guest draft for the owner');
  await store(draft, doc(mention('person', owner), text(' and '), mention('person', member)), guest);
  await drain();
  assert.equal((await toldAbout(owner, draft)).length, 0, 'a person the guest cannot see is not told');
  assert.equal((await toldAbout(member, draft)).length, 1, 'a person the guest sees, who can open it, is told');
  const { rows: deliveries } = await fx.client.query(`SELECT d.recipient_user_id FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, draft]);
  assert.deepEqual(deliveries.map((row) => row.recipient_user_id), [member]);
  const { rows: [state] } = await fx.client.query(`SELECT published_person_ids FROM native_reference_states
    WHERE org_id = $1 AND source_kind = 'document' AND source_id = $2`, [fx.orgId, draft]);
  assert.deepEqual(state.published_person_ids, [member], 'the hidden person is not recorded as told');
  // Saving again still tells the hidden person nothing.
  await store(draft, doc(mention('person', owner), text(' and again '), mention('person', member)), guest);
  await drain();
  assert.equal((await toldAbout(owner, draft)).length, 0);
  // For the guest, the hidden person resolves like an unknown id; the visible one resolves.
  const [hidden, visible] = await resolveNativeMentions({ orgId: fx.orgId, userId: guest },
    [nativeMentionRef('person', owner), nativeMentionRef('person', member)]);
  assert.deepEqual(hidden, { ref: nativeMentionRef('person', owner), state: 'unavailable' });
  assert.equal(visible?.state, 'available');
});

test('the same guest mention in a task comment still notifies no one', { skip }, async () => {
  const { guest, member } = fx.people;
  const token = nativeMentionToken(nativeMentionRef('person', member));
  // In a document, the guest's mention of member tells member (G1)...
  const draft = await guestDocument(fx.workspaceDriveId, 'Guest draft beside a task');
  await store(draft, doc(mention('person', member)), guest);
  await drain();
  assert.equal((await toldAbout(member, draft)).length, 1);
  // ...but the same mention in a task comment the guest writes (the guest sees the task through the team chat) tells nobody.
  const commentId = randomUUID();
  await fx.client.query('INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [commentId, fx.orgId, taskId, guest, `Over to ${token}`]);
  const source = { kind: 'task_comment' as const, id: commentId };
  const current = await loadNativeSource({ orgId: fx.orgId, userId: guest }, source);
  assert.ok(current, 'the guest can see the task comment');
  const contentHash = nativeContentHash(current.content);
  await assert.rejects(publishNativeMentions({ orgId: fx.orgId, userId: guest }, source, contentHash), /not available for this source/);
  await handleNativeMentionPublication({ orgId: fx.orgId, actorUserId: guest, source, contentHash });
  await drain();
  const { rows: notified } = await fx.client.query(`SELECT id FROM notifications
    WHERE org_id = $1 AND user_id = $2 AND metadata->'native_mention_source'->>'id' = $3`, [fx.orgId, member, commentId]);
  assert.deepEqual(notified, []);
  const { rows: deliveries } = await fx.client.query(`SELECT d.id FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, commentId]);
  assert.deepEqual(deliveries, []);
});

test("a guest's document mention is not delivered once the guest can no longer see the person", { skip }, async () => {
  const { guest, member } = fx.people;
  const draft = await guestDocument(fx.workspaceDriveId, 'Guest draft, late delivery');
  await store(draft, doc(mention('person', member)), guest);
  // Publication runs (member is visible to the guest then); its delivery waits in the queue.
  const { rows: publishes } = await fx.client.query(`SELECT id, data FROM job_queue WHERE org_id = $1 AND status = 'pending'
    AND name = 'native-mention-publish' AND data->'source'->>'id' = $2`, [fx.orgId, draft]);
  assert.equal(publishes.length, 1);
  await fx.client.query(`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = $1`, [publishes[0].id]);
  await handleNativeMentionPublication(publishes[0].data);
  const deliveries = async () => (await fx.client.query(`SELECT d.recipient_user_id, d.status, d.reason FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, draft])).rows;
  assert.deepEqual((await deliveries()).map((row) => [row.recipient_user_id, row.status]), [[member, 'pending']]);
  // The guest then leaves the only chat they shared with member, and the delivery runs.
  await fx.removeSpaceMember(fx.spaces.team, guest);
  try {
    await drain();
    assert.equal((await toldAbout(member, draft)).length, 0, 'nothing is sent to someone the guest can no longer see');
    assert.deepEqual((await deliveries()).map((row) => row.status), ['suppressed']);
  } finally {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, guest]);
  }
});

/** A whole-document comment thread by `userId` whose body mentions `mentions`. */
async function commentOn(userId: string, documentId: string, mentions: string[]): Promise<string> {
  assert.ok(comments, 'lib/document-comments.ts exists');
  return (await comments.createComment(userId, fx.orgId, documentId, { block_id: null, body_json: commentBody('Please look', mentions) })).id;
}

/** The notifications a comment thread (or one reply in it) sent, as [user, type], sorted. */
async function commentNotices(key: 'comment_id' | 'reply_id', id: string): Promise<Array<[string, string]>> {
  const { rows } = await fx.client.query(`SELECT user_id, type::text AS type FROM notifications WHERE org_id = $1 AND metadata->>'${key}' = $2`,
    [fx.orgId, id]);
  return rows.map((row) => [row.user_id, row.type] as [string, string]).sort();
}

/** A Workspace-drive document the guest can comment on; its creator is the owner. */
async function guestCommentDocument(title: string): Promise<string> {
  const id = await fx.insertDocument({ driveId: fx.workspaceDriveId, title });
  await fx.share(id, { user: fx.people.guest }, 'comment');
  return id;
}

test("a guest's comment mentioning a member who can open the document but shares no chat with the guest sends no document_mention", { skip }, async () => {
  const { guest, admin } = fx.people;
  // admin can open an open drive's document and shares no chat with the guest.
  const plan = await guestCommentDocument('Guest comment, hidden admin');
  const threadId = await commentOn(guest, plan, [admin]);
  assert.equal((await commentNotices('comment_id', threadId)).some(([user]) => user === admin), false, JSON.stringify(await commentNotices('comment_id', threadId)));
});

test("a guest's comment mentioning a member the guest can see and who can open the document sends one document_mention", { skip }, async () => {
  const { guest, member, admin } = fx.people;
  const plan = await guestCommentDocument('Guest comment, visible member');
  const threadId = await commentOn(guest, plan, [member, admin]);
  const notices = await commentNotices('comment_id', threadId);
  assert.deepEqual(notices.filter(([user]) => user === member), [[member, 'document_mention']]);
  assert.deepEqual(notices.filter(([user]) => user === admin), [], 'the hidden admin, mentioned in the same comment, gets nothing');
});

test("a member's comment mentioning that same hidden member still sends one document_mention", { skip }, async () => {
  const { member, admin } = fx.people;
  const plan = await guestCommentDocument('Member comment, admin');
  const threadId = await commentOn(member, plan, [admin]);
  assert.deepEqual((await commentNotices('comment_id', threadId)).filter(([user]) => user === admin), [[admin, 'document_mention']]);
});

test("a hidden person who wrote the thread and is mentioned in a guest's reply gets document_comment, not document_mention", { skip }, async () => {
  const { guest, admin } = fx.people;
  const plan = await guestCommentDocument('Admin thread, guest reply');
  const threadId = await commentOn(admin, plan, []);
  assert.ok(comments);
  const reply = await comments.replyToComment(guest, fx.orgId, plan, threadId, commentBody('Replying to', [admin]));
  assert.deepEqual((await commentNotices('reply_id', reply.id)).filter(([user]) => user === admin), [[admin, 'document_comment']]);
});

// Owner review fix round 1 (the re-review's issue 1): the people rule is
// checked again for each recipient on the transaction that writes their
// notice, under that notice's lock, not from a list read before the wait.

/** Resolves once some session in this database waits for an advisory lock (10 s at most). */
async function someoneWaitsForAdvisoryLock(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows: [row] } = await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
    if (Number((row as { n: number }).n) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('the delivery never waited on the notice lock');
}

test("fix round 1: a guest's comment job that waits on a notice lock while the guest stops seeing the person mentioned tells them nothing", { skip }, async () => {
  const { guest } = fx.people;
  // Both share the team chat with the guest now, so the job lists both as mentioned.
  const leaving = await namedMember('Lorenzo Leavingchat', true);
  const staying = await namedMember('Stella Stayingchat', true);
  const plan = await guestCommentDocument('Guest comment, chat left mid-delivery');
  const threadId = await commentOn(guest, plan, []);
  const handler = await _getScheduledJobHandlerForTest('document-notice');
  assert.ok(handler, 'the notice job is registered');
  const data = { kind: 'comment', orgId: fx.orgId, documentId: plan, commentId: threadId, replyId: null, actorId: guest,
    mentioned: [leaving, staying], commenters: [] };

  // Another delivery holds the leaving member's notice lock and writes nothing.
  await fx.client.query('BEGIN');
  let delivering: Promise<void> | null = null;
  try {
    await fx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`document-comment-notice:${fx.orgId}:${threadId}:document_mention:${leaving}`]);
    delivering = handler({ id: randomUUID(), name: 'document-notice', data, attempts: 1, orgId: fx.orgId });
    await someoneWaitsForAdvisoryLock();
    // While the job waits, the guest stops sharing a chat with that member; it commits as the lock is released.
    await fx.client.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [fx.spaces.team, leaving]);
  } finally {
    await fx.client.query('COMMIT');
  }
  await delivering;
  const told = await commentNotices('comment_id', threadId);
  assert.deepEqual(told.filter(([user]) => user === leaving), [], 'the member the guest no longer sees is told nothing');
  assert.deepEqual(told.filter(([user]) => user === staying), [[staying, 'document_mention']], 'the member still in the chat is told once');
  // Delivered again, still nothing for them.
  await handler({ id: randomUUID(), name: 'document-notice', data, attempts: 2, orgId: fx.orgId });
  assert.deepEqual((await commentNotices('comment_id', threadId)).filter(([user]) => user === leaving), []);
});

// Owner review (b): a document-body mention names its author only to a
// recipient who can see them now (the people rule, from the recipient's
// side); anyone else reads "A collaborator mentioned you in <title>", and
// nothing they get carries the author's name or id.

/** A member of the workspace named `name`, in no chat with the guest unless `seenByGuest`. */
async function namedMember(name: string, seenByGuest: boolean): Promise<string> {
  const id = await fx.addPerson();
  await fx.client.query('UPDATE users SET name = $1 WHERE id = $2', [name, id]);
  if (seenByGuest) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, id]);
  return id;
}

/** Everything the recipient gets of their notice about `documentId`: the notification, its Inbox item, as JSON. */
async function everythingTold(userId: string, documentId: string): Promise<{ notices: any[]; items: number; raw: string }> {
  const notices = await toldAbout(userId, documentId);
  const { rows: notificationRows } = await fx.client.query(`SELECT * FROM notifications WHERE org_id = $1 AND user_id = $2
    AND type = 'document_mention' AND metadata->>'document_id' = $3`, [fx.orgId, userId, documentId]);
  const { rows: items } = await fx.client.query(`SELECT * FROM attention_items WHERE org_id = $1 AND user_id = $2
    AND metadata->>'legacy_notification_id' = ANY($3::text[])`, [fx.orgId, userId, notificationRows.map((row) => row.id)]);
  return { notices, items: items.length, raw: JSON.stringify(notificationRows) + JSON.stringify(items) };
}

test('owner review (b): a member the guest can\'t see mentions the guest in a document body: "A collaborator mentioned you in …", with no name or id of theirs', { skip }, async () => {
  const { guest } = fx.people;
  const hidden = await namedMember('Hortensia Unseenmember', false);
  const plan = await guestDocument(fx.workspaceDriveId, 'Hidden author plan');
  await store(plan, doc(text('Over to '), mention('person', guest)), hidden);
  await drain();
  const { notices, items, raw } = await everythingTold(guest, plan);
  assert.equal(notices.length, 1, 'the guest is told once');
  assert.equal(notices[0].title, 'A collaborator mentioned you in Hidden author plan');
  for (const secret of ['Hortensia', 'Unseenmember', hidden]) assert.ok(!raw.includes(secret), `nothing the guest gets names ${secret}`);
  assert.equal(items, 1, 'its Inbox item is checked too');
});

test('owner review (b): a member the guest can see is still named', { skip }, async () => {
  const { guest } = fx.people;
  const seen = await namedMember('Valentina Seenmember', true);
  const plan = await guestDocument(fx.workspaceDriveId, 'Seen author plan');
  await store(plan, doc(text('Over to '), mention('person', guest)), seen);
  await drain();
  const { notices } = await everythingTold(guest, plan);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, 'Valentina Seenmember mentioned you in Seen author plan');
});

test("a store holding only an employee's edits tells the people it mentions, as that employee", { skip }, async () => {
  const { agentUser, member2 } = fx.people;
  const report = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Agent report' });
  // An agent gets nothing through an open drive (F3): it edits what is shared with it.
  await fx.share(report, { user: agentUser }, 'edit');
  const body = doc(text('Written by the agent for '), mention('person', member2));
  await store(report, body, { agentUserIds: [agentUser] });
  await drain();
  const toldIn = async () => (await documentMentions(member2)).filter((row) => row.metadata.document_id === report);
  assert.equal((await toldIn()).length, 1);
  const [job] = await publishJobs(report);
  assert.equal(job.actorUserId, agentUser);
  const { rows: [employee] } = await fx.client.query('SELECT agent_employee_id FROM users WHERE id = $1', [agentUser]);
  assert.equal(job.actorEmployeeId, employee.agent_employee_id);
  const { rows: deliveries } = await fx.client.query(`SELECT d.actor_user_id FROM native_mention_deliveries d
    JOIN native_reference_states s ON s.id = d.source_state_id WHERE s.org_id = $1 AND s.source_id = $2`, [fx.orgId, report]);
  assert.deepEqual(deliveries.map((row) => row.actor_user_id), [agentUser]);
  // The employee's next store of the same mentions tells nobody again.
  await store(report, doc(text('Revised by the agent for '), mention('person', member2)), { agentUserIds: [agentUser] });
  await drain();
  assert.equal((await toldIn()).length, 1);
});

test('with the flag off, nothing is scanned or delivered', { skip }, async () => {
  const { member, member2 } = fx.people;
  const target = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Flag target' });
  const quiet = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Quiet doc' });
  // With the flag on, the target is listed as mentioned and its chip resolves.
  const message = await insertMessage(fx.spaces.team, member, `See ${nativeMentionToken(nativeMentionRef('document', target))}`);
  await reconcileNativeMentions(fx.orgId, { kind: 'message', id: message });
  assert.equal((await mentionedIn(member2, target)).rows.length, 1);
  assert.equal((await resolveNativeMentions({ orgId: fx.orgId, userId: member2 }, [nativeMentionRef('document', target)]))[0]?.state, 'available');
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'false';
  try {
    await store(quiet, doc(mention('person', member2), mention('document', target)), member);
    assert.ok(mentions);
    await mentions.reconcileDocumentLifecycle({ type: 'created', orgId: fx.orgId, documentIds: [quiet], actorId: member });
    const { rows: states } = await fx.client.query(`SELECT id FROM native_reference_states WHERE org_id = $1 AND source_id = $2`, [fx.orgId, quiet]);
    assert.deepEqual(states, []);
    const { rows: jobs } = await fx.client.query(`SELECT id FROM job_queue WHERE org_id = $1 AND data->'source'->>'id' = $2`, [fx.orgId, quiet]);
    assert.deepEqual(jobs, []);
    const listed = await mentionedIn(member2, target);
    assert.equal(listed.status, 200, listed.body);
    assert.deepEqual(listed.rows, []);
    const [chip] = await resolveNativeMentions({ orgId: fx.orgId, userId: member2 }, [nativeMentionRef('document', target)]);
    assert.equal(chip?.state, 'unavailable');
  } finally {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  }
  await drain();
  assert.equal((await documentMentions(member2)).filter((row) => row.metadata.document_id === quiet).length, 0);
});
