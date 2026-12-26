/**
 * A forwarded answer of Defty says so in its metadata (`forwarded_answer`), so
 * that it is drawn as an answer. The server alone sets it, from the message
 * that is forwarded, and nothing else about the forwarded message changes.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-forward-answer-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { messageVersions, messages, notifications, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { nativeChatForwardBroadcast } from '../src/lib/native-chat-forward.js';

const orgId = randomUUID(), maya = randomUUID(), agent = randomUUID(), room = randomUUID(), other = randomUUID();
const email = (id: string) => `fwd-answer-${id}@test.local`;
let defty = '';
let app: Hono;

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Forward answers', slug: `fwd-answer-${orgId}` });
  await db.insert(users).values([
    { id: maya, name: 'Maya', email: email(maya), kind: 'human', is_agent: false, email_verified: true },
    { id: agent, name: 'Forge', email: email(agent), kind: 'agent', is_agent: true, email_verified: true },
  ]);
  await db.insert(orgMembers).values([{ org_id: orgId, user_id: maya, role: 'owner' }, { org_id: orgId, user_id: agent, role: 'member' }]);
  defty = await ensureDeftyMembership(orgId);
  for (const id of [room, other]) {
    await db.insert(spaces).values({ id, org_id: orgId, name: `fwd-${id}`, type: 'private', created_by: maya });
    await db.insert(spaceMembers).values([maya, defty, agent].map((user_id) => ({ space_id: id, user_id })));
  }
  const { messageRoutes } = await import('../src/routes/messages.js');
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: maya, org_id: orgId, email: email(maya), role: 'owner' } as any);
    await next();
  });
  app.route('/messages', messageRoutes);
});

after(async () => {
  const sent = await db.select({ id: messages.id }).from(messages).where(eq(messages.org_id, orgId));
  for (const { id } of sent) await db.delete(messageVersions).where(eq(messageVersions.message_id, id));
  await db.delete(notifications).where(eq(notifications.org_id, orgId));
  await db.delete(messages).where(eq(messages.org_id, orgId));
  for (const id of [room, other]) await db.delete(spaceMembers).where(eq(spaceMembers.space_id, id));
  await db.delete(spaces).where(eq(spaces.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  for (const id of [maya, agent]) await db.delete(users).where(eq(users.id, id));
});

const MARKDOWN = 'Two posts.\n\n![a cat](https://pics.test/1.png)';
const HTML = '<p>Two posts. <img src="https://pics.test/1.png" alt="a cat"></p>';
const say = async (user_id: string, content: string, metadata: Record<string, unknown> | null = null) =>
  (await db.insert(messages).values({ org_id: orgId, space_id: room, user_id, content, metadata }).returning())[0]!.id;
const call = async (method: string, path: string, body?: object) => {
  const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() as any };
};
async function forward(message_id: string, more: object = {}) {
  const { status, body } = await call('POST', '/messages/forward', { message_id, target_space_id: other, ...more });
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.user_id, maya, 'the person who forwards it is the sender');
  // The live event and the room's list say the same as the answer to the request.
  assert.deepEqual((await nativeChatForwardBroadcast(db, body.id))!.metadata, body.metadata);
  const listed = (await call('GET', `/messages/${other}`)).body.messages.find((message: any) => message.id === body.id);
  assert.deepEqual([listed.metadata, listed.user_kind], [body.metadata, 'human']);
  return body;
}
const MARKED = { forwarded: true, forwarded_answer: true };

test('an answer of Defty keeps the mark, in Markdown and in HTML, with and without the metadata of a reply', async () => {
  for (const content of [MARKDOWN, HTML]) for (const metadata of [null, { is_agent_reply: true, model: 'm', web_search: {} }]) {
    const sent = await forward(await say(defty, content, metadata));
    assert.deepEqual(sent.metadata, MARKED);
    assert.ok(sent.content.startsWith(`<blockquote>${content}</blockquote>`));
  }
});

test('a reply of a connected agent is no answer of Defty', async () => {
  assert.deepEqual((await forward(await say(agent, MARKDOWN, { is_agent_reply: true }))).metadata, { forwarded: true });
});

test('where a message came from is looked up only for someone who can read its room', async () => {
  const closed = randomUUID(), source = await say(defty, MARKDOWN);
  await db.insert(spaces).values({ id: closed, org_id: orgId, name: `fwd-${closed}`, type: 'private', created_by: agent });
  const [hidden] = await db.insert(messages).values({ org_id: orgId, space_id: closed, user_id: agent, content: HTML, metadata: { forwarded_from: { message_id: source } } }).returning();
  const { default: pg } = await import('pg');
  const query = pg.Client.prototype.query;
  let lookups = 0;
  pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
    const values = (args[1] ?? (args[0] as { values?: unknown[] })?.values) as unknown;
    if (Array.isArray(values) && values.includes(source)) lookups += 1;
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as never;
  try {
    assert.equal((await call('POST', '/messages/forward', { message_id: hidden!.id, target_space_id: other })).status, 404);
    assert.equal(lookups, 0);
    await db.insert(spaceMembers).values({ space_id: closed, user_id: maya });
    assert.deepEqual((await forward(hidden!.id)).metadata, MARKED);
    assert.ok(lookups > 0);
  } finally {
    pg.Client.prototype.query = query;
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id, closed));
  }
});

test('a second forward keeps the mark', async () => {
  const first = await forward(await say(defty, MARKDOWN));
  const second = await forward(first.id);
  assert.deepEqual(second.metadata, MARKED);
  assert.ok(second.content.startsWith(`<blockquote><blockquote>${MARKDOWN}</blockquote></blockquote>`));
});

test('a message of a person has no mark, also one forwarded before', async () => {
  for (const metadata of [null, { forwarded: true }, { forwarded: true, forwarded_answer: 'true' }]) {
    assert.deepEqual((await forward(await say(maya, HTML, metadata))).metadata, { forwarded: true });
  }
});

test('a client cannot set the mark, in a message, a forward or an edit', async () => {
  const mark = { metadata: MARKED, forwarded_answer: true };
  const sent = await call('POST', `/messages/${room}`, { content: HTML, ...mark });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const stored = async (id: string) => (await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, id)))[0]!.metadata as Record<string, unknown> | null;
  assert.equal((await stored(sent.body.id))?.forwarded_answer, undefined);
  assert.equal((await call('PATCH', `/messages/${sent.body.id}`, { content: HTML, ...mark })).status, 200);
  assert.equal((await stored(sent.body.id))?.forwarded_answer, undefined);
  assert.deepEqual((await forward(sent.body.id, mark)).metadata, { forwarded: true });
});

test('a client cannot remove the mark with an edit', async () => {
  const { id } = await forward(await say(defty, MARKDOWN), { metadata: {}, forwarded_answer: false });
  const edited = await call('PATCH', `/messages/${id}`, { content: '<p>Changed</p>', metadata: {}, forwarded_answer: false });
  assert.deepEqual([edited.status, edited.body.metadata], [200, MARKED]);
});

test('a forward from before the mark is one too when its stored source was an answer of Defty', async () => {
  const old = (message_id: string) => say(maya, `<blockquote>${MARKDOWN}</blockquote><p><em>Forwarded from #room by Defty</em></p>`,
    { forwarded_from: { message_id, space_id: room, space_name: 'room' } });
  const marked = async (id: string) => (await call('GET', `/messages/${room}`)).body.messages.find((message: any) => message.id === id).metadata.forwarded_answer;
  const fromAnswer = await old(await say(defty, MARKDOWN, { is_agent_reply: true }));
  const again = await old(fromAnswer);
  for (const id of [fromAnswer, again]) {
    assert.equal(await marked(id), true);
    assert.equal((await call('GET', `/messages/${id}/thread`)).body.parent.metadata.forwarded_answer, true);
    assert.deepEqual((await forward(id)).metadata, MARKED);
  }
  // A person's message, one that is gone, and a row that does not say where it came from.
  for (const id of [await old(await say(maya, MARKDOWN)), await old('gone'), await say(maya, MARKDOWN, { forwarded: true })]) {
    assert.equal(await marked(id), undefined);
    assert.deepEqual((await forward(id)).metadata, { forwarded: true });
  }
});
