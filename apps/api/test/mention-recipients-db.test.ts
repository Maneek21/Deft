/**
 * M2: who gets told when someone is tagged, and the tagger knows.
 *
 * - A chat message's mention tells a person only when they are a member of
 *   the chat, as the delivery requires (notification-policy not_space_member).
 *   A public chat's reader who is not a member is not recorded as told, so an
 *   edit after they join tells them.
 * - POST /api/native-mentions/reach answers, for the people a tagger has just
 *   tagged, whether each will be told: in a chat, whether they are a member;
 *   in a document, whether they can open it. It is answered only to a member
 *   of the chat or an editor of the document, and only about people the
 *   tagger can already see; anyone else is left out of the answer.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/mention-recipients-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { messages, nativeMentionDeliveries, nativeReferenceStates, notifications, spaceMembers } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { deliverNativeMention, nativeContentHash, publishNativeMentions, reconcileNativeMentions } from '../src/lib/native-mentions.js';
import { nativeMentionRoutes } from '../src/routes/native-mentions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let fx: DrivesFixture;

const person = (id: string) => nativeMentionToken(nativeMentionRef('person', id));
type ReachItem = { id: string; name: string; will_notify: boolean; reason?: string };
const reach = async (as: string, context: { kind: 'space' | 'document'; id: string }, personIds: string[]) =>
  fx.request(as, 'POST', '/api/native-mentions/reach', { context, person_ids: personIds });
const byId = (items: ReachItem[]) => new Map(items.map((item) => [item.id, item]));

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fx = await setupDrivesFixture('mention-reach', { routes: [{ path: '/api/native-mentions', app: nativeMentionRoutes }] });
});

after(async () => {
  try {
    if (!fx) return;
    await db.delete(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.org_id, fx.orgId));
    await db.delete(nativeReferenceStates).where(eq(nativeReferenceStates.org_id, fx.orgId));
    await db.delete(messages).where(eq(messages.org_id, fx.orgId));
    await fx.teardown();
  } finally {
    if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
    await closeDb();
  }
});

test('a public chat reader who is not a member is not recorded as told; after they join, an edit tells them', { skip }, async () => {
  const { people, spaces, orgId } = fx;
  // The owner reads the public team chat but is not a member of it.
  const first = `Can you look at this ${person(people.owner)}`;
  const [message] = await db.insert(messages).values({ org_id: orgId, space_id: spaces.team, user_id: people.member, content: first }).returning();
  const source = { kind: 'message' as const, id: message!.id };
  await reconcileNativeMentions(orgId, source);

  const before = await publishNativeMentions({ orgId, userId: people.member }, source, nativeContentHash(first));
  assert.equal(before.queued_count, 0, 'a non-member is not queued');
  assert.equal(before.blocked_count, 1);
  const [state] = await db.select().from(nativeReferenceStates).where(and(
    eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_kind, 'message'), eq(nativeReferenceStates.source_id, message!.id)));
  assert.ok(!state || !state.published_person_ids.includes(people.owner), 'a non-member is not recorded as told');
  assert.equal((await db.select().from(nativeMentionDeliveries).where(and(
    eq(nativeMentionDeliveries.org_id, orgId), eq(nativeMentionDeliveries.recipient_user_id, people.owner)))).length, 0);

  // They join; the author edits the message, and the edit tells them.
  await db.insert(spaceMembers).values({ space_id: spaces.team, user_id: people.owner });
  try {
    const edited = `${first} (updated)`;
    await db.update(messages).set({ content: edited }).where(eq(messages.id, message!.id));
    await reconcileNativeMentions(orgId, source);
    const afterJoin = await publishNativeMentions({ orgId, userId: people.member }, source, nativeContentHash(edited));
    assert.equal(afterJoin.queued_count, 1, 'the edit after joining tells them');
    const [delivery] = await db.select().from(nativeMentionDeliveries).where(and(
      eq(nativeMentionDeliveries.org_id, orgId), eq(nativeMentionDeliveries.recipient_user_id, people.owner)));
    await deliverNativeMention(orgId, delivery!.id);
    assert.equal((await db.select().from(notifications).where(eq(notifications.id, delivery!.id))).length, 1, 'they get the notification');
  } finally {
    await fx.removeSpaceMember(spaces.team, people.owner);
  }
});

test('a thread reply follows the same rule; an agent that is not a member is still told, as before', { skip }, async () => {
  const { people, spaces, orgId } = fx;
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: randomUUID() });
  const [root] = await db.insert(messages).values({ org_id: orgId, space_id: spaces.team, user_id: people.member, content: 'Planning thread' }).returning();
  const content = `Over to ${person(people.owner)} and ${person(agent)}`;
  const [reply] = await db.insert(messages).values({ org_id: orgId, space_id: spaces.team, user_id: people.member, parent_id: root!.id, content }).returning();
  const source = { kind: 'message' as const, id: reply!.id };
  await reconcileNativeMentions(orgId, source);
  const result = await publishNativeMentions({ orgId, userId: people.member }, source, nativeContentHash(content));
  assert.equal(result.queued_count, 1, 'only the agent is queued');
  assert.equal(result.blocked_count, 1, 'the reader who is not a member is not');
  const [state] = await db.select().from(nativeReferenceStates).where(and(
    eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_kind, 'message'), eq(nativeReferenceStates.source_id, reply!.id)));
  assert.deepEqual(state!.published_person_ids, [agent]);
});

test('reach in a chat: a member learns who is in the chat, about the people they can see only', { skip }, async () => {
  const { people, spaces } = fx;
  const inactive = await fx.addPerson({ active: false });
  const response = await reach(people.member, { kind: 'space', id: spaces.team },
    [people.owner, people.member2, people.outsider, randomUUID(), inactive, people.agentUser]);
  assert.equal(response.status, 200);
  const items = byId(((await response.json()) as { items: ReachItem[] }).items);
  assert.deepEqual(items.get(people.owner), { id: people.owner, name: 'owner', will_notify: false, reason: 'not_space_member' });
  assert.deepEqual(items.get(people.member2), { id: people.member2, name: 'member2', will_notify: true });
  assert.equal(items.size, 2, 'someone from another workspace, no one, an inactive person and an agent are left out');
});

test('reach in a chat is refused to someone who is not a member of it', { skip }, async () => {
  const { people, spaces } = fx;
  // `other` is private: only member2 is in it. The public team chat's reader who is not a member is refused too.
  assert.equal((await reach(people.member, { kind: 'space', id: spaces.other }, [people.member2])).status, 404);
  assert.equal((await reach(people.owner, { kind: 'space', id: spaces.team }, [people.member])).status, 404);
});

test('reach for a guest answers only about the people the guest can see', { skip }, async () => {
  const { people, spaces } = fx;
  // The guest shares the team chat with member2; the admin is in no chat with them.
  const response = await reach(people.guest, { kind: 'space', id: spaces.team }, [people.admin, people.member2]);
  assert.equal(response.status, 200);
  const items = byId(((await response.json()) as { items: ReachItem[] }).items);
  assert.equal(items.has(people.admin), false);
  assert.equal(items.get(people.member2)?.will_notify, true);
});

// A person has one personal drive (drives_personal_owner_uidx), so the document tests share member's.
let memberDrive: string | undefined;
async function memberPersonalDrive() {
  memberDrive ??= await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member, name: 'Member drive' });
  return memberDrive;
}

test('reach in a document: an editor learns who can open it; a reader is refused', { skip }, async () => {
  const { people } = fx;
  const drive = await memberPersonalDrive();
  const documentId = await fx.insertDocument({ driveId: drive, title: 'Budget' });
  await fx.share(documentId, { user: people.member2 }, 'view');

  const response = await reach(people.member, { kind: 'document', id: documentId }, [people.member2, people.admin]);
  assert.equal(response.status, 200);
  const items = byId(((await response.json()) as { items: ReachItem[] }).items);
  assert.deepEqual(items.get(people.member2), { id: people.member2, name: 'member2', will_notify: true });
  assert.deepEqual(items.get(people.admin), { id: people.admin, name: 'admin', will_notify: false, reason: 'no_document_access' });

  assert.equal((await reach(people.member2, { kind: 'document', id: documentId }, [people.admin])).status, 404, 'a reader is not told who can open it');
  assert.equal((await reach(people.admin, { kind: 'document', id: documentId }, [people.member2])).status, 404, 'nor is someone who cannot open it');
});

test('reach in a document reached through a chat the editor cannot read answers about no one', { skip }, async () => {
  const { people, spaces } = fx;
  const drive = await memberPersonalDrive();
  const documentId = await fx.insertDocument({ driveId: drive, title: 'Plans' });
  // `other` is a private chat with member2 only; the editor (member) is not in it and can't read it.
  await fx.share(documentId, { space: spaces.other }, 'view');
  const response = await reach(people.member, { kind: 'document', id: documentId }, [people.member2, people.admin]);
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as { items: ReachItem[] }).items, [], 'no yes or no that would say who is in the hidden chat');

  // A share the editor can see (a person) still leaves the answer open; the hidden chat share still closes it.
  const visibleOnly = await fx.insertDocument({ driveId: drive, title: 'Open plans' });
  await fx.share(visibleOnly, { user: people.member2 }, 'view');
  const answered = byId(((await (await reach(people.member, { kind: 'document', id: visibleOnly }, [people.member2, people.admin])).json()) as { items: ReachItem[] }).items);
  assert.equal(answered.get(people.member2)?.will_notify, true);
  assert.equal(answered.get(people.admin)?.will_notify, false);
});

test('reach in a document answers about no one when the editor cannot see its drive\'s members', { skip }, async () => {
  const { people } = fx;
  // A private drive: member2 is a drive member; member edits the document through a share alone.
  const legal = await fx.insertDrive({ kind: 'private', name: 'Legal' });
  await fx.addDriveMember(legal, { user: people.member2 }, 'view');
  const settlement = await fx.insertDocument({ driveId: legal, title: 'Settlement' });
  await fx.share(settlement, { user: people.member }, 'edit');
  const privateDrive = await reach(people.member, { kind: 'document', id: settlement }, [people.member2, people.admin]);
  assert.equal(privateDrive.status, 200);
  assert.deepEqual(((await privateDrive.json()) as { items: ReachItem[] }).items, [], 'no answer that would say who is in the drive');

  // An open drive: a guest edits through a share and can't see that the drive is open to the workspace.
  const company = await fx.insertDrive({ kind: 'open', defaultRole: 'view', name: 'Company' });
  const handbook = await fx.insertDocument({ driveId: company, title: 'Handbook' });
  await fx.share(handbook, { user: people.guest }, 'edit');
  const openDrive = await reach(people.guest, { kind: 'document', id: handbook }, [people.member2]);
  assert.equal(openDrive.status, 200);
  assert.deepEqual(((await openDrive.json()) as { items: ReachItem[] }).items, [], 'no answer that would say the drive is open');
});

test('reach refuses a malformed or oversized request', { skip }, async () => {
  const { people, spaces } = fx;
  assert.equal((await reach(people.member, { kind: 'space', id: spaces.team }, [])).status, 400);
  const many = Array.from({ length: 21 }, () => randomUUID());
  assert.equal((await reach(people.member, { kind: 'space', id: spaces.team }, many)).status, 400);
  const wrongKind = await fx.request(people.member, 'POST', '/api/native-mentions/reach', { context: { kind: 'task', id: spaces.team }, person_ids: [people.member2] });
  assert.equal(wrongKind.status, 400);
});
