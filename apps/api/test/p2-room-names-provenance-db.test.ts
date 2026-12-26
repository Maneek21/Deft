import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

after(async () => {
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

type TestRole = 'owner' | 'admin' | 'member' | 'guest';

interface Viewer {
  id: string;
  org_id: string;
  role: TestRole;
  email: string;
  name: string;
}

function buildApp(
  wikiRoutes: Hono,
  knowledgeAggRoutes: Hono,
  knowledgeRoutes: Hono,
  crossReferenceRoutes: Hono,
  decisionRoutes: Hono,
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const raw = c.req.header('x-test-user');
    if (raw) {
      c.set('user', JSON.parse(raw));
    }
    await next();
  });
  app.route('/api/spaces', knowledgeRoutes);
  app.route('/api/knowledge', knowledgeAggRoutes);
  app.route('/api/wiki', wikiRoutes);
  app.route('/api', crossReferenceRoutes);
  app.route('/api/decisions', decisionRoutes);
  return app;
}

async function reqJson(app: Hono, viewer: Viewer, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {
    'x-test-user': JSON.stringify(viewer),
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await app.request(path, init);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

test('P2: wiki, knowledge, decisions, and MCP endpoints enforce D-003 readableSpaceSql on room names, provenance IDs, and counts', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');

  const [
    { wikiRoutes },
    { knowledgeAggRoutes, knowledgeRoutes },
    { crossReferenceRoutes },
    { decisionRoutes },
    { humanMemoryRecall },
    { memoryRecall },
    { platformContext },
    { executeToolCall },
  ] = await Promise.all([
    import('../src/routes/wiki.js'),
    import('../src/routes/knowledge.js'),
    import('../src/routes/cross-references.js'),
    import('../src/routes/decisions.js'),
    import('../src/lib/mcp-tools/human.js'),
    import('../src/lib/mcp-tools/memory.js'),
    import('../src/lib/mcp-tools/context.js'),
    import('../src/lib/agent-context.js'),
  ]);

  const app = buildApp(wikiRoutes, knowledgeAggRoutes, knowledgeRoutes, crossReferenceRoutes, decisionRoutes);
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();

  const run = randomUUID().slice(0, 8);
  const orgId = randomUUID();

  const privMember: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `priv-member-${run}@test.local`,
    name: `Priv Member ${run}`,
  };
  const ownerOutside: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'owner',
    email: `owner-out-${run}@test.local`,
    name: `Owner Outside ${run}`,
  };
  const memberOutside: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `member-out-${run}@test.local`,
    name: `Member Outside ${run}`,
  };
  const guest: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'guest',
    email: `guest-${run}@test.local`,
    name: `Guest Viewer ${run}`,
  };
  const privAuthor: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `priv-author-${run}@test.local`,
    name: `Hidden Private Author ${run}`,
  };
  const sharedAuthor: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `shared-author-${run}@test.local`,
    name: `Shared Public Author ${run}`,
  };
  const empUserId = randomUUID();
  const empId = randomUUID();

  const privSpaceId = randomUUID();
  const pubSpaceId = randomUUID();
  const archivedPubSpaceId = randomUUID();
  const guestSpaceId = randomUUID();

  const privRoomName = `Board Secret Room ${run}`;
  const pubRoomName = `Engineering Public Room ${run}`;
  const archivedPubRoomName = `Archived Public Room ${run}`;
  const guestRoomName = `Guest Shared Room ${run}`;

  const privMsgId = randomUUID();
  const pubMsgId = randomUUID();
  const archivedPubMsgId = randomUUID();

  const privOriginPageId = randomUUID();
  const privOriginSlug = `p2-priv-origin-${run}`;
  const privSpaceOnlyPageId = randomUUID();
  const privSpaceOnlySlug = `p2-priv-space-only-${run}`;
  const pubOriginPageId = randomUUID();
  const pubOriginSlug = `p2-pub-origin-${run}`;
  const archivedOriginPageId = randomUUID();
  const archivedOriginSlug = `p2-archived-origin-${run}`;
  const privOriginDecisionId = randomUUID();
  const privOriginDecisionSlug = `p2-priv-origin-decision-${run}`;
  const guestPrivAuthorPageId = randomUUID();
  const guestPrivAuthorSlug = `p2-guest-priv-author-${run}`;
  const guestSharedAuthorPageId = randomUUID();
  const guestSharedAuthorSlug = `p2-guest-shared-author-${run}`;
  const guestOriginDecisionId = randomUUID();
  const guestOriginDecisionSlug = `p2-guest-origin-decision-${run}`;

  try {
    await c.query(
      `INSERT INTO orgs (id, name, slug, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())`,
      [orgId, `P2 Test Org ${run}`, `p2-test-org-${run}`],
    );

    const allUsers: Array<[string, string, string, boolean, TestRole]> = [
      [privMember.id, privMember.email, privMember.name, false, 'member'],
      [ownerOutside.id, ownerOutside.email, ownerOutside.name, false, 'owner'],
      [memberOutside.id, memberOutside.email, memberOutside.name, false, 'member'],
      [guest.id, guest.email, guest.name, false, 'guest'],
      [privAuthor.id, privAuthor.email, privAuthor.name, false, 'member'],
      [sharedAuthor.id, sharedAuthor.email, sharedAuthor.name, false, 'member'],
      [empUserId, `emp-${run}@test.local`, `Agent Emp ${run}`, true, 'member'],
    ];

    for (const [id, email, name, isAgent, role] of allUsers) {
      await c.query(
        `INSERT INTO users (id, email, name, is_agent, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())`,
        [id, email, name, isAgent],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active, joined_at)
         VALUES ($1, $2, $3, $4, true, NOW())`,
        [randomUUID(), orgId, id, role],
      );
    }

    await c.query(
      `INSERT INTO agent_employees (id, org_id, user_id, created_by, name, slug, role, system_prompt, is_active, trust_level, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'custom', 'Test employee prompt', true, 'standard', NOW(), NOW())`,
      [empId, orgId, empUserId, ownerOutside.id, `Agent Emp ${run}`, `p2-emp-${run}`],
    );

    // Spaces: private, unarchived public, archived public, guest-shared private
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_archived, created_at, updated_at)
       VALUES
         ($1, $5, $6, 'private', false, NOW(), NOW()),
         ($2, $5, $7, 'public', false, NOW(), NOW()),
         ($3, $5, $8, 'public', true, NOW(), NOW()),
         ($4, $5, $9, 'private', false, NOW(), NOW())`,
      [
        privSpaceId,
        pubSpaceId,
        archivedPubSpaceId,
        guestSpaceId,
        orgId,
        privRoomName,
        pubRoomName,
        archivedPubRoomName,
        guestRoomName,
      ],
    );

    const memberships: Array<[string, string]> = [
      [privSpaceId, privMember.id],
      [privSpaceId, privAuthor.id],
      [pubSpaceId, sharedAuthor.id],
      [archivedPubSpaceId, privMember.id],
      [archivedPubSpaceId, privAuthor.id],
      [guestSpaceId, guest.id],
      [guestSpaceId, sharedAuthor.id],
    ];
    for (const [spaceId, userId] of memberships) {
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
         VALUES ($1, $2, $3, false, 'all', NOW())`,
        [randomUUID(), spaceId, userId],
      );
    }

    // Source messages in private, public, and archived public spaces
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, is_deleted, created_at, updated_at)
       VALUES
         ($1, $4, $5, $6, $7, false, NOW(), NOW()),
         ($2, $4, $8, $9, $10, false, NOW(), NOW()),
         ($3, $4, $11, $6, $12, false, NOW(), NOW())`,
      [
        privMsgId,
        pubMsgId,
        archivedPubMsgId,
        orgId,
        privSpaceId,
        privAuthor.id,
        `Confidential runway discussion ${run}`,
        pubSpaceId,
        sharedAuthor.id,
        `Public deployment checklist ${run}`,
        archivedPubSpaceId,
        `Legacy archived discussion ${run}`,
      ],
    );

    const insertWikiPage = async (opts: {
      id: string;
      scope: 'org' | 'space';
      type: 'fact' | 'decision';
      spaceId: string | null;
      originSpaceId: string | null;
      originMessageId: string | null;
      originUserId: string | null;
      userId: string | null;
      title: string;
      slug: string;
      content: string;
    }) => {
      await c.query(
        `INSERT INTO wiki_pages
           (id, org_id, scope, type, space_id, origin_space_id, origin_message_id, origin_user_id, user_id,
            title, slug, summary, content, confidence, version, is_deleted, created_at, updated_at, search_vector)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9,
            $10, $11, $12, $13, 0.9, 1, false, NOW(), NOW(),
            setweight(to_tsvector('english', $10), 'A') || setweight(to_tsvector('english', $13), 'C'))`,
        [
          opts.id,
          orgId,
          opts.scope,
          opts.type,
          opts.spaceId,
          opts.originSpaceId,
          opts.originMessageId,
          opts.originUserId,
          opts.userId,
          opts.title,
          opts.slug,
          opts.title,
          opts.content,
        ],
      );
    };

    // Guest-readable org fixtures (origin_space_id = guestSpaceId) inserted first so
    // the 4 primary org fixtures stay inside platform_context's 5-snippet recency window.
    await insertWikiPage({
      id: guestPrivAuthorPageId,
      scope: 'org',
      type: 'fact',
      spaceId: privSpaceId,
      originSpaceId: guestSpaceId,
      originMessageId: privMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Guest Room Policy Hidden Author ${run}`,
      slug: guestPrivAuthorSlug,
      content: `Guest room policy hidden author tokenguestrunway${run}`,
    });

    await insertWikiPage({
      id: guestSharedAuthorPageId,
      scope: 'org',
      type: 'fact',
      spaceId: pubSpaceId,
      originSpaceId: guestSpaceId,
      originMessageId: pubMsgId,
      originUserId: sharedAuthor.id,
      userId: sharedAuthor.id,
      title: `Guest Room Shared Author Guide ${run}`,
      slug: guestSharedAuthorSlug,
      content: `Guest room shared author guide tokenguestshared${run}`,
    });

    await insertWikiPage({
      id: guestOriginDecisionId,
      scope: 'org',
      type: 'decision',
      spaceId: privSpaceId,
      originSpaceId: guestSpaceId,
      originMessageId: privMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Guest Room Org Decision ${run}`,
      slug: guestOriginDecisionSlug,
      content: `Org decision originating in guest room ${run}`,
    });

    await insertWikiPage({
      id: privOriginPageId,
      scope: 'org',
      type: 'fact',
      spaceId: privSpaceId,
      originSpaceId: privSpaceId,
      originMessageId: privMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Quarterly Runway Policy ${run}`,
      slug: privOriginSlug,
      content: `Quarterly runway policy details tokenrunway${run}`,
    });

    await insertWikiPage({
      id: privSpaceOnlyPageId,
      scope: 'space',
      type: 'fact',
      spaceId: privSpaceId,
      originSpaceId: privSpaceId,
      originMessageId: privMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Private Space Secret Page ${run}`,
      slug: privSpaceOnlySlug,
      content: `Private room only secret content ${run}`,
    });

    await insertWikiPage({
      id: pubOriginPageId,
      scope: 'org',
      type: 'fact',
      spaceId: pubSpaceId,
      originSpaceId: pubSpaceId,
      originMessageId: pubMsgId,
      originUserId: sharedAuthor.id,
      userId: sharedAuthor.id,
      title: `Public Deploy Guide ${run}`,
      slug: pubOriginSlug,
      content: `Public deploy guide steps tokendeploy${run}`,
    });

    await insertWikiPage({
      id: archivedOriginPageId,
      scope: 'org',
      type: 'fact',
      spaceId: archivedPubSpaceId,
      originSpaceId: archivedPubSpaceId,
      originMessageId: archivedPubMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Archived Public Policy ${run}`,
      slug: archivedOriginSlug,
      content: `Archived public room policy tokenarchived${run}`,
    });

    await insertWikiPage({
      id: privOriginDecisionId,
      scope: 'org',
      type: 'decision',
      spaceId: privSpaceId,
      originSpaceId: privSpaceId,
      originMessageId: privMsgId,
      originUserId: privAuthor.id,
      userId: privAuthor.id,
      title: `Org Decision From Private ${run}`,
      slug: privOriginDecisionSlug,
      content: `Org decision extracted from secret room ${run}`,
    });

    // Citations on the org pages pointing at the private and public messages
    await c.query(
      `INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
       VALUES
         ($1, $6, $7, 'message', $8, $9, $10, 'Private excerpt', NOW()),
         ($2, $6, $11, 'message', $12, $13, $14, 'Public excerpt', NOW()),
         ($3, $6, $15, 'message', $16, $17, $10, 'Archived excerpt', NOW()),
         ($4, $6, $18, 'message', $8, $9, $10, 'Guest room private excerpt', NOW()),
         ($5, $6, $19, 'message', $12, $13, $14, 'Guest room public excerpt', NOW())`,
      [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgId,
        privOriginPageId,
        privMsgId,
        privSpaceId,
        privAuthor.id,
        pubOriginPageId,
        pubMsgId,
        pubSpaceId,
        sharedAuthor.id,
        archivedOriginPageId,
        archivedPubMsgId,
        archivedPubSpaceId,
        guestPrivAuthorPageId,
        guestSharedAuthorPageId,
      ],
    );

    // Link from org page -> private space-only page
    await c.query(
      `INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id, context, created_at)
       VALUES ($1, $2, $3, $4, 'related', NOW())`,
      [randomUUID(), orgId, privOriginPageId, privSpaceOnlyPageId],
    );
    // Links both ways between the guest-readable org page and the private
    // room's page, which the guest cannot open: the guest's link views must
    // drop both, while a member of the private room sees both.
    await c.query(
      `INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id, context, created_at)
       VALUES ($1, $3, $4, $5, 'related', NOW()), ($2, $3, $5, $4, 'related', NOW())`,
      [randomUUID(), randomUUID(), orgId, guestPrivAuthorPageId, privSpaceOnlyPageId],
    );

    // Ops log rows:
    // (a) create log embedding mixed readable public space_id + private origin_space_id/origin_space_name + private source_message_id
    // (b) contradiction between org page and hidden private page
    // (c) update log on the guest-readable org page to verify guest ops-log redaction
    const contradictionDesc = `Secret runway contradicts private board deck ${run}`;
    await c.query(
      `INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
       VALUES
         ($1, $4, 'create', $5, $7::jsonb, $8, NOW()),
         ($2, $4, 'contradiction', $5, $9::jsonb, 'system', NOW()),
         ($3, $4, 'update', $6, $7::jsonb, $8, NOW())`,
      [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgId,
        privOriginPageId,
        guestPrivAuthorPageId,
        JSON.stringify({
          source_message_id: privMsgId,
          space_id: pubSpaceId,
          space_name: pubRoomName,
          origin_space_id: privSpaceId,
          origin_space_name: privRoomName,
          title: `Quarterly Runway Policy ${run}`,
          // No text of the private room: a page with that is closed to the guest (knowledge-page-source-room-db.test.ts).
          source_space_id: privSpaceId,
          changed_fields: ['confidence'],
        }),
        privAuthor.id,
        JSON.stringify({
          issue: 'contradiction',
          page_a: { id: privOriginPageId, title: `Quarterly Runway Policy ${run}`, slug: privOriginSlug },
          page_b: { id: privSpaceOnlyPageId, title: `Private Space Secret Page ${run}`, slug: privSpaceOnlySlug },
          description: contradictionDesc,
        }),
      ],
    );

    // 1) Non-guest outsiders (ownerOutside, memberOutside) must NEVER see private room name, IDs, or hidden counts
    for (const [label, viewer] of [
      ['ownerOutside', ownerOutside],
      ['memberOutside', memberOutside],
    ] as const) {
      const listRes = await reqJson(app, viewer, 'GET', '/api/wiki?limit=50');
      assert.equal(listRes.status, 200, `${label} GET /api/wiki status`);
      assert.ok(!listRes.text.includes(privSpaceId), `${label} GET /api/wiki leaked privSpaceId`);
      assert.ok(!listRes.text.includes(privMsgId), `${label} GET /api/wiki leaked privMsgId`);
      assert.ok(!listRes.text.includes(privRoomName), `${label} GET /api/wiki leaked privRoomName`);
      assert.ok(!listRes.text.includes(archivedPubSpaceId), `${label} GET /api/wiki leaked archivedPubSpaceId`);
      assert.ok(!listRes.text.includes(archivedPubMsgId), `${label} GET /api/wiki leaked archivedPubMsgId`);
      const privPageInList = listRes.json.pages.find((p: any) => p.id === privOriginPageId);
      assert.ok(privPageInList, `${label} should still see org wiki page in GET /api/wiki`);
      assert.equal(privPageInList.space_id, null, `${label} GET /api/wiki space_id must be null`);
      assert.equal(privPageInList.origin_space_id, null, `${label} GET /api/wiki origin_space_id must be null`);
      assert.equal(privPageInList.origin_message_id, null, `${label} GET /api/wiki origin_message_id must be null`);
      assert.equal(privPageInList.link_count, 0, `${label} GET /api/wiki link_count must exclude hidden private page`);

      const graphRes = await reqJson(app, viewer, 'GET', '/api/wiki/graph');
      assert.equal(graphRes.status, 200, `${label} GET /api/wiki/graph status`);
      assert.ok(!graphRes.text.includes(privSpaceId), `${label} GET /api/wiki/graph leaked privSpaceId`);
      assert.ok(!graphRes.text.includes(privMsgId), `${label} GET /api/wiki/graph leaked privMsgId`);
      assert.ok(!graphRes.text.includes(privRoomName), `${label} GET /api/wiki/graph leaked privRoomName`);
      assert.ok(!graphRes.text.includes(archivedPubRoomName), `${label} GET /api/wiki/graph leaked archivedPubRoomName`);
      const privNode = graphRes.json.nodes.find((n: any) => n.id === privOriginPageId);
      assert.ok(privNode, `${label} should see org page node in graph`);
      assert.equal(privNode.space_id, null, `${label} graph space_id`);
      assert.equal(privNode.origin_space_id, null, `${label} graph origin_space_id`);
      assert.equal(privNode.origin_message_id, null, `${label} graph origin_message_id`);
      assert.equal(privNode.origin_space_name, null, `${label} graph origin_space_name`);
      assert.equal(privNode.citation_count, 0, `${label} graph citation_count must exclude private citations`);

      const slugRes = await reqJson(app, viewer, 'GET', `/api/wiki/${privOriginSlug}`);
      assert.equal(slugRes.status, 200, `${label} GET /api/wiki/:slug status`);
      assert.ok(!slugRes.text.includes(privSpaceId), `${label} GET /api/wiki/:slug leaked privSpaceId`);
      assert.ok(!slugRes.text.includes(privMsgId), `${label} GET /api/wiki/:slug leaked privMsgId`);
      assert.equal(slugRes.json.space_id, null, `${label} slug space_id`);
      assert.equal(slugRes.json.origin_space_id, null, `${label} slug origin_space_id`);
      assert.equal(slugRes.json.origin_message_id, null, `${label} slug origin_message_id`);
      assert.equal(slugRes.json.citations.length, 0, `${label} slug citations must exclude private citation`);
      assert.equal(slugRes.json.linked_pages.length, 0, `${label} slug linked_pages must exclude private page`);
      assert.equal(slugRes.json.backlinks.length, 0, `${label} slug backlinks must exclude private page`);

      const exportRes = await reqJson(app, viewer, 'GET', '/api/wiki/export?format=json');
      assert.equal(exportRes.status, 200, `${label} GET /api/wiki/export status`);
      assert.ok(!exportRes.text.includes(privSpaceId), `${label} export leaked privSpaceId`);
      assert.ok(!exportRes.text.includes(privMsgId), `${label} export leaked privMsgId`);
      assert.ok(!exportRes.text.includes(archivedPubSpaceId), `${label} export leaked archivedPubSpaceId`);
      const exportedPriv = exportRes.json.pages.find((p: any) => p.id === privOriginPageId);
      assert.ok(exportedPriv, `${label} export should include org page`);
      assert.equal(exportedPriv.space_id, null, `${label} export space_id`);
      assert.equal(exportedPriv.origin_space_id, null, `${label} export origin_space_id`);
      assert.equal(exportedPriv.origin_message_id, null, `${label} export origin_message_id`);

      const askRes = await reqJson(app, viewer, 'POST', '/api/wiki/ask', {
        query: `tokenrunway${run}`,
      });
      assert.equal(askRes.status, 200, `${label} POST /api/wiki/ask status`);
      assert.ok(!askRes.text.includes(privSpaceId), `${label} ask leaked privSpaceId`);
      assert.ok(!askRes.text.includes(privMsgId), `${label} ask leaked privMsgId`);
      const askSource = askRes.json.sources.find((s: any) => s.source_id === privOriginPageId);
      assert.ok(askSource, `${label} ask should find org page`);
      assert.equal(askSource.space_id, null, `${label} ask source.space_id`);
      assert.equal(askSource.origin_space_id, null, `${label} ask source.origin_space_id`);
      assert.equal(askSource.origin_message_id, null, `${label} ask source.origin_message_id`);

      const knowledgeRes = await reqJson(app, viewer, 'GET', '/api/knowledge?limit=50');
      assert.equal(knowledgeRes.status, 200, `${label} GET /api/knowledge status`);
      assert.ok(!knowledgeRes.text.includes(privSpaceId), `${label} GET /api/knowledge leaked privSpaceId`);
      assert.ok(!knowledgeRes.text.includes(privMsgId), `${label} GET /api/knowledge leaked privMsgId`);
      assert.ok(!knowledgeRes.text.includes(privRoomName), `${label} GET /api/knowledge leaked privRoomName`);
      const kEntry = knowledgeRes.json.entries.find((e: any) => e.id === privOriginPageId);
      assert.ok(kEntry, `${label} GET /api/knowledge should include org entry`);
      assert.equal(kEntry.space_id, null, `${label} knowledge space_id`);
      assert.equal(kEntry.origin_space_id, null, `${label} knowledge origin_space_id`);
      assert.equal(kEntry.origin_message_id, null, `${label} knowledge origin_message_id`);
      assert.equal(kEntry.source_space_id, null, `${label} knowledge source_space_id`);
      assert.equal(kEntry.source_message_id, null, `${label} knowledge source_message_id`);
      assert.equal(kEntry.space_name, null, `${label} knowledge space_name`);

      const searchRes = await reqJson(app, viewer, 'GET', `/api/spaces/knowledge/search?q=tokenrunway${run}`);
      assert.equal(searchRes.status, 200, `${label} GET /api/spaces/knowledge/search status`);
      assert.ok(!searchRes.text.includes(privSpaceId), `${label} knowledge/search leaked privSpaceId`);
      assert.ok(!searchRes.text.includes(privMsgId), `${label} knowledge/search leaked privMsgId`);

      const statsRes = await reqJson(app, viewer, 'GET', '/api/wiki/stats');
      assert.equal(statsRes.status, 200, `${label} GET /api/wiki/stats status`);
      assert.equal(statsRes.json.total_links, 0, `${label} wiki/stats total_links must exclude links to hidden pages`);

      const decListRes = await reqJson(app, viewer, 'GET', '/api/decisions');
      assert.equal(decListRes.status, 200, `${label} GET /api/decisions status`);
      assert.ok(!decListRes.text.includes(privSpaceId), `${label} GET /api/decisions leaked privSpaceId`);
      const decRow = decListRes.json.decisions.find((d: any) => d.id === privOriginDecisionId);
      assert.ok(decRow, `${label} should see org decision`);
      assert.equal(decRow.space_id, null, `${label} decision space_id must be null`);

      const decProbeRes = await reqJson(app, viewer, 'GET', `/api/decisions?space_id=${privSpaceId}`);
      assert.equal(decProbeRes.status, 200, `${label} GET /api/decisions?space_id probe status`);
      assert.equal(decProbeRes.json.decisions.length, 0, `${label} GET /api/decisions?space_id=<priv> must not act as existence oracle`);

      const decSingleRes = await reqJson(app, viewer, 'GET', `/api/decisions/${privOriginDecisionId}`);
      assert.equal(decSingleRes.status, 200, `${label} GET /api/decisions/:id status`);
      assert.equal(decSingleRes.json.space_id, null, `${label} single decision space_id must be null`);

      // Human MCP wiki_search / memory_recall parity
      const mcpRes = await humanMemoryRecall(
        { query: `tokenrunway${run}` },
        { org_id: orgId, user_id: viewer.id, role: viewer.role, scopes: ['read:wiki'] } as any,
      );
      const mcpText = mcpRes.content.map((p: any) => p.text ?? '').join('\n');
      assert.ok(!mcpText.includes(privSpaceId), `${label} MCP wiki_search leaked privSpaceId`);
      assert.ok(!mcpText.includes(privMsgId), `${label} MCP wiki_search leaked privMsgId`);

      // Defty search_knowledge must not leak private room name via re-fetched space_id
      const deftyKnowledge = await executeToolCall('search_knowledge', { query: `tokenrunway${run}` }, orgId, viewer.id);
      const deftyText = JSON.stringify(deftyKnowledge.result);
      assert.ok(!deftyText.includes(privRoomName), `${label} Defty search_knowledge leaked privRoomName`);
      assert.ok(!deftyText.includes(privSpaceId), `${label} Defty search_knowledge leaked privSpaceId`);

      // Wiki ops log, contradictions, and doctor must redact private source_message_id and hide contradictions referencing hidden pages
      const logRes = await reqJson(app, viewer, 'GET', '/api/wiki/log');
      assert.equal(logRes.status, 200, `${label} GET /api/wiki/log status`);
      assert.ok(!logRes.text.includes(privMsgId), `${label} GET /api/wiki/log leaked privMsgId`);
      assert.ok(!logRes.text.includes(privSpaceId), `${label} GET /api/wiki/log leaked privSpaceId`);
      assert.ok(!logRes.text.includes(privRoomName), `${label} GET /api/wiki/log leaked privRoomName`);
      assert.ok(!logRes.text.includes(privSpaceOnlyPageId), `${label} GET /api/wiki/log leaked hidden contradiction page_b`);
      assert.ok(!logRes.text.includes(contradictionDesc), `${label} GET /api/wiki/log leaked hidden contradiction description`);
      const createLog = logRes.json.entries.find((e: any) => e.operation === 'create');
      assert.ok(createLog, `${label} should see org page create log entry`);
      assert.equal(createLog.details.source_message_id, null, `${label} log source_message_id must be null`);
      assert.equal(createLog.details.origin_space_id, null, `${label} log origin_space_id must be null`);
      assert.equal(createLog.details.origin_space_name, null, `${label} log origin_space_name must be null`);
      assert.equal(createLog.details.space_id, pubSpaceId, `${label} log readable public space_id preserved`);
      assert.equal(createLog.details.space_name, pubRoomName, `${label} log readable public space_name preserved`);

      const contraRes = await reqJson(app, viewer, 'GET', '/api/wiki/contradictions');
      assert.equal(contraRes.status, 200, `${label} GET /api/wiki/contradictions status`);
      assert.equal(contraRes.json.contradictions.length, 0, `${label} contradictions must hide pairs referencing hidden page_b`);

      const doctorRes = await reqJson(app, viewer, 'GET', '/api/wiki/doctor');
      assert.equal(doctorRes.status, 200, `${label} GET /api/wiki/doctor status`);
      assert.equal(doctorRes.json.summary.contradictions, 0, `${label} doctor contradiction count must hide hidden page_b`);
      assert.equal(doctorRes.json.issues.contradictions.length, 0, `${label} doctor contradictions list must hide hidden page_b`);
    }

    // Employee MCP memory_recall outside private space must also not leak privSpaceId / privMsgId
    const empRecall = await memoryRecall(
      { caller_employee_slug: `p2-emp-${run}`, query: `tokenrunway${run}` },
      {
        org_id: orgId,
        employee_id: empId,
        employee_slug: `p2-emp-${run}`,
        trust_level: 'standard',
      } as any,
    );
    const empText = empRecall.content.map((p: any) => p.text ?? '').join('\n');
    assert.ok(!empText.includes(privSpaceId), 'employee MCP memory_recall leaked privSpaceId');
    assert.ok(!empText.includes(privMsgId), 'employee MCP memory_recall leaked privMsgId');

    // Cached MCP platform_context must re-project provenance immediately after room membership is revoked
    const empMembershipId = randomUUID();
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES ($1, $2, $3, false, 'all', NOW())`,
      [empMembershipId, privSpaceId, empUserId],
    );
    const empCtx = {
      org_id: orgId,
      employee_id: empId,
      employee_slug: `p2-emp-${run}`,
      trust_level: 'standard' as const,
    } as any;
    const warmCtx = await platformContext({ caller_employee_slug: `p2-emp-${run}` }, empCtx);
    const warmPayload = JSON.parse(warmCtx.content[0]!.text);
    const warmPrivSnippet = warmPayload.relevant_wiki_snippets.find((s: any) => s.slug === privOriginSlug);
    assert.ok(warmPrivSnippet, 'employee inside private space should see org snippet');
    assert.equal(warmPrivSnippet.origin_space_id, privSpaceId, 'employee inside private space should see origin_space_id');
    // Revoke membership and immediately re-query cached platform_context
    await c.query(`DELETE FROM space_members WHERE id = $1`, [empMembershipId]);
    const cachedCtx = await platformContext({ caller_employee_slug: `p2-emp-${run}` }, empCtx);
    const cachedText = cachedCtx.content.map((p: any) => p.text ?? '').join('\n');
    assert.ok(!cachedText.includes(privSpaceId), 'cached platform_context leaked revoked privSpaceId');
    assert.ok(!cachedText.includes(privMsgId), 'cached platform_context leaked revoked privMsgId');

    // 2) Guest-specific checks:
    //    - Unrelated org pages (from private, archived, or unjoined public rooms) stay hidden
    //    - Guest-readable org pages (origin_space_id = guestSpaceId) still redact unreadable rooms, messages, citations, and non-shared authors
    //    - Guest cannot see hidden author (privAuthor), CAN see shared author (sharedAuthor)
    {
      const listGuest = await reqJson(app, guest, 'GET', '/api/wiki?limit=50');
      assert.equal(listGuest.status, 200, 'guest GET /api/wiki status');
      for (const secret of [privSpaceId, privMsgId, privRoomName, archivedPubSpaceId, archivedPubMsgId, pubSpaceId, pubMsgId, pubRoomName]) {
        assert.ok(!listGuest.text.includes(secret), `guest GET /api/wiki leaked ${secret}`);
      }
      for (const hiddenId of [privOriginPageId, pubOriginPageId, archivedOriginPageId]) {
        assert.equal(listGuest.json.pages.find((p: any) => p.id === hiddenId), undefined, `guest must not see unrelated org page ${hiddenId}`);
      }
      const guestPageInList = listGuest.json.pages.find((p: any) => p.id === guestPrivAuthorPageId);
      assert.ok(guestPageInList, 'guest should see org page originating in shared room');
      assert.equal(guestPageInList.space_id, null, 'guest GET /api/wiki space_id must be null');
      assert.equal(guestPageInList.origin_space_id, guestSpaceId, 'guest GET /api/wiki origin_space_id preserved for shared room');
      assert.equal(guestPageInList.origin_message_id, null, 'guest GET /api/wiki origin_message_id must be null');
      assert.equal(guestPageInList.link_count, 0, 'guest GET /api/wiki link_count must exclude hidden pages');

      // The same page's links are real: a member of the private room sees both.
      const listPrivForGuestPage = await reqJson(app, privMember, 'GET', '/api/wiki?limit=50');
      assert.equal(listPrivForGuestPage.status, 200);
      assert.equal(
        listPrivForGuestPage.json.pages.find((p: any) => p.id === guestPrivAuthorPageId)?.link_count, 2,
        'private-room member sees both links of the guest-readable page',
      );
      const privSlugForGuestPage = await reqJson(app, privMember, 'GET', `/api/wiki/${guestPrivAuthorSlug}`);
      assert.equal(privSlugForGuestPage.status, 200);
      assert.equal(privSlugForGuestPage.json.linked_pages.length, 1, 'private-room member sees the outgoing link');
      assert.equal(privSlugForGuestPage.json.backlinks.length, 1, 'private-room member sees the incoming link');

      assert.equal((await reqJson(app, guest, 'GET', `/api/wiki/${privOriginSlug}`)).status, 404, 'guest cannot open unrelated private-origin org page');
      assert.equal((await reqJson(app, guest, 'GET', `/api/wiki/${pubOriginSlug}`)).status, 404, 'guest cannot open unrelated public-origin org page');

      const guestSlugRes = await reqJson(app, guest, 'GET', `/api/wiki/${guestPrivAuthorSlug}`);
      assert.equal(guestSlugRes.status, 200, 'guest GET /api/wiki/:slug status for shared-room org page');
      assert.ok(!guestSlugRes.text.includes(privSpaceId), 'guest slug leaked privSpaceId');
      assert.ok(!guestSlugRes.text.includes(privMsgId), 'guest slug leaked privMsgId');
      assert.equal(guestSlugRes.json.space_id, null);
      assert.equal(guestSlugRes.json.origin_space_id, guestSpaceId);
      assert.equal(guestSlugRes.json.origin_message_id, null);
      assert.equal(guestSlugRes.json.citations.length, 0, 'guest slug citations must exclude private citation');
      assert.equal(guestSlugRes.json.linked_pages.length, 0, 'guest slug linked_pages must exclude the private room page');
      assert.equal(guestSlugRes.json.backlinks.length, 0, 'guest slug backlinks must exclude the private room page');
      assert.ok(!guestSlugRes.text.includes(privSpaceOnlyPageId), 'guest slug leaked the private room page');

      const exportGuest = await reqJson(app, guest, 'GET', '/api/wiki/export?format=json');
      assert.equal(exportGuest.status, 200, 'guest GET /api/wiki/export status');
      assert.ok(!exportGuest.text.includes(privSpaceId));
      assert.ok(!exportGuest.text.includes(privMsgId));
      assert.ok(!exportGuest.text.includes(archivedPubSpaceId));
      assert.equal(exportGuest.json.pages.find((p: any) => p.id === privOriginPageId), undefined);
      const exportedGuest = exportGuest.json.pages.find((p: any) => p.id === guestPrivAuthorPageId);
      assert.ok(exportedGuest);
      assert.equal(exportedGuest.space_id, null);
      assert.equal(exportedGuest.origin_space_id, guestSpaceId);
      assert.equal(exportedGuest.origin_message_id, null);

      const askGuest = await reqJson(app, guest, 'POST', '/api/wiki/ask', { query: `tokenguestrunway${run}` });
      assert.equal(askGuest.status, 200);
      assert.ok(!askGuest.text.includes(privSpaceId));
      assert.ok(!askGuest.text.includes(privMsgId));
      const askSource = askGuest.json.sources.find((s: any) => s.source_id === guestPrivAuthorPageId);
      assert.ok(askSource, 'guest ask should find shared-room org page');
      assert.equal(askSource.space_id, null);
      assert.equal(askSource.origin_space_id, guestSpaceId);
      assert.equal(askSource.origin_message_id, null);

      const decGuest = await reqJson(app, guest, 'GET', '/api/decisions');
      assert.equal(decGuest.status, 200);
      assert.ok(!decGuest.text.includes(privSpaceId));
      assert.equal(decGuest.json.decisions.find((d: any) => d.id === privOriginDecisionId), undefined, 'guest must not see unrelated org decision');
      const decGuestRow = decGuest.json.decisions.find((d: any) => d.id === guestOriginDecisionId);
      assert.ok(decGuestRow, 'guest should see shared-room org decision');
      assert.equal(decGuestRow.space_id, null);
      assert.equal((await reqJson(app, guest, 'GET', `/api/decisions/${privOriginDecisionId}`)).status, 404);
      const decGuestSingle = await reqJson(app, guest, 'GET', `/api/decisions/${guestOriginDecisionId}`);
      assert.equal(decGuestSingle.status, 200);
      assert.equal(decGuestSingle.json.space_id, null);

      const decGuestProbe = await reqJson(app, guest, 'GET', `/api/decisions?space_id=${privSpaceId}`);
      assert.equal(decGuestProbe.status, 200);
      assert.equal(decGuestProbe.json.decisions.length, 0);

      const kGuest = await reqJson(app, guest, 'GET', '/api/knowledge?limit=50');
      assert.equal(kGuest.status, 200);
      assert.ok(!kGuest.text.includes(privSpaceId), 'guest GET /api/knowledge leaked privSpaceId');
      assert.ok(!kGuest.text.includes(privMsgId), 'guest GET /api/knowledge leaked privMsgId');
      assert.ok(!kGuest.text.includes(privRoomName), 'guest GET /api/knowledge leaked privRoomName');
      assert.ok(!kGuest.text.includes(pubSpaceId), 'guest GET /api/knowledge leaked unjoined pubSpaceId');
      assert.ok(!kGuest.text.includes(pubMsgId), 'guest GET /api/knowledge leaked unjoined pubMsgId');
      assert.ok(!kGuest.text.includes(pubRoomName), 'guest GET /api/knowledge leaked unjoined pubRoomName');
      assert.ok(!kGuest.text.includes(privAuthor.name), 'guest GET /api/knowledge leaked hidden author_name');
      assert.ok(!kGuest.text.includes(privAuthor.id), 'guest GET /api/knowledge leaked hidden origin_user_id');

      assert.equal(kGuest.json.entries.find((e: any) => e.id === privOriginPageId), undefined);
      assert.equal(kGuest.json.entries.find((e: any) => e.id === pubOriginPageId), undefined);

      const guestPrivEntry = kGuest.json.entries.find((e: any) => e.id === guestPrivAuthorPageId);
      assert.ok(guestPrivEntry, 'guest should see shared-room org page with hidden author');
      assert.equal(guestPrivEntry.space_id, null);
      assert.equal(guestPrivEntry.origin_space_id, guestSpaceId);
      assert.equal(guestPrivEntry.origin_message_id, null);
      assert.equal(guestPrivEntry.source_space_id, null);
      assert.equal(guestPrivEntry.source_message_id, null);
      assert.equal(guestPrivEntry.space_name, null);
      assert.equal(guestPrivEntry.author_name, null, 'guest must not see hidden author_name');
      assert.equal(guestPrivEntry.origin_user_id, null, 'guest must not see hidden origin_user_id');

      const guestPubEntry = kGuest.json.entries.find((e: any) => e.id === guestSharedAuthorPageId);
      assert.ok(guestPubEntry, 'guest should see shared-room org page with shared author');
      assert.equal(guestPubEntry.space_id, null, 'guest must not see unjoined public space_id');
      assert.equal(guestPubEntry.origin_space_id, guestSpaceId, 'guest origin_space_id preserved for shared room');
      assert.equal(guestPubEntry.origin_message_id, null, 'guest must not see unjoined public origin_message_id');
      assert.equal(guestPubEntry.source_space_id, null, 'guest must not see unjoined public source_space_id');
      assert.equal(guestPubEntry.source_message_id, null, 'guest must not see unjoined public source_message_id');
      assert.equal(guestPubEntry.space_name, null, 'guest must not see unjoined public space_name');
      assert.equal(guestPubEntry.author_name, sharedAuthor.name, 'guest should still see shared author_name');

      const graphGuest = await reqJson(app, guest, 'GET', '/api/wiki/graph');
      assert.equal(graphGuest.status, 200);
      assert.ok(!graphGuest.text.includes(privSpaceId));
      assert.ok(!graphGuest.text.includes(privRoomName));
      assert.ok(!graphGuest.text.includes(pubRoomName));
      assert.ok(!graphGuest.text.includes(archivedPubRoomName));
      assert.equal(graphGuest.json.nodes.find((n: any) => n.id === privOriginPageId), undefined);
      assert.equal(graphGuest.json.nodes.find((n: any) => n.id === pubOriginPageId), undefined);
      const guestPubNode = graphGuest.json.nodes.find((n: any) => n.id === guestSharedAuthorPageId);
      assert.ok(guestPubNode);
      assert.equal(guestPubNode.space_id, null);
      assert.equal(guestPubNode.origin_space_id, guestSpaceId);
      assert.equal(guestPubNode.origin_space_name, guestRoomName);
      assert.equal(guestPubNode.citation_count, 0, 'guest citation_count must exclude unjoined public room citation');

      const logGuest = await reqJson(app, guest, 'GET', '/api/wiki/log');
      assert.equal(logGuest.status, 200);
      assert.ok(!logGuest.text.includes(privMsgId));
      assert.ok(!logGuest.text.includes(privSpaceId));
      assert.ok(!logGuest.text.includes(privRoomName));
      assert.ok(!logGuest.text.includes(pubSpaceId));
      assert.ok(!logGuest.text.includes(pubRoomName));
      assert.ok(!logGuest.text.includes(privSpaceOnlyPageId));
      assert.ok(!logGuest.text.includes(contradictionDesc));
      const guestUpdateLog = logGuest.json.entries.find((e: any) => e.page_id === guestPrivAuthorPageId && e.operation === 'update');
      assert.ok(guestUpdateLog, 'guest should see ops log for shared-room org page');
      assert.equal(guestUpdateLog.details.source_message_id, null);
      assert.equal(guestUpdateLog.details.source_space_id, null);
      assert.equal(guestUpdateLog.details.origin_space_id, null);
      assert.equal(guestUpdateLog.details.origin_space_name, null);
      assert.equal(guestUpdateLog.details.space_id, null, 'guest log unjoined public space_id must be null');
      assert.equal(guestUpdateLog.details.space_name, null, 'guest log unjoined public space_name must be null');

      const guestSearch = await reqJson(app, guest, 'GET', `/api/spaces/knowledge/search?q=tokenguestrunway${run}`);
      assert.equal(guestSearch.status, 200);
      assert.ok(!guestSearch.text.includes(privSpaceId));
      assert.ok(!guestSearch.text.includes(privMsgId));

      const guestStats = await reqJson(app, guest, 'GET', '/api/wiki/stats');
      assert.equal(guestStats.status, 200);
      assert.equal(guestStats.json.total_links, 0);

      const guestContra = await reqJson(app, guest, 'GET', '/api/wiki/contradictions');
      assert.equal(guestContra.status, 200);
      assert.equal(guestContra.json.contradictions.length, 0);

      const guestDoctor = await reqJson(app, guest, 'GET', '/api/wiki/doctor');
      assert.equal(guestDoctor.status, 200);
      assert.equal(guestDoctor.json.summary.contradictions, 0);
      assert.equal(guestDoctor.json.issues.contradictions.length, 0);

      const guestMcp = await humanMemoryRecall(
        { query: `tokenguestrunway${run}` },
        { org_id: orgId, user_id: guest.id, role: guest.role, scopes: ['read:wiki'] } as any,
      );
      const guestMcpText = guestMcp.content.map((p: any) => p.text ?? '').join('\n');
      assert.ok(!guestMcpText.includes(privSpaceId));
      assert.ok(!guestMcpText.includes(privMsgId));

      const guestDefty = await executeToolCall('search_knowledge', { query: `tokenguestrunway${run}` }, orgId, guest.id);
      const guestDeftyText = JSON.stringify(guestDefty.result);
      assert.ok(!guestDeftyText.includes(privRoomName));
      assert.ok(!guestDeftyText.includes(privSpaceId));
    }

    // 3) Positive path: unjoined non-guest (memberOutside) DOES see unarchived public room provenance (D-003)
    {
      const graphMem = await reqJson(app, memberOutside, 'GET', '/api/wiki/graph');
      assert.equal(graphMem.status, 200);
      const pubNode = graphMem.json.nodes.find((n: any) => n.id === pubOriginPageId);
      assert.ok(pubNode);
      assert.equal(pubNode.space_id, pubSpaceId, 'unjoined member should see unarchived public space_id');
      assert.equal(pubNode.origin_space_id, pubSpaceId, 'unjoined member should see unarchived public origin_space_id');
      assert.equal(pubNode.origin_message_id, pubMsgId, 'unjoined member should see unarchived public origin_message_id');
      assert.equal(pubNode.origin_space_name, pubRoomName, 'unjoined member should see unarchived public origin_space_name');
      assert.equal(pubNode.citation_count, 1, 'unjoined member should see unarchived public citation_count');

      const archivedNode = graphMem.json.nodes.find((n: any) => n.id === archivedOriginPageId);
      assert.ok(archivedNode);
      assert.equal(archivedNode.origin_space_name, null, 'unjoined member must NOT see archived public origin_space_name');
      assert.equal(archivedNode.origin_space_id, null, 'unjoined member must NOT see archived public origin_space_id');
      assert.equal(archivedNode.citation_count, 0, 'unjoined member must NOT count archived public citations');

      const kMem = await reqJson(app, memberOutside, 'GET', '/api/knowledge?limit=50');
      assert.equal(kMem.status, 200);
      const kPub = kMem.json.entries.find((e: any) => e.id === pubOriginPageId);
      assert.equal(kPub.space_id, pubSpaceId);
      assert.equal(kPub.origin_space_id, pubSpaceId);
      assert.equal(kPub.origin_message_id, pubMsgId);
      assert.equal(kPub.source_space_id, pubSpaceId);
      assert.equal(kPub.source_message_id, pubMsgId);
      assert.equal(kPub.space_name, pubRoomName);
    }

    // 4) Positive path: member of private room & archived public room DOES see full provenance, room names, and counts
    {
      const listPriv = await reqJson(app, privMember, 'GET', '/api/wiki?limit=50');
      assert.equal(listPriv.status, 200);
      const privPage = listPriv.json.pages.find((p: any) => p.id === privOriginPageId);
      assert.equal(privPage.space_id, privSpaceId);
      assert.equal(privPage.origin_space_id, privSpaceId);
      assert.equal(privPage.origin_message_id, privMsgId);
      assert.equal(privPage.link_count, 1);

      const graphPriv = await reqJson(app, privMember, 'GET', '/api/wiki/graph');
      assert.equal(graphPriv.status, 200);
      const privNode = graphPriv.json.nodes.find((n: any) => n.id === privOriginPageId);
      assert.equal(privNode.origin_space_name, privRoomName);
      assert.equal(privNode.citation_count, 1);
      const archivedNode = graphPriv.json.nodes.find((n: any) => n.id === archivedOriginPageId);
      assert.equal(archivedNode.origin_space_name, archivedPubRoomName);
      assert.equal(archivedNode.citation_count, 1);

      const kPriv = await reqJson(app, privMember, 'GET', '/api/knowledge?limit=50');
      assert.equal(kPriv.status, 200);
      const kPrivEntry = kPriv.json.entries.find((e: any) => e.id === privOriginPageId);
      assert.equal(kPrivEntry.space_id, privSpaceId);
      assert.equal(kPrivEntry.origin_space_id, privSpaceId);
      assert.equal(kPrivEntry.origin_message_id, privMsgId);
      assert.equal(kPrivEntry.source_space_id, privSpaceId);
      assert.equal(kPrivEntry.source_message_id, privMsgId);
      assert.equal(kPrivEntry.space_name, privRoomName);
      assert.equal(kPrivEntry.author_name, privAuthor.name);

      const statsPriv = await reqJson(app, privMember, 'GET', '/api/wiki/stats');
      assert.equal(statsPriv.status, 200);
      assert.equal(statsPriv.json.total_links, 3);

      const deftyPriv = await executeToolCall('search_knowledge', { query: `tokenrunway${run}` }, orgId, privMember.id);
      const deftyPrivHit = (deftyPriv.result as any[]).find((k) => k.id === privOriginPageId);
      assert.ok(deftyPrivHit, 'privMember Defty search_knowledge should find org page');
      assert.equal(deftyPrivHit.space, privRoomName, 'privMember Defty search_knowledge should see private room name');

      const logPriv = await reqJson(app, privMember, 'GET', '/api/wiki/log');
      assert.equal(logPriv.status, 200);
      const createLogPriv = logPriv.json.entries.find((e: any) => e.operation === 'create');
      assert.equal(createLogPriv.details.source_message_id, privMsgId, 'privMember should see private log source_message_id');

      const contraPriv = await reqJson(app, privMember, 'GET', '/api/wiki/contradictions');
      assert.equal(contraPriv.status, 200);
      assert.equal(contraPriv.json.contradictions.length, 1, 'privMember should see contradiction when both pages are visible');
    }
  } finally {
    await c.query(`DELETE FROM wiki_ops_log WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM wiki_links WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM wiki_citations WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[privSpaceId, pubSpaceId, archivedPubSpaceId, guestSpaceId]]);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await c.query(
      `DELETE FROM users WHERE id = ANY($1)`,
      [[privMember.id, ownerOutside.id, memberOutside.id, guest.id, privAuthor.id, sharedAuthor.id, empUserId]],
    );
    await c.end();
  }
});

test('P2 (027): cross-references resolve decision edges both ways and filter hidden/deleted decisions and restricted tasks', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');

  const [
    { wikiRoutes },
    { knowledgeAggRoutes, knowledgeRoutes },
    { crossReferenceRoutes },
    { decisionRoutes },
  ] = await Promise.all([
    import('../src/routes/wiki.js'),
    import('../src/routes/knowledge.js'),
    import('../src/routes/cross-references.js'),
    import('../src/routes/decisions.js'),
  ]);

  const app = buildApp(wikiRoutes, knowledgeAggRoutes, knowledgeRoutes, crossReferenceRoutes, decisionRoutes);
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();

  const run = randomUUID().slice(0, 8);
  const orgId = randomUUID();

  const privMember: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `cr-priv-${run}@test.local`,
    name: `CR Priv Member ${run}`,
  };
  const memberOutside: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `cr-out-${run}@test.local`,
    name: `CR Member Outside ${run}`,
  };
  const ownerOutside: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'owner',
    email: `cr-owner-${run}@test.local`,
    name: `CR Owner Outside ${run}`,
  };
  const guest: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'guest',
    email: `cr-guest-${run}@test.local`,
    name: `CR Guest ${run}`,
  };
  const sharedAuthor: Viewer = {
    id: randomUUID(),
    org_id: orgId,
    role: 'member',
    email: `cr-shared-${run}@test.local`,
    name: `CR Shared Author ${run}`,
  };

  const privSpaceId = randomUUID();
  const guestSpaceId = randomUUID();
  const openProjectId = randomUUID();
  const restrictedProjectId = randomUUID();
  const visibleTaskId = randomUUID();
  const restrictedTaskId = randomUUID();

  const visibleDecisionId = randomUUID();
  const hiddenDecisionId = randomUUID();
  const deletedDecisionId = randomUUID();

  try {
    await c.query(
      `INSERT INTO orgs (id, name, slug, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())`,
      [orgId, `P2 CR Org ${run}`, `p2-cr-org-${run}`],
    );

    for (const v of [privMember, memberOutside, ownerOutside, guest, sharedAuthor]) {
      await c.query(
        `INSERT INTO users (id, email, name, is_agent, created_at, updated_at)
         VALUES ($1, $2, $3, false, NOW(), NOW())`,
        [v.id, v.email, v.name],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active, joined_at)
         VALUES ($1, $2, $3, $4, true, NOW())`,
        [randomUUID(), orgId, v.id, v.role],
      );
    }

    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_archived, created_at, updated_at)
       VALUES
         ($1, $3, $4, 'private', false, NOW(), NOW()),
         ($2, $3, $5, 'private', false, NOW(), NOW())`,
      [privSpaceId, guestSpaceId, orgId, `CR Private Space ${run}`, `CR Guest Space ${run}`],
    );

    for (const [spaceId, userId] of [
      [privSpaceId, privMember.id],
      [guestSpaceId, guest.id],
      [guestSpaceId, sharedAuthor.id],
    ] as const) {
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
         VALUES ($1, $2, $3, false, 'all', NOW())`,
        [randomUUID(), spaceId, userId],
      );
    }

    // Open project (linked to guestSpace so guest can also see open tasks)
    await c.query(
      `INSERT INTO projects (id, org_id, name, prefix, is_deleted, created_at, updated_at)
       VALUES
         ($1, $3, $4, 'OPEN', false, NOW(), NOW()),
         ($2, $3, $5, 'PRIV', false, NOW(), NOW())`,
      [openProjectId, restrictedProjectId, orgId, `Open Project ${run}`, `Restricted Project ${run}`],
    );
    await c.query(
      `INSERT INTO project_spaces (id, project_id, space_id)
       VALUES
         ($1, $3, $4),
         ($2, $5, $6)`,
      [randomUUID(), randomUUID(), openProjectId, guestSpaceId, restrictedProjectId, privSpaceId],
    );

    await c.query(
      `INSERT INTO tasks (id, org_id, project_id, title, number, status, priority, created_by, metadata, is_deleted, created_at, updated_at)
       VALUES
         ($1, $3, $4, $5, 1, 'todo', 'p2', $8, '{}'::jsonb, false, NOW(), NOW()),
         ($2, $3, $6, $7, 2, 'in_progress', 'p1', $9, '{"visibility":"restricted"}'::jsonb, false, NOW(), NOW())`,
      [
        visibleTaskId,
        restrictedTaskId,
        orgId,
        openProjectId,
        `Visible Task ${run}`,
        restrictedProjectId,
        `Restricted Task ${run}`,
        sharedAuthor.id,
        privMember.id,
      ],
    );

    // Three decisions: org-visible (originating in guestSpaceId so guests also read it), private-space hidden, soft-deleted
    await c.query(
      `INSERT INTO wiki_pages
         (id, org_id, scope, type, space_id, origin_space_id, title, slug, content, confidence, version, is_deleted, created_at, updated_at)
       VALUES
         ($1, $4, 'org', 'decision', NULL, $15, $5, $6, $7, 0.9, 1, false, NOW(), NOW()),
         ($2, $4, 'space', 'decision', $8, NULL, $9, $10, $11, 0.9, 1, false, NOW(), NOW()),
         ($3, $4, 'org', 'decision', NULL, NULL, $12, $13, $14, 0.9, 1, true, NOW(), NOW())`,
      [
        visibleDecisionId,
        hiddenDecisionId,
        deletedDecisionId,
        orgId,
        `Adopt Postgres Queue ${run}`,
        `adopt-postgres-queue-${run}`,
        `We decided to standardize on postgres queue ${run}`,
        privSpaceId,
        `Secret Acquisition Decision ${run}`,
        `secret-acquisition-decision-${run}`,
        `Confidential M&A decision body ${run}`,
        `Deleted Decision ${run}`,
        `deleted-decision-${run}`,
        `Deleted decision body ${run}`,
        guestSpaceId,
      ],
    );

    const secretContext = `SECRET-DENORMALIZED-CONTEXT-${run}`;
    await c.query(
      `INSERT INTO cross_references (id, org_id, source_type, source_id, target_type, target_id, context, created_by, created_at, updated_at)
       VALUES
         ($1, $5, 'decision', $6, 'task', $9, $11, $12, NOW(), NOW()),
         ($2, $5, 'decision', $7, 'task', $9, $11, $13, NOW(), NOW()),
         ($3, $5, 'decision', $8, 'task', $9, $11, $13, NOW(), NOW()),
         ($4, $5, 'decision', $6, 'task', $10, $11, $13, NOW(), NOW())`,
      [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        orgId,
        visibleDecisionId,
        hiddenDecisionId,
        deletedDecisionId,
        visibleTaskId,
        restrictedTaskId,
        secretContext,
        privMember.id,
        sharedAuthor.id,
      ],
    );

    // Direction 1: GET /api/tasks/:taskId/references
    for (const [label, viewer] of [
      ['memberOutside', memberOutside],
      ['ownerOutside', ownerOutside],
      ['guest', guest],
    ] as const) {
      const res = await reqJson(app, viewer, 'GET', `/api/tasks/${visibleTaskId}/references`);
      assert.equal(res.status, 200, `${label} task references status`);
      assert.ok(!res.text.includes(secretContext), `${label} task references leaked denormalized context`);
      assert.ok(!res.text.includes(hiddenDecisionId), `${label} task references leaked hiddenDecisionId`);
      assert.ok(!res.text.includes(`Secret Acquisition Decision ${run}`), `${label} leaked hidden decision title`);
      assert.ok(!res.text.includes(deletedDecisionId), `${label} leaked deleted decision`);

      const decRefs = res.json.references.filter((r: any) => r.source_type === 'decision');
      assert.equal(decRefs.length, 1, `${label} should see exactly 1 visible decision reference`);
      assert.equal(decRefs[0].source_id, visibleDecisionId);
      assert.equal(decRefs[0].context, null);
      assert.equal(decRefs[0].decision_title, `Adopt Postgres Queue ${run}`);
      assert.equal(decRefs[0].decision_slug, `adopt-postgres-queue-${run}`);
      if (label === 'guest') {
        // created_by is privMember (no shared room with guest) -> hidden
        assert.equal(decRefs[0].author_name, null, 'guest must not see non-shared decision ref author');
      } else {
        assert.equal(decRefs[0].author_name, privMember.name);
      }
    }

    // privMember sees BOTH visibleDecision and hiddenDecision (still not deletedDecision)
    {
      const res = await reqJson(app, privMember, 'GET', `/api/tasks/${visibleTaskId}/references`);
      assert.equal(res.status, 200);
      assert.ok(!res.text.includes(secretContext));
      const decIds = res.json.references
        .filter((r: any) => r.source_type === 'decision')
        .map((r: any) => r.source_id);
      assert.deepEqual(decIds.sort(), [visibleDecisionId, hiddenDecisionId].sort());
    }

    // Direction 2: GET /api/decisions/:decisionId/references
    {
      const memRes = await reqJson(app, memberOutside, 'GET', `/api/decisions/${visibleDecisionId}/references`);
      assert.equal(memRes.status, 200);
      assert.ok(!memRes.text.includes(secretContext));
      assert.ok(!memRes.text.includes(restrictedTaskId), 'memberOutside must not see restricted task via decision refs');
      assert.equal(memRes.json.references.length, 1);
      assert.equal(memRes.json.references[0].target_id, visibleTaskId);
      assert.equal(memRes.json.references[0].context, null);

      const privRes = await reqJson(app, privMember, 'GET', `/api/decisions/${visibleDecisionId}/references`);
      assert.equal(privRes.status, 200);
      const taskIds = privRes.json.references.map((r: any) => r.target_id);
      assert.deepEqual(taskIds.sort(), [visibleTaskId, restrictedTaskId].sort());

      for (const [label, viewer] of [
        ['memberOutside', memberOutside],
        ['ownerOutside', ownerOutside],
        ['guest', guest],
      ] as const) {
        const hiddenRes = await reqJson(app, viewer, 'GET', `/api/decisions/${hiddenDecisionId}/references`);
        assert.equal(hiddenRes.status, 404, `${label} must get 404 on hidden decision references`);
      }

      const privHiddenRes = await reqJson(app, privMember, 'GET', `/api/decisions/${hiddenDecisionId}/references`);
      assert.equal(privHiddenRes.status, 200);
      assert.equal(privHiddenRes.json.references.length, 1);
      assert.equal(privHiddenRes.json.references[0].target_id, visibleTaskId);

      const deletedRes = await reqJson(app, privMember, 'GET', `/api/decisions/${deletedDecisionId}/references`);
      assert.equal(deletedRes.status, 404, 'deleted decision references must return 404');
    }
  } finally {
    await c.query(`DELETE FROM cross_references WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM project_spaces WHERE project_id = ANY($1)`, [[openProjectId, restrictedProjectId]]);
    await c.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[privSpaceId, guestSpaceId]]);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await c.query(
      `DELETE FROM users WHERE id = ANY($1)`,
      [[privMember.id, memberOutside.id, ownerOutside.id, guest.id, sharedAuthor.id]],
    );
    await c.end();
  }
});

test('P2 (SPEED1): 50-entry page preserves identical D-003 guarded values with uncorrelated readable-spaces subplan and lateral citation join', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');

  const [
    { wikiRoutes },
    { knowledgeAggRoutes, knowledgeRoutes },
    { crossReferenceRoutes },
    { decisionRoutes },
  ] = await Promise.all([
    import('../src/routes/wiki.js'),
    import('../src/routes/knowledge.js'),
    import('../src/routes/cross-references.js'),
    import('../src/routes/decisions.js'),
  ]);

  const app = buildApp(wikiRoutes, knowledgeAggRoutes, knowledgeRoutes, crossReferenceRoutes, decisionRoutes);
  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();

  const run = randomUUID().slice(0, 8);
  const orgId = randomUUID();
  const privMember: Viewer = { id: randomUUID(), org_id: orgId, role: 'member', email: `p50-priv-${run}@test.local`, name: `P50 Priv ${run}` };
  const ownerOutside: Viewer = { id: randomUUID(), org_id: orgId, role: 'owner', email: `p50-own-${run}@test.local`, name: `P50 Owner ${run}` };
  const memberOutside: Viewer = { id: randomUUID(), org_id: orgId, role: 'member', email: `p50-mem-${run}@test.local`, name: `P50 Member ${run}` };
  const guest: Viewer = { id: randomUUID(), org_id: orgId, role: 'guest', email: `p50-guest-${run}@test.local`, name: `P50 Guest ${run}` };

  const privSpaceId = randomUUID();
  const pubSpaceId = randomUUID();
  const archivedPubSpaceId = randomUUID();
  const guestSpaceId = randomUUID();
  const privRoomName = `P50 Private Room ${run}`;
  const pubRoomName = `P50 Public Room ${run}`;
  const archivedRoomName = `P50 Archived Room ${run}`;
  const guestRoomName = `P50 Guest Room ${run}`;
  const privMsgId = randomUUID();
  const pubMsgId = randomUUID();
  const archivedMsgId = randomUUID();

  try {
    await c.query(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())`, [
      orgId, `P50 Org ${run}`, `p50-org-${run}`,
    ]);
    for (const v of [privMember, ownerOutside, memberOutside, guest]) {
      await c.query(`INSERT INTO users (id, email, name, is_agent, created_at, updated_at) VALUES ($1, $2, $3, false, NOW(), NOW())`, [
        v.id, v.email, v.name,
      ]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active, joined_at) VALUES ($1, $2, $3, $4, true, NOW())`, [
        randomUUID(), orgId, v.id, v.role,
      ]);
    }
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_archived, created_at, updated_at)
       VALUES
         ($1, $4, $5, 'private', false, NOW(), NOW()),
         ($2, $4, $6, 'public', false, NOW(), NOW()),
         ($3, $4, $7, 'public', true, NOW(), NOW())`,
      [privSpaceId, pubSpaceId, archivedPubSpaceId, orgId, privRoomName, pubRoomName, archivedRoomName],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES
         ($1, $3, $5, false, 'all', NOW()),
         ($2, $4, $5, false, 'all', NOW())`,
      [randomUUID(), randomUUID(), privSpaceId, archivedPubSpaceId, privMember.id],
    );
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, is_deleted, created_at, updated_at)
       VALUES
         ($1, $4, $5, $8, 'priv msg', false, NOW(), NOW()),
         ($2, $4, $6, $8, 'pub msg', false, NOW(), NOW()),
         ($3, $4, $7, $8, 'arch msg', false, NOW(), NOW())`,
      [privMsgId, pubMsgId, archivedMsgId, orgId, privSpaceId, pubSpaceId, archivedPubSpaceId, privMember.id],
    );

    const pageKinds = new Map<string, 'priv' | 'pub' | 'archived'>();
    for (let i = 0; i < 50; i++) {
      const id = randomUUID();
      const kind: 'priv' | 'pub' | 'archived' = i % 3 === 0 ? 'priv' : i % 3 === 1 ? 'pub' : 'archived';
      pageKinds.set(id, kind);
      const spId = kind === 'priv' ? privSpaceId : kind === 'pub' ? pubSpaceId : archivedPubSpaceId;
      const msgId = kind === 'priv' ? privMsgId : kind === 'pub' ? pubMsgId : archivedMsgId;
      await c.query(
        `INSERT INTO wiki_pages
           (id, org_id, scope, type, space_id, origin_space_id, origin_message_id, origin_user_id, user_id,
            title, slug, content, confidence, version, is_deleted, created_at, updated_at)
         VALUES
           ($1, $2, 'org', 'fact', $3, $3, $4, $5, $5, $6, $7, $8, 0.9, 1, false, NOW(), NOW())`,
        [id, orgId, spId, msgId, privMember.id, `Page ${i} ${run}`, `p50-page-${i}-${run}`, `Body ${i} ${run}`],
      );
      await c.query(
        `INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
         VALUES ($1, $2, $3, 'message', $4, $5, $6, 'excerpt', NOW())`,
        [randomUUID(), orgId, id, msgId, spId, privMember.id],
      );
    }

    // Verify 50-entry pages across GET /api/knowledge, GET /api/wiki, and GET /api/wiki/graph
    const kOut = await reqJson(app, memberOutside, 'GET', '/api/knowledge?limit=50');
    assert.equal(kOut.status, 200);
    assert.equal(kOut.json.entries.length, 50);
    assert.ok(!kOut.text.includes(privSpaceId));
    assert.ok(!kOut.text.includes(privMsgId));
    assert.ok(!kOut.text.includes(privRoomName));
    assert.ok(!kOut.text.includes(archivedPubSpaceId));
    assert.ok(!kOut.text.includes(archivedMsgId));
    assert.ok(!kOut.text.includes(archivedRoomName));
    for (const entry of kOut.json.entries) {
      const kind = pageKinds.get(entry.id);
      if (kind === 'pub') {
        assert.equal(entry.space_id, pubSpaceId);
        assert.equal(entry.origin_space_id, pubSpaceId);
        assert.equal(entry.origin_message_id, pubMsgId);
        assert.equal(entry.source_space_id, pubSpaceId);
        assert.equal(entry.source_message_id, pubMsgId);
        assert.equal(entry.space_name, pubRoomName);
      } else {
        assert.equal(entry.space_id, null);
        assert.equal(entry.origin_space_id, null);
        assert.equal(entry.origin_message_id, null);
        assert.equal(entry.source_space_id, null);
        assert.equal(entry.source_message_id, null);
        assert.equal(entry.space_name, null);
      }
    }

    const kOwner = await reqJson(app, ownerOutside, 'GET', '/api/knowledge?limit=50');
    assert.equal(kOwner.status, 200);
    assert.equal(kOwner.json.entries.length, 50);
    assert.ok(!kOwner.text.includes(privSpaceId));
    assert.ok(!kOwner.text.includes(privRoomName));

    const kGuestEmpty = await reqJson(app, guest, 'GET', '/api/knowledge?limit=50');
    assert.equal(kGuestEmpty.status, 200);
    assert.equal(kGuestEmpty.json.entries.length, 0, 'unrelated org pages must stay hidden from guest');
    for (const secret of [privSpaceId, pubSpaceId, archivedPubSpaceId, privMsgId, pubMsgId, archivedMsgId, privRoomName, pubRoomName, archivedRoomName]) {
      assert.ok(!kGuestEmpty.text.includes(secret), `guest empty GET /api/knowledge leaked ${secret}`);
    }

    const graphPriv = await reqJson(app, privMember, 'GET', '/api/wiki/graph?limit=50');
    assert.equal(graphPriv.status, 200);
    assert.equal(graphPriv.json.nodes.length, 50);
    for (const node of graphPriv.json.nodes) {
      const kind = pageKinds.get(node.id);
      const expectedSpaceId = kind === 'priv' ? privSpaceId : kind === 'pub' ? pubSpaceId : archivedPubSpaceId;
      const expectedRoomName = kind === 'priv' ? privRoomName : kind === 'pub' ? pubRoomName : archivedRoomName;
      assert.equal(node.origin_space_id, expectedSpaceId);
      assert.equal(node.origin_space_name, expectedRoomName);
      assert.equal(node.citation_count, 1);
    }

    const wikiOut = await reqJson(app, memberOutside, 'GET', '/api/wiki?limit=50');
    assert.equal(wikiOut.status, 200);
    assert.equal(wikiOut.json.pages.length, 50);
    assert.ok(!wikiOut.text.includes(privSpaceId));
    assert.ok(!wikiOut.text.includes(archivedPubSpaceId));

    // Add a guest-shared room + org page originating there so guest redaction stays exercised on readable entries
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, is_archived, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', false, NOW(), NOW())`,
      [guestSpaceId, orgId, guestRoomName],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES ($1, $2, $3, false, 'all', NOW())`,
      [randomUUID(), guestSpaceId, guest.id],
    );
    const guestPageId = randomUUID();
    await c.query(
      `INSERT INTO wiki_pages
         (id, org_id, scope, type, space_id, origin_space_id, origin_message_id, origin_user_id, user_id,
          title, slug, content, confidence, version, is_deleted, created_at, updated_at)
       VALUES
         ($1, $2, 'org', 'fact', $3, $4, $5, $6, $6, $7, $8, $9, 0.9, 1, false, NOW(), NOW())`,
      [guestPageId, orgId, privSpaceId, guestSpaceId, privMsgId, privMember.id, `Guest Page ${run}`, `p50-guest-page-${run}`, `Guest Body ${run}`],
    );
    await c.query(
      `INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
       VALUES ($1, $2, $3, 'message', $4, $5, $6, 'excerpt', NOW())`,
      [randomUUID(), orgId, guestPageId, privMsgId, privSpaceId, privMember.id],
    );

    const kGuest = await reqJson(app, guest, 'GET', '/api/knowledge?limit=50');
    assert.equal(kGuest.status, 200);
    assert.equal(kGuest.json.entries.length, 1);
    const guestEntry = kGuest.json.entries[0];
    assert.equal(guestEntry.id, guestPageId);
    assert.equal(guestEntry.space_id, null);
    assert.equal(guestEntry.origin_space_id, guestSpaceId);
    assert.equal(guestEntry.origin_message_id, null);
    assert.equal(guestEntry.source_space_id, null);
    assert.equal(guestEntry.source_message_id, null);
    assert.equal(guestEntry.space_name, null);
    assert.equal(guestEntry.author_name, null);
  } finally {
    await c.query(`DELETE FROM wiki_citations WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[privSpaceId, pubSpaceId, archivedPubSpaceId, guestSpaceId]]);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await c.query(`DELETE FROM users WHERE id = ANY($1)`, [[privMember.id, ownerOutside.id, memberOutside.id, guest.id]]);
    await c.end();
  }
});
