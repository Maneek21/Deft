/**
 * The knowledge map's lines through GET /api/wiki/graph (170): each kind, the strongest kind per pair, the tag cap,
 * `total` when the limit cuts, and privacy: a line is derived only from what the viewer can open. A deleted or purged
 * message, or a reply whose thread root is gone, gives no line; direct messages and agent chats are never named; a
 * guest gets no line from a public channel they have not joined.
 *
 * Run: pnpm --filter @deft/api test -- test/wiki-graph-edges-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { env } from '../src/lib/env.js';

const DATABASE_URL = env.DATABASE_URL;
const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';
const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const VIEWER = `wge-viewer-${RUN}`;
const INSIDER = `wge-insider-${RUN}`;
/** A guest of the org: a member of MAP_SPACE only. */
const GUEST = `wge-guest-${RUN}`;
const USERS = [VIEWER, INSIDER, GUEST];
/** Both are members: every test page is attached to it, so the channel map holds exactly them. */
const MAP_SPACE = `wge-map-${RUN}`;
/** Only INSIDER is a member. */
const HIDDEN_SPACE = `wge-hidden-${RUN}`;
const HIDDEN_NAME = `wge-secret-room-${RUN}`;
const MAP_NAME = `wge-launch-${RUN}`;
const CUT_SPACE = `wge-cut-${RUN}`;
/** Only for the `total` test, so it counts rows it made itself. */
const TOTAL_SPACE = `wge-total-${RUN}`;
/** Public, VIEWER and INSIDER joined it; GUEST did not. */
const OPEN_SPACE = `wge-open-${RUN}`;
const OPEN_NAME = `wge-open-room-${RUN}`;
const DM_SPACE = `wge-dm-${RUN}`;
const GROUP_DM_SPACE = `wge-group-${RUN}`;
const AGENT_SPACE = `wge-agent-${RUN}`;
const SPACES = [MAP_SPACE, CUT_SPACE, HIDDEN_SPACE, TOTAL_SPACE, OPEN_SPACE, DM_SPACE, GROUP_DM_SPACE, AGENT_SPACE];

const pageIds: string[] = [];
const messageIds: string[] = [];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  await withClient(async (c) => {
    for (const user of USERS) {
      await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false) ON CONFLICT (id) DO NOTHING`, [user, `${user}@test.local`]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)
        ON CONFLICT (org_id, user_id) DO NOTHING`, [ORG_ID, user, user === GUEST ? 'guest' : 'member']);
    }
    for (const [id, name, type, members] of [
      [MAP_SPACE, MAP_NAME, 'public', [VIEWER, INSIDER, GUEST]],
      [CUT_SPACE, `wge-cut-${RUN}`, 'public', [VIEWER]],
      [HIDDEN_SPACE, HIDDEN_NAME, 'private', [INSIDER]],
      [TOTAL_SPACE, `wge-total-${RUN}`, 'public', [VIEWER]],
      [OPEN_SPACE, OPEN_NAME, 'public', [VIEWER, INSIDER]],
      [DM_SPACE, `wge-dm-name-${RUN}`, 'dm', [VIEWER, INSIDER]],
      [GROUP_DM_SPACE, `wge-group-name-${RUN}`, 'group_dm', [VIEWER, INSIDER]],
      [AGENT_SPACE, `wge-agent-name-${RUN}`, 'agent_conversation', [VIEWER, INSIDER]],
    ] as const) {
      await c.query(`INSERT INTO spaces (id, org_id, name, type, is_archived) VALUES ($1, $2, $3, $4, false) ON CONFLICT (id) DO NOTHING`, [id, ORG_ID, name, type]);
      for (const user of members) {
        await c.query(`INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
          VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW()) ON CONFLICT (space_id, user_id) DO NOTHING`, [id, user]);
      }
    }
  });
});

after(async () => {
  await withClient(async (c) => {
    await c.query(`DELETE FROM wiki_ops_log WHERE page_id = ANY($1)`, [pageIds]);
    await c.query(`DELETE FROM wiki_page_versions WHERE page_id = ANY($1)`, [pageIds]);
    await c.query(`DELETE FROM wiki_links WHERE source_page_id = ANY($1) OR target_page_id = ANY($1)`, [pageIds]);
    await c.query(`DELETE FROM wiki_citations WHERE page_id = ANY($1)`, [pageIds]);
    await c.query(`DELETE FROM native_reference_states WHERE source_id = ANY($1)`, [pageIds]).catch(() => {});
    await c.query(`DELETE FROM wiki_pages WHERE id = ANY($1)`, [pageIds]);
    // Replies first: a reply points at its thread's first message.
    await c.query(`DELETE FROM messages WHERE id = ANY($1) AND parent_id IS NOT NULL`, [messageIds]);
    await c.query(`DELETE FROM messages WHERE id = ANY($1)`, [messageIds]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [SPACES]);
    await c.query(`DELETE FROM spaces WHERE id = ANY($1)`, [SPACES]);
    // Pages made in the org notify its wiki readers, these users included.
    await c.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [USERS]);
    await c.query(`DELETE FROM org_members WHERE user_id = ANY($1)`, [USERS]);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [USERS]);
  });
});

let made = 0;
async function page(input: {
  title: string;
  spaceId?: string;
  scope?: 'org' | 'space';
  content?: string;
  tags?: string[];
  originMessageId?: string | null;
  originSpaceId?: string | null;
  confidence?: number;
  deleted?: boolean;
}) {
  made += 1;
  const id = `wge-page-${RUN}-${made}`;
  await withClient((c) => c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, origin_message_id, origin_user_id, created_via,
       type, title, slug, content, confidence, tags, is_deleted, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'test', 'fact', $8, $9, $10, $11, $12, $13, NOW(), NOW())`,
    [id, ORG_ID, input.scope ?? 'org', input.spaceId ?? MAP_SPACE, input.originSpaceId ?? null, input.originMessageId ?? null, INSIDER,
      input.title, `wge-${RUN}-${made}`, input.content ?? `${input.title} body`, input.confidence ?? 1, input.tags ?? [], input.deleted ?? false],
  ));
  pageIds.push(id);
  return id;
}

async function message(spaceId: string, parentId: string | null = null, deleted = false) {
  const id = `wge-msg-${RUN}-${messageIds.length}`;
  await withClient((c) => c.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, is_pinned, is_deleted, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'source words', $5, false, $6, NOW(), NOW())`,
    [id, ORG_ID, spaceId, INSIDER, parentId, deleted],
  ));
  messageIds.push(id);
  return id;
}

async function link(source: string, target: string, context: string | null = null) {
  await withClient((c) => c.query(
    `INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id, context, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, NOW()) ON CONFLICT (source_page_id, target_page_id) DO NOTHING`,
    [ORG_ID, source, target, context],
  ));
}

async function cite(pageId: string, messageId: string, spaceId: string) {
  await withClient((c) => c.query(
    `INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, 'message', $3, $4, $5, 'cited words', NOW())`,
    [ORG_ID, pageId, messageId, spaceId, INSIDER],
  ));
}

async function as(userId: string, path: string, init?: RequestInit) {
  const role = userId === GUEST ? 'guest' : 'member';
  const { Hono } = await import('hono');
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: `${userId}@test.local`, name: userId, role } as any);
    await next();
  });
  app.route('/api/wiki', wikiRoutes);
  const res = await app.request(path, init);
  const body = await res.json() as any;
  assert.ok(res.ok, `${path}: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

const mapOf = (userId: string, space = MAP_SPACE, limit = 500) =>
  as(userId, `/api/wiki/graph?mode=space&space_id=${space}&include_org=false&limit=${limit}`);
const edgeOf = (graph: any, a: string, b: string) =>
  graph.edges.find((e: any) => (e.source === a && e.target === b) || (e.source === b && e.target === a));

test('each kind of line, the strongest per pair, the tag cap, and lines only between drawn pages', async () => {
  const linkA = await page({ title: 'Link A' });
  const linkB = await page({ title: 'Link B' });
  await link(linkA, linkB, 'stored context words');

  const mentioned = await page({ title: 'Mentioned page' });
  const mentioning = await page({ title: 'Mentioning page', content: `See [[deft:wiki_page:${mentioned}]] for the rule.` });

  const sourceMessage = await message(MAP_SPACE);
  const fromMessageA = await page({ title: 'From message A', originMessageId: sourceMessage, originSpaceId: MAP_SPACE });
  const fromMessageB = await page({ title: 'From message B', originMessageId: sourceMessage, originSpaceId: MAP_SPACE });

  const reply = await message(MAP_SPACE, sourceMessage);
  const fromReply = await page({ title: 'From reply', originMessageId: reply, originSpaceId: MAP_SPACE });

  const citedMessage = await message(MAP_SPACE);
  const citingA = await page({ title: 'Citing A' });
  const citingB = await page({ title: 'Citing B' });
  await cite(citingA, citedMessage, MAP_SPACE);
  await cite(citingB, citedMessage, MAP_SPACE);

  const rareA = await page({ title: 'Rare tag A', tags: [`rare-${RUN}`] });
  const rareB = await page({ title: 'Rare tag B', tags: [`rare-${RUN}`] });
  const common = [];
  for (let i = 0; i < 6; i++) common.push(await page({ title: `Common tag ${i}`, tags: [`common-${RUN}`] }));

  // A linked and tagged pair from the same message: the link wins.
  const strongA = await page({ title: 'Strong A', tags: [`pair-${RUN}`], originMessageId: sourceMessage, originSpaceId: MAP_SPACE });
  const strongB = await page({ title: 'Strong B', tags: [`pair-${RUN}`], originMessageId: sourceMessage, originSpaceId: MAP_SPACE });
  await link(strongB, strongA);

  // A page elsewhere is never an end of a line, whether linked or mentioned.
  const elsewhere = await page({ title: 'Elsewhere', spaceId: CUT_SPACE });
  await link(linkA, elsewhere);
  const pointsOut = await page({ title: 'Points out', content: `Also [[deft:wiki_page:${elsewhere}]].` });

  const graph = await mapOf(VIEWER);
  const ids = new Set(graph.nodes.map((n: any) => n.id));
  assert.ok(!ids.has(elsewhere));
  for (const edge of graph.edges) {
    assert.ok(ids.has(edge.source) && ids.has(edge.target), `an edge leaves the map: ${JSON.stringify(edge)}`);
    assert.equal(typeof edge.reason, 'string');
    assert.equal(edge.context, null, 'a stored context is not sent');
  }
  assert.ok(!JSON.stringify(graph).includes('stored context words'));
  assert.equal(new Set(graph.edges.map((e: any) => [e.source, e.target].sort().join('+'))).size, graph.edges.length, 'one line per pair');

  assert.equal(edgeOf(graph, linkA, linkB)?.kind, 'link');
  assert.equal(edgeOf(graph, mentioning, mentioned)?.kind, 'mention');
  assert.equal(edgeOf(graph, fromMessageA, fromMessageB)?.kind, 'same_message');
  assert.equal(edgeOf(graph, fromMessageA, fromMessageB)?.reason, `Both come from the same message in #${MAP_NAME}.`);
  // A page from a reply is joined to its thread's pages (as a star or pair by pair).
  assert.ok(graph.edges.some((e: any) => e.kind === 'same_message' && [e.source, e.target].includes(fromReply)), 'a reply joins its thread');
  assert.equal(edgeOf(graph, citingA, citingB)?.kind, 'same_source');
  assert.equal(edgeOf(graph, citingA, citingB)?.reason, `Both cite the same message in #${MAP_NAME}.`);
  assert.equal(edgeOf(graph, rareA, rareB)?.kind, 'shared_tag');
  for (const a of common) for (const b of common) if (a !== b) assert.equal(edgeOf(graph, a, b), undefined, 'a tag on six pages joins nothing');
  assert.equal(edgeOf(graph, strongA, strongB)?.kind, 'link');
  const nodeOf = (id: string) => graph.nodes.find((n: any) => n.id === id);
  assert.equal(nodeOf(fromMessageA)?.origin_message_id, sourceMessage, 'a live origin is still named');
  assert.equal(nodeOf(fromReply)?.origin_message_id, reply, 'a live reply with a live root is still named');
  assert.equal(graph.edges.filter((e: any) => [e.source, e.target].includes(pointsOut)).length, 0);
  assert.equal(graph.total, graph.nodes.length);
});

test('privacy: a hidden channel gives no line and is never named; a member of it gets both', async () => {
  const hiddenMessage = await message(HIDDEN_SPACE);
  const originA = await page({ title: 'Hidden origin A', originMessageId: hiddenMessage, originSpaceId: HIDDEN_SPACE });
  const originB = await page({ title: 'Hidden origin B', originMessageId: hiddenMessage, originSpaceId: HIDDEN_SPACE });
  const hiddenCited = await message(HIDDEN_SPACE);
  const citeA = await page({ title: 'Hidden cite A' });
  const citeB = await page({ title: 'Hidden cite B' });
  await cite(citeA, hiddenCited, HIDDEN_SPACE);
  await cite(citeB, hiddenCited, HIDDEN_SPACE);

  const outsider = await mapOf(VIEWER);
  const outsiderIds = new Set(outsider.nodes.map((n: any) => n.id));
  for (const id of [originA, originB, citeA, citeB]) assert.ok(outsiderIds.has(id), 'the pages themselves are company pages and are drawn');
  assert.equal(edgeOf(outsider, originA, originB), undefined, 'no same_message line from a message they cannot open');
  assert.equal(edgeOf(outsider, citeA, citeB), undefined, 'no same_source line from a citation they cannot open');
  for (const secret of [HIDDEN_NAME, HIDDEN_SPACE, hiddenMessage, hiddenCited]) {
    assert.ok(!JSON.stringify(outsider).includes(secret), `the map does not carry ${secret}`);
  }

  const member = await mapOf(INSIDER);
  assert.equal(edgeOf(member, originA, originB)?.kind, 'same_message');
  assert.equal(edgeOf(member, originA, originB)?.reason, `Both come from the same message in #${HIDDEN_NAME}.`);
  assert.equal(edgeOf(member, citeA, citeB)?.kind, 'same_source');
  assert.equal(edgeOf(member, citeA, citeB)?.reason, `Both cite the same message in #${HIDDEN_NAME}.`);
});

test('total counts the pages the viewer could see in this scope when the limit cuts', async () => {
  const cut: string[] = [];
  for (let i = 0; i < 27; i++) cut.push(await page({ title: `Cut ${i}`, spaceId: TOTAL_SPACE, confidence: 0.5 }));
  // A deleted page, linked both ways with a drawn one, mentioning it and mentioned by it, at the top of the order.
  const gone = await page({ title: 'Deleted page', spaceId: TOTAL_SPACE, confidence: 1, deleted: true, content: `See [[deft:wiki_page:${cut[0]}]].` });
  await link(gone, cut[0]!);
  await link(cut[1]!, gone);
  const graph = await mapOf(VIEWER, TOTAL_SPACE, 25);
  assert.equal(graph.nodes.length, 25);
  assert.equal(graph.total, 27, 'the deleted page is not counted');
  const ids = new Set(graph.nodes.map((n: any) => n.id));
  assert.ok(!ids.has(gone), 'the deleted page is not drawn');
  for (const edge of graph.edges) assert.ok(ids.has(edge.source) && ids.has(edge.target));
  // Ids are matched whole (quoted), so one id that starts another does not count.
  assert.ok(!JSON.stringify(graph).includes(JSON.stringify(gone)), 'the deleted page is in no node or line');
});

test('a deleted or purged message, or a reply whose root is gone, gives no line and no reason', async () => {
  const deleted = await message(MAP_SPACE, null, true);
  const fromDeletedA = await page({ title: 'From deleted A', originMessageId: deleted, originSpaceId: MAP_SPACE });
  const fromDeletedB = await page({ title: 'From deleted B', originMessageId: deleted, originSpaceId: MAP_SPACE });
  const citeDeletedA = await page({ title: 'Cites deleted A' });
  const citeDeletedB = await page({ title: 'Cites deleted B' });
  await cite(citeDeletedA, deleted, MAP_SPACE);
  await cite(citeDeletedB, deleted, MAP_SPACE);

  // Purged: the row is gone and the citations still hold its id. (A page's origin is cleared by its foreign key.)
  const purged = `wge-purged-${RUN}`;
  const citePurgedA = await page({ title: 'Cites purged A' });
  const citePurgedB = await page({ title: 'Cites purged B' });
  await cite(citePurgedA, purged, MAP_SPACE);
  await cite(citePurgedB, purged, MAP_SPACE);

  // Two live replies whose thread root is deleted; two whose root sits in another channel.
  const deletedRoot = await message(MAP_SPACE, null, true);
  const replyA = await message(MAP_SPACE, deletedRoot);
  const replyB = await message(MAP_SPACE, deletedRoot);
  const fromReplyA = await page({ title: 'From reply A', originMessageId: replyA, originSpaceId: MAP_SPACE });
  const fromReplyB = await page({ title: 'From reply B', originMessageId: replyB, originSpaceId: MAP_SPACE });
  const elsewhereRoot = await message(CUT_SPACE);
  const strayA = await message(MAP_SPACE, elsewhereRoot);
  const strayB = await message(MAP_SPACE, elsewhereRoot);
  const fromStrayA = await page({ title: 'From stray A', originMessageId: strayA, originSpaceId: MAP_SPACE });
  const fromStrayB = await page({ title: 'From stray B', originMessageId: strayB, originSpaceId: MAP_SPACE });

  // Two pages cite one live reply whose root is deleted; two cite one live reply whose root is in another channel.
  const citeReplyA = await page({ title: 'Cites reply A' });
  const citeReplyB = await page({ title: 'Cites reply B' });
  await cite(citeReplyA, replyA, MAP_SPACE);
  await cite(citeReplyB, replyA, MAP_SPACE);
  const citeStrayA = await page({ title: 'Cites stray A' });
  const citeStrayB = await page({ title: 'Cites stray B' });
  await cite(citeStrayA, strayA, MAP_SPACE);
  await cite(citeStrayB, strayA, MAP_SPACE);

  const graph = await mapOf(VIEWER);
  const ids = new Set(graph.nodes.map((n: any) => n.id));
  for (const [a, b] of [[fromDeletedA, fromDeletedB], [citeDeletedA, citeDeletedB],
    [citePurgedA, citePurgedB], [fromReplyA, fromReplyB], [fromStrayA, fromStrayB],
    [citeReplyA, citeReplyB], [citeStrayA, citeStrayB]]) {
    assert.ok(ids.has(a!) && ids.has(b!), 'the pages are drawn');
    assert.equal(edgeOf(graph, a!, b!), undefined, `no line between ${a} and ${b}`);
  }
  // No node, line or reason carries the id of a message that failed those checks.
  const whole = JSON.stringify(graph);
  for (const id of [deleted, deletedRoot, replyA, replyB, strayA, strayB, purged]) {
    assert.ok(!whole.includes(JSON.stringify(id)), `the map does not carry ${id}`);
  }
  const byId = new Map(graph.nodes.map((n: any) => [n.id, n]));
  for (const id of [fromDeletedA, fromDeletedB, fromReplyA, fromReplyB, fromStrayA, fromStrayB]) {
    assert.equal((byId.get(id) as any).origin_message_id, null, 'a failed origin is not named on the node');
  }
});

test('direct messages, group messages and agent chats join their pages but are never named', async () => {
  for (const [space, kind] of [[DM_SPACE, 'dm'], [GROUP_DM_SPACE, 'group'], [AGENT_SPACE, 'agent']] as const) {
    const from = await message(space);
    const a = await page({ title: `From ${kind} A`, originMessageId: from, originSpaceId: space });
    const b = await page({ title: `From ${kind} B`, originMessageId: from, originSpaceId: space });
    const cited = await message(space);
    const c = await page({ title: `Cites ${kind} C` });
    const d = await page({ title: `Cites ${kind} D` });
    await cite(c, cited, space);
    await cite(d, cited, space);
    const graph = await mapOf(VIEWER);
    assert.equal(edgeOf(graph, a, b)?.reason, 'Both come from the same chat message.');
    assert.equal(edgeOf(graph, c, d)?.reason, 'Both cite the same chat message.');
    assert.ok(!JSON.stringify(graph.edges).includes(`-name-${RUN}`), `the ${kind} chat is not named`);
  }
});

test('a guest gets no line from a public channel they have not joined, and never its name', async () => {
  const openMessage = await message(OPEN_SPACE);
  const fromOpenA = await page({ title: 'From open A', originMessageId: openMessage, originSpaceId: OPEN_SPACE });
  const fromOpenB = await page({ title: 'From open B', originMessageId: openMessage, originSpaceId: OPEN_SPACE });
  const openCited = await message(OPEN_SPACE);
  const citeOpenA = await page({ title: 'Cites open A' });
  const citeOpenB = await page({ title: 'Cites open B' });
  await cite(citeOpenA, openCited, OPEN_SPACE);
  await cite(citeOpenB, openCited, OPEN_SPACE);

  const guest = await mapOf(GUEST);
  const guestIds = new Set(guest.nodes.map((n: any) => n.id));
  for (const id of [fromOpenA, fromOpenB, citeOpenA, citeOpenB]) assert.ok(guestIds.has(id), 'company pages are drawn for the guest');
  assert.equal(edgeOf(guest, fromOpenA, fromOpenB), undefined);
  assert.equal(edgeOf(guest, citeOpenA, citeOpenB), undefined);
  for (const secret of [OPEN_NAME, openMessage, openCited]) assert.ok(!JSON.stringify(guest).includes(secret), `the guest's map does not carry ${secret}`);

  const member = await mapOf(VIEWER);
  assert.equal(edgeOf(member, fromOpenA, fromOpenB)?.reason, `Both come from the same message in #${OPEN_NAME}.`);
  assert.equal(edgeOf(member, citeOpenA, citeOpenB)?.reason, `Both cite the same message in #${OPEN_NAME}.`);
});

test('a page that mentions many people still joins the one drawn page it mentions', async () => {
  const target = await page({ title: 'Mentioned among people' });
  const people = Array.from({ length: 120 }, (_, i) => `[[deft:person:wge-person-${i}]]`).join(' ');
  const busy = await page({ title: 'Busy page', content: `${people} and [[deft:wiki_page:${target}]].` });
  const graph = await mapOf(VIEWER);
  assert.equal(edgeOf(graph, busy, target)?.kind, 'mention');
});
