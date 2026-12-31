/**
 * Regression tests for Knowledge & Docs bugfixes:
 * - H-18: Space Knowledge panel Edit & Delete for org-scoped and cross-space cited entries
 * - M-6: metadata.url validation on POST/PATCH /api/spaces/:spaceId/knowledge
 * - L-1.3: Pagination clamping on GET /api/knowledge and GET /api/spaces/:spaceId/knowledge
 * - L-2.6: Space-scoped GET /api/spaces/:spaceId/knowledge/search + LIKE wildcard escaping
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';

const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const ownerId = randomUUID();
const memberAOnlyId = randomUUID();
const guestId = randomUUID();
const spaceAId = randomUUID();
const spaceBId = randomUUID();
const privateSpaceId = randomUUID();

const roles: Record<string, string> = {
  [ownerId]: 'owner',
  [memberAOnlyId]: 'member',
  [guestId]: 'guest',
};

let db: typeof import('../src/lib/db.js').db;
let closeDb: () => Promise<void>;
let sql: typeof import('drizzle-orm').sql;
let app: Hono;
let seeded = false;

async function call(userId: string, method: string, path: string, body?: unknown): Promise<Response> {
  const authed = new Hono();
  authed.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      org_id: orgId,
      role: roles[userId],
      email: `${userId}@ag-bugfix-kd.test`,
      name: `User ${userId.slice(0, 6)}`,
    } as never);
    await next();
  });
  authed.route('/', app);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return authed.request(path, init);
}

before(async () => {
  if (unavailable) return;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ sql } = await import('drizzle-orm'));
  const { knowledgeRoutes, knowledgeAggRoutes } = await import('../src/routes/knowledge.js');

  app = new Hono();
  app.route('/api/spaces', knowledgeRoutes);
  app.route('/api/knowledge', knowledgeAggRoutes);

  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${orgId}, ${`AG Bugfix KD ${run}`}, ${`ag-bugfix-kd-${run}`})`);
  seeded = true;
  for (const [id, name] of [
    [ownerId, 'Owner'],
    [memberAOnlyId, 'Member A Only'],
    [guestId, 'Guest'],
  ] as const) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind) VALUES (${id}, ${`${id}@ag-bugfix-kd.test`}, ${name}, 'human')`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${orgId}, ${id}, ${roles[id]}, true)`);
  }

  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES
    (${spaceAId}, ${orgId}, ${`Space A ${run}`}, 'public', false, ${ownerId}),
    (${spaceBId}, ${orgId}, ${`Space B ${run}`}, 'private', false, ${ownerId}),
    (${privateSpaceId}, ${orgId}, ${`Private ${run}`}, 'private', false, ${ownerId})`);

  // Owner is in Space A, Space B, and Private Space.
  // Member A Only is in Space A ONLY (not Space B or Private Space).
  // Guest is in Space A ONLY.
  for (const [spaceId, userId] of [
    [spaceAId, ownerId],
    [spaceBId, ownerId],
    [privateSpaceId, ownerId],
    [spaceAId, memberAOnlyId],
    [spaceAId, guestId],
  ] as const) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
      VALUES (${randomUUID()}, ${spaceId}, ${userId}, false, 'all', NOW())`);
  }
});

after(async () => {
  if (!seeded) {
    if (closeDb) await closeDb();
    return;
  }
  await db.execute(sql`DELETE FROM job_queue WHERE name = 'embed-content' AND data->>'source_id' IN (SELECT id FROM wiki_pages WHERE org_id = ${orgId})`);
  await db.execute(sql`DELETE FROM wiki_citations WHERE org_id = ${orgId} OR page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${orgId})`);
  await db.execute(sql`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${orgId})`);
  await db.execute(sql`DELETE FROM wiki_ops_log WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM wiki_pages WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id IN (${spaceAId}, ${spaceBId}, ${privateSpaceId})`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${ownerId}, ${memberAOnlyId}, ${guestId})`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
  await closeDb();
});

async function seedMessage(spaceId: string, userId: string, content: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, is_pinned, is_deleted)
    VALUES (${id}, ${orgId}, ${spaceId}, ${userId}, ${content}, false, false)`);
  return id;
}

async function seedPage(opts: {
  scope: 'org' | 'space' | 'user';
  spaceId?: string | null;
  originSpaceId?: string | null;
  userId?: string | null;
  type?: string;
  title: string;
  content?: string;
}): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO wiki_pages
    (id, org_id, scope, space_id, origin_space_id, user_id, type, title, slug, content, confidence, is_deleted)
    VALUES (${id}, ${orgId}, ${opts.scope}, ${opts.spaceId ?? null}, ${opts.originSpaceId ?? null}, ${opts.userId ?? ownerId},
      ${opts.type ?? 'fact'}, ${opts.title}, ${`kd-${run}-${id.slice(0, 8)}`}, ${opts.content ?? 'Body text'}, 0.9, false)`);
  return id;
}

async function citeMessage(pageId: string, messageId: string, sourceSpaceId: string): Promise<void> {
  await db.execute(sql`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, source_space_id)
    VALUES (${randomUUID()}, ${orgId}, ${pageId}, 'message', ${messageId}, ${sourceSpaceId})`);
}

// ── H-18 ───────────────────────────────────────────────────────────

test('H-18: PATCH and DELETE succeed for org-scoped entries originated or cited in the space, and reject guests', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const originOrgPageId = await seedPage({
    scope: 'org',
    spaceId: null,
    originSpaceId: spaceAId,
    title: 'Org Origin Entry',
    content: 'Original org origin text',
  });

  const citingMsgId = await seedMessage(spaceAId, ownerId, 'Citing an org page');
  const citedOrgPageId = await seedPage({
    scope: 'org',
    spaceId: null,
    originSpaceId: null,
    title: 'Cited Org Entry',
    content: 'Original cited org text',
  });
  await citeMessage(citedOrgPageId, citingMsgId, spaceAId);

  // Guest cannot PATCH or DELETE org-scoped entries even when visible via origin_space_id
  const guestPatch = await call(guestId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${originOrgPageId}`, { content: 'Guest hack' });
  assert.equal(guestPatch.status, 404);
  const guestDelete = await call(guestId, 'DELETE', `/api/spaces/${spaceAId}/knowledge/${originOrgPageId}`);
  assert.equal(guestDelete.status, 404);

  // Member can PATCH and DELETE org-scoped entry originated in spaceA
  const patchOrigin = await call(memberAOnlyId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${originOrgPageId}`, {
    title: 'Org Origin Updated',
    content: 'Updated org origin text',
  });
  assert.equal(patchOrigin.status, 200, await patchOrigin.clone().text());
  const patchOriginJson = await patchOrigin.json() as any;
  assert.equal(patchOriginJson.title, 'Org Origin Updated');

  const delOrigin = await call(memberAOnlyId, 'DELETE', `/api/spaces/${spaceAId}/knowledge/${originOrgPageId}`);
  assert.equal(delOrigin.status, 200);
  // Subsequent PATCH on the soft-deleted entry returns 404
  const patchDeleted = await call(memberAOnlyId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${originOrgPageId}`, {
    title: 'Should fail after delete',
  });
  assert.equal(patchDeleted.status, 404);

  // Member can PATCH and DELETE org-scoped entry cited from spaceA
  const patchCited = await call(ownerId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${citedOrgPageId}`, {
    content: 'Updated cited org text',
  });
  assert.equal(patchCited.status, 200, await patchCited.clone().text());
  const delCited = await call(ownerId, 'DELETE', `/api/spaces/${spaceAId}/knowledge/${citedOrgPageId}`);
  assert.equal(delCited.status, 200);
});

test('H-18: cross-space cited entry allows edit/delete for members of both spaces and denies non-members of owning space', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const msgA = await seedMessage(spaceAId, ownerId, 'Referencing spaceB entry');
  const crossPageId = await seedPage({
    scope: 'space',
    spaceId: spaceBId,
    title: 'Space B Entry Cited In A',
    content: 'Private to Space B',
  });
  await citeMessage(crossPageId, msgA, spaceAId);

  // Member A Only is NOT in Space B -> must get 404 on PATCH and DELETE via Space A
  const nonMemberPatch = await call(memberAOnlyId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${crossPageId}`, { content: 'Unauthorized edit' });
  assert.equal(nonMemberPatch.status, 404);
  const nonMemberDelete = await call(memberAOnlyId, 'DELETE', `/api/spaces/${spaceAId}/knowledge/${crossPageId}`);
  assert.equal(nonMemberDelete.status, 404);

  // Owner IS in both Space A and Space B -> PATCH and DELETE via Space A succeed
  const ownerPatch = await call(ownerId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${crossPageId}`, { content: 'Updated by dual member' });
  assert.equal(ownerPatch.status, 200, await ownerPatch.clone().text());
  const ownerDelete = await call(ownerId, 'DELETE', `/api/spaces/${spaceAId}/knowledge/${crossPageId}`);
  assert.equal(ownerDelete.status, 200);
});

// ── M-6 ────────────────────────────────────────────────────────────

test('M-6: POST and PATCH /api/spaces/:spaceId/knowledge reject non-string and non-http(s) metadata.url', async (t) => {
  if (unavailable) return t.skip(unavailable);

  for (const badUrl of [123, true, { href: 'https://example.com' }, 'javascript:alert(1)', 'data:text/html,<svg/onload=alert(1)>', 'ftp://example.com/file']) {
    const res = await call(ownerId, 'POST', `/api/spaces/${spaceAId}/knowledge`, {
      type: 'resource',
      title: 'Bad URL Resource',
      content: 'Resource details',
      metadata: { url: badUrl },
    });
    assert.equal(res.status, 400, `Expected 400 for POST metadata.url=${JSON.stringify(badUrl)}`);
    const body = await res.json() as any;
    assert.equal(body.code, 'VALIDATION_ERROR');
  }

  // Valid https URL succeeds
  const created = await call(ownerId, 'POST', `/api/spaces/${spaceAId}/knowledge`, {
    type: 'resource',
    title: 'Good URL Resource',
    content: 'Valid resource',
    metadata: { url: '  https://example.com/docs  ' },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const createdJson = await created.json() as any;
  assert.equal(createdJson.metadata?.url, 'https://example.com/docs');

  // PATCH rejects invalid metadata.url
  for (const badUrl of [456, 'javascript:alert(2)']) {
    const res = await call(ownerId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${createdJson.id}`, {
      metadata: { url: badUrl },
    });
    assert.equal(res.status, 400, `Expected 400 for PATCH metadata.url=${JSON.stringify(badUrl)}`);
    const body = await res.json() as any;
    assert.equal(body.code, 'VALIDATION_ERROR');
  }

  // PATCH with empty string clears url cleanly
  const cleared = await call(ownerId, 'PATCH', `/api/spaces/${spaceAId}/knowledge/${createdJson.id}`, {
    metadata: { url: '' },
  });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  const clearedJson = await cleared.json() as any;
  assert.equal(clearedJson.metadata?.url, undefined);
});

// ── L-1.3 ──────────────────────────────────────────────────────────

test('L-1.3: GET /api/knowledge and GET /api/spaces/:spaceId/knowledge clamp invalid pagination instead of returning 500', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const cases = [
    { qs: 'page=0', expectedPage: 1, expectedLimit: 50 },
    { qs: 'page=-1', expectedPage: 1, expectedLimit: 50 },
    { qs: 'page=abc', expectedPage: 1, expectedLimit: 50 },
    { qs: 'limit=-5', expectedPage: 1, expectedLimit: 1 },
    { qs: 'limit=0', expectedPage: 1, expectedLimit: 1 },
    { qs: 'limit=abc', expectedPage: 1, expectedLimit: 50 },
    { qs: 'limit=999', expectedPage: 1, expectedLimit: 100 },
  ];

  for (const c of cases) {
    const res = await call(ownerId, 'GET', `/api/knowledge?${c.qs}`);
    assert.equal(res.status, 200, `/api/knowledge?${c.qs} should return 200, got ${res.status}`);
    const body = await res.json() as any;
    assert.equal(body.page, c.expectedPage, `/api/knowledge?${c.qs} page`);
    assert.equal(body.limit, c.expectedLimit, `/api/knowledge?${c.qs} limit`);
    assert.ok(Array.isArray(body.entries));
  }

  for (const qs of ['limit=-5', 'limit=0', 'limit=abc', 'limit=999']) {
    const res = await call(ownerId, 'GET', `/api/spaces/${spaceAId}/knowledge?${qs}`);
    assert.equal(res.status, 200, `/api/spaces/:id/knowledge?${qs} should return 200`);
    const body = await res.json() as any;
    assert.ok(Array.isArray(body.entries));
  }
});

// ── L-2.6 ──────────────────────────────────────────────────────────

test('L-2.6: GET /api/spaces/:spaceId/knowledge/search enforces space membership, scopes to space, and escapes LIKE wildcards', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const needle = `UniqueNeedle_${run}`;
  const spaceAPageId = await seedPage({
    scope: 'space',
    spaceId: spaceAId,
    title: `SpaceA ${needle}`,
    content: 'In space A with 100% literal percent',
  });
  const spaceBPageId = await seedPage({
    scope: 'space',
    spaceId: spaceBId,
    title: `SpaceB ${needle}`,
    content: 'In space B without percent sign',
  });
  const noPercentPageId = await seedPage({
    scope: 'space',
    spaceId: spaceAId,
    title: `Plain Entry ${run}`,
    content: 'No special wildcard chars here',
  });

  // Space-scoped search on spaceA returns ONLY spaceA's matching entry, NOT spaceB's
  const searchA = await call(ownerId, 'GET', `/api/spaces/${spaceAId}/knowledge/search?q=${encodeURIComponent(needle)}`);
  assert.equal(searchA.status, 200, await searchA.clone().text());
  const searchAIds = ((await searchA.json()) as any).entries.map((e: any) => e.id);
  assert.ok(searchAIds.includes(spaceAPageId), 'spaceA search must include spaceA entry');
  assert.ok(!searchAIds.includes(spaceBPageId), 'spaceA search must NOT include unrelated spaceB entry');

  // Non-member of private space gets 403 FORBIDDEN
  const forbidden = await call(memberAOnlyId, 'GET', `/api/spaces/${privateSpaceId}/knowledge/search?q=${encodeURIComponent(needle)}`);
  assert.equal(forbidden.status, 403);

  // Literal '%' does not match entries without '%'
  const wildcardA = await call(ownerId, 'GET', `/api/spaces/${spaceAId}/knowledge/search?q=%25`);
  assert.equal(wildcardA.status, 200);
  const wildcardAIds = ((await wildcardA.json()) as any).entries.map((e: any) => e.id);
  assert.ok(wildcardAIds.includes(spaceAPageId), 'literal % search should match entry containing %');
  assert.ok(!wildcardAIds.includes(noPercentPageId), 'literal % search must not act as wildcard matching all entries');

  // Legacy cross-space search endpoint also escapes '%' while staying 200
  const legacyWildcard = await call(ownerId, 'GET', '/api/spaces/knowledge/search?q=%25');
  assert.equal(legacyWildcard.status, 200);
  const legacyWildcardIds = ((await legacyWildcard.json()) as any).entries.map((e: any) => e.id);
  assert.ok(legacyWildcardIds.includes(spaceAPageId));
  assert.ok(!legacyWildcardIds.includes(noPercentPageId));
  assert.ok(!legacyWildcardIds.includes(spaceBPageId));
});
