import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { notifications, tasks } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { reserveNextTaskNumber } from '../src/lib/task-numbering.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// With native mentions on, a task description tags people with the picker and
// tells them on save. The old plain "@name" alert for descriptions is off: it
// filed a mention the Inbox cannot show, alerted again on every autosave, and
// matched partial names. With native mentions off, it works as before.
const enabled = Boolean(safeTestDatabaseUrl());
let f: Awaited<ReturnType<typeof createNativeMentionFixture>>;
const savedSwitch = process.env.DEFT_NATIVE_MENTIONS_ENABLED;

before(async () => {
  if (!enabled) return;
  f = await createNativeMentionFixture();
});

after(async () => {
  try {
    if (savedSwitch === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = savedSwitch;
    if (!f) return;
    await cleanupNativeMentionFixture(f);
  } finally { await closeDb(); }
});

function app(userId: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: f.orgId, email: `${userId}@example.test`, role: 'owner' } as any);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  return hono;
}
const saveDescription = (taskId: string, description: string) => app(f.ownerId).request(`/api/tasks/${taskId}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description }),
});

async function newTask() {
  const id = randomUUID();
  const number = await reserveNextTaskNumber({ projectId: f.projectId, orgId: f.orgId });
  await db.insert(tasks).values({ id, org_id: f.orgId, project_id: f.projectId, number,
    title: 'Plain mention ' + id.slice(0, 6), created_by: f.ownerId });
  return id;
}

/** Mention alerts about a task: for one person, or for anyone when `userId` is left out. */
async function plainMentionAlerts(taskId: string, userId?: string) {
  const rows = await db.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.org_id, f.orgId), ...(userId ? [eq(notifications.user_id, userId)] : []), eq(notifications.type, 'mention'),
    sql`${notifications.metadata}->>'task_id' = ${taskId}`,
  ));
  return rows.length;
}

test('native mentions on: a plain "@Sam" typed in a description files no alert', { skip: !enabled }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const taskId = await newTask();
  const res = await saveDescription(taskId, '<p>@Sam please check</p>');
  assert.equal(res.status, 200, await res.text());
  assert.equal(await plainMentionAlerts(taskId, f.samId), 0);
});

test('native mentions on: autosaves of a description with "@Sam" file no alerts', { skip: !enabled }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const taskId = await newTask();
  for (const text of ['@Sam ple', '@Sam please', '@Sam please check']) {
    const res = await saveDescription(taskId, `<p>${text}</p>`);
    assert.equal(res.status, 200, await res.text());
  }
  assert.equal(await plainMentionAlerts(taskId, f.samId), 0);
});

test('native mentions on: part of a name ("@Sa") alerts nobody', { skip: !enabled }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  const taskId = await newTask();
  const res = await saveDescription(taskId, '<p>@Sa can you look</p>');
  assert.equal(res.status, 200, await res.text());
  assert.equal(await plainMentionAlerts(taskId), 0);
});

test('native mentions off: a plain "@Sam" in a description alerts Sam, as before', { skip: !enabled }, async () => {
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'false';
  const taskId = await newTask();
  const res = await saveDescription(taskId, '<p>@Sam please check</p>');
  assert.equal(res.status, 200, await res.text());
  assert.equal(await plainMentionAlerts(taskId, f.samId), 1);
});
