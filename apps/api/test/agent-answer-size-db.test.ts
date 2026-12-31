/** What list_my_tasks and messages_recent send to a connected agent: each text once, long descriptions cut and marked. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { messages, orgMembers, orgs, projects, spaceMembers, spaces, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { humanListMyTasks, humanMessagesRecent, humanTaskGet, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { listedDescription } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const run = randomUUID().replace(/-/g, '').slice(0, 8);
const org = randomUUID(), ann = randomUUID(), room = randomUUID(), project = randomUUID(), long = randomUUID();
const ctx = { org_id: org, user_id: ann, role: 'member', scopes: ['read:tasks', 'read:messages'] } as unknown as HumanToolContext;
const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0]!.text!);
const whole = 'Check each page with the writer before it goes out. '.repeat(40).trim();
const texts = ['The copy for the launch page is ready.', 'Two\nlines of text', '<p>Ready for <strong>Friday</strong></p>', 'Long plain text. '.repeat(40).trim()];

test('a long description is cut with a mark in the text, a short one is not', () => {
  assert.deepEqual(listedDescription(null), { description: null });
  assert.deepEqual(listedDescription('x'.repeat(240)), { description: 'x'.repeat(240) });
  const cut = listedDescription('x'.repeat(2000));
  assert.equal(cut.description_truncated, true);
  assert.match(cut.description!, /^x{240}… \[shortened here; task_get returns the whole description\]$/);
  assert.match(listedDescription('x'.repeat(239) + '😀'.repeat(200)).description!, /^x{239}… /, 'no half of a character');
});

describe('answers for a connected agent', { skip: !safeTestDatabaseUrl() }, () => {
  before(async () => {
    await db.insert(orgs).values({ id: org, name: 'Answer size', slug: `answer-size-${run}` });
    await db.insert(users).values({ id: ann, name: 'Ann Example', email: `answer-${run}@example.test` });
    await db.insert(orgMembers).values({ org_id: org, user_id: ann, role: 'member' });
    await db.insert(spaces).values({ id: room, org_id: org, name: `answers-${run}`, type: 'public', created_by: ann });
    await db.insert(spaceMembers).values({ space_id: room, user_id: ann });
    await db.insert(messages).values(texts.map((content) => ({ org_id: org, space_id: room, user_id: ann, content })));
    await db.insert(projects).values({ id: project, org_id: org, name: 'Answers', prefix: `A${run.slice(0, 5).toUpperCase()}`, lead_id: ann });
    await db.insert(tasks).values([{ id: long, description: whole }, { id: randomUUID(), description: 'Short.' }, { id: randomUUID(), description: null }]
      .map((task, i) => ({ ...task, org_id: org, project_id: project, number: i + 1, title: `Task ${i}`, created_by: ann, assignee_id: ann })));
  });
  after(async () => {
    for (const table of [messages, tasks, projects]) await db.delete(table).where(eq(table.org_id, org)).catch(() => undefined);
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, room));
    await db.delete(spaces).where(eq(spaces.org_id, org));
    await db.delete(orgMembers).where(eq(orgMembers.org_id, org));
    await db.delete(orgs).where(eq(orgs.id, org)).catch(() => undefined);
    await db.delete(users).where(inArray(users.id, [ann])).catch(() => undefined);
    await closeDb();
  });

  test('list_my_tasks keeps every field and cuts only the long description, which task_get returns whole', async () => {
    const listed = parse(await humanListMyTasks({}, ctx)) as Array<Record<string, unknown>>;
    assert.equal(listed.length, 3);
    const rows = await db.select().from(tasks).where(eq(tasks.org_id, org));
    for (const task of listed) {
      assert.equal('additional_assignees' in task, false);
      const { description, description_truncated, ...rest } = task;
      const { description: stored, ...row } = JSON.parse(JSON.stringify(rows.find((each) => each.id === task.id)));
      assert.deepEqual(rest, row);
      if (task.id === long) {
        assert.equal(description_truncated, true);
        assert.ok(String(description).startsWith(whole.slice(0, 240)));
        assert.match(String(description), /task_get/);
      } else {
        assert.equal(description_truncated, undefined);
        assert.equal(description, stored);
      }
    }
    const detail = parse(await humanTaskGet({ task_id: long }, ctx)).task as Record<string, unknown>;
    assert.equal(detail.description, whole);
    assert.deepEqual(detail.additional_assignees, []);
  });

  test('messages_recent sends a snippet only where the text has markup', async () => {
    const { messages: recent } = parse(await humanMessagesRecent({ space_id: room }, ctx));
    assert.equal(recent.length, texts.length);
    for (const message of recent) {
      assert.ok(texts.includes(message.content));
      for (const field of ['user_email', 'parent_id', 'url', 'user_name', 'space_name']) assert.ok(field in message, field);
      assert.equal(message.snippet, message.content.startsWith('<p>') ? 'Ready for Friday' : undefined);
    }
  });
});
