/**
 * Blind tests: with native mentions on, a task description tells people only
 * through native tags; the plain-text "@name" alert stays on task comments and
 * on descriptions with the switch off.
 *
 * Old alert: a `notifications` row of type `mention` whose metadata carries
 * `task_id` and `surface`. Native alert: a `notifications` row of type
 * `mention` whose metadata carries `native_mention_delivery_id`.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { jobQueue, nativeMentionDeliveries, nativeReferenceStates, notifications, tasks } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../src/lib/native-mentions.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { reserveNextTaskNumber } from '../src/lib/task-numbering.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const enabled = Boolean(safeTestDatabaseUrl());
const originalSwitch = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;

const switchOn = () => { process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true'; };
const switchOff = () => { delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; };

before(async () => {
  if (!enabled) return;
  f = await createNativeMentionFixture();
});

after(async () => {
  try {
    if (!f) return;
    await db.delete(nativeMentionDeliveries).where(eq(nativeMentionDeliveries.org_id, f.orgId));
    await cleanupNativeMentionFixture(f);
  } finally {
    if (originalSwitch === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = originalSwitch;
    await closeDb();
  }
});

const ROLES = () => ({ [f.ownerId]: 'owner', [f.samId]: 'member' } as Record<string, string>);
function app(userId: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: f.orgId, email: `${userId}@example.test`, role: ROLES()[userId] } as any);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  return hono;
}
const tag = (userId: string) => nativeMentionToken(nativeMentionRef('person', userId));
/** Reads a response body once and checks its status. */
async function expectStatus(res: Response, status: number) {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return text;
}
const send = (method: 'PATCH' | 'POST', userId: string, path: string, body: unknown) => app(userId).request(path, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const patchTask = async (taskId: string, body: unknown, userId = f.ownerId) =>
  expectStatus(await send('PATCH', userId, `/api/tasks/${taskId}`, body), 200);
/** A save that changes nothing: the route refuses it, as it always has, and nothing is filed. */
async function unchangedSave(taskId: string, body: unknown, userId = f.ownerId) {
  const text = await expectStatus(await send('PATCH', userId, `/api/tasks/${taskId}`, body), 400);
  assert.match(text, /No fields to update/);
}
const comment = async (taskId: string, content: string, userId = f.ownerId) =>
  expectStatus(await send('POST', userId, `/api/tasks/${taskId}/comments`, { content }), 201);

async function newTask(extra: Partial<typeof tasks.$inferInsert> = {}) {
  const id = randomUUID();
  const number = await reserveNextTaskNumber({ projectId: f.projectId, orgId: f.orgId });
  await db.insert(tasks).values({ id, org_id: f.orgId, project_id: f.projectId, number,
    title: 'Blind mention ' + id.slice(0, 6), created_by: f.ownerId, ...extra });
  return id;
}

/** Old-style plain "@name" alerts about one task for one person, optionally on one surface. */
async function plainAlerts(taskId: string, userId: string, surface?: 'description' | 'comment') {
  const rows = await db.select({ metadata: notifications.metadata }).from(notifications).where(and(
    eq(notifications.org_id, f.orgId), eq(notifications.user_id, userId), eq(notifications.type, 'mention'),
    sql`${notifications.metadata}->>'task_id' = ${taskId}`,
  ));
  return rows.filter(row => !surface || (row.metadata as any)?.surface === surface).length;
}

/** Native alerts filed for one person from one source (task or task comment). */
async function nativeAlerts(sourceIds: string[], userId: string) {
  if (!sourceIds.length) return 0;
  const rows = await db.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.org_id, f.orgId), eq(notifications.user_id, userId), eq(notifications.type, 'mention'),
    sql`${notifications.metadata}->>'native_mention_delivery_id' IS NOT NULL`,
    inArray(sql<string>`${notifications.metadata}->'native_mention_source'->>'id'`, sourceIds),
  ));
  return rows.length;
}

/** Every mention notification for one person that points at this task by either path. */
async function allMentionAlerts(taskId: string, userId: string, extraSourceIds: string[] = []) {
  return await plainAlerts(taskId, userId) + await nativeAlerts([taskId, ...extraSourceIds], userId);
}

async function publishJobs(sourceId: string, pending = false) {
  const jobs = await db.select().from(jobQueue)
    .where(and(eq(jobQueue.org_id, f.orgId), eq(jobQueue.name, 'native-mention-publish')));
  return jobs.filter(job => (job.data as any).source?.id === sourceId && (!pending || job.status === 'pending'))
    .sort((a, b) => a.run_at.getTime() - b.run_at.getTime());
}

/** Runs the pending publications, then their deliveries, as the worker would once each is due. */
async function runNative(sourceId: string) {
  const jobs = await publishJobs(sourceId, true);
  for (const job of jobs) await handleNativeMentionPublication(job.data as any);
  if (jobs.length) await db.update(jobQueue).set({ status: 'completed' }).where(inArray(jobQueue.id, jobs.map(job => job.id)));
  const deliveries = await db.select({ id: nativeMentionDeliveries.id }).from(nativeMentionDeliveries)
    .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
    .where(and(eq(nativeReferenceStates.org_id, f.orgId), eq(nativeReferenceStates.source_id, sourceId)));
  for (const delivery of deliveries) await deliverNativeMention(f.orgId, delivery.id);
  return jobs.length;
}

// ── Claim 1: switch on, a description save files no plain-@ alert ─────────────

test('switch on: an exact "@Sam" in a description files no plain alert', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: '<p>Please check this, @Sam</p>' });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
  await runNative(taskId);
  assert.equal(await allMentionAlerts(taskId, f.samId), 0, 'no tag, so nobody is told by either path');
});

test('switch on: part of a name, an email local part or a raw id in a description alerts nobody', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  const samLocal = `sam-${f.samId}`;
  await patchTask(taskId, { description: `<p>@Sa @sam @Rita @Avery @${samLocal} @${f.samId} @${f.agentId}</p>` });
  for (const person of [f.samId, f.agentId, f.agent2Id]) {
    assert.equal(await plainAlerts(taskId, person), 0, `no plain alert for ${person}`);
  }
});

test('switch on: repeated autosaves with a plain "@Sam" file no plain alert', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  for (const text of ['@Sam', '@Sam pl', '@Sam please', '@Sam please review']) {
    await patchTask(taskId, { description: `<p>${text}</p>` });
  }
  await unchangedSave(taskId, { description: '<p>@Sam please review</p>' });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
});

test('switch on: a plain "@Sam" in TipTap markup alongside other field changes files no plain alert', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, {
    title: 'Renamed for @Sam', status: 'in_progress', priority: 'p1',
    description: '<p><strong>Owner:</strong> <span>@Sam</span></p><ul><li>@sam check</li></ul>',
  });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
});

// ── Claims 1 + 2: mixed native and plain; the native tag tells exactly once ───

test('switch on: a native tag tells the person once, with no plain alert alongside it', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: `<p>Owner ${tag(f.samId)}</p>` });
  assert.equal(await plainAlerts(taskId, f.samId), 0, 'the save itself files nothing plain');
  assert.equal(await runNative(taskId), 1);
  assert.equal(await nativeAlerts([taskId], f.samId), 1);
  assert.equal(await allMentionAlerts(taskId, f.samId), 1);
});

test('switch on: a native tag and a plain "@Sam" for the same person tell them once in all', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: `<p>${tag(f.samId)} and again @Sam, cc @Avery</p>` });
  await runNative(taskId);
  assert.equal(await allMentionAlerts(taskId, f.samId), 1);
  assert.equal(await plainAlerts(taskId, f.samId), 0);
  assert.equal(await allMentionAlerts(taskId, f.agent2Id), 0, 'plain "@Avery" alerts nobody');
});

test('switch on: a native tag kept through autosaves mixed with plain text tells once', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  for (const text of ['@Sa', '@Sam ple', '@Sam please', '@Sam please review']) {
    await patchTask(taskId, { description: `<p>${tag(f.samId)} ${text}</p>` });
  }
  await runNative(taskId);
  await patchTask(taskId, { description: `<p>${tag(f.samId)} @Sam please review today</p>` });
  await runNative(taskId);
  assert.equal(await nativeAlerts([taskId], f.samId), 1);
  assert.equal(await plainAlerts(taskId, f.samId), 0);
});

test('switch on: a "@" typed right before a native tag files no plain alert and tells once', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: `<p>@${tag(f.samId)} please</p>` });
  await runNative(taskId);
  assert.equal(await plainAlerts(taskId, f.samId), 0);
  assert.equal(await nativeAlerts([taskId], f.samId), 1);
});

test('switch on: tagging yourself natively or by plain name tells nobody', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: `<p>${tag(f.ownerId)} @Jordan</p>` });
  await runNative(taskId);
  assert.equal(await allMentionAlerts(taskId, f.ownerId), 0);
});

// ── Claim 3: switch on, task comments keep the plain-@ alert ─────────────────

test('switch on: a comment with "@Sam" still alerts Sam once, on the comment surface', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await comment(taskId, 'Can you look, @Sam?');
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 1);
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 0);
});

test('switch on: a comment with part of a name still alerts by the old partial match', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await comment(taskId, 'ping @Sa');
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 1);
});

test('switch on: each comment with "@Sam" alerts again, as before', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await comment(taskId, '@Sam first');
  await comment(taskId, '@Sam second');
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 2);
});

test('switch on: a description save does not stop the comment alert that follows', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { description: '<p>@Sam owns this</p>' });
  await comment(taskId, '@Sam reminder');
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 0);
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 1);
});

test('switch on: a comment with only a native tag tells Sam once in all', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  const text = await comment(taskId, `Over to ${tag(f.samId)}`);
  const commentId = (JSON.parse(text) as { id: string }).id;
  await runNative(commentId);
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 0);
  assert.equal(await nativeAlerts([commentId], f.samId), 1);
});

// ── Claim 4: switch off, descriptions alert exactly as before ────────────────

test('switch off: a description with "@Sam" alerts Sam once, on the description surface', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask();
  await patchTask(taskId, { description: '<p>Please check this, @Sam</p>' });
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 1);
  const [row] = await db.select({ title: notifications.title, link: notifications.link }).from(notifications).where(and(
    eq(notifications.org_id, f.orgId), eq(notifications.user_id, f.samId), eq(notifications.type, 'mention'),
    sql`${notifications.metadata}->>'task_id' = ${taskId}`,
  ));
  const [t] = await db.select({ number: tasks.number }).from(tasks).where(eq(tasks.id, taskId));
  assert.equal(row!.title, `Jordan mentioned you in DEFT-${t!.number}`);
  assert.equal(row!.link, `/tasks?task=DEFT-${t!.number}`);
  assert.equal((await publishJobs(taskId)).length, 0, 'nothing native is queued with the switch off');
});

test('switch off: part of a name in a description still alerts by the old partial match', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask();
  await patchTask(taskId, { description: '<p>@Sa, please</p>' });
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 1);
});

test('switch off: every changed save alerts again; an unchanged save does not', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask();
  await patchTask(taskId, { description: '<p>@Sam</p>' });
  await unchangedSave(taskId, { description: '<p>@Sam</p>' });
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 1, 'the same text again alerts nobody');
  await patchTask(taskId, { description: '<p>@Sam please</p>' });
  assert.equal(await plainAlerts(taskId, f.samId, 'description'), 2, 'changed text alerts again, as before');
});

test('switch off: a native tag is not read as a plain mention', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask();
  await patchTask(taskId, { description: `<p>${tag(f.samId)} please review</p>` });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
  assert.equal((await publishJobs(taskId)).length, 0);
});

test('switch off: a restricted task alerts nobody who cannot see it, as before', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask({ metadata: { visibility: 'restricted' } });
  await patchTask(taskId, { description: '<p>@Sam budget</p>' });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
});

test('switch off: a comment with "@Sam" alerts as it does with the switch on', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask();
  await comment(taskId, '@Sam look');
  assert.equal(await plainAlerts(taskId, f.samId, 'comment'), 1);
});

// ── Claim 5: no other field or route changed ─────────────────────────────────

test('either switch: a title with "@Sam" alerts nobody', { skip: !enabled }, async () => {
  for (const set of [switchOn, switchOff]) {
    set();
    const taskId = await newTask();
    await patchTask(taskId, { title: 'Hand over to @Sam' });
    assert.equal(await plainAlerts(taskId, f.samId), 0);
  }
});

test('switch off: a save that leaves the description alone alerts nobody', { skip: !enabled }, async () => {
  switchOff();
  const taskId = await newTask({ description: '<p>@Sam already here</p>' });
  await patchTask(taskId, { status: 'in_progress' });
  await patchTask(taskId, { description: '<p>@Sam already here</p>', priority: 'p0' });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
});

test('either switch: creating a task with "@Sam" in its description files no plain alert', { skip: !enabled }, async () => {
  for (const set of [switchOn, switchOff]) {
    set();
    const text = await expectStatus(await send('POST', f.ownerId, '/api/tasks', {
      project_id: f.projectId, title: 'Created ' + randomUUID().slice(0, 6), description: '<p>Owner @Sam</p>',
    }), 201);
    const { id } = JSON.parse(text) as { id: string };
    assert.equal(await plainAlerts(id, f.samId), 0);
  }
});

test('switch on: assigning a task still files its own alert, not a mention', { skip: !enabled }, async () => {
  switchOn();
  const taskId = await newTask();
  await patchTask(taskId, { assignee_id: f.samId, description: '<p>@Sam yours now</p>' });
  assert.equal(await plainAlerts(taskId, f.samId), 0);
  const rows = await db.select({ type: notifications.type }).from(notifications).where(and(
    eq(notifications.org_id, f.orgId), eq(notifications.user_id, f.samId),
    sql`${notifications.metadata}->>'task_id' = ${taskId}`,
  ));
  assert.ok(rows.every(row => row.type !== 'mention'), 'no mention row for the assignment save');
});
