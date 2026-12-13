/**
 * Hostile tests for 168 M1 (native mentions: the place, who, removal and
 * read-in-chat), written blind from the spec:
 *
 * 1. A native mention's Inbox item and notification title names the place:
 *    "#<room>" (public or private room), "a direct message" (dm, group_dm,
 *    agent_conversation), "<PREFIX-N> <task title>", "a comment on
 *    <PREFIX-N>", "<wiki page title>". Only to a reader who can open the
 *    source. <who> is the author's name only if the reader can see them
 *    (people rule: a guest sees only people they share a chat with),
 *    otherwise "A collaborator".
 * 2. A document comment mention: "<who> mentioned you in a comment on <doc
 *    title>", same who-rule.
 * 3. A removed tag (edit published) takes the item and notification out of
 *    /api/attention, /api/notifications and the MCP mention list. Put back
 *    in a separate publication: told again; only ONE item and ONE
 *    notification listed, the newest.
 * 4. A chat mention item becomes open_seen when read in chat (room read for
 *    a top-level message, thread-read for a reply; with or without
 *    `through`). A room read never counts for replies. A mention read before
 *    its notice is seen from the start. One person's read never changes
 *    another person's items or another workspace's. A read never fails.
 *
 * (Written blind against head c289b1df7; the two predicted failures were
 * settled: one by a fix, one as a known limit.)
 *
 *   pnpm --filter @deft/api test test/native-mention-m1-hostile-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, ilike, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken, type NativeMentionSource } from '@deft/shared';
import {
  attentionEvents, attentionItems, jobQueue, messages, nativeMentionDeliveries, nativeReferenceStates, notifications,
  orgMembers, projects, spaceMembers, spaces, taskComments, tasks, users, wikiPages,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  deliverNativeMention, handleNativeMentionPublication, nativeContentHash, publishNativeMentions, reconcileNativeMentions,
} from '../src/lib/native-mentions.js';
import { markChatMentionsSeen } from '../src/lib/chat-mention-seen.js';
import { createComment, replyToComment, updateComment } from '../src/lib/document-comments.js';
import { boundMentionAttention } from '../src/lib/mcp-tools/mention-attention.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { messageRoutes } from '../src/routes/messages.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture, recordOwnerTags } from './fixtures/native-mentions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
let fixture: Awaited<ReturnType<typeof createNativeMentionFixture>>;
let fx: DrivesFixture | undefined;
/** Made-up people added on top of the fixture: a guest, two members. */
let guestId: string; let morganId: string; let caseyId: string;
const extraUsers: string[] = [];

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fixture = await createNativeMentionFixture();
  guestId = await addPerson('Riley Guest', 'guest');
  morganId = await addPerson('Morgan', 'member');
  caseyId = await addPerson('Casey', 'member');
  fx = await setupDrivesFixture('m1hostile');
});

after(async () => {
  try {
    if (fixture) {
      const orgIds = sql`(${fixture.orgId}, ${fixture.otherOrgId})`;
      await db.execute(sql`DELETE FROM attention_events WHERE org_id IN ${orgIds}`);
      await db.execute(sql`DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id IN ${orgIds})`);
      await db.execute(sql`DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id IN ${orgIds})`);
      await db.execute(sql`DELETE FROM native_mention_deliveries WHERE org_id IN ${orgIds}`);
      await cleanupNativeMentionFixture(fixture);
      if (extraUsers.length) await db.execute(sql`DELETE FROM users WHERE id IN (${sql.join(extraUsers.map((id) => sql`${id}`), sql`, `)})`);
    }
    if (fx) await fx.teardown();
  } finally { await closeDb(); }
});

// ---------------------------------------------------------------------------
// Helpers

async function addPerson(name: string, role: 'member' | 'guest'): Promise<string> {
  const id = randomUUID();
  extraUsers.push(id);
  await db.insert(users).values({ id, name, email: `m1h-${id}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: fixture.orgId, user_id: id, role });
  return id;
}

const tok = (personId: string) => nativeMentionToken(nativeMentionRef('person', personId));

const appFor = (userId: string, orgId = fixture.orgId, role = 'member') => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: 'synthetic@example.test', role } as never);
    await next();
  });
  app.route('/api/attention', attentionRoutes);
  app.route('/api/notifications', notificationRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/messages', messageRoutes);
  return app;
};

async function room(name: string, type: 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation', members: string[], orgId = fixture.orgId) {
  const id = randomUUID();
  await db.insert(spaces).values({ id, org_id: orgId, name, type, created_by: fixture.ownerId });
  if (members.length) await db.insert(spaceMembers).values(members.map((user_id) => ({ space_id: id, user_id })));
  return id;
}

async function post(spaceId: string, content: string, author = fixture.ownerId, parentId?: string) {
  const [row] = await db.insert(messages).values({
    org_id: fixture.orgId, space_id: spaceId, user_id: author, content, ...(parentId ? { parent_id: parentId } : {}),
  }).returning();
  return row!;
}

const msgSource = (id: string): NativeMentionSource => ({ kind: 'message', id });

async function deliveriesFor(recipient: string, source: NativeMentionSource) {
  return db.select({
    id: nativeMentionDeliveries.id, status: nativeMentionDeliveries.status,
    revision: nativeMentionDeliveries.publication_revision, reason: nativeMentionDeliveries.reason,
  }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeMentionDeliveries.org_id, fixture.orgId), eq(nativeMentionDeliveries.recipient_user_id, recipient),
      eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id)))
    .orderBy(nativeMentionDeliveries.publication_revision);
}

const publishAs = (author: string, source: NativeMentionSource, content: string) =>
  publishNativeMentions({ orgId: fixture.orgId, userId: author }, source, nativeContentHash(content));

/** Publishes `content` (already saved) as `author`; returns `recipient`'s new delivery id, not yet delivered. */
async function publishFor(recipient: string, source: NativeMentionSource, content: string, author = fixture.ownerId): Promise<string> {
  const before = (await deliveriesFor(recipient, source)).length;
  await publishAs(author, source, content);
  const list = await deliveriesFor(recipient, source);
  assert.equal(list.length, before + 1, `a new delivery to the recipient for ${source.kind}`);
  return list.at(-1)!.id;
}

/** Publishes and delivers; `recipient`'s delivery id. */
async function tell(recipient: string, source: NativeMentionSource, content: string, author = fixture.ownerId): Promise<string> {
  const id = await publishFor(recipient, source, content, author);
  await deliverNativeMention(fixture.orgId, id);
  return id;
}

/** The stored Inbox item for a delivery (any state, whether or not listed). */
async function itemOf(userId: string, deliveryId: string) {
  const [row] = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, fixture.orgId), eq(attentionItems.user_id, userId),
    eq(attentionItems.source_type, 'native_mention'), eq(attentionItems.source_id, deliveryId)));
  return row ?? null;
}
const stateOf = async (userId: string, deliveryId: string) => (await itemOf(userId, deliveryId))?.state ?? null;

async function titlesOf(userId: string, deliveryId: string) {
  const item = await itemOf(userId, deliveryId);
  const [notice] = await db.select({ title: notifications.title }).from(notifications)
    .where(and(eq(notifications.id, deliveryId), eq(notifications.user_id, userId)));
  return { inbox: item?.title, notification: notice?.title };
}

/** The native-mention delivery ids the Inbox (/api/attention, every state) lists for `userId`. */
async function inboxDeliveryIds(userId: string, orgId = fixture.orgId): Promise<string[]> {
  const response = await appFor(userId, orgId).request('/api/attention?state=all&limit=100');
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { items: Array<{ source_type: string; source_id: string }> };
  return body.items.filter((item) => item.source_type === 'native_mention').map((item) => item.source_id);
}

async function notificationIds(userId: string, orgId = fixture.orgId): Promise<string[]> {
  const response = await appFor(userId, orgId).request('/api/notifications');
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()).notifications as Array<{ id: string }>).map((n) => n.id);
}

const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const readRoom = (userId: string, spaceId: string, through?: unknown, orgId = fixture.orgId) =>
  appFor(userId, orgId).request(`/api/spaces/${spaceId}/read`, through === undefined ? { method: 'POST' } : json({ through }));
const readThread = (userId: string, parentId: string, through?: unknown, orgId = fixture.orgId) =>
  appFor(userId, orgId).request(`/api/messages/${parentId}/thread-read`, through === undefined ? { method: 'POST' } : json({ through }));

async function patchMessage(userId: string, messageId: string, content: string) {
  return appFor(userId).request(`/api/messages/${messageId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
  });
}

/** Runs the publication job the PATCH route queued for `content`, as the worker would. */
async function runPublishJob(messageId: string, content: string) {
  const [job] = await db.select().from(jobQueue).where(and(
    eq(jobQueue.name, 'native-mention-publish'),
    sql`${jobQueue.data}->'source'->>'id' = ${messageId}`,
    sql`${jobQueue.data}->>'contentHash' = ${nativeContentHash(content)}`,
  ));
  assert.ok(job, 'the PATCH route queued a publication for the edit');
  await handleNativeMentionPublication(job!.data as Parameters<typeof handleNativeMentionPublication>[0]);
}

const ritaCtx = () => ({
  org_id: fixture.orgId, employee_id: fixture.employeeId, employee_slug: 'bound', trust_level: 'conservative' as const,
  token_id: 'synthetic', scopes: ['read:workspace', 'read:messages', 'read:tasks', 'write:workspace'],
});
const mcpDeliveryIds = async () => (await boundMentionAttention(ritaCtx())).map((item) => item.source_id);

// ---------------------------------------------------------------------------
// 1. Titles: the place

test('titles: a room is named exactly, odd characters included; a private room the reader is in is named', { skip: !enabled }, async () => {
  const odd = 'Ops & "QA" <b> #2 🚀';
  const oddRoom = await room(odd, 'public', [fixture.ownerId, fixture.samId]);
  const m = await post(oddRoom, `Look ${tok(fixture.samId)}`);
  const d = await tell(fixture.samId, msgSource(m.id), m.content);
  assert.deepEqual(await titlesOf(fixture.samId, d), {
    inbox: `Jordan mentioned you in #${odd}`, notification: `Jordan mentioned you in #${odd}`,
  });

  const privateRoom = await room('Quiet corner', 'private', [fixture.ownerId, fixture.samId]);
  const p = await post(privateRoom, `Private ask ${tok(fixture.samId)}`);
  const pd = await tell(fixture.samId, msgSource(p.id), p.content);
  assert.deepEqual(await titlesOf(fixture.samId, pd), {
    inbox: 'Jordan mentioned you in #Quiet corner', notification: 'Jordan mentioned you in #Quiet corner',
  });
});

test('titles: a group DM or agent conversation is "a direct message" and never leaks its stored name, replies included', { skip: !enabled }, async () => {
  const group = await room('Weekend crew', 'group_dm', [fixture.ownerId, fixture.samId, morganId]);
  const g = await post(group, `Plans ${tok(fixture.samId)}`);
  const gd = await tell(fixture.samId, msgSource(g.id), g.content);
  assert.deepEqual(await titlesOf(fixture.samId, gd), {
    inbox: 'Jordan mentioned you in a direct message', notification: 'Jordan mentioned you in a direct message',
  });

  const reply = await post(group, `In thread ${tok(fixture.samId)}`, fixture.ownerId, g.id);
  const rd = await tell(fixture.samId, msgSource(reply.id), reply.content);
  assert.equal((await titlesOf(fixture.samId, rd)).inbox, 'Jordan mentioned you in a direct message');

  const agentChat = await room('Rita chat', 'agent_conversation', [fixture.ownerId, fixture.samId, fixture.agentId]);
  const a = await post(agentChat, `FYI ${tok(fixture.samId)}`);
  const ad = await tell(fixture.samId, msgSource(a.id), a.content);
  const t = await titlesOf(fixture.samId, ad);
  assert.deepEqual(t, { inbox: 'Jordan mentioned you in a direct message', notification: 'Jordan mentioned you in a direct message' });
  for (const title of [t.inbox, t.notification, (await titlesOf(fixture.samId, gd)).inbox]) {
    assert.ok(!title?.includes('Weekend crew') && !title?.includes('Rita chat'), 'no stored conversation name');
  }
});

test('titles: a room renamed between publication and the notice is named by its current name', { skip: !enabled }, async () => {
  const r = await room('Old name', 'public', [fixture.ownerId, fixture.samId]);
  const m = await post(r, `Ping ${tok(fixture.samId)}`);
  const d = await publishFor(fixture.samId, msgSource(m.id), m.content);
  await db.update(spaces).set({ name: 'New name' }).where(eq(spaces.id, r));
  await deliverNativeMention(fixture.orgId, d);
  assert.equal((await titlesOf(fixture.samId, d)).inbox, 'Jordan mentioned you in #New name');
});

test('titles: a room with an empty or blank name never yields a bare "#"', { skip: !enabled }, async () => {
  for (const name of ['', '   ']) {
    const r = await room(name, 'public', [fixture.ownerId, fixture.samId]);
    const m = await post(r, `Blank ${tok(fixture.samId)}`);
    const d = await tell(fixture.samId, msgSource(m.id), m.content);
    const { inbox, notification } = await titlesOf(fixture.samId, d);
    for (const title of [inbox, notification]) {
      assert.ok(title?.startsWith('Jordan mentioned you in '), `a title: ${title}`);
      assert.doesNotMatch(title!, /#\s*$/, 'no bare "#"');
      assert.doesNotMatch(title!, /in\s*$/, 'the place is never empty');
    }
  }
});

test('titles: a task, a task comment and a wiki page with odd characters', { skip: !enabled }, async () => {
  const taskId = randomUUID();
  await db.insert(tasks).values({ id: taskId, org_id: fixture.orgId, project_id: fixture.projectId, number: 201,
    title: 'Fix "quotes" & <tags>', created_by: fixture.ownerId, description: `Owner ${tok(fixture.samId)}` });
  await recordOwnerTags(fixture, 'task', taskId);
  const td = await tell(fixture.samId, { kind: 'task', id: taskId }, `Owner ${tok(fixture.samId)}`);
  assert.deepEqual(await titlesOf(fixture.samId, td), {
    inbox: 'Jordan mentioned you in DEFT-201 Fix "quotes" & <tags>', notification: 'Jordan mentioned you in DEFT-201 Fix "quotes" & <tags>',
  });

  const [comment] = await db.insert(taskComments).values({ org_id: fixture.orgId, task_id: taskId, user_id: fixture.ownerId,
    content: `Comment ${tok(fixture.samId)}` }).returning();
  const cd = await tell(fixture.samId, { kind: 'task_comment', id: comment!.id }, comment!.content);
  assert.deepEqual(await titlesOf(fixture.samId, cd), {
    inbox: 'Jordan mentioned you in a comment on DEFT-201', notification: 'Jordan mentioned you in a comment on DEFT-201',
  });

  const wikiId = randomUUID();
  const page = `Steps ${tok(fixture.samId)}`;
  await db.insert(wikiPages).values({ id: wikiId, org_id: fixture.orgId, title: 'Q&A: "Rollout" <draft>', slug: 'qa-rollout-' + wikiId,
    content: page, type: 'procedure', scope: 'org', user_id: fixture.ownerId });
  await recordOwnerTags(fixture, 'wiki_page', wikiId);
  const wd = await tell(fixture.samId, { kind: 'wiki_page', id: wikiId }, page);
  assert.deepEqual(await titlesOf(fixture.samId, wd), {
    inbox: 'Jordan mentioned you in Q&A: "Rollout" <draft>', notification: 'Jordan mentioned you in Q&A: "Rollout" <draft>',
  });
});

// ---------------------------------------------------------------------------
// 1. Titles: who

test('who: a guest reads "A collaborator" for an author they share no chat with, in a room and in a task; named once they share one', { skip: !enabled }, async () => {
  const corner = await room('Guest corner', 'public', [guestId, fixture.samId]);

  // Jordan is not in the guest's only chat: hidden from the guest.
  const byJordan = await post(corner, `Welcome ${tok(guestId)}`);
  const d1 = await tell(guestId, msgSource(byJordan.id), byJordan.content);
  assert.deepEqual(await titlesOf(guestId, d1), {
    inbox: 'A collaborator mentioned you in #Guest corner', notification: 'A collaborator mentioned you in #Guest corner',
  });

  // Sam shares the room with the guest: named.
  const bySam = await post(corner, `Hello ${tok(guestId)}`, fixture.samId);
  const d2 = await tell(guestId, msgSource(bySam.id), bySam.content, fixture.samId);
  assert.equal((await titlesOf(guestId, d2)).inbox, 'Sam mentioned you in #Guest corner');

  // A task the guest is assigned to, described by Jordan: the place is named, the author is not.
  const taskA = randomUUID();
  const description = `Please take this ${tok(guestId)}`;
  await db.insert(tasks).values({ id: taskA, org_id: fixture.orgId, project_id: fixture.projectId, number: 301,
    title: 'Guest follow-up', created_by: fixture.ownerId, assignee_id: guestId, description });
  await recordOwnerTags(fixture, 'task', taskA);
  const d3 = await tell(guestId, { kind: 'task', id: taskA }, description);
  const t3 = await titlesOf(guestId, d3);
  assert.deepEqual(t3, {
    inbox: 'A collaborator mentioned you in DEFT-301 Guest follow-up', notification: 'A collaborator mentioned you in DEFT-301 Guest follow-up',
  });
  for (const title of [t3.inbox, t3.notification]) assert.ok(!title?.includes('Jordan'));

  // A chat in ANOTHER workspace that both belong to does not make Jordan visible here.
  await db.insert(orgMembers).values([{ org_id: fixture.otherOrgId, user_id: fixture.ownerId, role: 'member' },
    { org_id: fixture.otherOrgId, user_id: guestId, role: 'member' }]);
  await room('Elsewhere', 'public', [fixture.ownerId, guestId], fixture.otherOrgId);
  const taskB = randomUUID();
  await db.insert(tasks).values({ id: taskB, org_id: fixture.orgId, project_id: fixture.projectId, number: 302,
    title: 'Guest second pass', created_by: fixture.ownerId, assignee_id: guestId, description });
  await recordOwnerTags(fixture, 'task', taskB);
  const d4 = await tell(guestId, { kind: 'task', id: taskB }, description);
  assert.equal((await titlesOf(guestId, d4)).inbox, 'A collaborator mentioned you in DEFT-302 Guest second pass',
    'a chat shared in another workspace does not count');

  // Now they share a chat here: Jordan is named.
  await room('Shared now', 'private', [fixture.ownerId, guestId]);
  const taskC = randomUUID();
  await db.insert(tasks).values({ id: taskC, org_id: fixture.orgId, project_id: fixture.projectId, number: 303,
    title: 'Guest third pass', created_by: fixture.ownerId, assignee_id: guestId, description });
  await recordOwnerTags(fixture, 'task', taskC);
  const d5 = await tell(guestId, { kind: 'task', id: taskC }, description);
  assert.equal((await titlesOf(guestId, d5)).inbox, 'Jordan mentioned you in DEFT-303 Guest third pass');
});

// ---------------------------------------------------------------------------
// 1. A place the reader cannot open is never named

test('a private room, a restricted task and a private wiki page the recipient cannot open are never named to them', { skip: !enabled }, async () => {
  const board = await room('Board only', 'private', [fixture.ownerId]);
  const m = await post(board, `Secret ${tok(fixture.samId)}`);
  const r1 = await publishAs(fixture.ownerId, msgSource(m.id), m.content);
  assert.equal(r1.queued_count, 0);

  const restrictedBody = `Budget owner ${tok(fixture.samId)}`;
  await db.update(tasks).set({ description: restrictedBody }).where(eq(tasks.id, fixture.restrictedId));
  await recordOwnerTags(fixture, 'task', fixture.restrictedId);
  const r2 = await publishAs(fixture.ownerId, { kind: 'task', id: fixture.restrictedId }, restrictedBody);
  assert.equal(r2.queued_count, 0);
  const [restrictedComment] = await db.insert(taskComments).values({ org_id: fixture.orgId, task_id: fixture.restrictedId,
    user_id: fixture.ownerId, content: `Also ${tok(fixture.samId)}` }).returning();
  assert.equal((await publishAs(fixture.ownerId, { kind: 'task_comment', id: restrictedComment!.id }, restrictedComment!.content)).queued_count, 0);

  const wikiBody = `Private step ${tok(fixture.samId)}`;
  await db.update(wikiPages).set({ content: wikiBody }).where(eq(wikiPages.id, fixture.privateWikiId));
  await recordOwnerTags(fixture, 'wiki_page', fixture.privateWikiId, 'Private');
  assert.equal((await publishAs(fixture.ownerId, { kind: 'wiki_page', id: fixture.privateWikiId }, wikiBody)).queued_count, 0);

  for (const secret of ['Board only', 'Private budget', 'DEFT-43', 'Private procedure']) {
    const n = await db.select({ id: notifications.id }).from(notifications)
      .where(and(eq(notifications.user_id, fixture.samId), ilike(notifications.title, `%${secret}%`)));
    const a = await db.select({ id: attentionItems.id }).from(attentionItems)
      .where(and(eq(attentionItems.user_id, fixture.samId), ilike(attentionItems.title, `%${secret}%`)));
    assert.equal(n.length + a.length, 0, `nothing names ${secret} to Sam`);
  }

  // Let Sam see the restricted task: the mention is told, naming it.
  await db.update(tasks).set({ metadata: { visibility: 'restricted', visible_user_ids: [fixture.samId] } }).where(eq(tasks.id, fixture.restrictedId));
  const d = await tell(fixture.samId, { kind: 'task', id: fixture.restrictedId }, restrictedBody);
  assert.equal((await titlesOf(fixture.samId, d)).inbox, 'Jordan mentioned you in DEFT-43 Private budget');
  assert.ok((await inboxDeliveryIds(fixture.samId)).includes(d));
  assert.ok((await notificationIds(fixture.samId)).includes(d));

  // Revoked: the name is no longer shown anywhere.
  await db.update(tasks).set({ metadata: { visibility: 'restricted' } }).where(eq(tasks.id, fixture.restrictedId));
  assert.ok(!(await inboxDeliveryIds(fixture.samId)).includes(d), 'the Inbox stops listing it');
  assert.ok(!(await notificationIds(fixture.samId)).includes(d), 'and the notifications');
});

test('a member who leaves a private room no longer sees its mention listed; one removed before the notice is told nothing', { skip: !enabled }, async () => {
  const r = await room('Leaving room', 'private', [fixture.ownerId, morganId]);
  const m1 = await post(r, `First ${tok(morganId)}`);
  const d1 = await tell(morganId, msgSource(m1.id), m1.content);
  assert.ok((await inboxDeliveryIds(morganId)).includes(d1));
  const m2 = await post(r, `Second ${tok(morganId)}`);
  const d2 = await publishFor(morganId, msgSource(m2.id), m2.content);
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, r), eq(spaceMembers.user_id, morganId)));
  await deliverNativeMention(fixture.orgId, d2);
  assert.equal((await deliveriesFor(morganId, msgSource(m2.id))).at(-1)!.status, 'suppressed');
  assert.equal(await itemOf(morganId, d2), null);
  const listed = await inboxDeliveryIds(morganId);
  assert.ok(!listed.includes(d1) && !listed.includes(d2));
  const notified = await notificationIds(morganId);
  assert.ok(!notified.includes(d1) && !notified.includes(d2));
});

test('a task whose project is deleted before the notice tells nobody; one deleted after is no longer listed', { skip: !enabled }, async () => {
  const projectId = randomUUID();
  await db.insert(projects).values({ id: projectId, org_id: fixture.orgId, name: 'Sidecar', prefix: 'SIDE', lead_id: fixture.ownerId, task_counter: 2 });
  const body = `Check ${tok(morganId)}`;
  const t1 = randomUUID(); const t2 = randomUUID();
  await db.insert(tasks).values([
    { id: t1, org_id: fixture.orgId, project_id: projectId, number: 1, title: 'Sidecar draft', created_by: fixture.ownerId, description: body },
    { id: t2, org_id: fixture.orgId, project_id: fixture.projectId, number: 401, title: 'Soon gone', created_by: fixture.ownerId, description: body },
  ]);
  await recordOwnerTags(fixture, 'task', t1);
  await recordOwnerTags(fixture, 'task', t2);
  const d1 = await publishFor(morganId, { kind: 'task', id: t1 }, body);
  await db.update(projects).set({ is_deleted: true }).where(eq(projects.id, projectId));
  await deliverNativeMention(fixture.orgId, d1);
  assert.equal((await deliveriesFor(morganId, { kind: 'task', id: t1 }))[0]!.status, 'suppressed');
  assert.equal(await itemOf(morganId, d1), null);
  assert.equal((await db.select().from(notifications).where(eq(notifications.id, d1))).length, 0);

  const d2 = await tell(morganId, { kind: 'task', id: t2 }, body);
  assert.ok((await inboxDeliveryIds(morganId)).includes(d2));
  await db.update(tasks).set({ is_deleted: true }).where(eq(tasks.id, t2));
  assert.ok(!(await inboxDeliveryIds(morganId)).includes(d2));
  assert.ok(!(await notificationIds(morganId)).includes(d2));
});

test('a delivery id handed in with another workspace\'s id delivers nothing there and leaves the delivery pending', { skip: !enabled }, async () => {
  const r = await room('Cross check', 'public', [fixture.ownerId, morganId]);
  const m = await post(r, `Cross ${tok(morganId)}`);
  const d = await publishFor(morganId, msgSource(m.id), m.content);
  await deliverNativeMention(fixture.otherOrgId, d);
  assert.equal((await deliveriesFor(morganId, msgSource(m.id))).at(-1)!.status, 'pending');
  assert.equal((await db.select().from(notifications).where(eq(notifications.id, d))).length, 0);
  assert.equal((await db.select().from(attentionItems).where(eq(attentionItems.source_id, d))).length, 0);
  assert.ok(!(await inboxDeliveryIds(fixture.outsiderId, fixture.otherOrgId)).includes(d));
  assert.ok(!(await notificationIds(fixture.outsiderId, fixture.otherOrgId)).includes(d));
  await deliverNativeMention(fixture.orgId, d);
  assert.equal((await titlesOf(morganId, d)).inbox, 'Jordan mentioned you in #Cross check');
});

test('an agent recipient: the title names the place; no notification; listed by the MCP mention list', { skip: !enabled }, async () => {
  const m = await post(fixture.publicSpaceId, `Summarise ${tok(fixture.agentId)}`);
  const d = await tell(fixture.agentId, msgSource(m.id), m.content);
  assert.equal((await itemOf(fixture.agentId, d))?.title, 'Jordan mentioned you in #Launch room');
  assert.equal((await db.select().from(notifications).where(eq(notifications.id, d))).length, 0, 'an agent gets no notification');
  assert.ok((await mcpDeliveryIds()).includes(d));
});

// ---------------------------------------------------------------------------
// 3. Removed tag, put back

test('a tag removed through PATCH /api/messages/:id leaves the Inbox, notifications and the MCP list; put back, told once more, only the newest listed', { skip: !enabled }, async () => {
  const r = await room('Edit room', 'public', [fixture.ownerId, morganId, fixture.agentId]);
  const first = `Both ${tok(morganId)} ${tok(fixture.agentId)}`;
  const m = await post(r, first);
  const source = msgSource(m.id);
  await publishAs(fixture.ownerId, source, first);
  const [morgan1] = await deliveriesFor(morganId, source);
  const [rita1] = await deliveriesFor(fixture.agentId, source);
  await deliverNativeMention(fixture.orgId, morgan1!.id);
  await deliverNativeMention(fixture.orgId, rita1!.id);
  assert.ok((await inboxDeliveryIds(morganId)).includes(morgan1!.id));
  assert.ok((await notificationIds(morganId)).includes(morgan1!.id));
  assert.ok((await mcpDeliveryIds()).includes(rita1!.id));

  const removed = 'Both tags taken out';
  const patched = await patchMessage(fixture.ownerId, m.id, removed);
  assert.equal(patched.status, 200, await patched.clone().text());
  await runPublishJob(m.id, removed);
  assert.ok(!(await inboxDeliveryIds(morganId)).includes(morgan1!.id), 'the Inbox no longer lists it');
  assert.ok(!(await notificationIds(morganId)).includes(morgan1!.id), 'nor /api/notifications');
  assert.ok(!(await mcpDeliveryIds()).includes(rita1!.id), 'nor the MCP mention list');

  const back = `Back again ${tok(morganId)} ${tok(fixture.agentId)}`;
  assert.equal((await patchMessage(fixture.ownerId, m.id, back)).status, 200);
  await runPublishJob(m.id, back);
  const morganAll = await deliveriesFor(morganId, source);
  const ritaAll = await deliveriesFor(fixture.agentId, source);
  assert.equal(morganAll.length, 2, 'a new delivery to Morgan');
  assert.equal(ritaAll.length, 2, 'a new delivery to the agent');
  await deliverNativeMention(fixture.orgId, morganAll[1]!.id);
  await deliverNativeMention(fixture.orgId, ritaAll[1]!.id);

  const morganIds = new Set(morganAll.map((x) => x.id));
  const listed = (await inboxDeliveryIds(morganId)).filter((id) => morganIds.has(id));
  assert.deepEqual(listed, [morganAll[1]!.id], 'one Inbox item: the newest');
  const notified = (await notificationIds(morganId)).filter((id) => morganIds.has(id));
  assert.deepEqual(notified, [morganAll[1]!.id], 'one notification: the newest');
  const ritaIds = new Set(ritaAll.map((x) => x.id));
  assert.deepEqual((await mcpDeliveryIds()).filter((id) => ritaIds.has(id)), [ritaAll[1]!.id], 'one MCP item: the newest');
});

test('re-added twice, the newer notice delivered before the older: only the newest is ever listed', { skip: !enabled }, async () => {
  const r = await room('Order room', 'public', [fixture.ownerId, morganId]);
  const m = await post(r, `v1 ${tok(morganId)}`);
  const source = msgSource(m.id);
  const edit = async (content: string) => {
    await db.update(messages).set({ content }).where(eq(messages.id, m.id));
    return publishAs(fixture.ownerId, source, content);
  };
  const d1 = await tell(morganId, source, m.content);
  await edit('v2 none');
  await edit(`v3 ${tok(morganId)}`);
  await edit('v4 none');
  await edit(`v5 ${tok(morganId)}`);
  const all = await deliveriesFor(morganId, source);
  assert.equal(all.length, 3);
  const [, d2, d3] = all.map((x) => x.id);
  await deliverNativeMention(fixture.orgId, d3!);
  await deliverNativeMention(fixture.orgId, d2!);
  const ids = new Set([d1, d2!, d3!]);
  assert.deepEqual((await inboxDeliveryIds(morganId)).filter((id) => ids.has(id)), [d3], 'the Inbox lists the newest only');
  assert.deepEqual((await notificationIds(morganId)).filter((id) => ids.has(id)), [d3], 'one notification, the newest');
});

test('a re-add after a first notice that was suppressed: one item and one notification, the new one', { skip: !enabled }, async () => {
  // Since #855 a tag goes through Do Not Disturb, so the first notice is suppressed by a path that still drops it:
  // Morgan leaves the private room between the publication and the delivery (as at :400), then is added back.
  const r = await room('Quiet hours', 'private', [fixture.ownerId, morganId]);
  const m = await post(r, `Early ${tok(morganId)}`);
  const source = msgSource(m.id);
  const first = await publishFor(morganId, source, m.content);
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, r), eq(spaceMembers.user_id, morganId)));
  await deliverNativeMention(fixture.orgId, first);
  assert.equal((await deliveriesFor(morganId, source))[0]!.status, 'suppressed');
  await db.insert(spaceMembers).values({ space_id: r, user_id: morganId });
  await db.update(messages).set({ content: 'Untagged' }).where(eq(messages.id, m.id));
  await publishAs(fixture.ownerId, source, 'Untagged');
  const back = `Later ${tok(morganId)}`;
  await db.update(messages).set({ content: back }).where(eq(messages.id, m.id));
  const second = await tell(morganId, source, back);
  const ids = new Set([first, second]);
  assert.deepEqual((await inboxDeliveryIds(morganId)).filter((id) => ids.has(id)), [second]);
  assert.deepEqual((await notificationIds(morganId)).filter((id) => ids.has(id)), [second]);
});

test('a re-add whose new notice is suppressed still lists at most one item and one notification', { skip: !enabled }, async () => {
  const r = await room('Muted re-add', 'public', [fixture.ownerId, morganId]);
  const m = await post(r, `Start ${tok(morganId)}`);
  const source = msgSource(m.id);
  const first = await tell(morganId, source, m.content);
  await db.update(messages).set({ content: 'Gone' }).where(eq(messages.id, m.id));
  await publishAs(fixture.ownerId, source, 'Gone');
  const back = `Returned ${tok(morganId)}`;
  await db.update(messages).set({ content: back }).where(eq(messages.id, m.id));
  // Since #855 a tag goes through Do Not Disturb; Morgan turning chat notifications off still suppresses it
  // (notification-policy.ts channel_disabled: a native tag skips mute and room level, not the person's own setting).
  const [saved] = await db.select({ prefs: users.notification_preferences }).from(users).where(eq(users.id, morganId));
  const prefs = saved!.prefs;
  await db.update(users).set({ notification_preferences: { ...prefs, channels: { ...prefs.channels, chat: false } } })
    .where(eq(users.id, morganId));
  let second = '';
  try {
    second = await tell(morganId, source, back);
    const latest = (await deliveriesFor(morganId, source)).at(-1)!;
    assert.equal(latest.status, 'suppressed', 'the new notice is suppressed');
  } finally { await db.update(users).set({ notification_preferences: prefs }).where(eq(users.id, morganId)); }
  const ids = new Set([first, second]);
  assert.ok((await inboxDeliveryIds(morganId)).filter((id) => ids.has(id)).length <= 1, 'at most one Inbox item');
  assert.ok((await notificationIds(morganId)).filter((id) => ids.has(id)).length <= 1, 'at most one notification');
});

test('a task description: a published removal hides the item; a published re-add tells once more, one item listed', { skip: !enabled }, async () => {
  const taskId = randomUUID();
  const body = `Owner ${tok(morganId)}`;
  await db.insert(tasks).values({ id: taskId, org_id: fixture.orgId, project_id: fixture.projectId, number: 501,
    title: 'Hand-off', created_by: fixture.ownerId, description: body });
  await recordOwnerTags(fixture, 'task', taskId);
  const source = { kind: 'task' as const, id: taskId };
  const d1 = await tell(morganId, source, body);
  await db.update(tasks).set({ description: 'No owner yet' }).where(eq(tasks.id, taskId));
  await publishAs(fixture.ownerId, source, 'No owner yet');
  assert.ok(!(await inboxDeliveryIds(morganId)).includes(d1));
  assert.ok(!(await notificationIds(morganId)).includes(d1));
  const back = `Owner again ${tok(morganId)}`;
  await db.update(tasks).set({ description: back }).where(eq(tasks.id, taskId));
  await recordOwnerTags(fixture, 'task', taskId, 'No owner yet');
  const d2 = await tell(morganId, source, back);
  assert.notEqual(d2, d1);
  const ids = new Set([d1, d2]);
  assert.deepEqual((await inboxDeliveryIds(morganId)).filter((id) => ids.has(id)), [d2]);
  assert.deepEqual((await notificationIds(morganId)).filter((id) => ids.has(id)), [d2]);
});

test('an edit past the mention limit through PATCH is refused, and the mention stays listed', { skip: !enabled }, async () => {
  const r = await room('Limit room', 'public', [fixture.ownerId, morganId]);
  const m = await post(r, `Keep ${tok(morganId)}`);
  const d = await tell(morganId, msgSource(m.id), m.content);
  const flood = [tok(morganId), ...Array.from({ length: 101 }, () => tok(randomUUID()))].join(' ');
  const response = await patchMessage(fixture.ownerId, m.id, flood);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'NATIVE_MENTION_LIMIT');
  assert.ok((await inboxDeliveryIds(morganId)).includes(d));
  assert.ok((await notificationIds(morganId)).includes(d));
});

// Known limit, by design: content saved over the mention limit outside the
// PATCH route (any other writer, then the reconcile job) is quarantined as
// mentioning nobody (reconcileWithin stores current_refs = []), so its notice
// is hidden until the content is back under the limit. It fails closed.
test('content saved past the mention limit elsewhere counts as mentioning nobody: the notice is hidden (fails closed) and comes back under the limit', { skip: !enabled }, async () => {
  const r = await room('Quarantine room', 'public', [fixture.ownerId, morganId]);
  const m = await post(r, `Keep ${tok(morganId)}`);
  const d = await tell(morganId, msgSource(m.id), m.content);
  const flood = [tok(morganId), ...Array.from({ length: 101 }, () => tok(randomUUID()))].join(' ');
  await db.update(messages).set({ content: flood }).where(eq(messages.id, m.id));
  await reconcileNativeMentions(fixture.orgId, msgSource(m.id));
  assert.ok(!(await inboxDeliveryIds(morganId)).includes(d), 'quarantined: hidden');
  assert.ok(!(await notificationIds(morganId)).includes(d));
  await db.update(messages).set({ content: `Keep ${tok(morganId)}` }).where(eq(messages.id, m.id));
  await reconcileNativeMentions(fixture.orgId, msgSource(m.id));
  assert.ok((await inboxDeliveryIds(morganId)).includes(d), 'back under the limit: listed again');
  assert.ok((await notificationIds(morganId)).includes(d));
});

// ---------------------------------------------------------------------------
// 4. Read in chat

test('another person\'s read, a read from another workspace, and a direct call with another workspace\'s id never mark Sam\'s items', { skip: !enabled }, async () => {
  const r = await room('Shared reading', 'public', [fixture.ownerId, fixture.samId, morganId]);
  const top = await post(r, `Both ${tok(fixture.samId)} ${tok(morganId)}`);
  await publishAs(fixture.ownerId, msgSource(top.id), top.content);
  const samTop = (await deliveriesFor(fixture.samId, msgSource(top.id)))[0]!.id;
  const morganTop = (await deliveriesFor(morganId, msgSource(top.id)))[0]!.id;
  await deliverNativeMention(fixture.orgId, samTop);
  await deliverNativeMention(fixture.orgId, morganTop);
  const parent = await post(r, 'A thread');
  const reply = await post(r, `Reply ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  const samReply = await tell(fixture.samId, msgSource(reply.id), reply.content);
  const unchanged = async (why: string) => {
    assert.equal(await stateOf(fixture.samId, samTop), 'open_unseen', why);
    assert.equal(await stateOf(fixture.samId, samReply), 'open_unseen', why);
  };

  // Morgan reads the room and the thread: Morgan's own item is seen, Sam's are not.
  assert.equal((await readRoom(morganId, r)).status, 200);
  assert.equal((await readThread(morganId, parent.id)).status, 200);
  assert.equal(await stateOf(morganId, morganTop), 'open_seen');
  await unchanged('Morgan\'s read');
  assert.equal((await readRoom(fixture.ownerId, r)).status, 200);
  assert.equal((await readThread(fixture.ownerId, parent.id)).status, 200);
  await unchanged('the author\'s read');

  // Someone of another workspace, and Sam signed in to another workspace.
  const outsiderRoom = await readRoom(fixture.outsiderId, r, undefined, fixture.otherOrgId);
  assert.notEqual(outsiderRoom.status, 500);
  assert.notEqual((await readThread(fixture.outsiderId, parent.id, undefined, fixture.otherOrgId)).status, 500);
  await unchanged('an outsider\'s read');
  await db.insert(orgMembers).values({ org_id: fixture.otherOrgId, user_id: fixture.samId, role: 'member' });
  assert.notEqual((await readRoom(fixture.samId, r, undefined, fixture.otherOrgId)).status, 500);
  assert.notEqual((await readThread(fixture.samId, parent.id, undefined, fixture.otherOrgId)).status, 500);
  await unchanged('Sam\'s read from another workspace');

  // Sam's read markers are now current, but a call naming the other workspace changes nothing.
  await db.update(spaceMembers).set({ last_read_at: sql`now()` }).where(and(eq(spaceMembers.space_id, r), eq(spaceMembers.user_id, fixture.samId)));
  await db.execute(sql`INSERT INTO thread_reads (id, user_id, parent_message_id, last_read_at)
    VALUES (${randomUUID()}, ${fixture.samId}, ${parent.id}, now())
    ON CONFLICT (user_id, parent_message_id) DO UPDATE SET last_read_at = now()`);
  assert.equal(await markChatMentionsSeen({ orgId: fixture.otherOrgId, userId: fixture.samId, spaceId: r }), 0);
  assert.equal(await markChatMentionsSeen({ orgId: fixture.otherOrgId, userId: fixture.samId, parentId: parent.id }), 0);
  await unchanged('a call naming another workspace');
  // Another person's id on Sam's markers changes nothing of Sam's either.
  await markChatMentionsSeen({ orgId: fixture.orgId, userId: morganId, spaceId: r });
  await unchanged('a call for another person');

  // Sam's own reads do.
  assert.equal((await readRoom(fixture.samId, r)).status, 200);
  assert.equal(await stateOf(fixture.samId, samTop), 'open_seen');
  assert.equal(await stateOf(fixture.samId, samReply), 'open_unseen', 'a room read is not a thread read');
  assert.equal((await readThread(fixture.samId, parent.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, samReply), 'open_seen');
});

test('`through` naming a reply, another room\'s message, a missing id or a non-string never marks anything seen and never answers 500', { skip: !enabled }, async () => {
  const r = await room('Through room', 'public', [fixture.ownerId, fixture.samId]);
  const elsewhere = await room('Elsewhere room', 'public', [fixture.ownerId, fixture.samId]);
  const top = await post(r, `Top ${tok(fixture.samId)}`);
  const parent = await post(r, 'Thread start');
  const reply = await post(r, `Reply ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  const otherParent = await post(r, 'Other thread');
  const otherReply = await post(r, 'Other reply', fixture.ownerId, otherParent.id);
  const far = await post(elsewhere, 'Far away');
  const dTop = await tell(fixture.samId, msgSource(top.id), top.content);
  const dReply = await tell(fixture.samId, msgSource(reply.id), reply.content);
  const later = await post(r, 'Later, no mention');

  for (const through of [reply.id, far.id, randomUUID(), 123, null, '']) {
    const response = await readRoom(fixture.samId, r, through);
    assert.notEqual(response.status, 500, `room through ${String(through)}`);
    if (response.status === 200) continue; // a read that went through may mark: checked below only for refusals
    assert.equal(await stateOf(fixture.samId, dTop), 'open_unseen', `a refused room read through ${String(through)}`);
  }
  // Whatever the room reads above did, the reply in the thread stays unseen.
  assert.equal(await stateOf(fixture.samId, dReply), 'open_unseen', 'room reads never count for replies');

  for (const through of [parent.id, otherReply.id, top.id, later.id, randomUUID(), 7]) {
    const response = await readThread(fixture.samId, parent.id, through);
    assert.notEqual(response.status, 500, `thread through ${String(through)}`);
    assert.equal(await stateOf(fixture.samId, dReply), 'open_unseen', `thread through ${String(through)}`);
  }
  assert.equal((await readThread(fixture.samId, parent.id, reply.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, dReply), 'open_seen');
});

test('reading a room through a later message never marks a reply; reading one thread never marks another; `through` an earlier reply leaves a later one', { skip: !enabled }, async () => {
  const r = await room('Threads room', 'public', [fixture.ownerId, fixture.samId]);
  const p1 = await post(r, 'Thread one');
  const r1 = await post(r, `One ${tok(fixture.samId)}`, fixture.ownerId, p1.id);
  const p2 = await post(r, 'Thread two');
  const r2 = await post(r, `Two ${tok(fixture.samId)}`, fixture.ownerId, p2.id);
  const p3 = await post(r, 'Thread three');
  const r3a = await post(r, 'Three, first', fixture.ownerId, p3.id);
  const r3b = await post(r, `Three, second ${tok(fixture.samId)}`, fixture.ownerId, p3.id);
  const last = await post(r, 'Newest top-level');
  const d1 = await tell(fixture.samId, msgSource(r1.id), r1.content);
  const d2 = await tell(fixture.samId, msgSource(r2.id), r2.content);
  const d3 = await tell(fixture.samId, msgSource(r3b.id), r3b.content);

  assert.equal((await readRoom(fixture.samId, r, last.id)).status, 200);
  for (const d of [d1, d2, d3]) assert.equal(await stateOf(fixture.samId, d), 'open_unseen', 'a room read through a later message');

  assert.equal((await readThread(fixture.samId, p1.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, d1), 'open_seen');
  assert.equal(await stateOf(fixture.samId, d2), 'open_unseen', 'another thread');
  assert.equal(await stateOf(fixture.samId, d3), 'open_unseen', 'another thread');

  assert.equal((await readThread(fixture.samId, p3.id, r3a.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, d3), 'open_unseen', 'read only up to an earlier reply');
  assert.equal((await readThread(fixture.samId, p3.id, r3b.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, d3), 'open_seen');
  assert.equal((await readThread(fixture.samId, p2.id, r2.id)).status, 200);
  assert.equal(await stateOf(fixture.samId, d2), 'open_seen');
});

test('read before the notice: a room read covers a top-level message only; a thread read covers its reply; another person\'s read and an earlier read cover nothing', { skip: !enabled }, async () => {
  const r = await room('Early reader', 'public', [fixture.ownerId, fixture.samId, morganId]);
  // A read made before the message exists.
  assert.equal((await readRoom(fixture.samId, r)).status, 200);
  const afterRead = await post(r, `After the read ${tok(fixture.samId)}`);
  assert.equal(await stateOf(fixture.samId, await tell(fixture.samId, msgSource(afterRead.id), afterRead.content)), 'open_unseen',
    'a read before the message existed');

  const parent = await post(r, 'Thread');
  const reply = await post(r, `In thread ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  const top = await post(r, `Top ${tok(fixture.samId)}`);
  // Sam reads the room (after both exist), Morgan reads the thread; nobody has published yet.
  assert.equal((await readRoom(fixture.samId, r)).status, 200);
  assert.equal((await readThread(morganId, parent.id)).status, 200);
  const dTop = await tell(fixture.samId, msgSource(top.id), top.content);
  const dReply = await tell(fixture.samId, msgSource(reply.id), reply.content);
  assert.equal(await stateOf(fixture.samId, dTop), 'open_seen', 'read in the room before its notice');
  assert.equal(await stateOf(fixture.samId, dReply), 'open_unseen', 'a room read and another person\'s thread read do not cover a reply');

  const reply2 = await post(r, `Second in thread ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  assert.equal((await readThread(fixture.samId, parent.id, reply2.id)).status, 200);
  const dReply2 = await tell(fixture.samId, msgSource(reply2.id), reply2.content);
  assert.equal(await stateOf(fixture.samId, dReply2), 'open_seen', 'read in the thread before its notice');
});

test('a deleted message or reply: reading its room or thread still answers 200, and its item is not listed', { skip: !enabled }, async () => {
  const r = await room('Deleted room', 'public', [fixture.ownerId, fixture.samId]);
  const top = await post(r, `Top ${tok(fixture.samId)}`);
  const parent = await post(r, 'Thread');
  const reply = await post(r, `Reply ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  const dTop = await tell(fixture.samId, msgSource(top.id), top.content);
  const dReply = await tell(fixture.samId, msgSource(reply.id), reply.content);
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, top.id));
  await db.update(messages).set({ is_deleted: true }).where(eq(messages.id, reply.id));
  assert.equal((await readRoom(fixture.samId, r)).status, 200);
  assert.equal((await readThread(fixture.samId, parent.id)).status, 200);
  assert.equal((await readThread(fixture.samId, parent.id, reply.id)).status !== 500, true);
  const listed = await inboxDeliveryIds(fixture.samId);
  assert.ok(!listed.includes(dTop) && !listed.includes(dReply));
});

test('concurrent reads all answer 200 and mark each mention seen exactly once', { skip: !enabled }, async () => {
  const r = await room('Busy reading', 'public', [fixture.ownerId, fixture.samId]);
  const tops = [await post(r, `A ${tok(fixture.samId)}`), await post(r, `B ${tok(fixture.samId)}`)];
  const parent = await post(r, 'Thread');
  const reply = await post(r, `C ${tok(fixture.samId)}`, fixture.ownerId, parent.id);
  const ds = [
    ...(await Promise.all(tops.map(async (m) => tell(fixture.samId, msgSource(m.id), m.content)))),
    await tell(fixture.samId, msgSource(reply.id), reply.content),
  ];
  const responses = await Promise.all([
    ...Array.from({ length: 6 }, (_, i) => readRoom(fixture.samId, r, i % 2 ? tops[1]!.id : undefined)),
    ...Array.from({ length: 6 }, (_, i) => readThread(fixture.samId, parent.id, i % 2 ? reply.id : undefined)),
    ...Array.from({ length: 3 }, () => readRoom(fixture.ownerId, r)),
  ]);
  assert.deepEqual(responses.map((x) => x.status), responses.map(() => 200));
  for (const d of ds) {
    const item = await itemOf(fixture.samId, d);
    assert.equal(item?.state, 'open_seen');
    const events = await db.select().from(attentionEvents).where(and(
      eq(attentionEvents.attention_item_id, item!.id), eq(attentionEvents.event_type, 'open_seen')));
    assert.equal(events.length, 1, 'seen once');
  }
});

test('a read racing the notice still ends seen', { skip: !enabled }, async () => {
  const r = await room('Race room', 'public', [fixture.ownerId, fixture.samId]);
  for (let i = 0; i < 4; i++) {
    const m = await post(r, `Race ${i} ${tok(fixture.samId)}`);
    const d = await publishFor(fixture.samId, msgSource(m.id), m.content);
    const [, read] = await Promise.all([deliverNativeMention(fixture.orgId, d), readRoom(fixture.samId, r, m.id)]);
    assert.equal(read.status, 200);
    assert.equal(await stateOf(fixture.samId, d), 'open_seen', `race ${i}`);
  }
});

// markSeen takes items in pages of 100 until none are left (chat-mention-seen.ts).
test('more than 100 unseen mentions in a room are all seen after one read', { skip: !enabled }, async () => {
  const r = await room('Very busy room', 'public', [fixture.ownerId, caseyId]);
  const ds: string[] = [];
  for (let i = 0; i < 102; i++) {
    const m = await post(r, `Item ${i} ${tok(caseyId)}`);
    ds.push(await tell(caseyId, msgSource(m.id), m.content));
  }
  assert.equal((await readRoom(caseyId, r)).status, 200);
  const states = await Promise.all(ds.map((d) => stateOf(caseyId, d)));
  assert.equal(states.filter((s) => s === 'open_seen').length, 102, 'every mention read is seen');
});

// ---------------------------------------------------------------------------
// 2. Document comments

const commentBody = (text: string, mentions: string[] = []) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }, ...mentions.map((id) => ({ type: 'nativeMention', attrs: { kind: 'person', id } }))] }],
}) as never;

async function nameOf(userId: string): Promise<string> {
  const { rows } = await fx!.client.query('SELECT name FROM users WHERE id = $1', [userId]);
  return rows[0].name as string;
}

async function mentionTitles(userId: string, commentId: string, replyId?: string): Promise<string[]> {
  const { rows } = await fx!.client.query(
    `SELECT title FROM notifications WHERE org_id = $1 AND user_id = $2 AND type::text = 'document_mention'
       AND metadata->>'comment_id' = $3 AND ($4::text IS NULL OR metadata->>'reply_id' = $4)`,
    [fx!.orgId, userId, commentId, replyId ?? null]);
  return rows.map((row) => row.title as string);
}

test('document comment: a reply that mentions someone is titled "<who> mentioned you in a comment on <title>"', { skip: !enabled }, async () => {
  const { member, member2, admin } = fx!.people;
  const doc = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Reply plan' });
  const { id: thread } = await createComment(member, fx!.orgId, doc, { block_id: null, body_json: commentBody('Thoughts?') });
  const { id: reply } = await replyToComment(member2, fx!.orgId, doc, thread, commentBody('Asking', [admin]));
  assert.deepEqual(await mentionTitles(admin, thread, reply), [`${await nameOf(member2)} mentioned you in a comment on Reply plan`]);
});

test('document comment: an edit that newly mentions a guest names the author only if the guest can see them', { skip: !enabled }, async () => {
  const { owner, member, guest } = fx!.people;
  const doc = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Edit plan' });
  await fx!.share(doc, { user: guest }, 'view');
  // The owner shares no chat with the guest.
  const { id: byOwner } = await createComment(owner, fx!.orgId, doc, { block_id: null, body_json: commentBody('Draft') });
  await updateComment(owner, fx!.orgId, doc, byOwner, { body_json: commentBody('Draft, now asking', [guest]) });
  const ownerTitles = await mentionTitles(guest, byOwner);
  assert.deepEqual(ownerTitles, ['A collaborator mentioned you in a comment on Edit plan']);
  assert.ok(!ownerTitles[0]!.includes(await nameOf(owner)));
  // The member shares the team chat with the guest: named.
  const { id: byMember } = await createComment(member, fx!.orgId, doc, { block_id: null, body_json: commentBody('Second') });
  await updateComment(member, fx!.orgId, doc, byMember, { body_json: commentBody('Second, asking', [guest]) });
  assert.deepEqual(await mentionTitles(guest, byMember), [`${await nameOf(member)} mentioned you in a comment on Edit plan`]);
});

test('document comment: a chat the guest shares with the author only in another workspace does not make the author visible', { skip: !enabled }, async () => {
  const { owner, guest } = fx!.people;
  const doc = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Cross plan' });
  await fx!.share(doc, { user: guest }, 'view');
  await fx!.client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4), ($5, $2, $6, $4)',
    [randomUUID(), fx!.otherOrgId, owner, 'member', randomUUID(), guest]);
  const otherSpace = randomUUID();
  await fx!.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)',
    [otherSpace, fx!.otherOrgId, 'Other workspace room', 'public', owner]);
  await fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)',
    [randomUUID(), otherSpace, owner, randomUUID(), guest]);
  const { id } = await createComment(owner, fx!.orgId, doc, { block_id: null, body_json: commentBody('Look', [guest]) });
  assert.deepEqual(await mentionTitles(guest, id), ['A collaborator mentioned you in a comment on Cross plan']);
});

test('document comment: a guest author is named to a member (members see everyone)', { skip: !enabled }, async () => {
  const { guest, member2 } = fx!.people;
  const doc = await fx!.insertDocument({ driveId: fx!.workspaceDriveId, title: 'Guest plan' });
  await fx!.share(doc, { user: guest }, 'comment');
  const { id } = await createComment(guest, fx!.orgId, doc, { block_id: null, body_json: commentBody('From me', [member2]) });
  assert.deepEqual(await mentionTitles(member2, id), [`${await nameOf(guest)} mentioned you in a comment on Guest plan`]);
});
