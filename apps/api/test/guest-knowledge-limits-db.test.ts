/**
 * Guest Knowledge limits.
 *
 * A guest (and anyone whose role is not owner, admin or member: fail closed)
 * reads Knowledge only from their own rooms plus their own pages:
 * - company (scope 'org') pages and decisions only when the page's space_id or
 *   origin_space_id is a room they are a member of; a citation from their room
 *   is not enough, and an update with text from a room they are not in hides it;
 * - space pages of their rooms and their own personal pages, as before;
 * - no legacy org-scope agent_memory.
 * The role is read from org_members, never from the session. Owners and
 * members keep the full view.
 *
 * Covered: the shared condition, Knowledge list / search / graph / detail,
 * per-room Knowledge list and search, decisions, Ctrl K, Home decisions,
 * retrieval (Ask), Defty recall, mention access, notification fan-out,
 * leaving the room, and an inactive or missing membership.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';

const run = randomUUID().slice(0, 8);
const token = `pricetoken${run}`;
const org = randomUUID();
const owner = randomUUID(), member = randomUUID(), guest = randomUUID(), formerMember = randomUUID(), outsider = randomUUID();
const guestRoom = randomUUID(), otherRoom = randomUUID();
const citingMessage = randomUUID();

// Session claims, deliberately wrong for the guest: org_members governs.
const sessionRole: Record<string, string> = { [owner]: 'owner', [member]: 'member', [guest]: 'member', [formerMember]: 'member', [outsider]: 'member' };

type PageSpec = { key: string; scope: 'org' | 'space' | 'user'; type: string; spaceId?: string; originSpaceId?: string; userId?: string; updatedFrom?: string; changedFields?: string[] };
const specs: PageSpec[] = [
  { key: 'org-plain', scope: 'org', type: 'fact' },
  { key: 'org-from-room', scope: 'org', type: 'fact', originSpaceId: guestRoom },
  { key: 'org-in-room', scope: 'org', type: 'fact', spaceId: guestRoom },
  { key: 'org-other-room', scope: 'org', type: 'fact', originSpaceId: otherRoom },
  { key: 'org-cited', scope: 'org', type: 'fact' },
  { key: 'org-own-update', scope: 'org', type: 'fact', originSpaceId: guestRoom, updatedFrom: guestRoom },
  { key: 'org-mixed', scope: 'org', type: 'fact', originSpaceId: guestRoom, updatedFrom: otherRoom },
  { key: 'org-retagged', scope: 'org', type: 'fact', originSpaceId: guestRoom, updatedFrom: otherRoom, changedFields: ['confidence'] },
  { key: 'decision-mixed', scope: 'org', type: 'decision', originSpaceId: guestRoom, updatedFrom: otherRoom },
  { key: 'space-room', scope: 'space', type: 'fact', spaceId: guestRoom },
  { key: 'space-other', scope: 'space', type: 'fact', spaceId: otherRoom },
  { key: 'guest-personal', scope: 'user', type: 'fact', userId: guest },
  { key: 'decision-org', scope: 'org', type: 'decision' },
  { key: 'decision-room', scope: 'org', type: 'decision', originSpaceId: guestRoom },
];
const pageId: Record<string, string> = Object.fromEntries(specs.map((s) => [s.key, randomUUID()]));
const title = (key: string) => `${key.toUpperCase()} ${token}`;
const slug = (key: string) => `${key}-${run}`;

const guestSees = new Set(['org-from-room', 'org-in-room', 'org-own-update', 'org-retagged', 'space-room', 'guest-personal', 'decision-room']);
const fullSees = new Set(specs.filter((s) => s.scope === 'org').map((s) => s.key));
const orgMemoryMarker = `ORGMEMORY${run}`;

let db: typeof import('../src/lib/db.js').db;
let closeDb: () => Promise<void>;
let sql: typeof import('drizzle-orm').sql;
let routes: Hono;
let seeded = false;

function rows<T = Record<string, unknown>>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? result) as T[];
}

async function call(user: string, path: string, init?: RequestInit) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: org, role: sessionRole[user], email: `${user}@guest-limits.test` } as never);
    await next();
  });
  app.route('/', routes);
  return app.request(path, init);
}

async function json(user: string, path: string) {
  const response = await call(user, path);
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json() as Promise<any>;
}

/** The fixture keys whose title appears in `payload`. */
function keysIn(payload: unknown): Set<string> {
  const text = JSON.stringify(payload);
  return new Set(specs.filter((s) => text.includes(title(s.key))).map((s) => s.key));
}

function assertOnly(actual: Set<string>, allowed: Set<string>, label: string, mustInclude: string[] = []) {
  for (const key of actual) assert.ok(allowed.has(key), `${label}: ${key} must be hidden`);
  for (const key of mustInclude) assert.ok(actual.has(key), `${label}: ${key} must be shown`);
}

before(async () => {
  if (unavailable) return;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ sql } = await import('drizzle-orm'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${org}, 'Guest limits org', ${'guest-limits-' + run})`);
  seeded = true;
  const people: Array<[string, string, boolean | null]> = [
    [owner, 'owner', true], [member, 'member', true], [guest, 'guest', true], [formerMember, 'member', false], [outsider, '', null],
  ];
  for (const [id, role, active] of people) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind) VALUES (${id}, ${`${id}@guest-limits.test`}, ${`Person ${role || 'outsider'} ${run}`}, 'human')`);
    if (active !== null) {
      await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, ${active})`);
    }
  }
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${guestRoom}, ${org}, ${'guest-room-' + run}, 'private', ${owner})`);
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${otherRoom}, ${org}, ${'other-room-' + run}, 'private', ${owner})`);
  for (const id of [owner, member, guest, formerMember, outsider]) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${guestRoom}, ${id})`);
  }
  for (const id of [owner, member]) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${otherRoom}, ${id})`);
  }
  for (const s of specs) {
    await db.execute(sql`INSERT INTO wiki_pages (id, org_id, title, slug, summary, content, type, scope, user_id, space_id, origin_space_id, created_via, is_deleted)
      VALUES (${pageId[s.key]}, ${org}, ${title(s.key)}, ${slug(s.key)}, ${title(s.key)}, ${`Body about ${token} pricing`}, ${s.type}, ${s.scope},
        ${s.userId ?? (s.scope === 'org' ? owner : owner)}, ${s.spaceId ?? null}, ${s.originSpaceId ?? null}, 'manual', false)`);
  }
  for (const s of specs.filter((spec) => spec.updatedFrom)) {
    await db.execute(sql`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by)
      VALUES (${randomUUID()}, ${org}, 'update', ${pageId[s.key]}, ${JSON.stringify({ changed_fields: s.changedFields ?? ['content'], version: 2, source_space_id: s.updatedFrom })}::jsonb, ${owner})`);
  }
  // A company page cited by a message in the guest's room: the citation alone must not show it.
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at)
    VALUES (${citingMessage}, ${org}, ${guestRoom}, ${member}, ${`citing ${token}`}, NOW(), NOW())`);
  await db.execute(sql`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id)
    VALUES (${randomUUID()}, ${org}, ${pageId['org-cited']}, 'message', ${citingMessage}, ${guestRoom})`);
  await db.execute(sql`INSERT INTO agent_memory (id, org_id, user_id, scope, key, value)
    VALUES (${randomUUID()}, ${org}, ${owner}, 'org', ${'pricing-' + run}, ${`${orgMemoryMarker} ${token} team pricing floor`})`);

  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const { decisionRoutes } = await import('../src/routes/decisions.js');
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');
  const { searchRoutes } = await import('../src/routes/search.js');
  const { knowledgeRoutes, knowledgeAggRoutes } = await import('../src/routes/knowledge.js');
  const { channelHookAdminRoutes } = await import('../src/routes/channel-hooks.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const { pinRoutes } = await import('../src/routes/pins.js');
  const { recapRoutes } = await import('../src/routes/recap.js');
  const { canvasRoutes } = await import('../src/routes/canvas.js');
  routes = new Hono();
  routes.route('/api/wiki', wikiRoutes);
  routes.route('/api/decisions', decisionRoutes);
  routes.route('/api/dashboard', dashboardRoutes);
  routes.route('/api/search', searchRoutes);
  routes.route('/api/knowledge', knowledgeAggRoutes);
  // The /api/spaces routers in the order the app mounts them, so the per-room
  // Knowledge search is reached through the same route order.
  routes.route('/api/spaces', channelHookAdminRoutes);
  routes.route('/api/spaces', spaceRoutes);
  routes.route('/api/spaces', pinRoutes);
  routes.route('/api/spaces', recapRoutes);
  routes.route('/api/spaces', canvasRoutes);
  routes.route('/api/spaces', knowledgeRoutes);
});

after(async () => {
  if (seeded) {
    for (const statement of [
      sql`DELETE FROM notifications WHERE org_id = ${org}`,
      sql`DELETE FROM job_queue WHERE org_id = ${org}`,
      sql`DELETE FROM wiki_ops_log WHERE org_id = ${org}`,
      sql`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${org})`,
      sql`DELETE FROM wiki_links WHERE org_id = ${org}`,
      sql`DELETE FROM wiki_citations WHERE org_id = ${org}`,
      sql`DELETE FROM wiki_pages WHERE org_id = ${org}`,
      sql`DELETE FROM agent_memory WHERE org_id = ${org}`,
      sql`DELETE FROM messages WHERE org_id = ${org}`,
      sql`DELETE FROM space_members WHERE space_id IN (${guestRoom}, ${otherRoom})`,
      sql`DELETE FROM spaces WHERE org_id = ${org}`,
      sql`DELETE FROM org_members WHERE org_id = ${org}`,
    ]) await db.execute(statement).catch(() => undefined);
    for (const id of [owner, member, guest, formerMember, outsider]) await db.execute(sql`DELETE FROM users WHERE id = ${id}`).catch(() => undefined);
    await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`).catch(() => undefined);
  }
  await closeDb?.();
});

async function visibleKeys(userId: string): Promise<Set<string>> {
  const { visibleWikiPageCondition } = await import('../src/lib/wiki-visibility.js');
  const { wikiPages } = await import('@deft/db/schema');
  const { and, eq } = await import('drizzle-orm');
  const found = await db.select({ id: wikiPages.id }).from(wikiPages)
    .where(and(eq(wikiPages.org_id, org), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(userId, org)));
  const ids = new Set(found.map((row) => row.id));
  return new Set(specs.filter((s) => ids.has(pageId[s.key])).map((s) => s.key));
}

test('the shared rule: a guest reads company pages only from their own rooms; owners and members read all', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const user of [owner, member]) {
    const seen = await visibleKeys(user);
    for (const key of fullSees) assert.ok(seen.has(key), `full view: ${key}`);
    assert.ok(!seen.has('guest-personal'), 'nobody else reads the guest\'s personal page');
  }
  assert.deepEqual([...await visibleKeys(guest)].sort(), [...guestSees].sort(), 'guest');
  // Fail closed: an inactive membership or none at all reads no company page, room or not.
  for (const user of [formerMember, outsider]) {
    const seen = await visibleKeys(user);
    for (const key of seen) assert.ok(specs.find((s) => s.key === key)!.scope !== 'org', `${user === outsider ? 'outsider' : 'inactive'}: ${key}`);
  }
});

test('Knowledge list, search, detail and graph hold the guest to their rooms', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const guestList = keysIn(await json(guest, `/api/wiki?limit=100`));
  assertOnly(guestList, guestSees, 'guest list', [...guestSees]);
  const guestSearch = keysIn(await json(guest, `/api/wiki?q=${token}&limit=100`));
  assertOnly(guestSearch, guestSees, 'guest search', ['org-from-room']);
  const memberSearch = keysIn(await json(member, `/api/wiki?q=${token}&limit=100`));
  for (const key of fullSees) assert.ok(memberSearch.has(key), `member search: ${key}`);

  for (const s of specs) {
    const status = (await call(guest, `/api/wiki/${slug(s.key)}`)).status;
    assert.equal(status, guestSees.has(s.key) ? 200 : 404, `guest detail ${s.key}`);
  }
  assert.equal((await call(member, `/api/wiki/${slug('org-plain')}`)).status, 200, 'member detail');

  const companyMap = keysIn(await json(guest, '/api/wiki/graph'));
  assertOnly(companyMap, guestSees, 'guest company map', ['org-from-room', 'org-in-room']);
  const roomMap = keysIn(await json(guest, `/api/wiki/graph?mode=space&space_id=${guestRoom}`));
  assertOnly(roomMap, guestSees, 'guest room map', ['org-from-room', 'space-room']);
  assert.ok(!roomMap.has('org-cited'), 'a citation from the room does not show a company page');
  const memberMap = keysIn(await json(member, '/api/wiki/graph'));
  assert.ok(memberMap.has('org-plain') && memberMap.has('org-cited'), 'member company map');
});

test('the room\'s Knowledge list and search show no company page cited from it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const roomList = keysIn(await json(guest, `/api/spaces/${guestRoom}/knowledge?limit=100`));
  assertOnly(roomList, guestSees, 'guest room list', ['space-room', 'org-from-room']);
  assert.ok(!roomList.has('org-cited'));
  assert.ok(keysIn(await json(member, `/api/spaces/${guestRoom}/knowledge?limit=100`)).has('org-cited'), 'member room list keeps cited page');

  // Reached through the /api/spaces route order.
  const search = keysIn(await json(guest, `/api/spaces/knowledge/search?q=${token}`));
  assertOnly(search, guestSees, 'guest knowledge search', ['org-from-room']);
  assert.ok(keysIn(await json(member, `/api/spaces/knowledge/search?q=${token}`)).has('org-plain'), 'member knowledge search');
});

test('decisions, Home and Ctrl K', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const guestDecisions = keysIn(await json(guest, '/api/decisions'));
  assert.deepEqual([...guestDecisions], ['decision-room'], 'guest decisions');
  const memberDecisions = keysIn(await json(member, '/api/decisions'));
  assert.ok(memberDecisions.has('decision-org') && memberDecisions.has('decision-room'), 'member decisions');

  const home = await json(guest, '/api/dashboard');
  const homeKeys = keysIn(home.recent_decisions);
  assert.ok(!homeKeys.has('decision-org'), 'guest Home decisions');
  assert.ok(homeKeys.has('decision-room'), 'guest Home keeps the decision from their room');
  assert.ok(keysIn((await json(member, '/api/dashboard')).recent_decisions).has('decision-org'), 'member Home decisions');

  const ctrlK = keysIn(await json(guest, `/api/search?q=${token}`));
  assertOnly(ctrlK, guestSees, 'guest Ctrl K');
  assert.ok(keysIn(await json(member, `/api/search?q=${token}`)).has('org-plain'), 'member Ctrl K');
});

test('retrieval and Defty recall: no company pages from elsewhere and no org memory for a guest', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { retrieveContext } = await import('../src/lib/retrieve-context.js');
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const ask = (user: string, extra: Record<string, unknown> = {}) => retrieveContext({
    query: token, org_id: org, user_id: user, types: ['wiki', 'decisions', 'memory'], limit: 50, hybrid: false, ...extra,
  });
  const guestHits = await ask(guest);
  assertOnly(keysIn(guestHits), guestSees, 'guest retrieval');
  assert.ok(!JSON.stringify(guestHits).includes(orgMemoryMarker), 'guest retrieval reads no org memory');
  const memberHits = await ask(member);
  assert.ok(keysIn(memberHits).has('org-plain'), 'member retrieval');
  assert.ok(JSON.stringify(memberHits).includes(orgMemoryMarker), 'member retrieval reads org memory');

  // An answer a guest will also read holds back org memory, and company pages and decisions from outside the
  // guest's rooms, for the member who asked.
  const shared = await ask(member, { space_id: guestRoom, readers: {
    orgId: org, conversationId: guestRoom, askerId: member, shared: true,
    readerIds: [guest, member].sort(), narrowReaderIds: [guest], agentProjectScopes: [],
  } });
  assert.ok(!JSON.stringify(shared).includes(orgMemoryMarker), 'shared answer reads no org memory');
  assertOnly(keysIn(shared), guestSees, 'shared answer', ['org-from-room', 'org-in-room', 'decision-room']);
  assert.ok(keysIn(await ask(member, { space_id: guestRoom })).has('org-plain'), 'the member alone in the room keeps company pages');

  for (const scope of ['org', undefined]) {
    const guestRecall = await executeToolCall('recall', scope ? { scope } : {}, org, guest);
    assert.ok(!JSON.stringify(guestRecall.result).includes(orgMemoryMarker), `guest recall ${scope ?? 'all'}`);
    const memberRecall = await executeToolCall('recall', scope ? { scope } : {}, org, member);
    assert.ok(JSON.stringify(memberRecall.result).includes(orgMemoryMarker), `member recall ${scope ?? 'all'}`);
  }
});

test('mention access follows the same rule', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { nativeSourceAccessSql } = await import('../src/lib/native-mention-visibility.js');
  const canOpen = async (user: string, key: string) => rows<{ ok: boolean }>(await db.execute(sql`SELECT ${nativeSourceAccessSql(
    user, sql`'wiki_page'`, sql`${pageId[key]}`, sql`${org}`)} AS ok`))[0]?.ok === true;
  for (const s of specs) {
    assert.equal(await canOpen(guest, s.key), guestSees.has(s.key), `guest mention ${s.key}`);
  }
  assert.equal(await canOpen(member, 'org-plain'), true, 'member mention');
});

test('mention search: newer company pages a guest cannot open do not crowd out one they can', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { searchNativeMentions } = await import('../src/lib/native-mentions.js');
  const word = `mentionfill${run}`;
  const reachable = randomUUID();
  await db.execute(sql`INSERT INTO wiki_pages (id, org_id, title, slug, content, type, scope, origin_space_id, created_via, updated_at)
    VALUES (${reachable}, ${org}, ${`${word} from the room`}, ${`${word}-room`}, 'x', 'fact', 'org', ${guestRoom}, 'manual', NOW() - interval '1 day')`);
  const hidden: string[] = [];
  for (let i = 0; i < 9; i++) {
    const id = randomUUID();
    hidden.push(id);
    await db.execute(sql`INSERT INTO wiki_pages (id, org_id, title, slug, content, type, scope, created_via, updated_at)
      VALUES (${id}, ${org}, ${`${word} elsewhere ${i}`}, ${`${word}-elsewhere-${i}`}, 'x', 'fact', 'org', 'manual', NOW() + ${`${i} minutes`}::interval)`);
  }
  const ids = async (user: string) => (await searchNativeMentions({ orgId: org, userId: user }, word))
    .filter((item) => item.ref.resource_type === 'wiki_page').map((item) => item.ref.resource_id);
  const forGuest = await ids(guest);
  assert.deepEqual(forGuest, [reachable], 'the guest finds the page from their room, and no other');
  const forMember = await ids(member);
  assert.equal(forMember.length, 8, 'a member gets the 8 newest');
  assert.ok(forMember.every((id) => hidden.includes(id)), 'the newest are the pages from elsewhere');
});

test('leaving the room takes the company pages from it away', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await db.execute(sql`DELETE FROM space_members WHERE space_id = ${guestRoom} AND user_id = ${guest}`);
  try {
    const seen = await visibleKeys(guest);
    assert.deepEqual([...seen], ['guest-personal'], 'only the personal page remains');
    assert.equal((await call(guest, `/api/wiki/${slug('org-from-room')}`)).status, 404);
  } finally {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${guestRoom}, ${guest})`);
  }
  assert.ok((await visibleKeys(guest)).has('org-from-room'), 'rejoining restores it');
});

test('a new company page from elsewhere does not notify a guest', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const notified = async (pageTitle: string, expected: string) => {
    const deadline = Date.now() + 5000;
    let users: string[] = [];
    do {
      users = rows<{ user_id: string }>(await db.execute(sql`SELECT user_id FROM notifications
        WHERE org_id = ${org} AND title = ${`New wiki page: ${pageTitle}`}`)).map((row) => row.user_id);
      if (users.includes(expected)) break;
      await delay(50);
    } while (Date.now() < deadline);
    return users;
  };
  const plainTitle = `Fanout plain ${run}`;
  const created = await call(member, '/api/wiki', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: plainTitle, content: 'Company-wide', type: 'fact', scope: 'org' }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const plain = await notified(plainTitle, owner);
  assert.ok(plain.includes(owner), 'owner told');
  assert.ok(!plain.includes(guest), 'guest not told of a company page from elsewhere');
});

test('the role check fails closed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { isGuestMember, isGuestRole, canWriteMemoryScope } = await import('../src/lib/guest-org-memory.js');
  const peopleSql = await import('../src/lib/people-visibility-sql.js');
  assert.equal(isGuestRole, peopleSql.isGuestRole, 'one isGuestRole for the API');
  for (const role of ['owner', 'admin', 'member']) assert.equal(isGuestRole(role), false, role);
  for (const role of ['guest', 'superintendent', '', null, undefined]) assert.equal(isGuestRole(role), true, String(role));
  assert.equal(canWriteMemoryScope('superintendent', 'org'), false);
  assert.equal(canWriteMemoryScope(undefined, 'org'), false);
  assert.equal(canWriteMemoryScope('member', 'org'), true);
  assert.equal(canWriteMemoryScope('guest', 'space'), true);
  assert.equal(await isGuestMember(org, member), false);
  assert.equal(await isGuestMember(org, owner), false);
  assert.equal(await isGuestMember(org, guest), true);
  assert.equal(await isGuestMember(org, formerMember), true, 'inactive membership');
  assert.equal(await isGuestMember(org, outsider), true, 'no membership');
});

test('knowledge list and room list bound page, offset and limit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const p1 = randomUUID(), p2 = randomUUID(), p3 = randomUUID();
  const extraIds = [p1, p2, p3];
  try {
    for (const [index, id] of extraIds.entries()) {
      await db.execute(sql`INSERT INTO wiki_pages (id, org_id, title, slug, summary, content, type, scope, user_id, space_id, origin_space_id, created_via, is_deleted, updated_at)
        VALUES (${id}, ${org}, ${`Procedure page ${index + 1} ${run}`}, ${`proc-${index + 1}-${run}`}, ${`Summary ${index + 1}`}, ${`Procedure body ${index + 1}`},
          'procedure', 'space', ${owner}, ${guestRoom}, ${guestRoom}, 'manual', false, NOW() + ${`${20 + index} minutes`}::interval)`);
    }

    const defaults = await json(member, '/api/knowledge');
    assert.equal(defaults.page, 1);
    assert.equal(defaults.limit, 50);
    assert.equal(defaults.entries.length, Math.min(defaults.total, 50));
    assert.ok(keysIn(defaults).has('org-plain'));

    const guestView = keysIn(await json(guest, '/api/knowledge?page=1&limit=50'));
    assertOnly(guestView, guestSees, 'guest Knowledge page', ['space-room', 'org-from-room']);

    const page1 = await json(member, '/api/knowledge?type=procedure&page=1&limit=2');
    assert.equal(page1.page, 1);
    assert.equal(page1.limit, 2);
    assert.equal(page1.total, 3);
    assert.deepEqual(page1.entries.map((entry: any) => entry.id), [p3, p2]);

    const page2 = await json(member, '/api/knowledge?type=procedure&page=2&limit=2');
    assert.equal(page2.page, 2);
    assert.equal(page2.limit, 2);
    assert.equal(page2.total, 3);
    assert.deepEqual(page2.entries.map((entry: any) => entry.id), [p1]);

    for (const rawPage of ['0', '-4', 'abc', '2junk', '1.5', '999999999', '999999999999999999999']) {
      const fallback = await json(member, `/api/knowledge?type=procedure&page=${rawPage}&limit=2`);
      assert.equal(fallback.page, 1, `page=${rawPage}`);
      assert.equal(fallback.limit, 2, `page=${rawPage}`);
      assert.equal(fallback.total, 3);
      assert.deepEqual(fallback.entries.map((entry: any) => entry.id), [p3, p2], `page=${rawPage}`);
    }

    for (const rawLimit of ['0', '-5', 'abc', '2junk', '1.5']) {
      const defaultLimit = await json(member, `/api/knowledge?type=procedure&limit=${rawLimit}`);
      assert.equal(defaultLimit.limit, 50, `limit=${rawLimit}`);
      assert.deepEqual(defaultLimit.entries.map((entry: any) => entry.id), [p3, p2, p1], `limit=${rawLimit}`);
    }

    for (const rawLimit of ['500', '999999999999999999999']) {
      const maxLimit = await json(member, `/api/knowledge?type=procedure&limit=${rawLimit}`);
      assert.equal(maxLimit.limit, 100, `limit=${rawLimit}`);
      assert.deepEqual(maxLimit.entries.map((entry: any) => entry.id), [p3, p2, p1], `limit=${rawLimit}`);
    }

    const roomDefault = await json(member, `/api/spaces/${guestRoom}/knowledge?type=procedure`);
    assert.deepEqual(roomDefault.entries.map((entry: any) => entry.id), [p3, p2, p1]);

    const roomTwo = await json(member, `/api/spaces/${guestRoom}/knowledge?type=procedure&limit=2`);
    assert.deepEqual(roomTwo.entries.map((entry: any) => entry.id), [p3, p2]);

    for (const rawLimit of ['0', '-5', 'abc', '2junk', '1.5', '500', '999999999999999999999']) {
      const roomBounded = await json(member, `/api/spaces/${guestRoom}/knowledge?type=procedure&limit=${rawLimit}`);
      assert.deepEqual(roomBounded.entries.map((entry: any) => entry.id), [p3, p2, p1], `room limit=${rawLimit}`);
    }

    for (const qs of ['?limit=2', '?limit=0', '?limit=abc']) {
      const denied = await call(guest, `/api/spaces/${otherRoom}/knowledge${qs}`);
      assert.equal(denied.status, 403, `unauthorized room ${qs}`);
    }
  } finally {
    for (const id of extraIds) {
      await db.execute(sql`DELETE FROM wiki_pages WHERE org_id = ${org} AND id = ${id}`);
    }
  }
});
