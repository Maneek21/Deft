/**
 * Human MCP wiki_upsert page addresses, explicit reserved slug refusal,
 * collision retries, replay behavior, update identity, and scope controls.
 *
 * Run: pnpm --filter @deft/api test test/human-wiki-upsert-slug-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { humanWikiUpsert } from '../src/lib/mcp-tools/human/domains/knowledge.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import type { ToolResult } from '../src/lib/mcp-tools/types.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const orgId = randomUUID();
const memberId = randomUUID();
const otherMemberId = randomUUID();
const guestId = randomUUID();
const roomA = randomUUID();
const roomB = randomUUID();
const msgInRoomA = randomUUID();

const memberCtx: HumanToolContext = {
  org_id: orgId,
  user_id: memberId,
  role: 'member',
  client_id: `human-wiki-slug-member-${run}`,
  scopes: ['read:wiki', 'write:wiki'],
};

const otherMemberCtx: HumanToolContext = {
  org_id: orgId,
  user_id: otherMemberId,
  role: 'member',
  client_id: `human-wiki-slug-other-${run}`,
  scopes: ['read:wiki', 'write:wiki'],
};

const guestCtx: HumanToolContext = {
  org_id: orgId,
  user_id: guestId,
  role: 'guest',
  client_id: `human-wiki-slug-guest-${run}`,
  scopes: ['read:wiki', 'write:wiki'],
};

const app = new Hono();
app.use('*', async (c, next) => {
  const actor = c.req.header('x-test-user') ?? memberId;
  const role = actor === guestId ? 'guest' : 'member';
  c.set('user' as never, { id: actor, org_id: orgId, email: `${actor}@example.test`, sid: actor, role } as never);
  await next();
});
app.route('/api/wiki', wikiRoutes);

type UpsertPayload = {
  operation: 'created' | 'updated';
  id: string;
  slug: string;
  title: string;
  version: number;
  url?: string;
};

let client: pg.Client | undefined;
let unavailable: string | undefined;
let ready = false;

async function q(text: string, values: unknown[] = []) {
  return client!.query(text, values);
}

function parseOk(result: ToolResult): UpsertPayload {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text) as UpsertPayload;
}

async function clearPages() {
  await q('DELETE FROM oauth_audit_events WHERE org_id = $1', [orgId]);
  await q('DELETE FROM wiki_ops_log WHERE org_id = $1', [orgId]);
  await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [orgId]);
  await q('DELETE FROM wiki_citations WHERE org_id = $1', [orgId]);
  await q('DELETE FROM wiki_pages WHERE org_id = $1', [orgId]);
}

async function readPageBySlugAndId(created: { id: string; slug: string; title: string; url?: string }, actor = memberId) {
  assert.equal(created.url, `/knowledge?slug=${encodeURIComponent(created.slug)}`);
  const headers = { 'x-test-user': actor };
  const bySlug = await app.request(`/api/wiki/${encodeURIComponent(created.slug)}`, { headers });
  assert.equal(bySlug.status, 200, `GET /api/wiki/${created.slug}`);
  const page = await bySlug.json() as { id?: string; slug?: string; title?: string };
  assert.equal(page.id, created.id);
  assert.equal(page.slug, created.slug);
  assert.equal(page.title, created.title);

  const byId = await app.request(`/api/wiki/by-id/${encodeURIComponent(created.id)}`, { headers });
  assert.equal(byId.status, 200, `GET /api/wiki/by-id/${created.id}`);
  assert.deepEqual(await byId.json(), { slug: created.slug });
}

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }

  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [orgId, 'Upsert Slug Org', `upsert-slug-${run}`]);
  for (const [id, name, role] of [
    [memberId, 'Nora Member', 'member'],
    [otherMemberId, 'Owen Member', 'member'],
    [guestId, 'Gwen Guest', 'guest'],
  ] as const) {
    await q("INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)", [
      id, `${name.split(' ')[0]!.toLowerCase()}-${run}@upsert-slug.test`, name,
    ]);
    await q('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), orgId, id, role]);
  }
  for (const [id, name, members] of [
    [roomA, `room-a-${run}`, [memberId, guestId]],
    [roomB, `room-b-${run}`, [memberId, otherMemberId]],
  ] as const) {
    await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)", [id, orgId, name, memberId]);
    for (const userId of members) {
      await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, userId]);
    }
  }
  await q(
    'INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [msgInRoomA, orgId, roomA, memberId, 'Room A note for wiki citation.'],
  );
  ready = true;
});

after(async () => {
  if (ready && client) {
    for (const text of [
      'DELETE FROM oauth_audit_events WHERE org_id = $1',
      'DELETE FROM wiki_ops_log WHERE org_id = $1',
      'DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)',
      'DELETE FROM wiki_citations WHERE org_id = $1',
      'DELETE FROM wiki_pages WHERE org_id = $1',
      'DELETE FROM messages WHERE org_id = $1',
      'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)',
      'DELETE FROM spaces WHERE org_id = $1',
      'DELETE FROM org_members WHERE org_id = $1',
      'DELETE FROM orgs WHERE id = $1',
    ]) await q(text, [orgId]).catch(() => undefined);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [[memberId, otherMemberId, guestId]]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

describe('human wiki_upsert page addresses and update identity', { skip: !url }, () => {
  test('reserved titles without an explicit slug create reachable guarded pages, update on replay, and keep static routes working', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();

    const reserved: Array<[title: string, segment: string, checkStatic: (body: Record<string, unknown>) => boolean]> = [
      ['Graph', 'graph', (body) => Array.isArray(body.nodes)],
      ['Log', 'log', (body) => Array.isArray(body.entries)],
      ['Stats', 'stats', (body) => typeof body.total === 'number' && typeof body.by_type === 'object'],
      ['Contradictions', 'contradictions', (body) => Array.isArray(body.contradictions)],
      ['Export', 'export', (body) => Array.isArray(body.pages)],
      ['Doctor', 'doctor', (body) => typeof body.issues === 'object'],
    ];

    for (const [title, segment, checkStatic] of reserved) {
      const created = parseOk(await humanWikiUpsert({ title, content: `Notes for ${title}`, scope: 'org' }, memberCtx));
      assert.equal(created.operation, 'created', title);
      assert.equal(created.slug, `${segment}-page`, title);
      await readPageBySlugAndId(created);

      // Static single-segment GET route remains reachable and unshadowed.
      const staticRes = await app.request(`/api/wiki/${segment}`);
      assert.equal(staticRes.status, 200, `GET /api/wiki/${segment}`);
      const staticBody = await staticRes.json() as Record<string, unknown>;
      assert.equal(checkStatic(staticBody), true, `static response for /api/wiki/${segment}`);

      // Ops log records the actual saved slug.
      const ops = await q(
        "SELECT details->>'slug' AS slug FROM wiki_ops_log WHERE org_id = $1 AND page_id = $2 AND operation = 'human_mcp_upsert_create'",
        [orgId, created.id],
      );
      assert.equal(ops.rows[0]?.slug, created.slug, `${title} ops log slug`);

      // Identical replay returns the stored receipt without creating a duplicate.
      const replayed = parseOk(await humanWikiUpsert({ title, content: `Notes for ${title}`, scope: 'org' }, memberCtx));
      assert.deepEqual(replayed, created, `${title} idempotent replay`);

      // Later update by title updates the same guarded page in place.
      const updated = parseOk(await humanWikiUpsert({ title, content: `Revised notes for ${title}`, scope: 'org' }, memberCtx));
      assert.equal(updated.operation, 'updated', `${title} update`);
      assert.equal(updated.id, created.id, `${title} keeps id`);
      assert.equal(updated.slug, created.slug, `${title} keeps slug`);
      assert.equal(updated.version, 2, `${title} increments version`);
      await readPageBySlugAndId(updated);
    }

    const count = await q('SELECT count(*)::int AS n FROM wiki_pages WHERE org_id = $1', [orgId]);
    assert.equal(count.rows[0]?.n, reserved.length);
  });

  test('punctuation-only, non-ASCII, and colliding reserved punctuation titles produce distinct reachable addresses and update cleanly', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();

    const first = parseOk(await humanWikiUpsert({ title: '!!!', content: 'First punctuation page', scope: 'org' }, memberCtx));
    assert.equal(first.operation, 'created');
    assert.equal(first.slug, 'knowledge');
    await readPageBySlugAndId(first);

    // Updating the punctuation-only title hits the same page in place.
    const firstUpdated = parseOk(await humanWikiUpsert({ title: '!!!', content: 'Updated punctuation page', scope: 'org' }, memberCtx));
    assert.equal(firstUpdated.operation, 'updated');
    assert.equal(firstUpdated.id, first.id);
    assert.equal(firstUpdated.slug, 'knowledge');
    assert.equal(firstUpdated.version, 2);

    // Distinct punctuation-only and non-ASCII titles collide on the fallback and get suffixed slugs.
    const second = parseOk(await humanWikiUpsert({ title: '???', content: 'Second punctuation page', scope: 'org' }, memberCtx));
    const third = parseOk(await humanWikiUpsert({ title: '東京', content: 'Non-Latin title page', scope: 'org' }, memberCtx));
    assert.equal(second.operation, 'created');
    assert.equal(third.operation, 'created');
    assert.match(second.slug, /^knowledge-[0-9a-f]+$/);
    assert.match(third.slug, /^knowledge-[0-9a-f]+$/);
    assert.notEqual(second.slug, third.slug);
    await readPageBySlugAndId(second);
    await readPageBySlugAndId(third);

    // Two distinct titles normalizing to the same reserved word get distinct guarded slugs.
    const graphPlain = parseOk(await humanWikiUpsert({ title: 'Graph', content: 'Plain graph', scope: 'org' }, memberCtx));
    const graphPunct = parseOk(await humanWikiUpsert({ title: '  Graph!  ', content: 'Punctuated graph', scope: 'org' }, memberCtx));
    assert.equal(graphPlain.slug, 'graph-page');
    assert.match(graphPunct.slug, /^graph-page-[0-9a-f]+$/);
    await readPageBySlugAndId(graphPlain);
    await readPageBySlugAndId(graphPunct);

    const graphPunctUpdated = parseOk(await humanWikiUpsert({ title: '  Graph!  ', content: 'Updated punctuated graph', scope: 'org' }, memberCtx));
    assert.equal(graphPunctUpdated.operation, 'updated');
    assert.equal(graphPunctUpdated.id, graphPunct.id);
    assert.equal(graphPunctUpdated.slug, graphPunct.slug);
    assert.equal(graphPunctUpdated.version, 2);
  });

  test('explicit reserved slug with no matching existing target is refused clearly on first call and replay without touching guarded pages', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();

    // Pre-existing page at the guarded spelling must never be silently retargeted.
    const guardedId = randomUUID();
    await q(
      `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, version)
       VALUES ($1, $2, 'org', 'fact', 'Existing Graph Guide', 'graph-page', 'Original guide text', 1)`,
      [guardedId, orgId],
    );
    // Out-of-scope legacy reserved page must not satisfy an org-scoped upsert.
    const spaceExportId = randomUUID();
    await q(
      `INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, type, title, slug, content, version)
       VALUES ($1, $2, 'space', $3, $3, 'fact', 'Room A Export', 'export', 'Room A export text', 1)`,
      [spaceExportId, orgId, roomA],
    );

    for (const rawSlug of ['graph', 'LOG', '  stats!  ', 'contradictions', 'export', 'doctor']) {
      const first = await humanWikiUpsert({ title: 'Reserved Attempt', slug: rawSlug, content: 'v1', scope: 'org' }, memberCtx);
      assert.equal(first.isError, true, `refuse ${rawSlug} on first call`);
      assert.match(first.content[0]!.text, /reserved/i, `clear refusal for ${rawSlug}`);

      assert.doesNotMatch(first.content[0]!.text, /graph-page/i, 'do not recommend overwriting an existing page');
      const replaySame = await humanWikiUpsert({ title: 'Reserved Attempt', slug: rawSlug, content: 'v1', scope: 'org' }, memberCtx);
      assert.equal(replaySame.isError, true, `refuse ${rawSlug} on identical replay`);

      const replayUpdated = await humanWikiUpsert(
        { title: 'Reserved Attempt', slug: rawSlug, content: 'v2', scope: 'org', idempotency_key: randomUUID() },
        memberCtx,
      );
      assert.equal(replayUpdated.isError, true, `refuse ${rawSlug} on keyed replay`);
    }

    // No new rows created; pre-existing guarded and out-of-scope pages remain untouched.
    const pages = await q('SELECT id, slug, title, content, version FROM wiki_pages WHERE org_id = $1 ORDER BY slug', [orgId]);
    assert.deepEqual(pages.rows, [
      { id: spaceExportId, slug: 'export', title: 'Room A Export', content: 'Room A export text', version: 1 },
      { id: guardedId, slug: 'graph-page', title: 'Existing Graph Guide', content: 'Original guide text', version: 1 },
    ]);
  });

  test('exact existing matching slug and title still update legacy reserved pages without updating alternative guarded spellings', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();

    const legacyStatsId = randomUUID();
    const guardedStatsId = randomUUID();
    const legacyDoctorId = randomUUID();
    const guardedDoctorId = randomUUID();

    await q(
      `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, origin_space_id, version)
       VALUES
         ($1, $5, 'org', 'fact', 'Legacy Stats', 'stats', 'Old stats text', NULL, 1),
         ($2, $5, 'org', 'fact', 'Other Stats Page', 'stats-page', 'Keep stats-page untouched', NULL, 1),
         ($3, $5, 'org', 'fact', 'Doctor', 'doctor', 'Old doctor text', NULL, 1),
         ($4, $5, 'org', 'fact', 'Doctor Handbook', 'doctor-page', 'Keep doctor-page untouched', NULL, 1)`,
      [legacyStatsId, guardedStatsId, legacyDoctorId, guardedDoctorId, orgId],
    );

    // Explicit legacy reserved slug updates the exact legacy row and keeps its identity and origin.
    const statsUpdated = parseOk(await humanWikiUpsert({
      title: 'Legacy Stats',
      slug: 'STATS',
      content: 'Updated stats text',
      scope: 'org',
      source_message_id: msgInRoomA,
    }, memberCtx));
    assert.equal(statsUpdated.operation, 'updated');
    assert.equal(statsUpdated.id, legacyStatsId);
    assert.equal(statsUpdated.slug, 'stats');
    assert.equal(statsUpdated.version, 2);
    assert.equal(statsUpdated.url, '/knowledge?slug=stats');

    // Title lookup without slug updates the legacy reserved-slug page directly, not doctor-page.
    const doctorUpdated = parseOk(await humanWikiUpsert({
      title: 'Doctor',
      content: 'Updated doctor text',
      scope: 'org',
    }, memberCtx));
    assert.equal(doctorUpdated.operation, 'updated');
    assert.equal(doctorUpdated.id, legacyDoctorId);
    assert.equal(doctorUpdated.slug, 'doctor');
    assert.equal(doctorUpdated.version, 2);
    assert.equal(doctorUpdated.url, '/knowledge?slug=doctor');

    // Both guarded-spelling pages remain untouched, and legacy origin stays null despite citation.
    const rows = await q(
      'SELECT id, slug, content, version, origin_space_id FROM wiki_pages WHERE org_id = $1 ORDER BY slug',
      [orgId],
    );
    const byId = new Map(rows.rows.map((row) => [String(row.id), row]));
    assert.equal(byId.get(legacyStatsId)?.origin_space_id, null);
    assert.equal(byId.get(guardedStatsId)?.version, 1);
    assert.equal(byId.get(guardedStatsId)?.content, 'Keep stats-page untouched');
    assert.equal(byId.get(guardedDoctorId)?.version, 1);
    assert.equal(byId.get(guardedDoctorId)?.content, 'Keep doctor-page untouched');

    const citations = await q('SELECT source_id FROM wiki_citations WHERE org_id = $1 AND page_id = $2', [orgId, legacyStatsId]);
    assert.deepEqual(citations.rows, [{ source_id: msgInRoomA }]);
  });

  test('ordinary explicit slugs, scopes, room provenance, and guest permissions are preserved', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();

    // Ordinary explicit slug creates and updates at the requested address.
    const ordinary = parseOk(await humanWikiUpsert({
      title: 'Release Checklist',
      slug: 'release-notes',
      content: 'Checklist v1',
      scope: 'org',
    }, memberCtx));
    assert.equal(ordinary.operation, 'created');
    assert.equal(ordinary.slug, 'release-notes');
    await readPageBySlugAndId(ordinary);

    const ordinaryUpdated = parseOk(await humanWikiUpsert({
      title: 'Release Checklist',
      slug: 'release-notes',
      content: 'Checklist v2',
      scope: 'org',
    }, memberCtx));
    assert.equal(ordinaryUpdated.operation, 'updated');
    assert.equal(ordinaryUpdated.id, ordinary.id);
    assert.equal(ordinaryUpdated.slug, 'release-notes');
    assert.equal(ordinaryUpdated.version, 2);

    // Explicit guarded spelling is a valid non-reserved slug and works for create + update.
    const explicitGuarded = parseOk(await humanWikiUpsert({
      title: 'Architecture Diagram',
      slug: 'graph-page',
      content: 'Diagram v1',
      scope: 'org',
    }, memberCtx));
    assert.equal(explicitGuarded.operation, 'created');
    assert.equal(explicitGuarded.slug, 'graph-page');
    await readPageBySlugAndId(explicitGuarded);

    const explicitGuardedUpdated = parseOk(await humanWikiUpsert({
      title: 'Architecture Diagram',
      slug: 'graph-page',
      content: 'Diagram v2',
      scope: 'org',
    }, memberCtx));
    assert.equal(explicitGuardedUpdated.operation, 'updated');
    assert.equal(explicitGuardedUpdated.id, explicitGuarded.id);
    assert.equal(explicitGuardedUpdated.version, 2);

    // Space scope: separate rooms with the same reserved title get distinct reachable addresses.
    const spaceA = parseOk(await humanWikiUpsert({ title: 'Log', content: 'Room A log', scope: 'space', space_id: roomA }, memberCtx));
    const spaceB = parseOk(await humanWikiUpsert({ title: 'Log', content: 'Room B log', scope: 'space', space_id: roomB }, memberCtx));
    assert.equal(spaceA.operation, 'created');
    assert.equal(spaceB.operation, 'created');
    assert.equal(spaceA.slug, 'log-page');
    assert.match(spaceB.slug, /^log-page-[0-9a-f]+$/);
    await readPageBySlugAndId(spaceA);
    await readPageBySlugAndId(spaceB);

    // Org title lookup still isolates rooms via orgWikiPageTakesRoomTextSql.
    const orgFromRoomA = parseOk(await humanWikiUpsert({
      title: 'Contradictions', content: 'From room A', scope: 'org', space_id: roomA,
    }, memberCtx));
    const orgFromRoomB = parseOk(await humanWikiUpsert({
      title: 'Contradictions', content: 'From room B', scope: 'org', space_id: roomB,
    }, memberCtx));
    assert.equal(orgFromRoomA.slug, 'contradictions-page');
    assert.match(orgFromRoomB.slug, /^contradictions-page-[0-9a-f]+$/);
    assert.notEqual(orgFromRoomA.id, orgFromRoomB.id);
    await readPageBySlugAndId(orgFromRoomA);
    await readPageBySlugAndId(orgFromRoomB);

    // User scope: private personal pages with the same reserved title do not overwrite each other.
    const userOne = parseOk(await humanWikiUpsert({ title: 'Stats', content: 'Member 1 personal', scope: 'user' }, memberCtx));
    const userTwo = parseOk(await humanWikiUpsert({ title: 'Stats', content: 'Member 2 personal', scope: 'user' }, otherMemberCtx));
    assert.equal(userOne.slug, 'stats-page');
    assert.match(userTwo.slug, /^stats-page-[0-9a-f]+$/);
    assert.notEqual(userOne.id, userTwo.id);

    // Guest permissions: org scope still refused; visible room scope works with guarded slug; explicit reserved slug refused.
    const guestOrg = await humanWikiUpsert({ title: 'Doctor', content: 'Not allowed', scope: 'org' }, guestCtx);
    assert.equal(guestOrg.isError, true);

    const guestExplicitReserved = await humanWikiUpsert(
      { title: 'Doctor', slug: 'doctor', content: 'Not allowed', scope: 'space', space_id: roomA },
      guestCtx,
    );
    assert.equal(guestExplicitReserved.isError, true);

    const guestRoomPage = parseOk(await humanWikiUpsert(
      { title: 'Doctor', content: 'Guest room doctor notes', scope: 'space', space_id: roomA },
      guestCtx,
    ));
    assert.equal(guestRoomPage.operation, 'created');
    assert.equal(guestRoomPage.slug, 'doctor-page');
    await readPageBySlugAndId(guestRoomPage, guestId);
  });

  test('concurrent creates colliding on the same guarded slug both succeed with distinct reachable addresses', async (t) => {
    if (!ready) { t.skip(unavailable); return; }
    await clearPages();
    const expectedBaseSlug = 'export-page';

    // Hold the unique key uncommitted so both inserts reach Postgres together.
    let reqA: Promise<ToolResult> | undefined;
    let reqB: Promise<ToolResult> | undefined;
    await q('BEGIN');
    try {
      await q("SET LOCAL lock_timeout = '5s'");
      await q(
        `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content)
         VALUES ($1, $2, 'org', 'fact', 'Temporary Export', $3, 'Temporary hold')`,
        [randomUUID(), orgId, expectedBaseSlug],
      );
      reqA = humanWikiUpsert(
        { title: 'Export', content: 'First concurrent export', scope: 'org', idempotency_key: randomUUID() },
        memberCtx,
      );
      reqB = humanWikiUpsert(
        { title: 'Export!', content: 'Second concurrent export', scope: 'org', idempotency_key: randomUUID() },
        memberCtx,
      );

      const deadline = Date.now() + 4_000;
      let waiting = 0;
      while (Date.now() < deadline) {
        const { rows } = await q(
          `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
           WHERE NOT granted AND locktype = 'transactionid'
             AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        waiting = Number(rows[0]?.n ?? 0);
        if (waiting === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.equal(waiting, 2, 'both concurrent upserts must reach the wiki_pages insert together');
    } finally {
      await q('ROLLBACK');
      await Promise.allSettled([reqA, reqB]);
    }

    const [resA, resB] = await Promise.all([reqA!, reqB!]);
    const pageA = parseOk(resA);
    const pageB = parseOk(resB);

    assert.equal(pageA.operation, 'created');
    assert.equal(pageB.operation, 'created');
    assert.notEqual(pageA.id, pageB.id);
    assert.notEqual(pageA.slug, pageB.slug);
    assert.ok([pageA.slug, pageB.slug].includes(expectedBaseSlug));
    const suffixed = pageA.slug === expectedBaseSlug ? pageB.slug : pageA.slug;
    assert.match(suffixed, /^export-page-[0-9a-f]+$/);

    await readPageBySlugAndId(pageA);
    await readPageBySlugAndId(pageB);

    // Ops logs record the actual saved slug for both pages.
    const ops = await q(
      `SELECT page_id, details->>'slug' AS slug FROM wiki_ops_log
       WHERE org_id = $1 AND operation = 'human_mcp_upsert_create' AND page_id = ANY($2::text[])`,
      [orgId, [pageA.id, pageB.id]],
    );
    const loggedSlugByPage = new Map(ops.rows.map((row) => [String(row.page_id), String(row.slug)]));
    assert.equal(loggedSlugByPage.get(pageA.id), pageA.slug);
    assert.equal(loggedSlugByPage.get(pageB.id), pageB.slug);
  });
});
