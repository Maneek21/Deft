/**
 * Synthetic workspace for the mention edit-refresh evidence (168 M1): Jordan
 * tags Sam and Riley in #Launch room, "the launch is on Tuesday". The mention
 * is published and delivered here, so the browser run starts with both
 * notices in place; the run then edits the message through the real edit
 * route. Made-up people only; disposable database only.
 */
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, messages, spaceMembers, nativeMentionDeliveries, nativeReferenceStates } from '@deft/db/schema';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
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
  // One workspace, as the browser lab models it.
  await db.delete(orgMembers).where(eq(orgMembers.org_id, fixture.otherOrgId));
  await db.delete(orgs).where(eq(orgs.id, fixture.otherOrgId));

  const rileyId = randomUUID();
  await db.insert(users).values({ id: rileyId, name: 'Riley', email: `riley-${rileyId}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: fixture.orgId, user_id: rileyId, role: 'member' });
  await db.insert(spaceMembers).values({ space_id: fixture.publicSpaceId, user_id: rileyId });

  const tag = (id: string) => nativeMentionToken(nativeMentionRef('person', id));
  const content = `${tag(fixture.samId)} ${tag(rileyId)} the launch is on Tuesday.`;
  const [message] = await db.insert(messages).values({ org_id: fixture.orgId, space_id: fixture.publicSpaceId, user_id: fixture.ownerId, content }).returning();
  const source = { kind: 'message' as const, id: message!.id };
  await reconcileNativeMentions(fixture.orgId, source);
  await publishNativeMentions({ orgId: fixture.orgId, userId: fixture.ownerId }, source, nativeContentHash(content));
  const deliveries: Record<string, string> = {};
  for (const [name, id] of [['sam', fixture.samId], ['riley', rileyId]] as const) {
    const [delivery] = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
      .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
      .where(and(eq(nativeMentionDeliveries.recipient_user_id, id), eq(nativeReferenceStates.source_id, message!.id)));
    if (!delivery) throw new Error('Expected a delivery for ' + name);
    await deliverNativeMention(fixture.orgId, delivery.id);
    deliveries[name] = delivery.id;
  }

  const password = 'mentions-demo-only';
  for (const id of [fixture.ownerId, fixture.samId, rileyId]) {
    await db.update(users).set({ password_hash: await bcrypt.hash(password, 10), email_verified: true }).where(eq(users.id, id));
  }
  await db.update(orgs).set({ settings: { onboarding_completed: true } }).where(eq(orgs.id, fixture.orgId));
  await db.insert(onboardingState).values([fixture.ownerId, fixture.samId, rileyId].map(user_id => ({ user_id, completed: true })));
  const [owner] = await db.select().from(users).where(eq(users.id, fixture.ownerId));
  const [sam] = await db.select().from(users).where(eq(users.id, fixture.samId));
  const [riley] = await db.select().from(users).where(eq(users.id, rileyId));
  await writeFile(output, JSON.stringify({
    orgId: fixture.orgId, ownerEmail: owner!.email, samEmail: sam!.email, rileyEmail: riley!.email, password,
    messageId: message!.id, samId: fixture.samId, samTag: tag(fixture.samId), deliveries,
  }, null, 2));
  console.log('Synthetic mention edit evidence fixture saved; no real workspace used.');
} finally { await closeDb(); }
