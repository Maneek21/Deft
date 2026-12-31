/**
 * Regression tests for AG BUGFIX PR (wiki, decisions, tags):
 *   - H-8: Soft-deleted wiki page history returns 404; edited_by is masked for guests.
 *   - H-13: Document tagging (POST/DELETE /api/tags/:id/apply) requires edit role; guest DELETE checks tag visibility.
 *   - H-23: GET /api/wiki/export?format=csv neutralizes CSV formula injection (CWE-1236).
 *   - M-4: Metadata-only PATCH /api/wiki/:slug does not write premature version history rows.
 *   - M-5: wiki.ts slugify() avoids empty/reserved slugs, retries slug conflicts atomically, and enqueues embed-content.
 *   - L-1.2: GET /api/decisions validates pagination; PATCH /api/decisions/:id validates tags array.
 *   - L-1.4: GET /api/tags/:id/entities?type=... validates entity_type enum.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';

const orgId = randomUUID();
const users = {
  owner: randomUUID(),
  member: randomUUID(),
  commenter: randomUUID(),
  editor: randomUUID(),
  outsider: randomUUID(),
  guest: randomUUID(),
};
const userRoles: Record<string, 'owner' | 'admin' | 'member' | 'guest'> = {
  [users.owner]: 'owner',
  [users.member]: 'member',
  [users.commenter]: 'member',
  [users.editor]: 'member',
  [users.outsider]: 'member',
  [users.guest]: 'guest',
};

const sharedSpaceId = randomUUID();
const privateSpaceId = randomUUID();
const privateMessageId = randomUUID();
const ownerDriveId = randomUUID();
const docId = randomUUID();
const guestEditableDocId = randomUUID();
const createdPageIds: string[] = [];

let client: pg.Client | undefined;
let seeded = false;
let routes: Hono;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function call(
  actor: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: actor,
      org_id: orgId,
      role: userRoles[actor],
      email: `${actor}@example.test`,
      sid: `ag-wt-${actor}`,
    } as any);
    await next();
  });
  app.route('/', routes);

  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  let requestBody: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    requestBody = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await app.request(path, { method, headers, body: requestBody });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();

  await q('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [orgId, 'AG Wiki Tags Org', `ag-wiki-tags-${orgId}`]);
  seeded = true;

  for (const [name, id] of Object.entries(users)) {
    await q("INSERT INTO users(id, email, name, kind, is_agent) VALUES($1, $2, $3, 'human', false)", [
      id,
      `${name}-${id}@example.test`,
      name,
    ]);
    await q('INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)', [
      randomUUID(),
      orgId,
      id,
      userRoles[id],
    ]);
  }

  // Private space shared by owner + guest (member shares 0 spaces with guest)
  await q("INSERT INTO spaces(id, org_id, name, type, created_by) VALUES($1, $2, 'Guest Shared Room', 'private', $3)", [
    sharedSpaceId,
    orgId,
    users.owner,
  ]);
  for (const uid of [users.owner, users.guest]) {
    await q('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), sharedSpaceId, uid]);
  }

  // Private space for owner only (used for hidden secret tag)
  await q("INSERT INTO spaces(id, org_id, name, type, created_by) VALUES($1, $2, 'Owner Secret Room', 'private', $3)", [
    privateSpaceId,
    orgId,
    users.owner,
  ]);
  await q('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [
    randomUUID(),
    privateSpaceId,
    users.owner,
  ]);
  await q('INSERT INTO messages(id, org_id, space_id, user_id, content) VALUES($1, $2, $3, $4, $5)', [
    privateMessageId,
    orgId,
    privateSpaceId,
    users.owner,
    'Secret message for hidden tag',
  ]);

  // Personal drive for owner + two documents for H-13
  await q(
    "INSERT INTO drives(id, org_id, name, kind, owner_user_id, created_by) VALUES($1, $2, 'Owner Drive', 'personal', $3, $3)",
    [ownerDriveId, orgId, users.owner],
  );
  await q(
    "INSERT INTO drive_members(id, org_id, drive_id, principal_type, principal_id, role) VALUES($1, $2, $3, 'user', $4, 'full')",
    [randomUUID(), orgId, ownerDriveId, users.owner],
  );
  for (const [id, title] of [
    [docId, 'Read-Only Shared Doc'],
    [guestEditableDocId, 'Guest Editable Doc'],
  ] as const) {
    await q(
      `INSERT INTO documents(id, org_id, drive_id, title, content_json, created_by)
       VALUES($1, $2, $3, $4, '{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb, $5)`,
      [id, orgId, ownerDriveId, title, users.owner],
    );
  }
  for (const [principalId, role] of [
    [users.member, 'view'],
    [users.guest, 'view'],
    [users.commenter, 'comment'],
    [users.editor, 'edit'],
  ] as const) {
    await q(
      `INSERT INTO document_shares(id, org_id, document_id, principal_type, principal_id, role, shared_by)
       VALUES($1, $2, $3, 'user', $4, $5, $6)`,
      [randomUUID(), orgId, docId, principalId, role, users.owner],
    );
  }
  await q(
    `INSERT INTO document_shares(id, org_id, document_id, principal_type, principal_id, role, shared_by)
     VALUES($1, $2, $3, 'user', $4, 'edit', $5)`,
    [randomUUID(), orgId, guestEditableDocId, users.guest, users.owner],
  );

  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
  routes.route('/api/decisions', (await import('../src/routes/decisions.js')).decisionRoutes);
  routes.route('/api/tags', (await import('../src/routes/tags.js')).tagRoutes);
});

after(async () => {
  if (seeded && client) {
    if (createdPageIds.length > 0) {
      await q("DELETE FROM job_queue WHERE name = 'embed-content' AND data->>'source_id' = ANY($1::text[])", [
        createdPageIds,
      ]);
    }
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[sharedSpaceId, privateSpaceId]]);
    for (const table of [
      'entity_tags',
      'tags',
      'document_shares',
      'documents',
      'drive_members',
      'drives',
      'native_create_requests',
      'wiki_links',
      'wiki_citations',
      'wiki_ops_log',
      'wiki_pages',
      'notifications',
      'attention_deliveries',
      'attention_events',
      'attention_items',
      'messages',
      'spaces',
      'org_members',
    ]) {
      await q(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id = $1', [orgId]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(users)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('H-8: soft-deleted wiki page history returns 404 and edited_by is masked for guests', { skip }, async () => {
  const created = await call(users.owner, 'POST', '/api/wiki', {
    title: 'H8 Shared Room Page',
    content: 'Version 1 by Owner',
    type: 'fact',
    scope: 'space',
    space_id: sharedSpaceId,
  });
  assert.equal(created.status, 201, created.text);
  const slug: string = created.json.slug;
  createdPageIds.push(created.json.id);

  // Temporarily add member to sharedSpaceId, edit page to v2, then remove member so guest & member share 0 spaces.
  const tempMembershipId = randomUUID();
  await q('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [
    tempMembershipId,
    sharedSpaceId,
    users.member,
  ]);
  const patched = await call(users.member, 'PATCH', `/api/wiki/${slug}`, {
    content: 'Version 2 by Member',
  });
  assert.equal(patched.status, 200, patched.text);
  await q('DELETE FROM space_members WHERE id = $1', [tempMembershipId]);

  // While live: owner sees member's edited_by; guest sees edited_by masked to null.
  const ownerHist = await call(users.owner, 'GET', `/api/wiki/${slug}/history`);
  assert.equal(ownerHist.status, 200, ownerHist.text);
  assert.equal(ownerHist.json.versions.length, 1);
  assert.equal(ownerHist.json.versions[0].edited_by, users.member);

  const ownerV1 = await call(users.owner, 'GET', `/api/wiki/${slug}/history/1`);
  assert.equal(ownerV1.status, 200, ownerV1.text);
  assert.equal(ownerV1.json.edited_by, users.member);

  const guestHist = await call(users.guest, 'GET', `/api/wiki/${slug}/history`);
  assert.equal(guestHist.status, 200, guestHist.text);
  assert.equal(guestHist.json.versions.length, 1);
  assert.equal(guestHist.json.versions[0].edited_by, null);

  const guestV1 = await call(users.guest, 'GET', `/api/wiki/${slug}/history/1`);
  assert.equal(guestV1.status, 200, guestV1.text);
  assert.equal(guestV1.json.edited_by, null);

  // Soft-delete the page: both /history and /history/1 must return 404 for owner and guest.
  const deleted = await call(users.owner, 'DELETE', `/api/wiki/${slug}`);
  assert.equal(deleted.status, 200, deleted.text);

  for (const actor of [users.owner, users.guest]) {
    assert.equal((await call(actor, 'GET', `/api/wiki/${slug}`)).status, 404);
    assert.equal((await call(actor, 'GET', `/api/wiki/${slug}/history`)).status, 404);
    assert.equal((await call(actor, 'GET', `/api/wiki/${slug}/history/1`)).status, 404);
  }
});

test('H-13: document tag apply/remove requires edit role and guest DELETE checks tag visibility', { skip }, async () => {
  const t1Res = await call(users.owner, 'POST', '/api/tags', { name: 'doc-tag-one' });
  const t2Res = await call(users.owner, 'POST', '/api/tags', { name: 'doc-tag-two' });
  const secretRes = await call(users.owner, 'POST', '/api/tags', { name: 'secret-room-tag' });
  assert.equal(t1Res.status, 201);
  assert.equal(t2Res.status, 201);
  assert.equal(secretRes.status, 201);
  const tag1 = t1Res.json;
  const tag2 = t2Res.json;
  const secretTag = secretRes.json;

  // Apply tag1 to docId as owner, and secretTag to owner-only privateMessageId.
  assert.equal(
    (await call(users.owner, 'POST', `/api/tags/${tag1.id}/apply`, { entity_type: 'document', entity_id: docId })).status,
    200,
  );
  assert.equal(
    (
      await call(users.owner, 'POST', `/api/tags/${secretTag.id}/apply`, {
        entity_type: 'message',
        entity_id: privateMessageId,
      })
    ).status,
    200,
  );

  // Read-only ('view') member, 'comment' member, and 'view' guest get 403 on POST and DELETE apply.
  for (const actor of [users.member, users.commenter, users.guest]) {
    const postRes = await call(actor, 'POST', `/api/tags/${tag2.id}/apply`, {
      entity_type: 'document',
      entity_id: docId,
      name: tag2.name,
    });
    assert.equal(postRes.status, 403, `POST should be 403 for ${actor}: ${postRes.text}`);
    assert.equal(postRes.json.code, 'FORBIDDEN');

    const delRes = await call(actor, 'DELETE', `/api/tags/${tag1.id}/apply`, {
      entity_type: 'document',
      entity_id: docId,
    });
    assert.equal(delRes.status, 403, `DELETE should be 403 for ${actor}: ${delRes.text}`);
    assert.equal(delRes.json.code, 'FORBIDDEN');
  }

  // Outsider with no document access gets 404 (no existence oracle).
  assert.equal(
    (await call(users.outsider, 'POST', `/api/tags/${tag2.id}/apply`, { entity_type: 'document', entity_id: docId }))
      .status,
    404,
  );
  assert.equal(
    (await call(users.outsider, 'DELETE', `/api/tags/${tag1.id}/apply`, { entity_type: 'document', entity_id: docId }))
      .status,
    404,
  );

  // Read-only member can still read tags on the document.
  const readTags = await call(users.member, 'GET', `/api/tags/entity/document/${docId}`);
  assert.equal(readTags.status, 200);
  assert.deepEqual(
    readTags.json.map((t: any) => t.id),
    [tag1.id],
  );

  // Guest with edit access on guestEditableDocId cannot DELETE a hidden tag they are not told of (404).
  const hiddenDel = await call(users.guest, 'DELETE', `/api/tags/${secretTag.id}/apply`, {
    entity_type: 'document',
    entity_id: guestEditableDocId,
  });
  assert.equal(hiddenDel.status, 404, hiddenDel.text);

  // Editor ('edit') can apply and remove tags on docId.
  assert.equal(
    (await call(users.editor, 'POST', `/api/tags/${tag2.id}/apply`, { entity_type: 'document', entity_id: docId }))
      .status,
    200,
  );
  assert.equal(
    (await call(users.editor, 'DELETE', `/api/tags/${tag2.id}/apply`, { entity_type: 'document', entity_id: docId }))
      .status,
    200,
  );
});

test('H-23: GET /api/wiki/export?format=csv neutralizes CSV formula injection (CWE-1236)', { skip }, async () => {
  const created = await call(users.owner, 'POST', '/api/wiki', {
    title: '=1+1',
    summary: "  +cmd|'/C calc'!A0",
    content: '@SUM(1,2)',
    type: 'fact',
    scope: 'user',
  });
  assert.equal(created.status, 201, created.text);
  const pageId: string = created.json.id;
  createdPageIds.push(pageId);

  const createdDash = await call(users.owner, 'POST', '/api/wiki', {
    title: '-2+3',
    summary: null,
    content: '\t=HYPERLINK("https://example.test")',
    type: 'fact',
    scope: 'user',
  });
  assert.equal(createdDash.status, 201, createdDash.text);
  createdPageIds.push(createdDash.json.id);

  const exported = await call(users.owner, 'GET', '/api/wiki/export?format=csv');
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.ok(exported.text.includes('\r\n'), 'CSV uses CRLF line endings');

  const lines = exported.text.split('\r\n').filter(Boolean);
  const row1 = lines.find((line) => line.startsWith(`${pageId},`));
  assert.ok(row1, `Expected row for ${pageId} in CSV`);
  assert.ok(row1!.includes(",'=1+1,"), `title formula not neutralized: ${row1}`);
  assert.ok(row1!.includes(",'  +cmd|'/C calc'!A0,"), `summary formula not neutralized: ${row1}`);
  assert.ok(row1!.includes(',"\'@SUM(1,2)",'), `content formula not neutralized: ${row1}`);

  const row2 = lines.find((line) => line.startsWith(`${createdDash.json.id},`));
  assert.ok(row2, `Expected row for ${createdDash.json.id} in CSV`);
  assert.ok(row2!.includes(",'-2+3,"), `leading-minus title not neutralized: ${row2}`);
  assert.ok(row2!.includes(",\"'\t=HYPERLINK("), `leading-tab content not neutralized: ${row2}`);
});

test('M-4: metadata-only PATCH /api/wiki/:slug does not create premature version history', { skip }, async () => {
  const created = await call(users.owner, 'POST', '/api/wiki', {
    title: 'M4 History Test',
    content: 'V1 Content',
    summary: 'Old V1 Summary',
    type: 'fact',
    scope: 'user',
  });
  assert.equal(created.status, 201, created.text);
  const slug: string = created.json.slug;
  createdPageIds.push(created.json.id);

  // Metadata-only PATCH: version stays 1 and /history remains empty.
  const metaPatch = await call(users.owner, 'PATCH', `/api/wiki/${slug}`, {
    summary: 'Updated V1 Summary Before V2',
    confidence: 0.75,
    tags: ['meta-only'],
  });
  assert.equal(metaPatch.status, 200, metaPatch.text);

  const afterMeta = await call(users.owner, 'GET', `/api/wiki/${slug}`);
  assert.equal(afterMeta.status, 200);
  assert.equal(afterMeta.json.version, 1);
  assert.equal(afterMeta.json.summary, 'Updated V1 Summary Before V2');

  const histAfterMeta = await call(users.owner, 'GET', `/api/wiki/${slug}/history`);
  assert.equal(histAfterMeta.status, 200);
  assert.deepEqual(histAfterMeta.json.versions, []);

  // Content PATCH: bumps to version 2 and snapshots v1 with the updated summary.
  const contentPatch = await call(users.owner, 'PATCH', `/api/wiki/${slug}`, {
    content: 'V2 Content',
    summary: 'V2 Summary',
  });
  assert.equal(contentPatch.status, 200, contentPatch.text);

  const afterContent = await call(users.owner, 'GET', `/api/wiki/${slug}`);
  assert.equal(afterContent.json.version, 2);

  const v1 = await call(users.owner, 'GET', `/api/wiki/${slug}/history/1`);
  assert.equal(v1.status, 200, v1.text);
  assert.equal(v1.json.summary, 'Updated V1 Summary Before V2');
  assert.equal(v1.json.content, 'V1 Content');
});

test('M-5: non-ASCII & reserved slugs are reachable, concurrent creates succeed, and embed-content is enqueued', { skip }, async () => {
  const jp = await call(users.owner, 'POST', '/api/wiki', {
    title: '日本語',
    content: 'Japanese page',
    type: 'fact',
    scope: 'user',
  });
  assert.equal(jp.status, 201, jp.text);
  assert.equal(jp.json.slug, 'page');
  createdPageIds.push(jp.json.id);
  const jpRead = await call(users.owner, 'GET', `/api/wiki/${jp.json.slug}`);
  assert.equal(jpRead.status, 200);
  assert.equal(jpRead.json.id, jp.json.id);

  const kr = await call(users.owner, 'POST', '/api/wiki', {
    title: '한국어',
    content: 'Korean page',
    type: 'fact',
    scope: 'user',
  });
  assert.equal(kr.status, 201, kr.text);
  assert.match(kr.json.slug, /^page-[a-f0-9]{8}$/);
  createdPageIds.push(kr.json.id);
  assert.equal((await call(users.owner, 'GET', `/api/wiki/${kr.json.slug}`)).json.id, kr.json.id);

  // Reserved static route names are disambiguated so GET /api/wiki/:slug returns the page, not the static handler.
  for (const title of ['Stats', 'Graph', 'Export', 'Log', 'Doctor', 'Ask', 'Contradictions', 'By Id']) {
    const res = await call(users.owner, 'POST', '/api/wiki', {
      title,
      content: `Content for ${title}`,
      type: 'concept',
      scope: 'user',
    });
    assert.equal(res.status, 201, `${title}: ${res.text}`);
    createdPageIds.push(res.json.id);
    assert.notEqual(res.json.slug, title.toLowerCase().replace(/\s+/g, '-'));
    const fetched = await call(users.owner, 'GET', `/api/wiki/${res.json.slug}`);
    assert.equal(fetched.status, 200, `${title} read failed`);
    assert.equal(fetched.json.id, res.json.id, `${title} hit static handler instead of page`);
  }

  // Concurrent creates with identical title both succeed with distinct slugs.
  const [c1, c2] = await Promise.all([
    call(users.owner, 'POST', '/api/wiki', {
      title: 'Concurrent Same Title',
      content: 'Body 1',
      type: 'fact',
      scope: 'user',
    }),
    call(users.owner, 'POST', '/api/wiki', {
      title: 'Concurrent Same Title',
      content: 'Body 2',
      type: 'fact',
      scope: 'user',
    }),
  ]);
  assert.equal(c1.status, 201, c1.text);
  assert.equal(c2.status, 201, c2.text);
  assert.notEqual(c1.json.slug, c2.json.slug);
  createdPageIds.push(c1.json.id, c2.json.id);

  // Embed-content enqueued on POST (once, not on idempotent replay) and on text-changing PATCH.
  const idemKey = `m5-idem-${randomUUID()}`;
  const payload = {
    title: 'Embed Queue Check',
    content: 'Initial text',
    type: 'fact',
    scope: 'user',
  };
  const first = await call(users.owner, 'POST', '/api/wiki', payload, { 'Idempotency-Key': idemKey });
  assert.equal(first.status, 201, first.text);
  const pageId: string = first.json.id;
  createdPageIds.push(pageId);
  const replay = await call(users.owner, 'POST', '/api/wiki', payload, { 'Idempotency-Key': idemKey });
  assert.equal(replay.status, 201, replay.text);
  assert.equal(replay.json.id, pageId);

  const countEmbedJobs = async () =>
    Number(
      (
        await q("SELECT count(*)::int AS n FROM job_queue WHERE name = 'embed-content' AND data->>'source_id' = $1", [
          pageId,
        ])
      ).rows[0].n,
    );

  assert.equal(await countEmbedJobs(), 1, 'POST should enqueue 1 embed-content job (replay must not duplicate)');

  // Tags-only PATCH should not enqueue embed-content.
  assert.equal((await call(users.owner, 'PATCH', `/api/wiki/${first.json.slug}`, { tags: ['only-tag'] })).status, 200);
  assert.equal(await countEmbedJobs(), 1, 'tags-only PATCH should not enqueue embed-content');

  // Content PATCH should enqueue embed-content.
  assert.equal(
    (await call(users.owner, 'PATCH', `/api/wiki/${first.json.slug}`, { content: 'Updated text' })).status,
    200,
  );
  assert.equal(await countEmbedJobs(), 2, 'content PATCH should enqueue embed-content');
});

test('L-1.2: GET /api/decisions validates pagination and PATCH /api/decisions/:id validates tags array', { skip }, async () => {
  for (const qs of ['page=0', 'page=-1', 'page=abc', 'limit=0', 'limit=-5', 'limit=101']) {
    const res = await call(users.owner, 'GET', `/api/decisions?${qs}`);
    assert.equal(res.status, 400, `Expected 400 for ?${qs}, got ${res.status}: ${res.text}`);
    assert.equal(res.json.code, 'VALIDATION_ERROR');
  }

  const okList = await call(users.owner, 'GET', '/api/decisions?page=1&limit=10');
  assert.equal(okList.status, 200, okList.text);

  const created = await call(users.owner, 'POST', '/api/wiki', {
    title: 'Use strict validation on decisions',
    content: 'Validate tags array and pagination params.',
    type: 'decision',
    scope: 'org',
    tags: ['arch'],
  });
  assert.equal(created.status, 201, created.text);
  const decisionId: string = created.json.id;
  createdPageIds.push(decisionId);

  for (const badBody of [{ tags: 'urgent' }, { tags: 123 }, 'null', { is_reversed: 'yes' }, { tags: [''] }]) {
    const res = await call(users.owner, 'PATCH', `/api/decisions/${decisionId}`, badBody);
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badBody)}, got ${res.status}: ${res.text}`);
    assert.equal(res.json.code, 'VALIDATION_ERROR');
  }

  // Tags must remain untouched (no char-array corruption).
  const unchanged = await call(users.owner, 'GET', `/api/decisions/${decisionId}`);
  assert.equal(unchanged.status, 200);
  assert.deepEqual(unchanged.json.tags, ['arch']);

  // Valid PATCH updates tags & is_reversed cleanly.
  const validPatch = await call(users.owner, 'PATCH', `/api/decisions/${decisionId}`, {
    tags: ['urgent'],
    is_reversed: true,
  });
  assert.equal(validPatch.status, 200, validPatch.text);
  assert.equal(validPatch.json.is_reversed, true);
  assert.deepEqual(validPatch.json.tags.sort(), ['arch', 'reversed', 'urgent']);
});

test('L-1.4: GET /api/tags/:id/entities validates type enum query parameter', { skip }, async () => {
  const created = await call(users.owner, 'POST', '/api/tags', { name: 'l14-enum-tag', color: '#3b82f6' });
  assert.equal(created.status, 201, created.text);
  const tagId: string = created.json.id;

  const okTask = await call(users.owner, 'GET', `/api/tags/${tagId}/entities?type=task`);
  assert.equal(okTask.status, 200, okTask.text);

  const okDoc = await call(users.owner, 'GET', `/api/tags/${tagId}/entities?type=document`);
  assert.equal(okDoc.status, 200, okDoc.text);

  const okAll = await call(users.owner, 'GET', `/api/tags/${tagId}/entities`);
  assert.equal(okAll.status, 200, okAll.text);

  const invalid = await call(users.owner, 'GET', `/api/tags/${tagId}/entities?type=invalid`);
  assert.equal(invalid.status, 400, invalid.text);
  assert.equal(invalid.json.code, 'VALIDATION_ERROR');
});
