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
 * - A capture receipt (a converted work intent) counts only while its page is
 *   live, in this workspace and open to the caller, and then says "updated"
 *   when the capture changed a page. Its stored title and slug are never sent:
 *   the page's own are.
 * - A link whose recorded room (the citation's source_space_id, the page's
 *   origin_space_id) the caller cannot read gives no dot, as Knowledge's own
 *   provenance hides it.
 * - The caller names the messages it shows: an old message saved today gets
 *   its dot however many newer ones were saved; more than one read's worth of
 *   ids is refused.
 * - Someone who cannot read the chat is refused; a bad id is 400. A guest, a
 *   direct message and an agent conversation follow the same rules.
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

async function page(orgId: string, key: string, i: { userId: string; scope?: 'org' | 'user' | 'space'; spaceId?: string; deleted?: boolean; originMessageId?: string }): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content, is_deleted, origin_message_id, space_id)
    VALUES ($1, $2, $3, $4, 'fact', $5, $6, 'Body', $7, $8, $9)`,
  [id, orgId, i.scope ?? 'org', i.userId, `Page ${key}`, `page-${key}-${id.slice(0, 8)}`, i.deleted === true, i.originMessageId ?? null, i.spaceId ?? null]);
  pageIds[key] = id;
  return id;
}

// A capture receipt as markWorkIntentConvertedForAction leaves it: the page as it was named when converted.
async function receipt(messageId: string, i: { pageId?: string | null; slug: string; action?: string; updateKind?: string; status?: string }): Promise<void> {
  await fx.client.query(`INSERT INTO work_intents (id, org_id, space_id, source_message_id, source_user_id, kind, status, title, proposed_action, dedupe_key, metadata)
    VALUES ($1, $2, $3, $4, $5, 'decision_candidate', $6, 'Stored receipt title', $7, $8, $9::jsonb)`,
  [randomUUID(), fx.orgId, fx.spaces.team, messageId, fx.people.member, i.status ?? 'converted', i.action ?? 'wiki_create', `dot-receipt:${randomUUID()}`,
    JSON.stringify({ converted_wiki_slug: i.slug, converted_wiki_page_id: i.pageId ?? null, converted_wiki_title: 'Stored receipt title', ...(i.updateKind ? { update_kind: i.updateKind } : {}) })]);
}
const slugOf = async (pageId: string) => (await fx.client.query('SELECT slug FROM wiki_pages WHERE id = $1', [pageId])).rows[0].slug as string;

async function cite(orgId: string, pageId: string, messageId: string, sourceSpaceId: string | null = null): Promise<void> {
  await fx.client.query(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id) VALUES ($1, $2, $3, 'message', $4, $5)`,
    [randomUUID(), orgId, pageId, messageId, sourceSpaceId]);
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
  for (const key of ['cite-private-room', 'origin-private-room']) await message(key, spaces.team, people.member);
  for (const key of ['r-live', 'r-updated', 'r-old', 'r-deleted', 'r-hidden', 'r-private', 'r-other-org', 'r-proposed']) await message(key, spaces.team, people.member);

  await cite(fx.orgId, await page(fx.orgId, 'reply', { userId: people.member2 }), msg.reply!);
  await page(fx.orgId, 'origin', { userId: people.member, originMessageId: msg.origin! });
  await cite(fx.orgId, await page(fx.orgId, 'hidden', { userId: people.owner, scope: 'user' }), msg.hidden!);
  await cite(fx.orgId, await page(fx.orgId, 'deleted', { userId: people.member, deleted: true }), msg.deleted!);
  await cite(fx.orgId, await page(fx.orgId, 'other-chat', { userId: people.member2 }), msg['other-chat']!);
  // Another workspace's page that names this workspace's message.
  await cite(fx.otherOrgId, await page(fx.otherOrgId, 'other-org', { userId: people.outsider }), msg.saved!);

  // Visible pages whose link records a private room the member is not in.
  await cite(fx.orgId, await page(fx.orgId, 'cite-private-room', { userId: people.member2 }), msg['cite-private-room']!, spaces.other);
  const originPage = await page(fx.orgId, 'origin-private-room', { userId: people.member2, originMessageId: msg['origin-private-room']! });
  await fx.client.query('UPDATE wiki_pages SET origin_space_id = $1 WHERE id = $2', [spaces.other, originPage]);

  // Capture receipts, one per message.
  await receipt(msg['r-live']!, { pageId: await page(fx.orgId, 'r-live', { userId: people.member }), slug: 'stored-slug-live' });
  await receipt(msg['r-updated']!, { pageId: await page(fx.orgId, 'r-updated', { userId: people.member }), slug: 'stored-slug-updated', action: 'wiki_update' });
  // An older receipt names its page by slug alone.
  const oldPage = await page(fx.orgId, 'r-old', { userId: people.member });
  await receipt(msg['r-old']!, { pageId: null, slug: await slugOf(oldPage), updateKind: 'wiki_content' });
  await receipt(msg['r-deleted']!, { pageId: await page(fx.orgId, 'r-deleted', { userId: people.member, deleted: true }), slug: 'stored-slug-deleted' });
  await receipt(msg['r-hidden']!, { pageId: await page(fx.orgId, 'r-hidden', { userId: people.owner, scope: 'user' }), slug: 'stored-slug-hidden' });
  // A page of a private chat the member is not in.
  await receipt(msg['r-private']!, { pageId: await page(fx.orgId, 'r-private', { userId: people.member2, scope: 'space', spaceId: spaces.other }), slug: 'stored-slug-private' });
  await receipt(msg['r-other-org']!, { pageId: await page(fx.otherOrgId, 'r-other-org', { userId: people.outsider }), slug: 'stored-slug-other-org' });
  await receipt(msg['r-proposed']!, { pageId: await page(fx.orgId, 'r-proposed', { userId: people.member }), slug: 'stored-slug-proposed', status: 'proposed' });
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    await fx.client.query('DELETE FROM work_intents WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM wiki_citations WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.client.query('DELETE FROM messages WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

type Source = { message_id: string; page_id: string; slug: string; title: string; updated: boolean };
async function sourcesFor(userId: string, spaceId = fx.spaces.team, ids: string[] = Object.values(msg)): Promise<{ status: number; body: any }> {
  const res = await fx.request(userId, 'GET', `/api/spaces/${spaceId}/knowledge/sources?ids=${ids.map(encodeURIComponent).join(',')}`);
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
    assert.deepEqual(mine, [{ message_id: msg.saved, page_id: entry.id, slug: entry.slug, title: 'Ship the launch on Friday', updated: false }]);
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

test('a capture receipt gives a dot for its live page, with the page\'s own title and slug, and says when it updated one', { skip }, async () => {
  const { status, body } = await sourcesFor(fx.people.member);
  assert.equal(status, 200);
  const of = (key: string) => body.sources.filter((s: Source) => s.message_id === msg[key]);
  assert.deepEqual(of('r-live'), [{ message_id: msg['r-live'], page_id: pageIds['r-live'], slug: await slugOf(pageIds['r-live']!), title: 'Page r-live', updated: false }]);
  assert.deepEqual(of('r-updated').map((s: Source) => [s.page_id, s.updated]), [[pageIds['r-updated'], true]]);
  assert.deepEqual(of('r-old').map((s: Source) => [s.page_id, s.updated]), [[pageIds['r-old'], true]], 'a receipt naming its page by slug');
  assert.deepEqual(of('r-proposed'), [], 'a receipt not yet converted');
  assert.ok(!JSON.stringify(body).includes('Stored receipt title'), 'the stored title is never sent');
  assert.ok(!JSON.stringify(body).includes('stored-slug'), 'the stored slug is never sent');
});

test('a receipt whose page is deleted, hidden from the caller, in a private chat they are not in, or in another workspace gives no dot', { skip }, async () => {
  const { body } = await sourcesFor(fx.people.member);
  for (const key of ['r-deleted', 'r-hidden', 'r-private', 'r-other-org']) {
    assert.deepEqual(body.sources.filter((s: Source) => s.message_id === msg[key]), [], key);
  }
  assert.ok(!JSON.stringify(body).includes('Page r-hidden') && !JSON.stringify(body).includes('Page r-private'));
  // The page's own audience still sees it.
  const owner = await sourcesFor(fx.people.owner);
  assert.deepEqual(owner.body.sources.filter((s: Source) => s.message_id === msg['r-hidden']).map((s: Source) => s.page_id), [pageIds['r-hidden']]);
  const member2 = await sourcesFor(fx.people.member2);
  assert.deepEqual(member2.body.sources.filter((s: Source) => s.message_id === msg['r-private']).map((s: Source) => s.page_id), [pageIds['r-private']]);
});

test('a link whose recorded room the caller cannot read gives no dot, though the page itself is open to them', { skip }, async () => {
  const { body } = await sourcesFor(fx.people.member);
  for (const key of ['cite-private-room', 'origin-private-room']) {
    assert.deepEqual(body.sources.filter((s: Source) => s.message_id === msg[key]), [], key);
  }
  const member2 = await sourcesFor(fx.people.member2);
  assert.deepEqual(member2.body.sources.filter((s: Source) => s.message_id === msg['cite-private-room']).map((s: Source) => s.page_id), [pageIds['cite-private-room']]);
  assert.deepEqual(member2.body.sources.filter((s: Source) => s.message_id === msg['origin-private-room']).map((s: Source) => s.page_id), [pageIds['origin-private-room']]);
});

test('an old message saved today gets its dot however many newer messages were saved; only the named messages are read', { skip }, async () => {
  // A month-old message, then 120 newer saved ones.
  const old = randomUUID();
  await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, 'An old decision', now() - interval '30 days')`,
    [old, fx.orgId, fx.spaces.team, fx.people.member]);
  const busyPage = await page(fx.orgId, 'busy', { userId: fx.people.member });
  const newer = (await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content)
    SELECT gen_random_uuid()::text, $1, $2, $3, 'busy ' || n FROM generate_series(1, 120) n RETURNING id`, [fx.orgId, fx.spaces.team, fx.people.member])).rows.map((r: { id: string }) => r.id);
  for (const id of newer) await cite(fx.orgId, busyPage, id);
  const saved = await fx.request(fx.people.member, 'POST', `/api/spaces/${fx.spaces.team}/knowledge`,
    { type: 'decision', title: 'An old decision', content: 'An old decision', source_message_id: old });
  assert.equal(saved.status, 201);
  const entry = await saved.json();
  const { status, body } = await sourcesFor(fx.people.member, fx.spaces.team, [old]);
  assert.equal(status, 200);
  assert.deepEqual(body.sources.map((s: Source) => [s.message_id, s.page_id]), [[old, entry.id]]);
  // A batch of newer ids answers for those alone.
  const batch = await sourcesFor(fx.people.member, fx.spaces.team, newer.slice(0, 100));
  assert.equal(batch.body.sources.length, 100);
  assert.ok(batch.body.sources.every((s: Source) => newer.includes(s.message_id)));
  // More than one read's worth of ids is refused; none is an empty answer.
  const tooMany = await sourcesFor(fx.people.member, fx.spaces.team, newer);
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.code, 'VALIDATION_ERROR');
  const none = await sourcesFor(fx.people.member, fx.spaces.team, []);
  assert.deepEqual(none, { status: 200, body: { sources: [] } });
});

test('a guest, a direct message and an agent conversation: each sees the dots of the chats they are in, and no others', { skip }, async () => {
  const { people, spaces } = fx;
  const extra: string[] = [];
  const room = async (type: 'dm' | 'agent_conversation', members: string[]) => {
    const id = randomUUID();
    extra.push(id);
    await fx.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, fx.orgId, `dot ${type}`, type, people.member]);
    for (const user of members) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
    return id;
  };
  const save = async (spaceId: string, messageId: string, title: string) => {
    const res = await fx.request(people.member, 'POST', `/api/spaces/${spaceId}/knowledge`, { type: 'fact', title, content: title, source_message_id: messageId });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()).id as string;
  };
  try {
    // A guest in the channel sees the dot of a page saved there, and nothing they cannot open.
    const guestSaved = await message('guest-saved', spaces.team, people.member);
    const guestPage = await save(spaces.team, guestSaved, 'Guest-visible rule');
    const guest = await sourcesFor(people.guest, spaces.team, [guestSaved, msg.hidden!, msg['cite-private-room']!, msg['r-private']!]);
    assert.equal(guest.status, 200);
    assert.deepEqual(guest.body.sources.map((s: Source) => [s.message_id, s.page_id]), [[guestSaved, guestPage]]);
    assert.ok(!JSON.stringify(guest.body).includes('Page hidden') && !JSON.stringify(guest.body).includes('Page r-private'));

    // A direct message: its two people see the dot; anyone else is refused.
    const dm = await room('dm', [people.member, people.member2]);
    const dmMessage = await message('dm-saved', dm, people.member);
    const dmPage = await save(dm, dmMessage, 'Pricing floor');
    const other = await sourcesFor(people.member2, dm, [dmMessage]);
    assert.deepEqual(other.body.sources.map((s: Source) => [s.message_id, s.page_id]), [[dmMessage, dmPage]]);
    for (const outsider of [people.guest, people.admin]) {
      const refused = await sourcesFor(outsider, dm, [dmMessage]);
      assert.equal(refused.status, 403, `${outsider} is not in the DM`);
      assert.ok(!JSON.stringify(refused.body).includes('Pricing'));
    }
    // Asked about from another chat, the DM's message gives nothing.
    assert.deepEqual((await sourcesFor(people.member2, spaces.team, [dmMessage])).body.sources, []);

    // An agent conversation: a saved agent reply has its dot for the person in it; others are refused.
    const convo = await room('agent_conversation', [people.member, people.agentUser]);
    const agentReply = await message('agent-reply', convo, people.agentUser);
    const agentPage = await save(convo, agentReply, 'What the agent found');
    const mine = await sourcesFor(people.member, convo, [agentReply]);
    assert.deepEqual(mine.body.sources.map((s: Source) => [s.message_id, s.page_id]), [[agentReply, agentPage]]);
    assert.equal((await sourcesFor(people.member2, convo, [agentReply])).status, 403);
  } finally {
    for (const id of extra) {
      await fx.client.query('DELETE FROM wiki_citations WHERE source_space_id = $1', [id]);
      await fx.client.query('DELETE FROM wiki_pages WHERE space_id = $1', [id]);
      await fx.client.query('DELETE FROM messages WHERE space_id = $1', [id]);
      await fx.client.query('DELETE FROM space_members WHERE space_id = $1', [id]);
      await fx.client.query('DELETE FROM spaces WHERE id = $1', [id]);
    }
  }
});

test('a message\'s pages come changed-last first, ties by page id, the same on every read', { skip }, async () => {
  const source = await message('order', fx.spaces.team, fx.people.member);
  // Made in one order, changed in the opposite: the order follows the change.
  const made = async (key: string, created: string, changed: string, link: 'cite' | 'origin' | 'receipt') => {
    const id = await page(fx.orgId, key, { userId: fx.people.member, originMessageId: link === 'origin' ? source : undefined });
    await fx.client.query('UPDATE wiki_pages SET created_at = $1, updated_at = $2 WHERE id = $3', [created, changed, id]);
    if (link === 'cite') await cite(fx.orgId, id, source);
    if (link === 'receipt') await receipt(source, { pageId: id, slug: await slugOf(id) });
    return id;
  };
  const changedFirst = await made('order-a', '2026-09-01T00:00:00Z', '2026-01-01T00:00:00Z', 'receipt');
  const tieA = await made('order-tie-a', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'cite');
  const tieB = await made('order-tie-b', '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z', 'origin');
  const changedLast = await made('order-b', '2026-01-01T00:00:00Z', '2026-09-01T00:00:00Z', 'cite');
  const ties = [tieA, tieB].sort();
  for (let read = 0; read < 3; read += 1) {
    const { status, body } = await sourcesFor(fx.people.member, fx.spaces.team, [source]);
    assert.equal(status, 200);
    assert.deepEqual(pagesOf(body.sources, source), [changedLast, ...ties, changedFirst]);
  }
});
