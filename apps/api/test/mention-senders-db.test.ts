/**
 * Who a mention comes from, and who gets it (169).
 *
 * - A notice names the person who put the tag in, whoever saves next.
 *   A tag without a known writer sends no notice.
 * - A guest's tag in a task, a comment or a wiki page tells the people that
 *   guest can see, and nobody else.
 * - A plain "@name" in a comment tells someone only when it can mean one
 *   person.
 * - A task notice names its sender only to someone who can see them.
 * - A page with more references than one publication carries still tells the
 *   people tagged in it.
 * - A tag taken out of a task takes its Inbox item with it.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/mention-senders-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import {
  jobQueue, nativeMentionDeliveries, nativeReferenceStates, notifications, orgMembers, projectSpaces, spaceMembers, spaces,
  tasks, users, wikiPages,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { deliverNativeMention, handleNativeMentionPublication, reconcileNativeMentions } from '../src/lib/native-mentions.js';
import { reserveNextTaskNumber } from '../src/lib/task-numbering.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { drainTaskEffects } from './fixtures/drain-task-effects.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
const roles: Record<string, string> = {};
const added: string[] = [];
/** Riley is a member; Gale is a guest who shares the guest room with Sam only. */
let rileyId = '', galeId = '', guestRoomId = '';

async function person(name: string, role: 'member' | 'guest' = 'member'): Promise<string> {
  const id = randomUUID();
  added.push(id);
  roles[id] = role;
  await db.insert(users).values({ id, name, email: `p-${id}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: id, role });
  return id;
}

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  f = await createNativeMentionFixture();
  roles[f.ownerId] = 'owner';
  roles[f.samId] = 'member';
  rileyId = await person('Riley');
  galeId = await person('Gale Guest', 'guest');
  guestRoomId = randomUUID();
  await db.insert(spaces).values({ id: guestRoomId, org_id: f.orgId, name: 'Guest room', type: 'public', created_by: f.samId });
  await db.insert(spaceMembers).values([f.samId, galeId].map((user_id) => ({ space_id: guestRoomId, user_id })));
  // The guest sees the project's tasks through the guest room.
  await db.insert(projectSpaces).values({ project_id: f.projectId, space_id: guestRoomId });
});

after(async () => {
  try {
    if (!f) return;
    await db.delete(projectSpaces).where(eq(projectSpaces.project_id, f.projectId));
    await db.execute(sql`DELETE FROM attention_events WHERE org_id = ${f.orgId}`);
    await db.delete(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.org_id, f.orgId));
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(inArray(users.id, added));
  } finally { await closeDb(); }
});

function app(userId: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: f.orgId, email: `${userId}@example.test`, role: roles[userId] } as never);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/projects', projectRoutes);
  hono.route('/api/wiki', wikiRoutes);
  hono.route('/api/attention', attentionRoutes);
  return hono;
}

/** Sends JSON and checks the status; the parsed body. */
async function send(userId: string, method: 'POST' | 'PATCH', path: string, body: unknown, status = method === 'POST' ? 201 : 200): Promise<any> {
  const response = await app(userId).request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text);
}

const tag = (userId: string) => nativeMentionToken(nativeMentionRef('person', userId));

async function newTask(extra: Partial<typeof tasks.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(tasks).values({
    id, org_id: f.orgId, project_id: f.projectId, number: await reserveNextTaskNumber({ projectId: f.projectId, orgId: f.orgId }),
    title: `Sender check ${id.slice(0, 6)}`, created_by: f.ownerId, ...extra,
  });
  return id;
}
const describe = (userId: string, taskId: string, html: string) => send(userId, 'PATCH', `/api/tasks/${taskId}`, { description: html });

/** Runs the queued publications and deliveries in order, as the worker would once each is due. */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    const jobs = (await db.select().from(jobQueue).where(and(eq(jobQueue.org_id, f.orgId), eq(jobQueue.status, 'pending'),
      inArray(jobQueue.name, ['native-mention-reconcile', 'native-mention-publish', 'native-mention-deliver']))))
      .sort((a, b) => a.run_at.getTime() - b.run_at.getTime());
    if (jobs.length === 0) return;
    for (const job of jobs) {
      const data = job.data as any;
      if (job.name === 'native-mention-reconcile') await reconcileNativeMentions(data.orgId, data.source);
      else if (job.name === 'native-mention-publish') await handleNativeMentionPublication(data);
      else await deliverNativeMention(data.orgId, data.deliveryId);
      await db.update(jobQueue).set({ status: 'completed' }).where(eq(jobQueue.id, job.id));
    }
  }
}

/** The titles of the mention notices `recipient` has had about a tagged source, oldest first. */
async function toldAbout(sourceId: string, recipient: string): Promise<string[]> {
  const rows = await db.select({ title: notifications.title, at: nativeMentionDeliveries.publication_revision }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .innerJoin(notifications, eq(notifications.id, nativeMentionDeliveries.id))
    .where(and(eq(nativeReferenceStates.source_id, sourceId), eq(nativeMentionDeliveries.recipient_user_id, recipient)));
  return rows.sort((a, b) => a.at - b.at).map((row) => row.title);
}

/** Every notice `recipient` has about `taskId` outside the tag notices: type and title. */
async function taskNotices(taskId: string, recipient: string): Promise<Array<[string, string]>> {
  const rows = await db.select({ type: notifications.type, title: notifications.title }).from(notifications)
    .where(and(eq(notifications.org_id, f.orgId), eq(notifications.user_id, recipient), sql`${notifications.metadata}->>'task_id' = ${taskId}`));
  return rows.map((row) => [row.type, row.title]);
}

// ---------------------------------------------------------------------------
// Who a tag comes from

test('a tagged person who edits before the notice goes out is told by the person who tagged them', { skip }, async () => {
  const taskId = await newTask();
  await describe(f.ownerId, taskId, `<p>Checklist for ${tag(f.samId)}</p>`);
  // Sam adds a line within the 8 seconds the notice waits for.
  await describe(f.samId, taskId, `<p>Checklist for ${tag(f.samId)}: wiring</p>`);
  await settle();
  const told = await toldAbout(taskId, f.samId);
  assert.equal(told.length, 1, 'Sam is told without waiting for someone else to save');
  assert.match(told[0]!, /^Jordan mentioned you in /);
  // Riley saves later: nobody is told again.
  await describe(rileyId, taskId, `<p>Checklist for ${tag(f.samId)}: wiring, plaster</p>`);
  await settle();
  assert.equal((await toldAbout(taskId, f.samId)).length, 1);
});

test('someone else who saves before the notice goes out is not named as the sender', { skip }, async () => {
  const taskId = await newTask();
  await describe(f.ownerId, taskId, `<p>For ${tag(f.samId)}</p>`);
  await describe(rileyId, taskId, `<p>For ${tag(f.samId)}, by Friday</p>`);
  await settle();
  assert.deepEqual((await toldAbout(taskId, f.samId)).map((title) => title.split(' mentioned')[0]), ['Jordan']);
});

for (const kind of ['task', 'wiki_page'] as const) {
  test('overlapping ' + kind + ' edits credit the first writer of the same tag exactly once', { skip }, async t => {
    const page = kind === 'wiki_page' ? await send(f.ownerId, 'POST', '/api/wiki', {
      title: 'Plan ' + randomUUID().slice(0, 6), type: 'procedure', content: 'No tags yet',
    }) : null;
    const id: string = page ? page.id : await newTask();
    const edit = (actor: string, prose: string) => page
      ? send(actor, 'PATCH', '/api/wiki/' + page.slug, { content: prose + tag(f.samId) })
      : describe(actor, id, '<p>' + prose + tag(f.samId) + '</p>');

    // Riley has read the untagged source. Commit Jordan's edit before Riley starts writing.
    const transaction = db.transaction.bind(db);
    const gate = t.mock.method(db, 'transaction', async (...args: Parameters<typeof db.transaction>) => {
      gate.mock.restore();
      await edit(f.ownerId, 'First draft for ');
      return transaction(...args);
    });
    await edit(rileyId, 'Final draft for ');
    assert.equal(gate.mock.callCount(), 1);
    await settle();

    const [state] = await db.select().from(nativeReferenceStates).where(and(
      eq(nativeReferenceStates.org_id, f.orgId), eq(nativeReferenceStates.source_kind, kind), eq(nativeReferenceStates.source_id, id),
    ));
    assert.ok(state);
    assert.equal(state.current_refs.find(ref => ref.resource_type === 'person' && ref.resource_id === f.samId)?.added_by, f.ownerId);
    assert.deepEqual(state.published_person_ids, [f.samId]);
    assert.equal(state.publication_revision, 1);
    const intents = await db.select({ sender: nativeMentionDeliveries.actor_user_id, recipient: nativeMentionDeliveries.recipient_user_id })
      .from(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.source_state_id, state.id));
    assert.deepEqual(intents, [{ sender: f.ownerId, recipient: f.samId }]);
    assert.deepEqual((await toldAbout(id, f.samId)).map(title => title.split(' mentioned')[0]), ['Jordan']);
  });
}

test('two people tagging in turn are each named for their own tag', { skip }, async () => {
  const taskId = await newTask();
  await describe(f.ownerId, taskId, `<p>${tag(f.samId)}</p>`);
  await describe(f.samId, taskId, `<p>${tag(f.samId)} ${tag(rileyId)}</p>`);
  await settle();
  assert.match((await toldAbout(taskId, f.samId))[0] ?? '', /^Jordan mentioned you in /);
  assert.match((await toldAbout(taskId, rileyId))[0] ?? '', /^Sam mentioned you in /);
});

test('someone told only once they can open the task is told by the person who tagged them', { skip }, async () => {
  const taskId = await newTask({ metadata: { visibility: 'restricted' } });
  await describe(f.ownerId, taskId, `<p>Budget for ${tag(f.samId)}</p>`);
  await settle();
  assert.deepEqual(await toldAbout(taskId, f.samId), []);
  await db.update(tasks).set({ metadata: {} }).where(eq(tasks.id, taskId));
  await describe(rileyId, taskId, `<p>Budget for ${tag(f.samId)}, second draft</p>`);
  await settle();
  const told = await toldAbout(taskId, f.samId);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^Jordan mentioned you in /);
});

test('a tag whose author is not known sends no notice on a later save', { skip }, async () => {
  const taskId = await newTask();
  // The tag arrives outside a person's save, as from an import or a script.
  await db.update(tasks).set({ description: `<p>Imported for ${tag(f.samId)}</p>` }).where(eq(tasks.id, taskId));
  await settle();
  assert.deepEqual(await toldAbout(taskId, f.samId), []);
  await describe(rileyId, taskId, `<p>Imported for ${tag(f.samId)}, checked</p>`);
  await settle();
  assert.deepEqual(await toldAbout(taskId, f.samId), []);
});

test('someone who tags themselves is told nothing when the next person saves', { skip }, async () => {
  const taskId = await newTask();
  await describe(f.samId, taskId, `<p>Owner: ${tag(f.samId)}</p>`);
  await settle();
  await describe(f.ownerId, taskId, `<p>Owner: ${tag(f.samId)}. Due Friday.</p>`);
  await settle();
  assert.deepEqual(await toldAbout(taskId, f.samId), []);
});

test('a wiki page tag is announced in the name of the person who put it there', { skip }, async () => {
  const page = await send(f.ownerId, 'POST', '/api/wiki', { title: `Rota ${randomUUID().slice(0, 6)}`, type: 'procedure', content: `Owner ${tag(f.samId)}` });
  // Riley saves before the first notice has gone out.
  await send(rileyId, 'PATCH', `/api/wiki/${page.slug}`, { content: `Owner ${tag(f.samId)}, cover to be decided` });
  await settle();
  const told = await toldAbout(page.id, f.samId);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^Jordan mentioned you in Rota /);
});

// ---------------------------------------------------------------------------
// A guest's tags

test("a guest's tags in a task description tell the people the guest can see, and only them", { skip }, async () => {
  const taskId = await newTask();
  // Jordan can open the task too, but shares no chat with the guest.
  await describe(galeId, taskId, `<p>Ready for ${tag(f.samId)} and ${tag(f.ownerId)}</p>`);
  await settle();
  assert.match((await toldAbout(taskId, f.samId))[0] ?? '', /^Gale Guest mentioned you in /);
  assert.deepEqual(await toldAbout(taskId, f.ownerId), []);
  // A member's later save does not send the guest's tag on to someone the guest can't see.
  await describe(rileyId, taskId, `<p>Ready for ${tag(f.samId)} and ${tag(f.ownerId)}, thanks</p>`);
  await settle();
  assert.deepEqual(await toldAbout(taskId, f.ownerId), []);
  assert.equal((await toldAbout(taskId, f.samId)).length, 1);
});

test("a guest's tags in a task comment tell the people the guest can see, and only them", { skip }, async () => {
  const taskId = await newTask();
  const comment = await send(galeId, 'POST', `/api/tasks/${taskId}/comments`, { content: `Over to ${tag(f.samId)} and ${tag(f.ownerId)}` });
  await settle();
  assert.match((await toldAbout(comment.id, f.samId))[0] ?? '', /^Gale Guest mentioned you in a comment on /);
  assert.deepEqual(await toldAbout(comment.id, f.ownerId), []);
});

test("a guest's tags in a room's Knowledge page tell the people the guest can see", { skip }, async () => {
  const pageId = randomUUID();
  await db.insert(wikiPages).values({ id: pageId, org_id: f.orgId, title: 'Guest room notes', slug: `guest-room-notes-${pageId}`,
    content: 'Notes', type: 'procedure', scope: 'space', space_id: guestRoomId });
  await send(galeId, 'PATCH', `/api/wiki/guest-room-notes-${pageId}`, { content: `Notes for ${tag(f.samId)} and ${tag(f.ownerId)}` });
  await settle();
  assert.deepEqual(await toldAbout(pageId, f.samId), ['Gale Guest mentioned you in Guest room notes']);
  assert.deepEqual(await toldAbout(pageId, f.ownerId), []);
});

test("a guest's tag is not delivered once the guest can no longer see the person", { skip }, async () => {
  const taskId = await newTask();
  const passing = await person('Pat Passing');
  await db.insert(spaceMembers).values({ space_id: guestRoomId, user_id: passing });
  await describe(galeId, taskId, `<p>${tag(passing)}</p>`);
  const [publish] = await db.select().from(jobQueue).where(and(eq(jobQueue.org_id, f.orgId), eq(jobQueue.status, 'pending'), eq(jobQueue.name, 'native-mention-publish')));
  assert.ok(publish, 'the guest\'s save queues its publication');
  await handleNativeMentionPublication(publish.data as any);
  await db.update(jobQueue).set({ status: 'completed' }).where(eq(jobQueue.id, publish.id));
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, guestRoomId), eq(spaceMembers.user_id, passing)));
  await settle();
  assert.deepEqual(await toldAbout(taskId, passing), []);
});

// ---------------------------------------------------------------------------
// A plain "@name" in a comment

const commentAs = (userId: string, taskId: string, content: string) => send(userId, 'POST', `/api/tasks/${taskId}/comments`, { content });
const mentionedOn = async (taskId: string, recipient: string) => (await taskNotices(taskId, recipient)).filter(([type]) => type === 'mention').length;

test('a plain "@name" tells someone only when it can mean one person', { skip }, async () => {
  const vale = await person('Robin Vale');
  const marsh = await person('Robin Marsh');
  const rosamund = await person('Rosamund Grey');
  const taskId = await newTask();
  const told = async () => [await mentionedOn(taskId, vale), await mentionedOn(taskId, marsh), await mentionedOn(taskId, rosamund)];

  await commentAs(f.ownerId, taskId, '<p>@Robin can you look?</p>');
  assert.deepEqual(await told(), [0, 0, 0], 'two Robins: nobody is told by guess');
  await commentAs(f.ownerId, taskId, '<p>Ask @Rosa about it</p>');
  assert.deepEqual(await told(), [0, 0, 0], 'a piece of a name is not a name');
  await commentAs(f.ownerId, taskId, '<p>Thanks @robin vale, all good</p>');
  assert.deepEqual(await told(), [1, 0, 0], 'the full name is exact');
  await commentAs(f.ownerId, taskId, '<p>And thanks @Rosamund.</p>');
  assert.deepEqual(await told(), [1, 0, 1], 'one Rosamund: no doubt who is meant');
});

test('two people with the same full name are not told by guess', { skip }, async () => {
  const one = await person('Casey Twin');
  const two = await person('Casey Twin');
  const taskId = await newTask();
  await commentAs(f.ownerId, taskId, '<p>@Casey Twin please check</p>');
  assert.deepEqual([await mentionedOn(taskId, one), await mentionedOn(taskId, two)], [0, 0]);
});

test('a guest\'s plain "@name" tells only someone the guest can see', { skip }, async () => {
  const taskId = await newTask();
  await commentAs(galeId, taskId, '<p>@Jordan and @Sam, done</p>');
  assert.equal(await mentionedOn(taskId, f.samId), 1);
  assert.equal(await mentionedOn(taskId, f.ownerId), 0);
});

// ---------------------------------------------------------------------------
// Who is named to a guest

test('native task, comment and Knowledge tags hide a sender the guest cannot see', { skip }, async () => {
  const taskId = await newTask();
  const content = `Over to ${tag(galeId)}`;
  await describe(f.ownerId, taskId, content);
  const comment = await commentAs(f.ownerId, taskId, content);
  // A guest reads a company page only when it came out of one of their rooms: this one came out of the guest room
  // (as Save to Knowledge from that chat records it). The other came out of no room the guest is in.
  const page = await send(f.ownerId, 'POST', '/api/wiki', { title: `Handover ${randomUUID()}`, type: 'procedure', content });
  await db.update(wikiPages).set({ origin_space_id: guestRoomId }).where(eq(wikiPages.id, page.id));
  const unrelated = await send(f.ownerId, 'POST', '/api/wiki', { title: `Handover elsewhere ${randomUUID()}`, type: 'procedure', content });
  await settle();
  for (const id of [taskId, comment.id, page.id]) {
    const titles = await toldAbout(id, galeId);
    assert.equal(titles.length, 1, id);
    assert.match(titles[0]!, /^A collaborator mentioned you in /);
  }
  assert.deepEqual(await toldAbout(unrelated.id, galeId), [], 'a company page from outside the guest\'s rooms tells the guest nothing');
});

test("a task notice names its sender only to someone who can see them", { skip }, async () => {
  const taskId = await newTask({ assignee_id: galeId });
  // Jordan shares no chat with the guest; Sam does.
  await commentAs(f.ownerId, taskId, '<p>@Gale Guest please check</p>');
  await commentAs(f.ownerId, taskId, '<p>and one that names nobody</p>');
  await send(f.ownerId, 'PATCH', `/api/tasks/${taskId}`, { status: 'in_progress' });
  await drainTaskEffects(f.orgId);
  const fromHidden = await taskNotices(taskId, galeId);
  assert.equal(fromHidden.length, 3, JSON.stringify(fromHidden));
  for (const [, title] of fromHidden) assert.match(title, /^A collaborator /);
  await commentAs(f.samId, taskId, '<p>@Gale Guest thanks</p>');
  await commentAs(f.samId, taskId, '<p>and one that names nobody</p>');
  const titles = (await taskNotices(taskId, galeId)).map(([, title]) => title);
  assert.equal(titles.filter((title) => title.startsWith('Sam ')).length, 2, JSON.stringify(titles));
});

test('an assignment notice names its sender only to someone who can see them', { skip }, async () => {
  const viaTasks = await send(f.ownerId, 'POST', '/api/tasks', { project_id: f.projectId, title: 'Assigned from the list', assignee_id: galeId });
  const viaProject = await send(f.ownerId, 'POST', `/api/projects/${f.projectId}/tasks`, { title: 'Assigned from the board', assignee_id: galeId });
  const later = await newTask();
  await send(f.ownerId, 'PATCH', `/api/tasks/${later}`, { assignee_id: galeId });
  for (const id of [viaTasks.id, viaProject.id, later]) {
    const notices = await taskNotices(id, galeId);
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.match(notices[0]![1], /^A collaborator assigned you /);
  }
});

// ---------------------------------------------------------------------------
// Long pages, and a tag taken out

const manyTaskRefs = () => Array.from({ length: 101 }, () => nativeMentionToken(nativeMentionRef('task', randomUUID()))).join(' ');

/** The tagged sources `userId`'s Inbox lists, by source id, and how many items wait for them. */
async function inbox(userId: string): Promise<{ sources: string[]; needsYou: number }> {
  const response = await app(userId).request('/api/attention?state=all&limit=100');
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text);
  const deliveries: string[] = body.items.filter((item: any) => item.source_type === 'native_mention').map((item: any) => item.source_id);
  const sources = deliveries.length === 0 ? [] : await db.select({ id: nativeReferenceStates.source_id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(inArray(nativeMentionDeliveries.id, deliveries));
  return { sources: sources.map((row) => row.id), needsYou: body.counts.needs_you.count };
}

test('a task with more than 100 references still tells the person tagged in it', { skip }, async () => {
  const taskId = await newTask();
  await describe(f.ownerId, taskId, `<p>${manyTaskRefs()} for ${tag(f.samId)}</p>`);
  await settle();
  assert.match((await toldAbout(taskId, f.samId))[0] ?? '', /^Jordan mentioned you in /);
  assert.ok((await inbox(f.samId)).sources.includes(taskId), 'and the Inbox lists it');
});

test('a wiki page with more than 100 references still tells the person tagged in it', { skip }, async () => {
  const page = await send(f.ownerId, 'POST', '/api/wiki', { title: `Index ${randomUUID().slice(0, 6)}`, type: 'procedure', content: `${manyTaskRefs()} for ${tag(f.samId)}` });
  await settle();
  assert.equal((await toldAbout(page.id, f.samId)).length, 1);
});

test('a tag taken out of a task or a wiki page takes its Inbox item with it', { skip }, async () => {
  const reader = await person('Remi Reader');
  const taskId = await newTask();
  await describe(f.ownerId, taskId, `<p>For ${tag(reader)}</p>`);
  const page = await send(f.ownerId, 'POST', '/api/wiki', { title: `Notes ${randomUUID().slice(0, 6)}`, type: 'procedure', content: `For ${tag(reader)}` });
  await settle();
  const before = await inbox(reader);
  assert.deepEqual([...before.sources].sort(), [taskId, page.id].sort());
  await describe(f.ownerId, taskId, '<p>For nobody now</p>');
  await send(f.ownerId, 'PATCH', `/api/wiki/${page.slug}`, { content: 'For nobody now' });
  await settle();
  const after = await inbox(reader);
  assert.deepEqual(after.sources, []);
  assert.equal(after.needsYou, before.needsYou - 2, 'and the count goes down with them');
});
