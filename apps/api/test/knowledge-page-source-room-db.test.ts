/**
 * Text from one room stays out of a company page that came from another room.
 *
 * A guest reads a company page through the room it came from
 * (orgWikiPageReadableSql). So the discussion capture and a save by title add
 * to a company page only from the same room; from another room they make a
 * page of its own. A page that already holds text of a room the guest is not
 * in is not theirs to read, its earlier versions included.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/knowledge-page-source-room-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import { executeWikiUpdate } from '../src/lib/mcp-tools/wiki-create.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { handleChatKnowledgeBatch } from '../src/workers/handlers/chat-knowledge-batch.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
/** Public rooms like `team`, without the guest. */
const staffRoom = randomUUID(), secondStaffRoom = randomUUID();

type Page = { id: string; slug: string; content: string; origin_space_id: string | null; version: number };
const pagesWith = async (text: string) => (await fx.client.query<Page>(
  "SELECT id, slug, content, origin_space_id, version FROM wiki_pages WHERE org_id = $1 AND scope = 'org' AND content ILIKE '%' || $2 || '%' ORDER BY created_at", [fx.orgId, text])).rows;

/** Two people settle something in `room`, and the timed job reads it. */
async function settle(room: string, question: string, decision: string) {
  for (const [i, [user, text]] of ([[fx.people.member, question], [fx.people.member2, decision]] as const).entries()) {
    await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6))',
      [randomUUID(), fx.orgId, room, user, text, 120 - i * 30]);
  }
  await handleChatKnowledgeBatch({ name: 'chat-knowledge-batch', data: { orgId: fx.orgId, spaceId: room, lookbackMs: 60 * 60 * 1000, quietMs: 0 } } as any);
  // The next discussion in this room is one of its own.
  await fx.client.query("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE org_id = $1 AND space_id = $2", [fx.orgId, room]);
}

const personalTool = (user: string) => ({
  kind: 'human', org_id: fx.orgId, user_id: user, role: 'member', email: 'person@drives.test', scopes: ['read:wiki', 'write:wiki', 'read:workspace', 'write:workspace'],
}) as any;
const saved = (result: any) => JSON.parse(result.content[0].text) as { operation: string; id: string; slug: string };

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('page-source-room', { routes: [{ path: '/api/wiki', app: wikiRoutes }] });
  for (const [id, name] of [[staffRoom, 'staff'], [secondStaffRoom, 'staff-two']]) {
    await fx.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)", [id, fx.orgId, `${name}-${id!.slice(0, 8)}`, fx.people.member]);
    for (const user of [fx.people.member, fx.people.member2]) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  }
});

after(async () => {
  if (skip) return;
  if (fx) {
    // Rows that point at another go first: a receipt at its action, a log entry or version at its page.
    await fx.client.query('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [fx.orgId]);
    for (const table of ['action_receipts', 'agent_actions', 'work_intents', 'wiki_citations', 'wiki_ops_log', 'wiki_pages', 'mcp_idempotency_keys', 'message_classifications', 'messages']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]).catch((err) => { if (err.code !== '42P01') throw err; });
    }
    await fx.teardown();
  }
  await closeDb();
});

test('a decision from another public room makes its own page; one from the same room is still added', { skip }, async () => {
  await settle(fx.spaces.team, 'Which day does the Harbour website launch?', 'We decided the Harbour website launch is on Tuesday 12 May at noon.');
  const [first, ...others] = await pagesWith('Harbour');
  assert.ok(first, 'the first decision becomes a company page');
  assert.equal(others.length, 0);
  assert.equal(first.origin_space_id, fx.spaces.team);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${first.slug}`)).status, 200, 'the guest reads the page of their room');

  await settle(staffRoom, 'Which day does the Harbour website launch now?', 'We decided the Harbour website launch moves to Friday 15 May at noon, because the margin is only 9 percent.');
  const pages = await pagesWith('Harbour');
  assert.deepEqual(pages.map((page) => page.origin_space_id), [fx.spaces.team, staffRoom], 'one page for each room');
  assert.equal(pages[0]!.content, first.content, 'the first room\'s page is as it was');
  assert.match(pages[1]!.content, /9 percent/);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${pages[1]!.slug}`)).status, 404);
  assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${pages[1]!.slug}`)).status, 200);

  await settle(fx.spaces.team, 'Is the Harbour website launch still on Tuesday?', 'We decided the Harbour website launch on Tuesday 12 May starts at ten in the morning.');
  const after = await pagesWith('Harbour');
  assert.equal(after.length, 2, 'the same room adds to its own page');
  assert.match(after[0]!.content, /ten in the morning/);
  assert.ok(after[0]!.content.startsWith(first.content));
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${first.slug}`)).status, 200, 'an addition from their own room keeps it readable');
});

test('a page that already holds text of another room is not the guest\'s to read, nor are its versions', { skip }, async () => {
  await settle(fx.spaces.team, 'Which printer do we use for the Orchard flyers?', 'We decided the Orchard flyers are printed by Lindholm on recycled paper.');
  const [page] = await pagesWith('Orchard');
  assert.ok(page);
  const defty = (await fx.client.query("SELECT id FROM agent_employees WHERE org_id = $1 AND slug = 'defty'", [fx.orgId])).rows[0]?.id as string;
  const [message] = (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, staffRoom, fx.people.member, 'The Orchard flyers cost us half of what we charge.'])).rows;
  // As an earlier version stored it: the page keeps its room, the text is from another.
  const result = await executeWikiUpdate({
    page_id: page.id, patch: { content: `${page.content}\n\nThe Orchard flyers cost us half of what we charge.` },
    source_message_id: message.id, source_space_id: staffRoom, source_user_id: fx.people.member,
  } as any, { org_id: fx.orgId, employee_id: defty } as any, { skipReceipt: true, sourceReaderUserId: fx.people.member });
  assert.ok(!result.isError, JSON.stringify(result.content));

  for (const path of [`/api/wiki/${page.slug}`, `/api/wiki/${page.slug}/history`, `/api/wiki/${page.slug}/history/1`, `/api/wiki/${page.slug}/history/2`]) {
    const response = await fx.request(fx.people.guest, 'GET', path);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(await response.text(), /half of what/);
  }
  const list = await (await fx.request(fx.people.guest, 'GET', '/api/wiki')).text();
  assert.doesNotMatch(list, /Orchard/);
  const member = await fx.request(fx.people.member, 'GET', `/api/wiki/${page.slug}`);
  assert.equal(member.status, 200);
  assert.match(await member.text(), /half of what/);

  // In every room the page has text from, a guest reads it.
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), staffRoom, fx.people.guest]);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${page.slug}`)).status, 200);
  await fx.removeSpaceMember(staffRoom, fx.people.guest);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${page.slug}`)).status, 404);
});

test('a save by title keeps to its room; a save by slug names the page', { skip }, async () => {
  const save = async (args: Record<string, unknown>) => saved(await humanWikiUpsert(args as any, personalTool(fx.people.member)));
  const mine = await save({ title: 'Quarry prices', content: 'Prices the client agreed to.', space_id: fx.spaces.team });
  assert.equal(mine.operation, 'created');

  const other = await save({ title: 'Quarry prices', content: 'Our own cost for the same work.' });
  assert.equal(other.operation, 'created', 'no room named: not the page of a room');
  const second = await save({ title: 'quarry prices', content: 'Notes of the second room.', space_id: secondStaffRoom });
  assert.equal(second.operation, 'updated', 'a page of no room takes it: guests read neither');
  assert.equal(second.id, other.id);

  const again = await save({ title: 'Quarry prices', content: 'Prices the client agreed to, second edition.', space_id: fx.spaces.team });
  assert.equal(again.operation, 'updated');
  const bySlug = await save({ title: 'Quarry prices', slug: mine.slug, content: 'Prices the client agreed to, third edition.' });
  assert.deepEqual([bySlug.operation, bySlug.id], ['updated', mine.id]);

  const guest = await fx.request(fx.people.guest, 'GET', `/api/wiki/${mine.slug}`);
  assert.equal(guest.status, 200);
  assert.doesNotMatch(await guest.text(), /Our own cost|second room/);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${other.slug}`)).status, 404);
});
