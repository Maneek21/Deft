/**
 * The knowledge map's lines through GET /api/wiki/graph (170): each kind, the strongest kind per pair, the tag cap,
 * `total` when the limit cuts, and privacy: a line is derived only from what the viewer can open. Also what PATCH does
 * with related_slugs: it replaces the related pages the editor can see and keeps links to pages they cannot.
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
/** Both are members: every test page is attached to it, so the channel map holds exactly them. */
const MAP_SPACE = `wge-map-${RUN}`;
/** Only INSIDER is a member. */
const HIDDEN_SPACE = `wge-hidden-${RUN}`;
const HIDDEN_NAME = `wge-secret-room-${RUN}`;
const MAP_NAME = `wge-launch-${RUN}`;
const CUT_SPACE = `wge-cut-${RUN}`;

const pageIds: string[] = [];
const messageIds: string[] = [];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  await withClient(async (c) => {
    for (const user of [VIEWER, INSIDER]) {
      await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false) ON CONFLICT (id) DO NOTHING`, [user, `${user}@test.local`]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
        ON CONFLICT (org_id, user_id) DO NOTHING`, [ORG_ID, user]);
    }
    for (const [id, name, type, members] of [
      [MAP_SPACE, MAP_NAME, 'public', [VIEWER, INSIDER]],
      [CUT_SPACE, `wge-cut-${RUN}`, 'public', [VIEWER]],
      [HIDDEN_SPACE, HIDDEN_NAME, 'private', [INSIDER]],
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
    await c.query(`DELETE FROM messages WHERE id = ANY($1)`, [messageIds]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[MAP_SPACE, CUT_SPACE, HIDDEN_SPACE]]);
    await c.query(`DELETE FROM spaces WHERE id = ANY($1)`, [[MAP_SPACE, CUT_SPACE, HIDDEN_SPACE]]);
    // Creating and editing pages notifies the org's wiki readers, these two included.
    await c.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [[VIEWER, INSIDER]]);
    await c.query(`DELETE FROM org_members WHERE user_id = ANY($1)`, [[VIEWER, INSIDER]]);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [[VIEWER, INSIDER]]);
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
}) {
  made += 1;
  const id = `wge-page-${RUN}-${made}`;
  await withClient((c) => c.query(
    `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, origin_message_id, origin_user_id, created_via,
       type, title, slug, content, confidence, tags, is_deleted, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'test', 'fact', $8, $9, $10, $11, $12, false, NOW(), NOW())`,
    [id, ORG_ID, input.scope ?? 'org', input.spaceId ?? MAP_SPACE, input.originSpaceId ?? null, input.originMessageId ?? null, INSIDER,
      input.title, `wge-${RUN}-${made}`, input.content ?? `${input.title} body`, input.confidence ?? 1, input.tags ?? []],
  ));
  pageIds.push(id);
  return id;
}

async function message(spaceId: string, parentId: string | null = null) {
  const id = `wge-msg-${RUN}-${messageIds.length}`;
  await withClient((c) => c.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, is_pinned, is_deleted, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'source words', $5, false, false, NOW(), NOW())`,
    [id, ORG_ID, spaceId, INSIDER, parentId],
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
  const { Hono } = await import('hono');
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: `${userId}@test.local`, name: userId, role: 'member' } as any);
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
  for (let i = 0; i < 27; i++) await page({ title: `Cut ${i}`, spaceId: CUT_SPACE, confidence: 0.5 });
  const graph = await mapOf(VIEWER, CUT_SPACE, 25);
  assert.equal(graph.nodes.length, 25);
  // The 27 pages, and the one page of the first test attached here.
  assert.equal(graph.total, 28);
  const ids = new Set(graph.nodes.map((n: any) => n.id));
  for (const edge of graph.edges) assert.ok(ids.has(edge.source) && ids.has(edge.target));
});

test('PATCH related_slugs replaces the related pages the editor can see and keeps links to pages they cannot', async () => {
  const editing = await page({ title: 'Being edited' });
  const visibleOld = await page({ title: 'Visible old' });
  const visibleNew = await page({ title: 'Visible new' });
  const hidden = await page({ title: 'Hidden target', scope: 'space', spaceId: HIDDEN_SPACE });
  await link(editing, visibleOld);
  await link(editing, hidden);
  const slugOf = async (id: string) => withClient(async (c) => (await c.query(`SELECT slug FROM wiki_pages WHERE id = $1`, [id])).rows[0].slug as string);

  await as(VIEWER, `/api/wiki/${await slugOf(editing)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ related_slugs: [await slugOf(visibleNew)] }),
  });
  const targets = await withClient(async (c) => (await c.query(`SELECT target_page_id FROM wiki_links WHERE source_page_id = $1`, [editing])).rows.map((r) => r.target_page_id).sort());
  assert.deepEqual(targets, [visibleNew, hidden].sort());
  const detail = await as(VIEWER, `/api/wiki/${await slugOf(editing)}`);
  assert.deepEqual(detail.linked_pages.map((p: any) => p.title), ['Visible new']);
});
