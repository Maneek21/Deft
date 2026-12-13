/**
 * 168 M1, edit refresh, written blind from the spec by a hostile tester (the
 * implementation was not read). With native chat mentions on, a delivered
 * chat mention stores storedMessagePreview(content) on the recipient's
 * attention item and notification. When the author edits the message, every
 * person still tagged has that stored text rewritten to the new words; a
 * person the edit untagged keeps the old words and never sees the new ones; an
 * agent stays without text; an unchanged edit writes nothing; a superseded
 * publication writes nothing; nothing leaks across orgs or messages.
 *
 * Made-up people (fixtures/native-mentions.ts, plus Riley here): Jordan
 * writes, Sam and Riley are mentioned, Rita Research is an agent, and "Other
 * workspace user" owns the second org.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import {
  attentionItems, messages, nativeMentionDeliveries, nativeReferenceStates, notifications, orgMembers, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  deliverNativeMention, enqueueNativeMentionPublication, handleNativeMentionPublication, nativeContentHash,
  NativeMentionError, publishNativeMentions,
} from '../src/lib/native-mentions.js';
import { storedMessagePreview } from '../src/lib/preview-cut.js';
import { createNativeMentionFixture, cleanupNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
const originalNative = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let fixture: Awaited<ReturnType<typeof createNativeMentionFixture>>;
const rileyId = randomUUID();
let dmSpaceId = '';
let otherSpaceId = '';

type Actor = { orgId: string; userId: string };
type Job = { id: string; data: Parameters<typeof handleNativeMentionPublication>[0] };

const tag = (userId: string) => nativeMentionToken(nativeMentionRef('person', userId));
const jordan = (): Actor => ({ orgId: fixture.orgId, userId: fixture.ownerId });
const outsider = (): Actor => ({ orgId: fixture.otherOrgId, userId: fixture.outsiderId });

/** Every delivery for `messageId` in `orgId`, optionally only `status` ones, oldest publication first. */
async function deliveriesFor(orgId: string, messageId: string, filter: { status?: string; recipient?: string } = {}) {
  const conditions = [eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_id, messageId)];
  if (filter.status) conditions.push(eq(nativeMentionDeliveries.status, filter.status));
  if (filter.recipient) conditions.push(eq(nativeMentionDeliveries.recipient_user_id, filter.recipient));
  return db.select({
    id: nativeMentionDeliveries.id, status: nativeMentionDeliveries.status, recipient: nativeMentionDeliveries.recipient_user_id,
    revision: nativeMentionDeliveries.publication_revision,
  }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(...conditions))
    .orderBy(nativeMentionDeliveries.publication_revision, nativeMentionDeliveries.created_at);
}

/** Runs the delivery job for every pending delivery of `messageId`, as 'native-mention-deliver' does. */
async function deliverPending(orgId: string, messageId: string) {
  for (const { id } of await deliveriesFor(orgId, messageId, { status: 'pending' })) await deliverNativeMention(orgId, id);
}

/** The publish job for the message's current content (or `content`, an older version), without delivering. */
async function publishOnly(actor: Actor, messageId: string, content?: string) {
  const source: NativeMentionSource = { kind: 'message', id: messageId };
  const [row] = await db.select({ content: messages.content }).from(messages).where(eq(messages.id, messageId));
  await handleNativeMentionPublication({ orgId: actor.orgId, actorUserId: actor.userId, source, contentHash: nativeContentHash(content ?? row!.content) });
}

async function post(content: string, options: { actor?: Actor; spaceId?: string; parentId?: string | null; deliver?: boolean } = {}) {
  const actor = options.actor ?? jordan();
  const [message] = await db.insert(messages).values({
    org_id: actor.orgId, space_id: options.spaceId ?? fixture.publicSpaceId, user_id: actor.userId, content, parent_id: options.parentId ?? null,
  }).returning();
  await publishOnly(actor, message!.id);
  if (options.deliver !== false) await deliverPending(actor.orgId, message!.id);
  return message!.id;
}

/** The pending publish jobs queued for `messageId`, oldest first. */
async function pendingJobs(orgId: string, messageId: string): Promise<Job[]> {
  const jobs = await db.execute(sql`SELECT id, data FROM job_queue WHERE org_id = ${orgId} AND status = 'pending'
    AND name = 'native-mention-publish' AND data->'source'->>'id' = ${messageId} ORDER BY created_at, id`) as unknown as { rows: Job[] };
  return jobs.rows;
}

async function runJob(job: Job) {
  await db.execute(sql`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = ${job.id}`);
  await handleNativeMentionPublication(job.data);
}

/**
 * Saves an edit as PATCH /api/messages/:id does (the update and the queued
 * publication in one transaction), by `editor` (the author unless given). Runs
 * nothing. Returns false when the save itself was refused (rolled back).
 */
async function saveEdit(actor: Actor, messageId: string, content: string, editor?: string) {
  const source: NativeMentionSource = { kind: 'message', id: messageId };
  try {
    await db.transaction(async (tx) => {
      await tx.update(messages).set({ content, edited_at: new Date() }).where(eq(messages.id, messageId));
      await enqueueNativeMentionPublication(tx, { orgId: actor.orgId, userId: editor ?? actor.userId }, source, content);
    });
    return true;
  } catch (error) {
    if (error instanceof NativeMentionError) return false;
    throw error;
  }
}

/** An edit, then its queued publish job(s), then each new delivery. */
async function edit(messageId: string, content: string, options: { actor?: Actor; editor?: string } = {}) {
  const actor = options.actor ?? jordan();
  const saved = await saveEdit(actor, messageId, content, options.editor);
  for (const job of await pendingJobs(actor.orgId, messageId)) await runJob(job);
  await deliverPending(actor.orgId, messageId);
  return saved;
}

/** The stored notice for one delivery: its attention item and notification. */
async function notice(orgId: string, deliveryId: string) {
  const [item] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, orgId), eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, deliveryId)));
  const [note] = await db.select().from(notifications).where(eq(notifications.id, deliveryId));
  return { item, note };
}

/** What `userId` was told about `messageId` by their latest delivered mention. */
async function told(userId: string, messageId: string, orgId = fixture.orgId) {
  const delivered = await deliveriesFor(orgId, messageId, { status: 'delivered', recipient: userId });
  const latest = delivered.at(-1);
  assert(latest, 'a delivered mention');
  const { item, note } = await notice(orgId, latest.id);
  assert(item, 'the delivered mention has its attention item');
  return { deliveryId: latest.id, item: item.body, notice: note ? note.body : undefined, itemRow: item, noteRow: note };
}

/** Every attention item and notification body in both orgs, with updated_at: to show nothing else moved. */
async function snapshot() {
  const orgIds = [fixture.orgId, fixture.otherOrgId];
  const items = await db.select({ id: attentionItems.id, body: attentionItems.body, updated: attentionItems.updated_at })
    .from(attentionItems).where(inArray(attentionItems.org_id, orgIds));
  const notes = await db.select({ id: notifications.id, body: notifications.body, updated: notifications.updated_at })
    .from(notifications).where(inArray(notifications.org_id, orgIds));
  const out = new Map<string, string>();
  for (const row of items) out.set(`item:${row.id}`, `${row.body}|${row.updated.getTime()}`);
  for (const row of notes) out.set(`note:${row.id}`, `${row.body}|${row.updated.getTime()}`);
  return out;
}

const hasLoneSurrogate = (text: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fixture = await createNativeMentionFixture();
  await db.insert(users).values({ id: rileyId, name: 'Riley', email: `riley-${rileyId}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values([
    { org_id: fixture.orgId, user_id: rileyId, role: 'member' },
    // Sam belongs to both workspaces: the same recipient in another org.
    { org_id: fixture.otherOrgId, user_id: fixture.samId, role: 'member' },
  ]);
  await db.insert(spaceMembers).values({ space_id: fixture.publicSpaceId, user_id: rileyId });
  dmSpaceId = randomUUID();
  otherSpaceId = randomUUID();
  await db.insert(spaces).values([
    { id: dmSpaceId, org_id: fixture.orgId, name: 'jordan-sam', type: 'dm', created_by: fixture.ownerId },
    { id: otherSpaceId, org_id: fixture.otherOrgId, name: 'Other launch room', type: 'public', created_by: fixture.outsiderId },
  ]);
  await db.insert(spaceMembers).values([
    { space_id: dmSpaceId, user_id: fixture.ownerId }, { space_id: dmSpaceId, user_id: fixture.samId },
    { space_id: otherSpaceId, user_id: fixture.outsiderId }, { space_id: otherSpaceId, user_id: fixture.samId },
  ]);
});

after(async () => {
  if (originalNative === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = originalNative;
  try {
    if (!fixture) return;
    for (const org of [fixture.orgId, fixture.otherOrgId]) {
      await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
      for (const table of ['attention_deliveries', 'attention_events', 'native_mention_deliveries']) {
        await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
      }
    }
    await db.delete(spaceMembers).where(eq(spaceMembers.user_id, rileyId));
    await db.delete(orgMembers).where(eq(orgMembers.user_id, rileyId));
    await cleanupNativeMentionFixture(fixture);
    await db.delete(users).where(eq(users.id, rileyId));
  } finally { await closeDb(); }
});

test('delivery stores exactly storedMessagePreview on both the attention item and a mention notification', { skip: !enabled }, async () => {
  const content = `${tag(fixture.samId)} the kiln schedule is posted.`;
  const id = await post(content);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(content));
  assert.equal(sam.notice, storedMessagePreview(content));
  assert.equal(sam.noteRow?.type, 'mention');
});

test('an edit keeping the tag rewrites both stored bodies to exactly storedMessagePreview(new content), with no new delivery', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} pottery class at 6.`);
  const next = `${tag(fixture.samId)} pottery class moved to 7, bring an apron.`;
  await edit(id, next);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(next));
  assert.equal(sam.notice, storedMessagePreview(next));
  assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: fixture.samId })).length, 1, 'an edit that keeps the tag does not ping again');
});

test('HTML and script-like text in the edit is stored escaped, never as markup', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} plain words first.`);
  const next = `${tag(fixture.samId)} <b>bold</b> <img src=x onerror="alert(1)"> <script>alert("x")</script> 5 < 6 & 'quoted' "double"`;
  await edit(id, next);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(next));
  assert.equal(sam.notice, storedMessagePreview(next));
  for (const body of [sam.item ?? '', sam.notice ?? '']) {
    assert.equal(/<script|<img|<b>/i.test(body), false, 'no live markup in the stored text');
    assert.equal(body.includes('plain words first'), false);
  }
});

test('an edit over 200 characters, cut in the middle of an emoji, stores the cut preview with no broken character', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} short.`);
  const head = `${tag(fixture.samId)} `;
  // A family emoji (8 UTF-16 units, one character as shown) straddling unit 200.
  const family = '\u{1F469}‍\u{1F469}‍\u{1F467}';
  const next = head + 'a'.repeat(Math.max(0, 200 - head.length - 3)) + family.repeat(10) + ' tail words that never fit';
  assert.ok(next.length > 200);
  await edit(id, next);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(next));
  assert.equal(sam.notice, storedMessagePreview(next));
  assert.equal(hasLoneSurrogate(sam.item ?? ''), false, 'no half of an emoji');
  assert.equal((sam.item ?? '').includes('tail words'), false);
  assert.equal((sam.item ?? '').includes('short.'), false);
});

test('two people, one untagged by the edit: the untagged one keeps the old words exactly, the other gets the new', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} ${tag(rileyId)} the venue deposit is 300.`;
  const id = await post(first);
  const rileyBefore = await told(rileyId, id);
  const next = `${tag(fixture.samId)} the venue deposit is 450, Riley can skip this.`;
  await edit(id, next);
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(next));
  const riley = await told(rileyId, id);
  assert.equal(riley.item, storedMessagePreview(first));
  assert.equal(riley.notice, storedMessagePreview(first));
  assert.equal(riley.itemRow.updated_at.getTime(), rileyBefore.itemRow.updated_at.getTime(), 'Riley\'s notice was not touched at all');
  // A later edit (still without Riley) must not write to Riley either.
  const third = `${tag(fixture.samId)} the venue deposit is 450, paid.`;
  await edit(id, third);
  const rileyLater = await told(rileyId, id);
  assert.equal(rileyLater.item, storedMessagePreview(first));
  assert.equal(`${rileyLater.item} ${rileyLater.notice}`.includes('is 450'), false);
});

test('a person newly tagged by the edit is delivered normally with the new words', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} kickoff notes.`);
  const next = `${tag(fixture.samId)} ${tag(rileyId)} kickoff notes, Riley please add the timeline.`;
  await edit(id, next);
  const riley = await told(rileyId, id);
  assert.equal(riley.item, storedMessagePreview(next));
  assert.equal(riley.notice, storedMessagePreview(next));
  assert.equal(riley.noteRow?.type, 'mention');
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(next));
});

test('an agent stays without text and without a notification, whether kept, newly tagged or untagged by edits', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.agentId)} ${tag(fixture.samId)} please tally the votes.`);
  await edit(id, `${tag(fixture.agentId)} ${tag(fixture.agent2Id)} ${tag(fixture.samId)} please tally the final votes.`);
  for (const agent of [fixture.agentId, fixture.agent2Id]) {
    const seen = await told(agent, id);
    assert.equal(seen.item, null, 'an agent\'s passive feed holds no text');
    assert.equal(seen.notice, undefined, 'an agent gets no notification');
  }
  await edit(id, `${tag(fixture.samId)} please tally the final votes, agents off.`);
  for (const agent of [fixture.agentId, fixture.agent2Id]) assert.equal((await told(agent, id)).item, null);
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(`${tag(fixture.samId)} please tally the final votes, agents off.`));
});

test('an edit that does not change the text writes nothing: attention item and notification untouched', { skip: !enabled }, async () => {
  const content = `${tag(fixture.samId)} ${tag(rileyId)} identical words here.`;
  const id = await post(content);
  const before = await snapshot();
  await edit(id, content);
  const afterEdit = await snapshot();
  for (const [key, value] of before) assert.equal(afterEdit.get(key), value, `${key} was not written`);
  assert.equal(afterEdit.size, before.size, 'no new notice');
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(content));
  assert.equal((await deliveriesFor(fixture.orgId, id)).length, 2, 'no new delivery for anyone');
});

test('an edit that only reorders the tags refreshes both to the reordered text and pings no one again', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} ${tag(rileyId)} rota for Sunday.`);
  const next = `${tag(rileyId)} ${tag(fixture.samId)} rota for Sunday.`;
  await edit(id, next);
  for (const person of [fixture.samId, rileyId]) {
    const seen = await told(person, id);
    assert.equal(seen.item, storedMessagePreview(next));
    assert.equal(seen.notice, storedMessagePreview(next));
    assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: person })).length, 1);
  }
});

test('a person tagged twice gets one delivery, and an edit that drops one of the two tags still refreshes them', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} and again ${tag(fixture.samId)}: the keys are at reception.`;
  const id = await post(first);
  assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: fixture.samId })).length, 1);
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(first));
  const next = `${tag(fixture.samId)} the keys moved to the back office.`;
  await edit(id, next);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(next));
  assert.equal(sam.notice, storedMessagePreview(next));
  assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: fixture.samId })).length, 1);
});

test('a thread reply and a direct message refresh too', { skip: !enabled }, async () => {
  const parent = await post('Workshop thread, no mentions here.');
  const reply = await post(`${tag(fixture.samId)} reply: room B.`, { parentId: parent });
  const replyNext = `${tag(fixture.samId)} reply: room C after all.`;
  await edit(reply, replyNext);
  assert.equal((await told(fixture.samId, reply)).item, storedMessagePreview(replyNext));
  assert.equal((await told(fixture.samId, reply)).notice, storedMessagePreview(replyNext));

  const dm = await post(`${tag(fixture.samId)} can you water the plants?`, { spaceId: dmSpaceId });
  const dmNext = `${tag(fixture.samId)} can you water the plants on Friday?`;
  await edit(dm, dmNext);
  assert.equal((await told(fixture.samId, dm)).item, storedMessagePreview(dmNext));
  assert.equal((await told(fixture.samId, dm)).notice, storedMessagePreview(dmNext));
});

test('an edit by someone other than the author is refused at publication (FORBIDDEN) and writes nothing', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} ${tag(rileyId)} the quiz starts at 8.`;
  const id = await post(first);
  const before = await snapshot();
  const forged = `${tag(fixture.samId)} ${tag(rileyId)} the quiz is cancelled, says Sam.`;
  // Sam saves an edit to Jordan's message and queues the publication under Sam's own id.
  await edit(id, forged, { editor: fixture.samId });
  assert.deepEqual(await snapshot(), before, 'no stored text changed');
  assert.equal((await told(rileyId, id)).item, storedMessagePreview(first));
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(first));
  // Calling the publication directly as Sam is refused with FORBIDDEN.
  await assert.rejects(
    publishNativeMentions({ orgId: fixture.orgId, userId: fixture.samId }, { kind: 'message', id }, nativeContentHash(forged)),
    (error: unknown) => error instanceof NativeMentionError && error.code === 'FORBIDDEN',
  );
  assert.deepEqual(await snapshot(), before);
});

test('many rapid edits whose jobs run out of order end on the latest words; stale jobs write nothing', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} draft 0.`);
  const drafts = [1, 2, 3, 4].map(n => `${tag(fixture.samId)} draft ${n}.`);
  for (const draft of drafts) assert.ok(await saveEdit(jordan(), id, draft));
  const jobs = await pendingJobs(fixture.orgId, id);
  assert.ok(jobs.length > 0, 'the edits queued publications');
  // Latest first, then the older ones: each older job is superseded and must change nothing.
  const reversed = [...jobs].reverse();
  await runJob(reversed[0]!);
  await deliverPending(fixture.orgId, id);
  const latest = storedMessagePreview(drafts[3]!);
  assert.equal((await told(fixture.samId, id)).item, latest);
  const settled = await told(fixture.samId, id);
  for (const job of reversed.slice(1)) {
    await runJob(job);
    await deliverPending(fixture.orgId, id);
    const now = await told(fixture.samId, id);
    assert.equal(now.item, latest, 'a superseded job does not roll the text back');
    assert.equal(now.notice, latest);
    assert.equal(now.itemRow.updated_at.getTime(), settled.itemRow.updated_at.getTime(), 'and writes nothing');
  }
});

test('a stale job that would have untagged Riley, run after the newer one, leaves Riley on the newest words', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} ${tag(rileyId)} lunch order v1.`);
  const v2 = `${tag(fixture.samId)} lunch order v2, Riley out.`;
  const v3 = `${tag(fixture.samId)} ${tag(rileyId)} lunch order v3, Riley back in.`;
  assert.ok(await saveEdit(jordan(), id, v2));
  assert.ok(await saveEdit(jordan(), id, v3));
  const jobs = await pendingJobs(fixture.orgId, id);
  for (const job of [...jobs].reverse()) { await runJob(job); await deliverPending(fixture.orgId, id); }
  assert.equal((await told(rileyId, id)).item, storedMessagePreview(v3));
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(v3));
  assert.equal(`${(await told(rileyId, id)).notice}`.includes('Riley out'), false, 'Riley never saw v2');
});

test('A, then B, then A again: each edit is its own publication and the text returns to A', { skip: !enabled }, async () => {
  const a = `${tag(fixture.samId)} ${tag(rileyId)} the meeting is in room 5.`;
  const b = `${tag(fixture.samId)} ${tag(rileyId)} the meeting is in room 9, gate code 2210.`;
  const id = await post(a);
  await edit(id, b);
  assert.equal((await told(rileyId, id)).item, storedMessagePreview(b));
  await edit(id, a);
  for (const person of [fixture.samId, rileyId]) {
    const seen = await told(person, id);
    assert.equal(seen.item, storedMessagePreview(a));
    assert.equal(seen.notice, storedMessagePreview(a));
    assert.equal(`${seen.item} ${seen.notice}`.includes('gate code'), false);
  }
});

test('a tag removed and then re-added by a separate publication pings Sam again with the latest words; Sam never got the middle words', { skip: !enabled }, async () => {
  const id = await post(`${tag(fixture.samId)} alpha: bake sale on Saturday.`);
  const middle = 'beta: bake sale moved, ask Jordan for the float of 75.';
  await edit(id, middle);
  const back = `${tag(fixture.samId)} gamma: bake sale back on Saturday.`;
  await edit(id, back);
  const delivered = await deliveriesFor(fixture.orgId, id, { status: 'delivered', recipient: fixture.samId });
  assert.equal(delivered.length, 2, 'the re-added tag is a new delivery (designed behaviour)');
  const latest = await told(fixture.samId, id);
  assert.equal(latest.item, storedMessagePreview(back));
  assert.equal(latest.notice, storedMessagePreview(back));
  for (const { id: deliveryId } of delivered) {
    const { item, note } = await notice(fixture.orgId, deliveryId);
    assert.equal(`${item?.body} ${note?.body}`.includes('float of 75'), false, 'Sam was untagged while the middle words stood');
  }
});

test('another message\'s notices are untouched by an edit, even with identical words and the same recipient', { skip: !enabled }, async () => {
  const words = `${tag(fixture.samId)} twin message, same words.`;
  const one = await post(words);
  const two = await post(words);
  const twoBefore = await told(fixture.samId, two);
  const next = `${tag(fixture.samId)} twin message, now different.`;
  await edit(one, next);
  assert.equal((await told(fixture.samId, one)).item, storedMessagePreview(next));
  const twoAfter = await told(fixture.samId, two);
  assert.equal(twoAfter.item, storedMessagePreview(words));
  assert.equal(twoAfter.notice, storedMessagePreview(words));
  assert.equal(twoAfter.itemRow.updated_at.getTime(), twoBefore.itemRow.updated_at.getTime());
});

test('nothing leaks across orgs: the same recipient\'s notice in another org is untouched, and forged cross-org jobs write nothing', { skip: !enabled }, async () => {
  const words = `${tag(fixture.samId)} shared words across workspaces.`;
  const mine = await post(words);
  const theirs = await post(words, { actor: outsider(), spaceId: otherSpaceId });
  const theirsBefore = await told(fixture.samId, theirs, fixture.otherOrgId);
  assert.equal(theirsBefore.item, storedMessagePreview(words), 'Sam was told in the other org too');

  const next = `${tag(fixture.samId)} only the first workspace changed this.`;
  await edit(mine, next);
  assert.equal((await told(fixture.samId, mine)).item, storedMessagePreview(next));
  const theirsAfter = await told(fixture.samId, theirs, fixture.otherOrgId);
  assert.equal(theirsAfter.item, storedMessagePreview(words));
  assert.equal(theirsAfter.notice, storedMessagePreview(words));
  assert.equal(theirsAfter.itemRow.updated_at.getTime(), theirsBefore.itemRow.updated_at.getTime());

  // The other org's author edits their own message: the first org's notice stays.
  const theirsNext = `${tag(fixture.samId)} the other workspace edited its own.`;
  await edit(theirs, theirsNext, { actor: outsider() });
  assert.equal((await told(fixture.samId, theirs, fixture.otherOrgId)).item, storedMessagePreview(theirsNext));
  assert.equal((await told(fixture.samId, mine)).item, storedMessagePreview(next));

  // Forged publications: a message of one org published under the other org, or by a non-member.
  const forged = `${tag(fixture.samId)} forged words from nowhere.`;
  await db.update(messages).set({ content: forged }).where(eq(messages.id, mine));
  const before = await snapshot();
  const hash = nativeContentHash(forged);
  const source: NativeMentionSource = { kind: 'message', id: mine };
  for (const data of [
    { orgId: fixture.otherOrgId, actorUserId: fixture.ownerId, source, contentHash: hash },
    { orgId: fixture.otherOrgId, actorUserId: fixture.outsiderId, source, contentHash: hash },
    { orgId: fixture.orgId, actorUserId: fixture.outsiderId, source, contentHash: hash },
  ]) {
    try { await handleNativeMentionPublication(data); } catch { /* a refusal is fine; a write is not */ }
    await deliverPending(fixture.orgId, mine);
    await deliverPending(fixture.otherOrgId, mine);
  }
  assert.deepEqual(await snapshot(), before, 'no forged job wrote anything anywhere');
  assert.equal((await told(fixture.samId, mine)).item, storedMessagePreview(next));
});

test('a delivery whose status is not delivered is not rewritten by the edit\'s publication', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} ${tag(rileyId)} the raffle draw is at noon.`;
  const id = await post(first);
  const rileyDelivery = (await told(rileyId, id)).deliveryId;
  // Riley's delivery is no longer "delivered" (as when the notification policy suppresses it): spec 6, not rewritten.
  await db.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: 'notification_policy' }).where(eq(nativeMentionDeliveries.id, rileyDelivery));
  const before = await notice(fixture.orgId, rileyDelivery);
  const next = `${tag(fixture.samId)} ${tag(rileyId)} the raffle draw moved to 1pm.`;
  await edit(id, next);
  assert.equal((await told(fixture.samId, id)).item, storedMessagePreview(next));
  const afterEdit = await notice(fixture.orgId, rileyDelivery);
  assert.equal(afterEdit.item?.body, storedMessagePreview(first));
  assert.equal(afterEdit.note?.body, storedMessagePreview(first));
  assert.equal(afterEdit.item?.updated_at.getTime(), before.item?.updated_at.getTime());
});

test('an edit published during delivery updates both copies of the mention text', { skip: !enabled }, async (t) => {
  const first = `${tag(fixture.samId)} rehearsal at noon`;
  const next = `${tag(fixture.samId)} rehearsal at three`;
  const id = await post(first, { deliver: false });
  const [pending] = await deliveriesFor(fixture.orgId, id, { status: 'pending' });
  assert.ok(pending);

  // Commit the edit after delivery has read the old text and released its locks,
  // before it writes either notice. Run only the publication, not a second delivery.
  const transaction = db.transaction.bind(db);
  t.mock.method(db, 'transaction', async (...args: Parameters<typeof db.transaction>) => {
    const snapshot = await transaction(...args);
    assert.equal((snapshot as { current: { content: string } }).current.content, first);
    assert.ok(await saveEdit(jordan(), id, next));
    const jobs = await pendingJobs(fixture.orgId, id);
    assert.equal(jobs.length, 1);
    await runJob(jobs[0]!);
    return snapshot;
  }, { times: 1 });
  await deliverNativeMention(fixture.orgId, pending.id);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.deliveryId, pending.id);
  assert.equal(sam.item, storedMessagePreview(next));
  assert.equal(sam.notice, storedMessagePreview(next));
});

test('a delivery left pending across the edit is not rewritten by the publication, and stores the words current at delivery time', { skip: !enabled }, async () => {
  const first = `${tag(fixture.samId)} ${tag(rileyId)} choir practice notes v1.`;
  const id = await post(first, { deliver: false });
  const pending = await deliveriesFor(fixture.orgId, id, { status: 'pending' });
  assert.equal(pending.length, 2, 'both mentions wait for delivery');
  const next = `${tag(fixture.samId)} choir practice notes v2, Riley excused, alto part changed.`;
  assert.ok(await saveEdit(jordan(), id, next));
  for (const job of await pendingJobs(fixture.orgId, id)) await runJob(job);
  // The edit's publication ran while the first deliveries were still pending: no notice exists yet to rewrite.
  for (const { id: deliveryId } of pending) {
    const { item, note } = await notice(fixture.orgId, deliveryId);
    assert.equal(item, undefined, 'the publication did not create or write a notice for a pending delivery');
    assert.equal(note, undefined);
  }
  await deliverPending(fixture.orgId, id);
  const sam = await told(fixture.samId, id);
  assert.equal(sam.item, storedMessagePreview(next), 'delivered after the edit: the words as they are at delivery time');
  assert.equal(sam.notice, storedMessagePreview(next));
  assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: fixture.samId })).length, 1, 'no second delivery for Sam');
  // Riley was untagged before delivery: whatever happened to that delivery, Riley never holds the new words.
  for (const { id: deliveryId } of await deliveriesFor(fixture.orgId, id, { recipient: rileyId })) {
    const { item, note } = await notice(fixture.orgId, deliveryId);
    assert.equal(`${item?.body ?? ''} ${note?.body ?? ''}`.includes('alto part'), false);
  }
});

test('a deleted message\'s later edit writes nothing; an ordinary edited message alongside it still refreshes', { skip: !enabled }, async () => {
  const gone = `${tag(fixture.samId)} delete-me words.`;
  const deletedId = await post(gone);
  const keptId = await post(`${tag(fixture.samId)} keep-me words.`);
  const deletedBefore = await told(fixture.samId, deletedId);
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, deletedId));
  // The edit after deletion (the route should refuse it; here the publication must too).
  await saveEdit(jordan(), deletedId, `${tag(fixture.samId)} words written after deletion.`);
  for (const job of await pendingJobs(fixture.orgId, deletedId)) {
    try { await runJob(job); } catch { /* a refusal is fine */ }
  }
  await deliverPending(fixture.orgId, deletedId);
  const deletedAfter = await notice(fixture.orgId, deletedBefore.deliveryId);
  assert.equal(`${deletedAfter.item?.body ?? ''} ${deletedAfter.note?.body ?? ''}`.includes('after deletion'), false,
    'a deleted message never pushes new words to anyone');
  const keptNext = `${tag(fixture.samId)} keep-me words, edited.`;
  await edit(keptId, keptNext);
  assert.equal((await told(fixture.samId, keptId)).item, storedMessagePreview(keptNext));
});

test('an already resolved and read notice still has its text refreshed, and the edit does not reopen it or mark it unread', { skip: !enabled }, async () => {
  // Expectation (spec 2 has no state exception): the stored text follows the message whatever the
  // notice's state; an edit is not a new ping, so state, resolution and read flag are kept.
  const id = await post(`${tag(fixture.samId)} invoice 1 is due.`);
  const { deliveryId } = await told(fixture.samId, id);
  const resolvedAt = new Date(Date.now() - 60_000);
  await db.update(attentionItems).set({ state: 'resolved', resolved_at: resolvedAt, resolution: 'done', acknowledged_at: resolvedAt, seen_at: resolvedAt })
    .where(and(eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, deliveryId)));
  await db.update(notifications).set({ is_read: true }).where(eq(notifications.id, deliveryId));
  const next = `${tag(fixture.samId)} invoice 1 is due, amount corrected to 120.`;
  await edit(id, next);
  const { item, note } = await notice(fixture.orgId, deliveryId);
  assert.equal(item?.body, storedMessagePreview(next));
  assert.equal(note?.body, storedMessagePreview(next));
  assert.equal(item?.state, 'resolved', 'an edit does not reopen the notice');
  assert.equal(item?.resolved_at?.getTime(), resolvedAt.getTime());
  assert.equal(note?.is_read, true, 'nor mark it unread');
  assert.equal((await deliveriesFor(fixture.orgId, id, { recipient: fixture.samId })).length, 1, 'and does not ping again');
});
