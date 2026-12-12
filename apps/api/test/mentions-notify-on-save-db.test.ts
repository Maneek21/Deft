import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { jobQueue, nativeMentionDeliveries, nativeReferenceStates, orgMembers, tasks, users, wikiPages } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { projectRoutes } from '../src/routes/projects.js';
import { knowledgeRoutes } from '../src/routes/knowledge.js';
import { reserveNextTaskNumber } from '../src/lib/task-numbering.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A person tagged in a task description or a wiki page is told when it is
// saved: no "Notify mentions" press. A task description autosaves every 800 ms,
// so its publication waits 8 s and only the save after a pause is published.
const enabled = Boolean(safeTestDatabaseUrl());
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
const guestId = randomUUID();
let guestTaskId = '', guestWikiSlug = '', guestWikiId = '';

before(async () => {
  if (!enabled) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  f = await createNativeMentionFixture();
  await db.insert(users).values({ id: guestId, name: 'Gale Guest', email: `gale-${guestId}@example.test`, kind: 'human' });
  await db.insert(orgMembers).values({ org_id: f.orgId, user_id: guestId, role: 'guest' });
  guestTaskId = randomUUID();
  // A guest sees a task that names them.
  await db.insert(tasks).values({ id: guestTaskId, org_id: f.orgId, project_id: f.projectId,
    number: await reserveNextTaskNumber({ projectId: f.projectId, orgId: f.orgId }),
    title: 'Guest checklist', created_by: f.ownerId, assignee_id: guestId });
  guestWikiId = randomUUID();
  guestWikiSlug = `gale-notes-${guestWikiId}`;
  await db.insert(wikiPages).values({ id: guestWikiId, org_id: f.orgId, title: 'Gale notes', slug: guestWikiSlug,
    content: 'Notes', type: 'procedure', scope: 'user', user_id: guestId });
});

after(async () => {
  try {
    if (!f) return;
    await db.delete(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.org_id, f.orgId));
    await cleanupNativeMentionFixture(f);
    await db.delete(users).where(eq(users.id, guestId));
  } finally { await closeDb(); }
});

const ROLES = () => ({ [f.ownerId]: 'owner', [f.samId]: 'member', [guestId]: 'guest' } as Record<string, string>);
function app(userId: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: f.orgId, email: `${userId}@example.test`, role: ROLES()[userId] } as any);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  hono.route('/api/wiki', wikiRoutes);
  hono.route('/api/projects', projectRoutes);
  hono.route('/api/spaces', knowledgeRoutes);
  return hono;
}
const tag = (userId: string) => nativeMentionToken(nativeMentionRef('person', userId));
/** Reads a response body once: checks the status, then returns the parsed JSON. */
async function bodyOf<T>(res: Response, status = 201): Promise<T> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text) as T;
}
const patch = (userId: string, path: string, body: unknown) => app(userId).request(path, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function newTask(extra: Partial<typeof tasks.$inferInsert> = {}) {
  const id = randomUUID();
  const number = await reserveNextTaskNumber({ projectId: f.projectId, orgId: f.orgId });
  await db.insert(tasks).values({ id, org_id: f.orgId, project_id: f.projectId, number,
    title: 'Saved mention ' + id.slice(0, 6), created_by: f.ownerId, ...extra });
  return id;
}

/** The publication jobs queued for one source, oldest first; `pending` only those not yet run. */
async function publishJobs(sourceId: string, pending = false) {
  const jobs = await db.select().from(jobQueue)
    .where(and(eq(jobQueue.org_id, f.orgId), eq(jobQueue.name, 'native-mention-publish')));
  return jobs.filter(job => (job.data as any).source?.id === sourceId && (!pending || job.status === 'pending'))
    .sort((a, b) => a.run_at.getTime() - b.run_at.getTime());
}

/**
 * Runs the pending publications in order, as the worker would once each is
 * due, and marks them completed as the worker does: a finished row keeps its
 * dedupe key until retention prunes it.
 */
async function runPublications(sourceId: string, limit = Infinity) {
  const jobs = (await publishJobs(sourceId, true)).slice(0, limit);
  for (const job of jobs) await handleNativeMentionPublication(job.data as any);
  if (jobs.length) await db.update(jobQueue).set({ status: 'completed' }).where(inArray(jobQueue.id, jobs.map(job => job.id)));
  return jobs;
}

async function toldOn(sourceId: string, recipient: string) {
  const rows = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.source_id, sourceId), eq(nativeMentionDeliveries.recipient_user_id, recipient)));
  return rows.length;
}

test('a person tagged in a task description is told once, about 8 s after the save', { skip: !enabled }, async () => {
  const taskId = await newTask();
  const before = Date.now();
  const res = await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>Please check this, ${tag(f.samId)}</p>` });
  assert.equal(res.status, 200, await res.text());
  const jobs = await publishJobs(taskId);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0]!.run_at.getTime() >= before + 7_000, 'the publication waits for typing to stop');
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1);
});

test('autosaves while typing tell the tagged person once', { skip: !enabled }, async () => {
  const taskId = await newTask();
  for (const text of ['Ple', 'Please re', 'Please review']) {
    const res = await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>${tag(f.samId)} ${text}</p>` });
    assert.equal(res.status, 200, await res.text());
  }
  // Three saves, three queued publications: the two the typing overtook find newer content and stop.
  assert.equal((await runPublications(taskId)).length, 3);
  assert.equal(await toldOn(taskId, f.samId), 1);
  // Later edits that keep the tag tell nobody again.
  await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>${tag(f.samId)} Please review today</p>` });
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1);
});

// The guest here shares no chat with Sam (mention-senders-db covers a guest who does).
test('a guest who cannot see the person saves a task description with their tag; the save succeeds and nobody is told', { skip: !enabled }, async () => {
  const res = await patch(guestId, `/api/tasks/${guestTaskId}`, { description: `<p>Done, ${tag(f.samId)}</p>` });
  assert.equal(res.status, 200, await res.text());
  await runPublications(guestTaskId);
  assert.equal(await toldOn(guestTaskId, f.samId), 0);
  const [saved] = await db.select({ description: tasks.description }).from(tasks).where(eq(tasks.id, guestTaskId));
  assert.match(saved!.description ?? '', /Done/);
});

test('someone who cannot open the task is not told', { skip: !enabled }, async () => {
  const taskId = await newTask({ metadata: { visibility: 'restricted' } });
  const res = await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>Budget for ${tag(f.samId)}</p>` });
  assert.equal(res.status, 200, await res.text());
  // The publication is queued and runs; the audience rule is what keeps Sam out.
  assert.equal((await runPublications(taskId)).length, 1);
  assert.equal(await toldOn(taskId, f.samId), 0);
});

test('a task save refused as stale queues nothing', { skip: !enabled }, async () => {
  const taskId = await newTask();
  const res = await patch(f.ownerId, `/api/tasks/${taskId}`, {
    description: `<p>${tag(f.samId)}</p>`, expected_updated_at: new Date(Date.now() - 86_400_000).toISOString(),
  });
  assert.equal(res.status, 409, await res.text());
  assert.equal((await publishJobs(taskId)).length, 0);
});

test('a person tagged in a wiki page is told once, right after Save', { skip: !enabled }, async () => {
  const [page] = await db.select().from(wikiPages).where(eq(wikiPages.id, f.wikiId));
  const before = Date.now();
  const res = await patch(f.ownerId, `/api/wiki/${page!.slug}`, { content: `Launch checklist, owner ${tag(f.samId)}` });
  assert.equal(res.status, 200, await res.text());
  const jobs = await publishJobs(f.wikiId);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0]!.run_at.getTime() < before + 5_000, 'an explicit Save publishes at once');
  await runPublications(f.wikiId);
  assert.equal(await toldOn(f.wikiId, f.samId), 1);
  await patch(f.ownerId, `/api/wiki/${page!.slug}`, { content: `Launch checklist, owner ${tag(f.samId)}. Updated.` });
  await runPublications(f.wikiId);
  assert.equal(await toldOn(f.wikiId, f.samId), 1);
});

test('a guest saves their own wiki page with a tag; the save succeeds and nobody is told', { skip: !enabled }, async () => {
  const res = await patch(guestId, `/api/wiki/${guestWikiSlug}`, { content: `Notes for ${tag(f.samId)}` });
  assert.equal(res.status, 200, await res.text());
  await runPublications(guestWikiId);
  assert.equal(await toldOn(guestWikiId, f.samId), 0);
});

test('someone who cannot open the wiki page is not told', { skip: !enabled }, async () => {
  const [page] = await db.select().from(wikiPages).where(eq(wikiPages.id, f.privateWikiId));
  const res = await patch(f.ownerId, `/api/wiki/${page!.slug}`, { content: `Private, for ${tag(f.samId)}` });
  assert.equal(res.status, 200, await res.text());
  // The publication is queued and runs; the audience rule is what keeps Sam out.
  assert.equal((await runPublications(f.privateWikiId)).length, 1);
  assert.equal(await toldOn(f.privateWikiId, f.samId), 0);
});

const post = (userId: string, path: string, body: unknown) => app(userId).request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('a person tagged when a task is created is told once', { skip: !enabled }, async () => {
  const res = await post(f.ownerId, '/api/tasks', { project_id: f.projectId, title: 'New with a tag',
    description: `<p>Owner ${tag(f.samId)}</p>` });
  const { id } = await bodyOf<{ id: string }>(res);
  assert.equal((await runPublications(id)).length, 1);
  assert.equal(await toldOn(id, f.samId), 1);
});

test('a person tagged when a wiki page is created is told once', { skip: !enabled }, async () => {
  const res = await post(f.ownerId, '/api/wiki', { title: 'Runbook ' + randomUUID().slice(0, 6), type: 'procedure',
    content: `Runbook owner ${tag(f.samId)}` });
  const { id } = await bodyOf<{ id: string }>(res);
  assert.equal((await runPublications(id)).length, 1);
  assert.equal(await toldOn(id, f.samId), 1);
});

test('a guest creates their own wiki page with a tag; the page is saved and nobody is told', { skip: !enabled }, async () => {
  const res = await post(guestId, '/api/wiki', { title: 'Gale draft ' + randomUUID().slice(0, 6), type: 'procedure',
    scope: 'user', content: `Draft for ${tag(f.samId)}` });
  const { id } = await bodyOf<{ id: string }>(res);
  await runPublications(id);
  assert.equal(await toldOn(id, f.samId), 0);
});

test('typing back to earlier text still tells the tagged person', { skip: !enabled }, async () => {
  const taskId = await newTask();
  const first = `<p>${tag(f.samId)} please review</p>`;
  await patch(f.ownerId, `/api/tasks/${taskId}`, { description: first });
  await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>${tag(f.samId)} please review today</p>` });
  // The first publication comes due while the second text is saved: it stops.
  assert.equal((await runPublications(taskId, 1)).length, 1);
  // The person deletes " today": the earlier text is saved again and must queue again.
  const res = await patch(f.ownerId, `/api/tasks/${taskId}`, { description: first });
  assert.equal(res.status, 200, await res.text());
  assert.equal((await publishJobs(taskId, true)).length, 2);
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1);
});

test('a wiki page saved back to earlier text queues again', { skip: !enabled }, async () => {
  const res = await post(f.ownerId, '/api/wiki', { title: 'Rota ' + randomUUID().slice(0, 6), type: 'procedure', content: 'Rota' });
  const { id, slug } = await bodyOf<{ id: string; slug: string }>(res);
  const tagged = `Rota owner ${tag(f.samId)}`;
  for (const content of [tagged, 'Rota owner to be decided', tagged]) {
    const saved = await patch(f.ownerId, `/api/wiki/${slug}`, { content });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal((await runPublications(id)).length, 1, 'each Save queues its publication');
  }
  // Tagged, untagged, tagged again: Sam is told twice.
  assert.equal(await toldOn(id, f.samId), 2);
});

test('a task created from the project task form in the app tells the tagged person', { skip: !enabled }, async () => {
  const res = await post(f.ownerId, `/api/projects/${f.projectId}/tasks`, { title: 'From chat', description: `<p>Follow up, ${tag(f.samId)}</p>` });
  const { id } = await bodyOf<{ id: string }>(res);
  assert.equal((await runPublications(id)).length, 1);
  assert.equal(await toldOn(id, f.samId), 1);
});

test('a description with more references than one publication carries still saves and tells the person tagged in it', { skip: !enabled }, async () => {
  const taskId = await newTask();
  const many = Array.from({ length: 101 }, () => nativeMentionToken(nativeMentionRef('task', randomUUID()))).join(' ');
  const res = await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>${tag(f.samId)} ${many}</p>` });
  assert.equal(res.status, 200, await res.text());
  const [saved] = await db.select({ description: tasks.description }).from(tasks).where(eq(tasks.id, taskId));
  assert.ok((saved!.description ?? '').includes(tag(f.samId)));
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1);
});

test('the tagged person editing the description is not told again when someone else saves next', { skip: !enabled }, async () => {
  const taskId = await newTask();
  await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>Checklist for ${tag(f.samId)}: wiring</p>` });
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1);
  // Sam ticks off an item; then Jordan edits again.
  const bySam = await patch(f.samId, `/api/tasks/${taskId}`, { description: `<p>Checklist for ${tag(f.samId)}: wiring (done)</p>` });
  assert.equal(bySam.status, 200, await bySam.text());
  await runPublications(taskId);
  await patch(f.ownerId, `/api/tasks/${taskId}`, { description: `<p>Checklist for ${tag(f.samId)}: wiring (done), plaster</p>` });
  await runPublications(taskId);
  assert.equal(await toldOn(taskId, f.samId), 1, 'Sam is told once in all');
});

test('the tagged person editing a wiki page is not told again when someone else saves next', { skip: !enabled }, async () => {
  const res = await post(f.ownerId, '/api/wiki', { title: 'Handover ' + randomUUID().slice(0, 6), type: 'procedure',
    content: `Handover to ${tag(f.samId)}` });
  const { id, slug } = await bodyOf<{ id: string; slug: string }>(res);
  await runPublications(id);
  assert.equal(await toldOn(id, f.samId), 1);
  const bySam = await patch(f.samId, `/api/wiki/${slug}`, { content: `Handover to ${tag(f.samId)}. Keys collected.` });
  assert.equal(bySam.status, 200, await bySam.text());
  await runPublications(id);
  await patch(f.ownerId, `/api/wiki/${slug}`, { content: `Handover to ${tag(f.samId)}. Keys collected. Alarm code changed.` });
  await runPublications(id);
  assert.equal(await toldOn(id, f.samId), 1, 'Sam is told once in all');
});

test('a person tagged in a wiki page saved from the chat Knowledge panel is told once', { skip: !enabled }, async () => {
  const pageId = randomUUID();
  await db.insert(wikiPages).values({ id: pageId, org_id: f.orgId, title: 'Room notes', slug: `room-notes-${pageId}`,
    content: 'Room notes', type: 'procedure', scope: 'space', space_id: f.publicSpaceId });
  const res = await app(f.ownerId).request(`/api/spaces/${f.publicSpaceId}/knowledge/${pageId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `Room notes, owner ${tag(f.samId)}` }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal((await runPublications(pageId)).length, 1);
  assert.equal(await toldOn(pageId, f.samId), 1);
});
