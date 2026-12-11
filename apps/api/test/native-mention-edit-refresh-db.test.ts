/**
 * 168 M1, edit refresh: a chat mention stores the message's text with the
 * notice (#845's storedMessagePreview). When the author edits the message and
 * the person is still tagged, their Inbox row and notification show the new
 * text, not the old one. Someone whose tag the edit took out never gets the
 * new text; an agent's passive feed stays without text; a publication for an
 * older version of the message (superseded by a later edit) changes nothing.
 *
 * Made-up people (fixtures/native-mentions.ts): Jordan writes, Sam and Riley
 * are mentioned.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import { attentionItems, messages, nativeMentionDeliveries, nativeReferenceStates, notifications, orgMembers, spaceMembers, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { deliverNativeMention, enqueueNativeMentionPublication, handleNativeMentionPublication, nativeContentHash } from '../src/lib/native-mentions.js';
import { createNativeMentionFixture, cleanupNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
const originalNative = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let fixture: Awaited<ReturnType<typeof createNativeMentionFixture>>;
const rileyId = randomUUID();

const tag = (userId: string) => nativeMentionToken(nativeMentionRef('person', userId));

/** The publish job for the message's current content (or `content`, for an older version), then each new delivery. */
async function publish(messageId: string, content?: string) {
  const source: NativeMentionSource = { kind: 'message', id: messageId };
  const [row] = await db.select({ content: messages.content }).from(messages).where(eq(messages.id, messageId));
  await handleNativeMentionPublication({ orgId: fixture.orgId, actorUserId: fixture.ownerId, source, contentHash: nativeContentHash(content ?? row!.content) });
  const pending = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, fixture.orgId), eq(nativeReferenceStates.source_id, messageId), eq(nativeMentionDeliveries.status, 'pending')));
  for (const { id } of pending) await deliverNativeMention(fixture.orgId, id);
}

async function post(content: string) {
  const [message] = await db.insert(messages).values({ org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content }).returning();
  await publish(message!.id);
  return message!.id;
}

/** An edit as PATCH /api/messages/:id saves it (the update and the queued publication in one transaction), then the queued job. */
async function edit(messageId: string, content: string) {
  const source: NativeMentionSource = { kind: 'message', id: messageId };
  await db.transaction(async (tx) => {
    await tx.update(messages).set({ content, edited_at: new Date() }).where(eq(messages.id, messageId));
    await enqueueNativeMentionPublication(tx, { orgId: fixture.orgId, userId: fixture.ownerId }, source, content);
  });
  const jobs = await db.execute(sql`SELECT id, data FROM job_queue WHERE org_id = ${fixture.orgId} AND status = 'pending'
    AND name = 'native-mention-publish' AND data->'source'->>'id' = ${messageId} ORDER BY created_at, id`) as unknown as { rows: Array<{ id: string; data: any }> };
  assert.ok(jobs.rows.length > 0, 'the edit queued its publication');
  for (const job of jobs.rows) {
    await db.execute(sql`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = ${job.id}`);
    await handleNativeMentionPublication(job.data);
  }
  const pending = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, fixture.orgId), eq(nativeReferenceStates.source_id, messageId), eq(nativeMentionDeliveries.status, 'pending')));
  for (const { id } of pending) await deliverNativeMention(fixture.orgId, id);
}

/** What `userId` was told about `messageId`: the stored bodies of their attention item and notification. */
async function told(userId: string, messageId: string) {
  const [delivery] = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, fixture.orgId), eq(nativeReferenceStates.source_id, messageId),
      eq(nativeMentionDeliveries.recipient_user_id, userId), eq(nativeMentionDeliveries.status, 'delivered')))
    .orderBy(sql`${nativeMentionDeliveries.publication_revision} DESC`).limit(1);
  assert(delivery, 'a delivered mention');
  const [item] = await db.select({ body: attentionItems.body }).from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, delivery.id)));
  const [notice] = await db.select({ body: notifications.body }).from(notifications).where(eq(notifications.id, delivery.id));
  return { listed: Boolean(item), item: item?.body ?? null, notice: notice ? notice.body : undefined };
}

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fixture = await createNativeMentionFixture();
  await db.insert(users).values({ id: rileyId, name: 'Riley', email: `riley-${rileyId}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: fixture.orgId, user_id: rileyId, role: 'member' });
  await db.insert(spaceMembers).values({ space_id: fixture.publicSpaceId, user_id: rileyId });
});

after(async () => {
  if (originalNative === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = originalNative;
  try {
    if (!fixture) return;
    const org = fixture.orgId;
    await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
    for (const table of ['attention_deliveries', 'attention_events', 'native_mention_deliveries']) {
      await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
    }
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, rileyId));
    await db.delete(orgMembers).where(eq(orgMembers.user_id, rileyId));
    await cleanupNativeMentionFixture(fixture);
    await db.delete(users).where(eq(users.id, rileyId));
  } finally { await closeDb(); }
});

test('an edit that keeps the tag refreshes the stored text: the Inbox row and the notification show the new text', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} the launch is on Tuesday.`);
  assert.match((await told(fixture.samId, id)).item ?? '', /the launch is on Tuesday\./);
  await edit(id, `${tag(fixture.samId)} the launch moved to Thursday.`);
  const after = await told(fixture.samId, id);
  assert.match(after.item ?? '', /the launch moved to Thursday\./, 'the Inbox row shows the edited text');
  assert.match(after.notice ?? '', /the launch moved to Thursday\./, 'the notification shows it too');
  assert.equal(`${after.item} ${after.notice}`.includes('Tuesday'), false, 'the old text is gone');
});

test('someone whose tag the edit took out never gets the new text; the one still tagged does', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} ${tag(rileyId)} draft budget is 10k.`);
  await edit(id, `${tag(fixture.samId)} final budget is 14k, Riley is off this one.`);
  const sam = await told(fixture.samId, id);
  assert.match(sam.item ?? '', /final budget is 14k/);
  const riley = await told(rileyId, id);
  assert.match(riley.item ?? '', /draft budget is 10k/, 'Riley keeps the words they were tagged in');
  assert.equal(`${riley.item} ${riley.notice}`.includes('14k'), false, 'Riley, no longer tagged, is never sent the new text');
});

test("an agent's passive feed stays without text after an edit, and it gets no notification", { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.agentId)} ${tag(fixture.samId)} please summarise the numbers.`);
  await edit(id, `${tag(fixture.agentId)} ${tag(fixture.samId)} please summarise the final numbers.`);
  const agent = await told(fixture.agentId, id);
  assert.ok(agent.listed, 'the agent has its passive feed item');
  assert.equal(agent.item, null);
  assert.equal(agent.notice, undefined);
  assert.match((await told(fixture.samId, id)).item ?? '', /final numbers/);
});

test('a publication for an older version, superseded by a later edit, changes nothing; the later one shows the latest text', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} version one.`;
  const id = await post(first);
  const second = `${tag(fixture.samId)} version two.`;
  await db.update(messages).set({ content: `${tag(fixture.samId)} version three.` }).where(eq(messages.id, id));
  await publish(id, second); // the job queued for version two, after version three was saved: a revision conflict
  assert.match((await told(fixture.samId, id)).item ?? '', /version one\./, 'the stale job wrote nothing');
  await publish(id);
  assert.match((await told(fixture.samId, id)).item ?? '', /version three\./);
});

test('an edit with no change to the text writes nothing new', { skip: !enabled }, async () => {
  const content = `${tag(fixture.samId)} same words.`;
  const id = await post(content);
  const [before] = await db.select({ updated: attentionItems.updated_at }).from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.user_id, fixture.samId), sql`${attentionItems.body} LIKE '%same words.%'`));
  assert(before, 'the notice holds the text');
  await edit(id, content);
  const [afterRow] = await db.select({ updated: attentionItems.updated_at }).from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.user_id, fixture.samId), sql`${attentionItems.body} LIKE '%same words.%'`));
  assert(afterRow, 'and still does');
  assert.equal(afterRow.updated.getTime(), before.updated.getTime());
});

test('an edit back to earlier words (A, then B, then A again) shows A again: each edit is its own publication', { skip: !enabled }, async () => {
  const a = `${tag(fixture.samId)} meet at 3.`;
  const id = await post(a);
  await edit(id, a); // an edit that changes nothing, with A's words
  await edit(id, `${tag(fixture.samId)} meet at 3, door code 4471.`);
  assert.match((await told(fixture.samId, id)).item ?? '', /door code 4471/);
  await edit(id, a);
  const back = await told(fixture.samId, id);
  assert.match(back.item ?? '', /meet at 3\./);
  assert.equal(`${back.item} ${back.notice}`.includes('door code'), false, 'the words taken out are gone from the notice');
});
