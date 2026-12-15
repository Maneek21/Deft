/**
 * The green dot in chat (170): GET /api/spaces/:spaceId/knowledge/sources
 * lists the messages of a chat, thread replies included, that are the source of
 * a live Knowledge page the caller can open.
 *
 * - Save to Knowledge (POST /api/spaces/:spaceId/knowledge with
 *   source_message_id) makes its message a source at once, for anyone in the
 *   chat who can open the page.
 * - A cited thread reply and a page's origin message are sources too.
 * - A page the caller cannot open, a deleted page, another workspace's page
 *   naming the same message, and a message of another chat give no dot.
 * - Someone who cannot read the chat is refused; a bad id is 400.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-knowledge-sources-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { knowledgeRoutes } from '../src/routes/knowledge.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
const msg: Record<string, string> = {};
const pageIds: Record<string, string> = {};

async function message(key: string, spaceId: string, userId: string, parentId: string | null = null): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, fx.orgId, spaceId, userId, `Message ${key}: we ship the launch on Friday.`, parentId]);
  msg[key] = id;
  return id;
}

async function page(orgId: string, key: string, i: { userId: string; scope?: 'org' | 'user'; deleted?: boolean; originMessageId?: string }): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, is_deleted, origin_message_id)
    VALUES ($1, $2, $3, $4, 'fact', $5, $6, 'Body', $7, $8)`,
  [id, orgId, i.scope ?? 'org', i.userId, `Page ${key}`, `page-${key}-${id.slice(0, 8)}`, i.deleted === true, i.originMessageId ?? null]);
  pageIds[key] = id;
  return id;
}

async function cite(orgId: string, pageId: string, messageId: string): Promise<void> {
  await fx.client.query(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, $2, $3, 'message', $4)`,
    [randomUUID(), orgId, pageId, messageId]);
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('msg-knowledge', { routes: [{ path: '/api/spaces', app: knowledgeRoutes }] });
  const { people, spaces } = fx;
  await message('saved', spaces.team, people.member);
  await message('root', spaces.team, people.member);
  await message('reply', spaces.team, people.member2, msg.root!);
  await message('origin', spaces.team, people.member);
  await message('hidden', spaces.team, people.member);
  await message('deleted', spaces.team, people.member);
  await message('other-chat', spaces.other, people.member2);

  await cite(fx.orgId, await page(fx.orgId, 'reply', { userId: people.member2 }), msg.reply!);
  await page(fx.orgId, 'origin', { userId: people.member, originMessageId: msg.origin! });
  await cite(fx.orgId, await page(fx.orgId, 'hidden', { userId: people.owner, scope: 'user' }), msg.hidden!);
  await cite(fx.orgId, await page(fx.orgId, 'deleted', { userId: people.member, deleted: true }), msg.deleted!);
  await cite(fx.orgId, await page(fx.orgId, 'other-chat', { userId: people.member2 }), msg['other-chat']!);
  // Another workspace's page that names this workspace's message.
  await cite(fx.otherOrgId, await page(fx.otherOrgId, 'other-org', { userId: people.outsider }), msg.saved!);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    await fx.client.query('DELETE FROM wiki_citations WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM messages WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

type Source = { message_id: string; page_id: string; slug: string; title: string };
async function sourcesFor(userId: string, spaceId = fx.spaces.team): Promise<{ status: number; body: any }> {
  const res = await fx.request(userId, 'GET', `/api/spaces/${spaceId}/knowledge/sources`);
  return { status: res.status, body: await res.json() };
}
const pagesOf = (sources: Source[], messageId: string) => sources.filter((s) => s.message_id === messageId).map((s) => s.page_id);

test('Save to Knowledge makes its message a source at once, for everyone in the chat', { skip }, async () => {
  assert.deepEqual(pagesOf((await sourcesFor(fx.people.member2)).body.sources, msg.saved!), [], 'no dot before the save');
  const saved = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'Ship the launch on Friday', content: 'We ship the launch on Friday.', source_message_id: msg.saved });
  assert.equal(saved.status, 201, await saved.clone().text());
  const entry = await saved.json();
  for (const userId of [fx.people.member, fx.people.member2]) {
    const { status, body } = await sourcesFor(userId);
    assert.equal(status, 200);
    const mine = body.sources.filter((s: Source) => s.message_id === msg.saved);
    assert.deepEqual(mine, [{ message_id: msg.saved, page_id: entry.id, slug: entry.slug, title: 'Ship the launch on Friday' }]);
  }
});

test('a cited thread reply and a page\'s origin message are sources', { skip }, async () => {
  const { body } = await sourcesFor(fx.people.member);
  assert.deepEqual(pagesOf(body.sources, msg.reply!), [pageIds.reply]);
  assert.deepEqual(pagesOf(body.sources, msg.origin!), [pageIds.origin]);
  assert.deepEqual(pagesOf(body.sources, msg.root!), [], 'the thread\'s first message was not saved');
});

test('a page the caller cannot open gives no dot and no title; its owner sees it', { skip }, async () => {
  const member = await sourcesFor(fx.people.member);
  assert.deepEqual(pagesOf(member.body.sources, msg.hidden!), []);
  assert.ok(!JSON.stringify(member.body).includes('Page hidden'));
  const owner = await sourcesFor(fx.people.owner);
  assert.equal(owner.status, 200);
  assert.deepEqual(pagesOf(owner.body.sources, msg.hidden!), [pageIds.hidden]);
});

test('a deleted page, another workspace\'s page and a message of another chat give no dot', { skip }, async () => {
  for (const userId of [fx.people.owner, fx.people.member, fx.people.member2]) {
    const { body } = await sourcesFor(userId);
    const pages = body.sources.map((s: Source) => s.page_id);
    assert.ok(!pages.includes(pageIds.deleted), 'deleted');
    assert.ok(!pages.includes(pageIds['other-org']), 'other workspace');
    assert.ok(!pages.includes(pageIds['other-chat']), 'other chat');
  }
  const otherChat = await sourcesFor(fx.people.member2, fx.spaces.other);
  assert.deepEqual(otherChat.body.sources.map((s: Source) => s.page_id), [pageIds['other-chat']]);
});

test('someone who cannot read the chat is refused, and a person of another workspace too', { skip }, async () => {
  const notInPrivate = await sourcesFor(fx.people.member, fx.spaces.other);
  assert.equal(notInPrivate.status, 403);
  assert.equal(notInPrivate.body.code, 'FORBIDDEN');
  const outsider = await sourcesFor(fx.people.outsider);
  assert.equal(outsider.status, 403);
  assert.ok(!JSON.stringify(outsider.body).includes('Page'));
});
