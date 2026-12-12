import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  labels, messages, messageVersions, orgMembers, orgs, projects, spaceMembers, spaces,
  taskActivity, taskLabels, tasks, users,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { messageRoutes } from '../src/routes/messages.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const org = randomUUID(), project = randomUUID(), space = randomUUID();
const task = randomUUID(), message = randomUUID();
const avi = { id: randomUUID(), name: 'Avi' };
const bea = { id: randomUUID(), name: 'Bea' };
const people = [avi, bea];
const tags = [
  { id: randomUUID(), name: 'Design', color: '#2665ab' },
  { id: randomUUID(), name: 'Review', color: '#ae4819' },
];
const original = 'Meet on Monday';
let seeded = false;

before(async () => {
  assert.ok(safeTestDatabaseUrl(), 'A matching disposable DEFT_TEST_DATABASE_URL is required');
  await db.transaction(async tx => {
    await tx.insert(orgs).values({ id: org, name: 'Studio', slug: `studio-${org}` });
    await tx.insert(users).values(people.map(person => ({ ...person, email: `${person.id}@example.test` })));
    await tx.insert(orgMembers).values(people.map(({ id }) => ({ org_id: org, user_id: id })));
    await tx.insert(projects).values({ id: project, org_id: org, name: 'Posters', prefix: 'ART', task_counter: 7 });
    await tx.insert(tasks).values({
      id: task, org_id: org, project_id: project, number: 7, title: 'Print proofs',
      description: 'Check the margins', status: 'in_progress', priority: 'p1',
      assignee_id: bea.id, created_by: bea.id,
    });
    await tx.insert(labels).values(tags.map(tag => ({ ...tag, org_id: org })));
    await tx.insert(taskLabels).values(tags.map(tag => ({ task_id: task, label_id: tag.id })));
    await tx.insert(spaces).values({ id: space, org_id: org, name: 'Planning', type: 'private', created_by: avi.id });
    await tx.insert(spaceMembers).values(people.map(({ id }) => ({ space_id: space, user_id: id })));
    // History dates the original version by creation time and the next by the first edit.
    await tx.insert(messages).values({
      id: message, org_id: org, space_id: space, user_id: avi.id, content: original,
      created_at: new Date('2024-01-01T12:00:00Z'),
    });
  });
  seeded = true;
});

after(async () => {
  try {
    if (!seeded) return;
    await db.transaction(async tx => {
      await tx.delete(messageVersions).where(eq(messageVersions.message_id, message));
      await tx.delete(messages).where(eq(messages.org_id, org));
      await tx.delete(spaceMembers).where(eq(spaceMembers.space_id, space));
      await tx.delete(spaces).where(eq(spaces.id, space));
      await tx.delete(taskActivity).where(eq(taskActivity.org_id, org));
      await tx.delete(taskLabels).where(inArray(taskLabels.label_id, tags.map(tag => tag.id)));
      await tx.delete(labels).where(eq(labels.org_id, org));
      await tx.delete(tasks).where(eq(tasks.org_id, org));
      await tx.delete(projects).where(eq(projects.id, project));
      await tx.delete(orgMembers).where(eq(orgMembers.org_id, org));
      await tx.delete(users).where(inArray(users.id, people.map(person => person.id)));
      await tx.delete(orgs).where(eq(orgs.id, org));
    });
  } finally {
    await closeDb();
  }
});

function asMember({ id }: typeof avi) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id, org_id: org, email: `${id}@example.test`, role: 'member', sid: id });
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/messages', messageRoutes);

  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, method === 'POST' ? 201 : 200, `${method} ${path}: ${text}`);
    return JSON.parse(text);
  };
}

const asAvi = asMember(avi), asBea = asMember(bea);

test('task reactions count each person once per emoji and remove only their chosen reaction', async () => {
  const path = `/api/tasks/${task}/reactions`;
  const like = '👍', star = '⭐';
  await asAvi('POST', path, { emoji: like });
  await asAvi('POST', path, { emoji: like });
  assert.deepEqual(await asBea('GET', path), [{ emoji: like, count: 1, mine: false, users: [avi] }]);

  await asBea('POST', path, { emoji: like });
  await asAvi('POST', path, { emoji: star });
  const groups: Array<{ emoji: string; users: typeof people }> = await asBea('GET', path);
  assert.equal(groups.length, 2);
  const likes = groups.find(group => group.emoji === like);
  assert.ok(likes);
  likes.users.sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(likes, { emoji: like, count: 2, mine: true, users: [avi, bea] });
  assert.deepEqual(groups.find(group => group.emoji === star),
    { emoji: star, count: 1, mine: false, users: [avi] });

  await asAvi('DELETE', `${path}/${encodeURIComponent(like)}`);
  assert.deepEqual(new Set(await asAvi('GET', path)), new Set([
    { emoji: like, count: 1, mine: false, users: [bea] },
    { emoji: star, count: 1, mine: true, users: [avi] },
  ]));
  await asAvi('DELETE', `${path}/${encodeURIComponent(star)}`);
  assert.deepEqual(await asAvi('GET', path), [{ emoji: like, count: 1, mine: false, users: [bea] }]);
  assert.deepEqual(await asBea('GET', path), [{ emoji: like, count: 1, mine: true, users: [bea] }]);
  await asBea('DELETE', `${path}/${encodeURIComponent(like)}`);
  assert.deepEqual(await asAvi('GET', path), []);
});

test('a duplicate gets the next project number and keeps the task fields and labels in backlog', async () => {
  const path = `/api/tasks/${task}`;
  const created = await asAvi('POST', `${path}/duplicate`);
  assert.ok(created.id);
  assert.notEqual(created.id, task);
  assert.equal(created.number, 8);

  const copy = await asAvi('GET', `/api/tasks/${created.id}`);
  assert.equal(copy.id, created.id);
  assert.equal(copy.project_id, project);
  assert.equal(copy.number, created.number);
  assert.equal(copy.status, 'backlog');
  assert.equal(copy.title, 'Print proofs (copy)');
  assert.equal(copy.description, 'Check the margins');
  assert.equal(copy.priority, 'p1');
  assert.equal(copy.assignee_id, bea.id);
  assert.equal(copy.created_by, avi.id);
  assert.deepEqual(copy.labels, tags);

  const source = await asAvi('GET', path);
  assert.equal(source.number, 7);
  assert.equal(source.status, 'in_progress');
  assert.deepEqual(source.labels, tags);
});

test('two message edits leave prior versions newest first and current text in the thread', async () => {
  const path = `/api/messages/${message}`;
  const first = 'Meet on Tuesday', current = 'Meet on Wednesday';
  for (const content of [first, current]) {
    const edited = await asAvi('PATCH', path, { content });
    assert.equal(edited.id, message);
    assert.equal(edited.content, content);
  }
  const { versions } = await asBea('GET', `${path}/history`);
  assert.deepEqual(versions.map((version: { content: string }) => version.content), [first, original]);
  const { parent } = await asBea('GET', `${path}/thread`);
  assert.equal(parent.id, message);
  assert.equal(parent.content, current);
});
