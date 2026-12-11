/**
 * Synthetic workspace for the mention place-and-who evidence (168 M1): Jordan
 * mentions Sam in a channel message, a task description, a task comment and a
 * wiki page, in a second room's message (its tag is taken out during the run)
 * and in a reading room's message (read in chat during the run). Every
 * mention is published and delivered here, so the browser run starts with
 * the notices in place. Made-up people only; disposable database only.
 */
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, messages, spaces, spaceMembers, tasks, taskComments, wikiPages,
  nativeMentionDeliveries, nativeReferenceStates } from '@deft/db/schema';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import { db, closeDb } from '../../src/lib/db.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions, reconcileNativeMentions } from '../../src/lib/native-mentions.js';
import { createNativeMentionFixture } from './native-mentions.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_MENTION_FIXTURE_PATH;
if (!output) throw new Error('DEFT_MENTION_FIXTURE_PATH is required');
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';

try {
  const fixture = await createNativeMentionFixture();
  const sam = nativeMentionToken(nativeMentionRef('person', fixture.samId));
  const owner = { orgId: fixture.orgId, userId: fixture.ownerId };
  // One workspace, as the browser lab models it.
  await db.delete(orgMembers).where(eq(orgMembers.org_id, fixture.otherOrgId));
  await db.delete(orgs).where(eq(orgs.id, fixture.otherOrgId));

  const sideRoomId = randomUUID();
  const readingRoomId = randomUUID();
  await db.insert(spaces).values([
    { id: sideRoomId, org_id: fixture.orgId, name: 'Side room', type: 'public', created_by: fixture.ownerId },
    { id: readingRoomId, org_id: fixture.orgId, name: 'Reading room', type: 'public', created_by: fixture.ownerId },
  ]);
  await db.insert(spaceMembers).values([sideRoomId, readingRoomId].flatMap(space_id =>
    [fixture.ownerId, fixture.samId].map(user_id => ({ space_id, user_id }))));

  const mention = async (source: NativeMentionSource, content: string) => {
    await reconcileNativeMentions(fixture.orgId, source);
    await publishNativeMentions(owner, source, nativeContentHash(content));
    const [delivery] = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
      .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
      .where(and(eq(nativeMentionDeliveries.recipient_user_id, fixture.samId),
        eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id)));
    if (!delivery) throw new Error('Expected a delivery for ' + source.kind);
    await deliverNativeMention(fixture.orgId, delivery.id);
    return delivery.id;
  };
  const post = async (spaceId: string, content: string) => {
    const [row] = await db.insert(messages).values({ org_id: fixture.orgId, space_id: spaceId, user_id: fixture.ownerId, content }).returning();
    return row!;
  };

  const roomMessage = await post(fixture.publicSpaceId, `Can you check the launch copy ${sam}?`);
  const roomDelivery = await mention({ kind: 'message', id: roomMessage.id }, roomMessage.content);

  const description = `Owner for the release notes: ${sam}`;
  await db.update(tasks).set({ description }).where(eq(tasks.id, fixture.taskId));
  const taskDelivery = await mention({ kind: 'task', id: fixture.taskId }, description);

  const [comment] = await db.insert(taskComments).values({ org_id: fixture.orgId, task_id: fixture.taskId, user_id: fixture.ownerId,
    content: `Thoughts on the rollout ${sam}?` }).returning();
  const commentDelivery = await mention({ kind: 'task_comment', id: comment!.id }, comment!.content);

  const page = `Checklist steps, reviewed by ${sam}`;
  await db.update(wikiPages).set({ content: page }).where(eq(wikiPages.id, fixture.wikiId));
  const wikiDelivery = await mention({ kind: 'wiki_page', id: fixture.wikiId }, page);

  const removable = await post(sideRoomId, `Draft note for ${sam}`);
  const removableDelivery = await mention({ kind: 'message', id: removable.id }, removable.content);

  const reading = await post(readingRoomId, `Agenda for Friday, ${sam}`);
  const readingDelivery = await mention({ kind: 'message', id: reading.id }, reading.content);

  const password = 'mentions-demo-only';
  for (const id of [fixture.ownerId, fixture.samId]) {
    await db.update(users).set({ password_hash: await bcrypt.hash(password, 10), email_verified: true }).where(eq(users.id, id));
  }
  await db.update(orgs).set({ settings: { onboarding_completed: true } }).where(eq(orgs.id, fixture.orgId));
  await db.insert(onboardingState).values([{ user_id: fixture.ownerId, completed: true }, { user_id: fixture.samId, completed: true }]);
  const [ownerRow] = await db.select().from(users).where(eq(users.id, fixture.ownerId));
  const [samRow] = await db.select().from(users).where(eq(users.id, fixture.samId));
  await writeFile(output, JSON.stringify({
    orgId: fixture.orgId, ownerEmail: ownerRow!.email, samEmail: samRow!.email, password,
    sideRoomId, readingRoomId, removableMessageId: removable.id,
    deliveries: { room: roomDelivery, task: taskDelivery, comment: commentDelivery, wiki: wikiDelivery,
      removable: removableDelivery, reading: readingDelivery },
  }, null, 2));
  console.log('Synthetic mention place evidence fixture saved; no real workspace used.');
} finally { await closeDb(); }
