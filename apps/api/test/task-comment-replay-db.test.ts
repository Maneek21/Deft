// A comment sent again with the same Idempotency-Key, because its first answer
// never arrived, is the comment that is already there: stored once, told once.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { serve, type ServerType } from '@hono/node-server';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { jobQueue, nativeCreateRequests, notifications, orgMembers, orgs, projects, taskActivity, taskComments, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { taskRoutes } from '../src/routes/tasks.js';

const run = randomUUID().slice(0, 8);
const org = randomUUID(), writer = randomUUID(), assignee = randomUUID(), named = randomUUID();
const project = randomUUID(), task = randomUUID(), otherTask = randomUUID();
let server: ServerType;
let base = '';

before(async () => {
  await db.insert(orgs).values({ id: org, name: 'Comment replay', slug: `comment-replay-${run}` });
  await db.insert(users).values([[writer, 'Wren Writer'], [assignee, 'Asa Assigned'], [named, 'Nia Named']]
    .map(([id, name]) => ({ id: id!, name: name!, email: `${id}@test.local` })));
  await db.insert(orgMembers).values([writer, assignee, named].map((id) => ({ org_id: org, user_id: id, role: 'member' as const })));
  await db.insert(projects).values({ id: project, org_id: org, name: 'Replay', prefix: 'CRP', created_by: writer });
  await db.insert(tasks).values([task, otherTask].map((id, i) => ({
    id, org_id: org, project_id: project, number: i + 1, title: `Task ${i + 1}`, created_by: writer, assignee_id: assignee,
  })));
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: c.req.header('x-test-user') ?? writer, org_id: org, email: 'writer@test.local', role: 'member' });
    // The change is made, and the connection ends before its answer.
    if (c.req.header('x-test-drop')) {
      await next();
      const { incoming } = c.env as { incoming: { socket: { destroy: () => void } } };
      incoming.socket.destroy();
      return;
    }
    await next();
  });
  app.route('/tasks', taskRoutes);
  await new Promise<void>((resolve) => { server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await db.delete(jobQueue).where(sql`${jobQueue.data}->>'orgId' = ${org}`);
  for (const table of [notifications, taskComments, taskActivity, tasks, projects, nativeCreateRequests, orgMembers]) await db.delete(table).where(eq(table.org_id, org));
  await db.delete(orgs).where(eq(orgs.id, org));
  await db.delete(users).where(inArray(users.id, [writer, assignee, named]));
  await closeDb();
});

function send(taskId: string, content: string, key?: string, { drop = false, user = writer } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/tasks/${taskId}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(key ? { 'idempotency-key': key } : {}), ...(drop ? { 'x-test-drop': '1' } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ content }));
  });
}
const stored = (content: string) => db.select({ id: taskComments.id }).from(taskComments)
  .where(and(eq(taskComments.org_id, org), eq(taskComments.content, content)));
const told = async (user: string) => (await db.select({ id: notifications.id }).from(notifications)
  .where(and(eq(notifications.org_id, org), eq(notifications.user_id, user)))).length;
const logged = async () => (await db.select({ id: taskActivity.id }).from(taskActivity)
  .where(and(eq(taskActivity.org_id, org), eq(taskActivity.action, 'commented')))).length;

test('a comment whose first answer is lost is stored once and told once, five times out of five', async () => {
  for (let round = 1; round <= 5; round += 1) {
    const content = `<p>@Nia Named round ${round}</p>`;
    const key = randomUUID();
    const before = { assignee: await told(assignee), named: await told(named), logged: await logged() };
    await assert.rejects(send(task, content, key, { drop: true }), 'the answer never arrives');
    assert.equal((await stored(content)).length, 1, 'the server kept it');
    const again = await send(task, content, key);
    assert.equal(again.status, 201);
    assert.equal(again.body.user_name, 'Wren Writer');
    const rows = await stored(content);
    assert.deepEqual(rows.map((row) => row.id), [again.body.id], `round ${round}: one comment`);
    assert.equal(await told(assignee), before.assignee + 1, `round ${round}: the assignee is told once`);
    assert.equal(await told(named), before.named + 1, `round ${round}: the named person is told once`);
    assert.equal(await logged(), before.logged + 1, `round ${round}: one line in the activity`);
  }
});

test('the same comment sent several times at once is one comment', async () => {
  const content = '<p>All at once</p>', key = randomUUID();
  const answers = await Promise.all(Array.from({ length: 5 }, () => send(task, content, key)));
  assert.deepEqual([...new Set(answers.map((answer) => answer.status))], [201]);
  assert.equal(new Set(answers.map((answer) => answer.body.id)).size, 1);
  assert.equal((await stored(content)).length, 1);
});

test('a key is for one text of one person on one task, and a comment without a key is always new', async () => {
  const content = '<p>Same words</p>', key = randomUUID();
  const first = await send(task, content, key);
  const changed = await send(task, '<p>Other words</p>', key);
  assert.deepEqual([changed.status, changed.body.code], [409, 'IDEMPOTENCY_CONFLICT']);
  assert.notEqual((await send(otherTask, content, key)).body.id, first.body.id);
  assert.notEqual((await send(task, content, key, { user: named })).body.id, first.body.id);
  assert.equal((await send(task, content, 'bad key')).status, 400);
  const plain = [await send(task, content), await send(task, content)];
  assert.notEqual(plain[0]!.body.id, plain[1]!.body.id);
});
