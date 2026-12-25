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
import { contentVisibleActionIds } from '../src/lib/action-content.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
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
  const { employeeId: defty } = await ensureDeftyEmployee(fx.orgId);
  const [message] = (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, staffRoom, fx.people.member, 'The Orchard flyers cost us half of what we charge.'])).rows;
  // As an earlier version stored it: the page keeps its room, the text is from another.
  const result = await executeWikiUpdate({
    page_id: page.id, patch: { content: `${page.content}\n\nThe Orchard flyers cost us half of what we charge.` },
    source_message_id: message.id, source_space_id: staffRoom, source_user_id: fx.people.member,
  } as any, { org_id: fx.orgId, employee_id: defty } as any, { skipReceipt: true });
  assert.ok(!result.isError, JSON.stringify(result.content));
  // The same change waiting since an earlier version, as the capture of that message, is refused.
  const waiting = await executeWikiUpdate({
    page_id: page.id, patch: { content: 'The Orchard flyers: a change of an earlier version.' },
    source_message_id: message.id, source_space_id: staffRoom, source_user_id: fx.people.member,
  } as any, { org_id: fx.orgId, employee_id: defty } as any, { skipReceipt: true, sourceReaderUserId: fx.people.member });
  assert.equal(waiting.isError, true);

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

  // The room's next decision goes to a page its guests can read.
  await settle(fx.spaces.team, 'Do we still print the Orchard flyers on recycled paper?', 'We decided the Orchard flyers are printed by Lindholm on recycled paper in two sizes.');
  const pages = await pagesWith('Orchard');
  assert.equal(pages.length, 2);
  assert.doesNotMatch(pages[0]!.content, /two sizes/);
  assert.doesNotMatch(pages[1]!.content, /half of what/);
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${pages[1]!.slug}`)).status, 200);
});

test('entries of earlier versions count, also when they did not record a room', { skip }, async () => {
  const message = async (room: string) => (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, room, fx.people.member, 'A cited message.'])).rows[0].id as string;
  const [own, foreign] = [await message(fx.spaces.team), await message(staffRoom)];
  const entries: Array<[string, Record<string, unknown> | null, boolean]> = [
    // Saves of a person's AI app.
    ['human_mcp_upsert_update', { title: 'x', source_message_id: own }, true],
    ['human_mcp_upsert_update', { title: 'x', source_message_id: foreign }, false],
    ['human_mcp_upsert_update', { title: 'x', source_message_id: null }, false],
    ['human_mcp_upsert_update', { title: 'x', source_message_id: null, source_space_id: null }, true],
    ['human_mcp_upsert_update', { title: 'x', source_message_id: null, source_space_id: staffRoom }, false],
    // Text added from a message, and what that changed on other pages.
    ['update', { source_message_id: own, appended_text: 'x' }, true],
    ['update', { source_message_id: foreign, appended_text: 'x' }, false],
    ['update', { source_message_id: randomUUID(), appended_text: 'x' }, false],
    ['cascade_update', { triggered_by: 'other', appended_text: 'x' }, false],
    // The page was made in another room than it names now.
    ['create', { source_message_id: foreign }, false],
    ['create', { source_message_id: randomUUID() }, true],
    ['create', { title: 'x', type: 'fact', scope: 'org' }, true],
    // An edit by hand, a change of readers, a nightly note, and an entry without details.
    ['update', { updated_fields: ['content'] }, true],
    ['update', { changed_fields: ['scope', 'space_id'], version: 2 }, true],
    ['update', { changed_fields: ['confidence'], source_space_id: staffRoom }, true],
    ['update', { changed_fields: ['tags'], source_space_id: staffRoom }, false],
    ['lint', { issue: 'stale' }, true],
    ['update', null, true],
  ];
  const slugs = entries.map((_, i) => `log-entry-${i}-${fx.orgId.slice(0, 8)}`);
  for (const [i, [operation, details]] of entries.entries()) {
    const id = randomUUID();
    await fx.client.query("INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, origin_space_id, created_via) VALUES ($1, $2, 'org', 'fact', $3, $3, 'Text.', $4, 'human')", [id, fx.orgId, slugs[i], fx.spaces.team]);
    await fx.client.query('INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx.orgId, operation, id, details]);
  }
  for (const [i, [operation, details, readable]] of entries.entries()) {
    const label = `${operation} ${JSON.stringify(details)}`;
    assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${slugs[i]}`)).status, readable ? 200 : 404, label);
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${slugs[i]}`)).status, 200, label);
  }
});

test('a page that an update gave its room is not read through that room', { skip }, async () => {
  const message = async (space: string) => (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, space, fx.people.member, 'The message a page names as its origin.'])).rows[0].id as string;
  const room = fx.spaces.team;
  const [cited, earlier, foreign] = [await message(room), await message(room), await message(staffRoom)];
  const pages: Array<[string, Array<[string, Record<string, unknown>]>, boolean]> = [
    ['update-fields', [['create', { title: 'x' }], ['update', { changed_fields: ['content', 'origin_space_id'], source_space_id: room }]], false],
    ['save', [['create', { title: 'x' }], ['human_mcp_upsert_update', { source_message_id: cited }]], false],
    ['extract', [['update', { source_message_id: cited, appended_text: 'x' }]], false],
    ['made-from-it', [['human_mcp_upsert_create', { source_message_id: cited }], ['human_mcp_upsert_update', { source_message_id: cited, source_space_id: room }]], true],
    ['made-from-its-room', [['human_mcp_upsert_create', { scope: 'org', source_message_id: earlier }], ['human_mcp_upsert_update', { scope: 'org', source_message_id: cited }]], true],
    ['captured-from-its-room', [['create', { source_message_id: earlier, source_space_id: room }], ['human_mcp_upsert_update', { scope: 'org', source_message_id: cited }]], true],
    // In between, these were in a room the log does not name.
    ['made-in-a-room', [['human_mcp_upsert_create', { scope: 'space', source_message_id: earlier }], ['human_mcp_upsert_update', { scope: 'space', source_message_id: cited }]], false],
    ['moved-and-opened', [['human_mcp_upsert_create', { scope: 'org', source_message_id: earlier }], ['update', { changed_fields: ['scope', 'space_id'] }], ['human_mcp_upsert_update', { scope: 'space', source_message_id: cited }], ['update', { changed_fields: ['scope', 'space_id'] }]], false],
    ['made-from-another-room', [['human_mcp_upsert_create', { source_message_id: foreign }], ['human_mcp_upsert_update', { source_message_id: cited }]], false],
    ['opened-with-room', [['create', { title: 'x' }], ['update', { changed_fields: ['scope', 'origin_space_id', 'origin_message_id'], source_message_id: cited, source_space_id: room }]], false],
    ['left-another-room', [['update', { changed_fields: ['scope', 'space_id', 'origin_space_id', 'origin_message_id'], source_message_id: cited, source_space_id: room }]], false],
    ['moved-by-hand', [['create', { title: 'x' }], ['update', { changed_fields: ['scope', 'space_id', 'origin_space_id'], source_space_id: room }]], true],
  ];
  for (const [key, entries, readable] of pages) {
    const id = randomUUID(), slug = `${key}-${id.slice(0, 8)}`;
    await fx.client.query("INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, origin_space_id, origin_message_id, created_via) VALUES ($1, $2, 'org', 'fact', $3, $3, 'Text.', $4, $5, 'human')", [id, fx.orgId, slug, room, cited]);
    for (const [operation, details] of entries) {
      await fx.client.query('INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), fx.orgId, operation, id, details]);
    }
    assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${slug}`)).status, readable ? 200 : 404, key);
    assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${slug}`)).status, 200, key);
  }
});

test('a page saved in a room from a message of another room is opened to guests of both rooms only', { skip }, async () => {
  const cited = (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, fx.spaces.team, fx.people.member, 'The client asks for the Lantern dates.'])).rows[0].id;
  const page = saved(await humanWikiUpsert({ title: 'Lantern dates', content: 'Our own notes on the Lantern dates.', scope: 'space', space_id: staffRoom, source_message_id: cited } as any, personalTool(fx.people.member)));
  const { employeeId } = await ensureDeftyEmployee(fx.orgId);
  const opened = await executeWikiUpdate({ page_id: page.id, patch: { scope: 'org' } } as any, { org_id: fx.orgId, employee_id: employeeId } as any, { skipReceipt: true });
  assert.ok(!opened.isError, JSON.stringify(opened.content));
  const reads = async () => (await fx.request(fx.people.guest, 'GET', `/api/wiki/${page.slug}`)).status;
  assert.equal(await reads(), 404, 'a guest of the message\'s room');
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), staffRoom, fx.people.guest]);
  assert.equal(await reads(), 200, 'a guest of both rooms');
  await fx.removeSpaceMember(fx.spaces.team, fx.people.guest);
  assert.equal(await reads(), 404, 'a guest of the page\'s room alone: its text came from both');
  await fx.removeSpaceMember(staffRoom, fx.people.guest);
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, fx.people.guest]);
  assert.equal((await fx.request(fx.people.member, 'GET', `/api/wiki/${page.slug}`)).status, 200);
});

test('a guest reads what changed on a page, not the text somebody wrote into its activity', { skip }, async () => {
  const id = randomUUID();
  await fx.client.query("INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, origin_space_id, created_via) VALUES ($1, $2, 'org', 'fact', 'Activity', $3, 'Text.', $4, 'human')", [id, fx.orgId, `activity-${id.slice(0, 8)}`, fx.spaces.team]);
  await fx.client.query("INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details) VALUES ($1, $2, 'suggest_update', $3, $4), ($5, $2, 'update', $3, $6)",
    [randomUUID(), fx.orgId, id, { suggested_content: 'Seen in another room.', reason: 'Our own reason.', by_agent: true }, randomUUID(), { updated_fields: ['content'] }]);
  const log = async (user: string) => ((await (await fx.request(user, 'GET', '/api/wiki/log?limit=100')).json()) as any).entries.filter((entry: any) => entry.page_id === id)
    .sort((a: any, b: any) => a.operation.localeCompare(b.operation)).map((entry: any) => entry.details);
  assert.deepEqual(await log(fx.people.guest), [null, { updated_fields: ['content'] }]);
  assert.equal((await log(fx.people.member))[0].suggested_content, 'Seen in another room.');
});

test('an update made from a guest\'s message shows its page to the guest only while they read the page', { skip }, async () => {
  const { employeeId, userId } = await ensureDeftyEmployee(fx.orgId);
  const page = randomUUID(), message = randomUUID(), action = randomUUID();
  await fx.client.query("INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, origin_space_id, created_via) VALUES ($1, $2, 'org', 'fact', 'Ferry times', $3, 'Text.', $4, 'human')", [page, fx.orgId, `ferry-${page.slice(0, 8)}`, fx.spaces.team]);
  await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [message, fx.orgId, fx.spaces.team, fx.people.guest, 'The ferry leaves at nine.']);
  await fx.client.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, conversation_id, message_id, action, params, approval_tier, approval_status, source)
    VALUES ($1, $2, $3, $4, $5, $6, 'wiki_update', $7, 'quick', 'approved', 'defty_capture')`, [action, fx.orgId, userId, employeeId, fx.spaces.team, message,
    { page_id: page, patch: { content: 'Text.\n\nThe ferry leaves at nine.' }, source_message_id: message, source_space_id: fx.spaces.team, source_user_id: fx.people.guest }]);
  const told = async (id: string, role: string) => (await contentVisibleActionIds({ id, org_id: fx.orgId, role }, [action])).has(action);
  assert.equal(await told(fx.people.guest, 'guest'), true);
  await fx.client.query("INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details) VALUES ($1, $2, 'update', $3, $4)",
    [randomUUID(), fx.orgId, page, { changed_fields: ['content'], source_space_id: staffRoom }]);
  assert.equal(await told(fx.people.guest, 'guest'), false);
  assert.equal(await told(fx.people.member, 'member'), true);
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
  assert.deepEqual([again.operation, again.id], ['updated', mine.id], 'the page of the room comes before one of no room');
  const bySlug = await save({ title: 'Quarry prices', slug: mine.slug, content: 'Prices the client agreed to, third edition.' });
  assert.deepEqual([bySlug.operation, bySlug.id], ['updated', mine.id]);

  const guest = await fx.request(fx.people.guest, 'GET', `/api/wiki/${mine.slug}`);
  assert.equal(guest.status, 200);
  assert.doesNotMatch(await guest.text(), /Our own cost|second room/);

  const cited = (await fx.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [randomUUID(), fx.orgId, fx.spaces.team, fx.people.member, 'A message of the first room.'])).rows[0].id;
  const mixed = await humanWikiUpsert({ title: 'Quarry prices', content: 'Two rooms at once.', space_id: staffRoom, source_message_id: cited } as any, personalTool(fx.people.member));
  assert.equal(mixed.isError, true, 'a company page names one room');
  assert.equal((await fx.request(fx.people.guest, 'GET', `/api/wiki/${other.slug}`)).status, 404);
});
