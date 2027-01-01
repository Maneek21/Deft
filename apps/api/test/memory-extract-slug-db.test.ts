/**
 * Regression tests for memory-extract new-page slug guarding, collision retries,
 * and cascade-ingest trigger slug propagation.
 *
 * Run: pnpm --filter @deft/api test test/memory-extract-slug-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { encrypt } from '../src/lib/encryption.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { handleMemoryExtract } from '../src/workers/handlers/memory-extract.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const userId = randomUUID();
const spaceId = randomUUID();
const messageId = randomUUID();

let client: pg.Client;
let originalFetch: typeof globalThis.fetch;

type CascadeUpdate = { slug: string; append_text: string };
let cascadePrompts: string[] = [];
let cascadeResponder: (prompt: string) => CascadeUpdate[] = () => [];

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, {
    id: userId,
    org_id: orgId,
    email: `${userId}@example.test`,
    sid: userId,
    role: 'member',
  } as never);
  await next();
});
app.route('/api/wiki', wikiRoutes);

function mockGlobal() {
  return globalThis as typeof globalThis & { __mockMemoryExtractResult?: () => unknown };
}

function makeJob(fact: string) {
  return {
    id: randomUUID(),
    name: 'memory-extract',
    attempts: 0,
    data: {
      messageId,
      spaceId,
      content: fact,
      orgId,
      userId,
      facts: [fact],
      decision: null,
    },
  };
}

async function runExtract(
  mockAction: Record<string, unknown>,
  fact: string,
  onCascade: (prompt: string) => CascadeUpdate[] = () => [],
): Promise<void> {
  const prevResponder = cascadeResponder;
  cascadeResponder = onCascade;
  mockGlobal().__mockMemoryExtractResult = () => ({ ...mockAction });
  try {
    await handleMemoryExtract(makeJob(fact));
  } finally {
    delete mockGlobal().__mockMemoryExtractResult;
    cascadeResponder = prevResponder;
  }
}

async function seedPage(slug: string, title: string, content: string): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content)
     VALUES ($1, $2, 'org', $3, 'fact', $4, $5, $6)`,
    [id, orgId, userId, title, slug, content],
  );
  return id;
}

async function clearOrgWikiState(): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM wiki_pages WHERE org_id = $1`,
    [orgId],
  );
  const pageIds = rows.map((row) => row.id);
  if (pageIds.length > 0) {
    await client.query(
      `DELETE FROM job_queue WHERE name = 'embed-content' AND data->>'source_id' = ANY($1::text[])`,
      [pageIds],
    );
    await client.query(
      `DELETE FROM wiki_page_versions WHERE page_id = ANY($1::text[])`,
      [pageIds],
    );
  }
  await client.query(`DELETE FROM wiki_citations WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM wiki_links WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM wiki_ops_log WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM wiki_pages WHERE org_id = $1`, [orgId]);
}

async function cascadeTriggersFor(pageId: string): Promise<string[]> {
  const { rows } = await client.query<{ triggered_by: string }>(
    `SELECT details->>'triggered_by' AS triggered_by
       FROM wiki_ops_log
      WHERE org_id = $1 AND page_id = $2 AND operation = 'cascade_update'
      ORDER BY created_at ASC`,
    [orgId, pageId],
  );
  return rows.map((row) => row.triggered_by);
}

before(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const requestUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (requestUrl !== 'https://openrouter.ai/api/v1/chat/completions') {
      throw new Error(`Unexpected outbound fetch in memory-extract-slug test: ${requestUrl}`);
    }
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      messages?: Array<{ content?: string }>;
    };
    const prompt = parsed.messages?.[0]?.content ?? '';
    cascadePrompts.push(prompt);
    const updates = cascadeResponder(prompt);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(updates) }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, lock_timeout: 5000, statement_timeout: 10000 });
  await client.connect();

  // Route extract calls to a local fetch-intercepted OpenRouter config so cascadeIngest never needs live AI keys.
  const aiConfig = {
    api_keys: { openrouter: encrypt('local-test-key') },
    ai_models: { extract: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning_effort: 'none' } },
  };
  await client.query(
    `INSERT INTO orgs (id, name, slug, ai_config) VALUES ($1, 'Harbor Desk Org', $2, $3::jsonb)`,
    [orgId, `harbor-desk-${orgId}`, JSON.stringify(aiConfig)],
  );
  await client.query(
    `INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Nora Lind', 'human', false)`,
    [userId, `${userId}@example.test`],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`,
    [randomUUID(), orgId, userId],
  );
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Harbor Desk', 'public', $3)`,
    [spaceId, orgId, userId],
  );
  await client.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
    [randomUUID(), spaceId, userId],
  );
  await client.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Harbor schedule note')`,
    [messageId, orgId, spaceId, userId],
  );
});

after(async () => {
  globalThis.fetch = originalFetch;
  delete mockGlobal().__mockMemoryExtractResult;
  if (url && client) {
    try {
      await clearOrgWikiState();
      await client.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM space_members WHERE space_id = $1`, [spaceId]);
      await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
      await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
    } finally {
      await client.end();
    }
  }
  await closeDb();
});

test('reserved titles and slugs get guarded reachable addresses and cascade with the saved slug', { skip: !url }, async () => {
  const candidateId = await seedPage(
    'harbor-signals',
    'Harbor Signals',
    'Harbor lantern timing for pier inspections.',
  );

  const cases: Array<[title: string, requestedSlug?: string]> = [
    ['Graph', 'graph'],
    ['Log', undefined],
    ['Stats', 'Stats'],
    ['Contradictions', undefined],
    ['Export', 'export'],
    ['Doctor', '../doctor!'],
  ];

  try {
    for (const [title, requestedSlug] of cases) {
      cascadePrompts = [];
      const action: Record<string, unknown> = {
        action: 'create',
        title,
        type: 'fact',
        content: 'Harbor lantern timing',
        summary: `Notes for ${title}.`,
        related_slugs: [],
      };
      if (requestedSlug !== undefined) action.slug = requestedSlug;

      await runExtract(
        action,
        `Harbor lantern timing for ${title}.`,
        () => [{ slug: 'harbor-signals', append_text: `Noted from ${title}.` }],
      );

      const expectedSlug = `${title.toLowerCase()}-page`;
      const { rows } = await client.query<{ id: string; slug: string }>(
        `SELECT id, slug FROM wiki_pages WHERE org_id = $1 AND title = $2`,
        [orgId, title],
      );
      assert.equal(rows.length, 1, title);
      assert.equal(rows[0]!.slug, expectedSlug, `${title} must use guarded slug`);

      const bySlug = await app.request(`/api/wiki/${encodeURIComponent(expectedSlug)}`);
      assert.equal(bySlug.status, 200, `GET /api/wiki/${expectedSlug}`);
      const pageBody = await bySlug.json() as { id?: string; slug?: string };
      assert.equal(pageBody.id, rows[0]!.id);
      assert.equal(pageBody.slug, expectedSlug);

      const staticRes = await app.request(`/api/wiki/${title.toLowerCase()}`);
      assert.equal(staticRes.status, 200, `static GET /api/wiki/${title.toLowerCase()}`);
      const staticBody = await staticRes.json() as { id?: string };
      assert.notEqual(staticBody.id, rows[0]!.id, `static route /api/wiki/${title.toLowerCase()} preserved`);

      assert.equal(cascadePrompts.length, 1, `cascade ran for ${title}`);
      assert.ok(
        cascadePrompts[0]!.includes(`New information added to "${expectedSlug}":`),
        `cascade prompt names saved slug ${expectedSlug}`,
      );
      assert.ok(
        !cascadePrompts[0]!.includes(`(slug: ${expectedSlug})`),
        `cascade excludes newly created ${expectedSlug} from candidates`,
      );
    }

    assert.deepEqual(
      await cascadeTriggersFor(candidateId),
      cases.map(([title]) => `${title.toLowerCase()}-page`),
    );
  } finally {
    await clearOrgWikiState();
  }
});

test('empty-normalizing titles get distinct fallback slugs and still cascade with each saved slug', { skip: !url }, async () => {
  const candidateId = await seedPage(
    'ferry-schedule',
    'Ferry Schedule',
    'Ferry whistle timing at north pier.',
  );

  try {
    cascadePrompts = [];
    await runExtract(
      {
        action: 'create',
        title: '!!!',
        slug: '',
        type: 'fact',
        content: 'Ferry whistle timing',
        summary: 'Punctuation title note.',
        related_slugs: [],
      },
      'Ferry whistle timing updated.',
      () => [{ slug: 'ferry-schedule', append_text: 'Cascade from punctuation page.' }],
    );

    await runExtract(
      {
        action: 'create',
        title: '東京',
        slug: '東京',
        type: 'fact',
        content: 'Ferry whistle timing',
        summary: 'Non-Latin title note.',
        related_slugs: [],
      },
      'Ferry whistle timing confirmed.',
      () => [{ slug: 'ferry-schedule', append_text: 'Cascade from non-Latin page.' }],
    );

    const { rows: firstRows } = await client.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM wiki_pages WHERE org_id = $1 AND title = '!!!'`,
      [orgId],
    );
    const { rows: secondRows } = await client.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM wiki_pages WHERE org_id = $1 AND title = '東京'`,
      [orgId],
    );
    assert.equal(firstRows.length, 1);
    assert.equal(secondRows.length, 1);

    const first = firstRows[0]!;
    const second = secondRows[0]!;
    assert.equal(first.slug, 'untitled');
    assert.match(second.slug, /^untitled-[0-9a-f]{12}$/);
    assert.notEqual(first.slug, second.slug);

    for (const saved of [first, second]) {
      const res = await app.request(`/api/wiki/${encodeURIComponent(saved.slug)}`);
      assert.equal(res.status, 200, `GET /api/wiki/${saved.slug}`);
      const body = await res.json() as { id?: string; slug?: string };
      assert.equal(body.id, saved.id);
      assert.equal(body.slug, saved.slug);
    }

    assert.equal(cascadePrompts.length, 2);
    assert.ok(cascadePrompts[0]!.includes(`New information added to "${first.slug}":`));
    assert.ok(!cascadePrompts[0]!.includes(`(slug: ${first.slug})`));
    assert.ok(cascadePrompts[1]!.includes(`New information added to "${second.slug}":`));
    assert.ok(!cascadePrompts[1]!.includes(`(slug: ${second.slug})`));
    assert.deepEqual(await cascadeTriggersFor(candidateId), [first.slug, second.slug]);
  } finally {
    await clearOrgWikiState();
  }
});

test('duplicate and concurrent colliding creates retry slugs and cascade with each actual saved slug', { skip: !url }, async () => {
  try {
    // A collision must not update the existing page. An unrelated candidate
    // still gets the new page's actual address in its log.
    const otherId = await seedPage('tide-notes', 'Tide Notes', 'Tide gauge reading for Monday.');
    const existingId = await seedPage(
      'tide-schedule',
      'Tide Schedule',
      'Tide gauge reading at pier two.',
    );

    cascadePrompts = [];
    await runExtract(
      {
        action: 'create',
        title: 'Tide Schedule',
        slug: 'tide-schedule',
        type: 'fact',
        content: 'Tide gauge reading',
        summary: 'Duplicate tide note.',
        related_slugs: [],
      },
      'Tide gauge reading changed.',
      () => [
        { slug: 'tide-schedule', append_text: 'Wrong target.' },
        { slug: 'tide-notes', append_text: 'Updated tide notes.' },
      ],
    );

    const { rows: tidePages } = await client.query<{ id: string; slug: string; content: string; version: number }>(
      `SELECT id, slug, content, version
         FROM wiki_pages
        WHERE org_id = $1 AND title = 'Tide Schedule'
        ORDER BY created_at ASC`,
      [orgId],
    );
    assert.equal(tidePages.length, 2);
    const original = tidePages.find((row) => row.id === existingId)!;
    const colliding = tidePages.find((row) => row.id !== existingId)!;
    assert.equal(original.slug, 'tide-schedule');
    assert.match(colliding.slug, /^tide-schedule-[0-9a-f]{12}$/);

    assert.equal(cascadePrompts.length, 1);
    assert.ok(
      cascadePrompts[0]!.includes(`New information added to "${colliding.slug}":`),
      'cascade prompt must name the colliding saved slug',
    );
    assert.ok(
      !cascadePrompts[0]!.includes('(slug: tide-schedule)'),
      'the originally named page stays excluded',
    );
    assert.ok(
      !cascadePrompts[0]!.includes(`(slug: ${colliding.slug})`),
      'new page must not appear as its own cascade candidate',
    );
    assert.equal(original.version, 1);
    assert.equal(original.content, 'Tide gauge reading at pier two.');
    assert.deepEqual(await cascadeTriggersFor(existingId), []);
    assert.deepEqual(await cascadeTriggersFor(otherId), [colliding.slug]);

    // 2. Concurrent collision: hold the unique key in an uncommitted transaction until
    // both inserts are waiting, then release so the unique index arbitrates both creates.
    const dockLogId = await seedPage(
      'dock-log',
      'Dock Log',
      'Berth crane inspection checklist.',
    );
    cascadePrompts = [];
    const prevResponder = cascadeResponder;
    cascadeResponder = () => [{ slug: 'dock-log', append_text: 'Updated from concurrent berth plan.' }];
    mockGlobal().__mockMemoryExtractResult = () => ({
      action: 'create',
      title: 'Berth Plan',
      slug: 'berth-plan',
      type: 'fact',
      content: 'Berth crane inspection',
      summary: 'Concurrent berth plan.',
      related_slugs: [],
    });

    let jobA: Promise<void> | undefined;
    let jobB: Promise<void> | undefined;
    try {
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(
          `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content)
           VALUES ($1, $2, 'org', 'fact', 'Berth Plan', 'berth-plan', 'Temporary lock row')`,
          [randomUUID(), orgId],
        );

        jobA = handleMemoryExtract(makeJob('Berth crane inspection draft A.'));
        jobB = handleMemoryExtract(makeJob('Berth crane inspection draft B.'));

        const deadline = Date.now() + 4_000;
        let waiting = 0;
        while (Date.now() < deadline) {
          const { rows } = await client.query<{ n: number }>(
            `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
              WHERE NOT granted AND locktype = 'transactionid'
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );
          waiting = rows[0]?.n ?? 0;
          if (waiting === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        assert.equal(waiting, 2, 'both concurrent creates must reach the wiki_pages insert together');
      } finally {
        await client.query('ROLLBACK');
        await Promise.allSettled([jobA, jobB]);
      }

      await Promise.all([jobA, jobB]);
    } finally {
      delete mockGlobal().__mockMemoryExtractResult;
      cascadeResponder = prevResponder;
    }

    const { rows: berthPages } = await client.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM wiki_pages WHERE org_id = $1 AND title = 'Berth Plan'`,
      [orgId],
    );
    assert.equal(berthPages.length, 2, 'both concurrent creates must succeed');
    const savedSlugs = berthPages.map((row) => row.slug).sort();
    assert.ok(savedSlugs.includes('berth-plan'));
    const suffixedSlug = savedSlugs.find((slug) => slug !== 'berth-plan')!;
    assert.match(suffixedSlug, /^berth-plan-[0-9a-f]{12}$/);

    assert.equal(cascadePrompts.length, 2);
    for (const prompt of cascadePrompts) {
      const match = prompt.match(/New information added to "([^"]+)":/);
      assert.ok(match, 'cascade prompt includes trigger slug');
      assert.ok(savedSlugs.includes(match[1]!), `unexpected trigger slug ${match[1]}`);
      assert.ok(!prompt.includes(`(slug: ${match[1]})`), `self-excluded ${match[1]}`);
    }
    assert.deepEqual((await cascadeTriggersFor(dockLogId)).sort(), savedSlugs);
  } finally {
    await clearOrgWikiState();
  }
});

test('existing updates stay on the exact selected page while missing-target fallback guards new slugs', { skip: !url }, async () => {
  const existingLogId = await seedPage(
    'log',
    'Daily Watch Log',
    'Anchor watch checklist.',
  );
  const candidateId = await seedPage(
    'watch-handover',
    'Watch Handover',
    'Anchor watch checklist for evening handover.',
  );

  try {
    cascadePrompts = [];
    await runExtract(
      {
        action: 'update',
        slug: 'log',
        content: 'Anchor watch checklist',
        related_slugs: [],
      },
      'Anchor watch checklist updated.',
      () => [{ slug: 'watch-handover', append_text: 'Synced from exact log update.' }],
    );

    const { rows: logRows } = await client.query<{ id: string; slug: string; version: number; content: string }>(
      `SELECT id, slug, version, content FROM wiki_pages WHERE org_id = $1 AND slug IN ('log', 'log-page')`,
      [orgId],
    );
    assert.equal(logRows.length, 1, 'existing page updated in place without creating log-page');
    assert.equal(logRows[0]!.id, existingLogId);
    assert.equal(logRows[0]!.slug, 'log');
    assert.equal(logRows[0]!.version, 2);
    assert.equal(cascadePrompts.length, 1);
    assert.ok(cascadePrompts[0]!.includes('New information added to "log":'));

    // When an update targets a slug that does not exist, fallback create guards the new slug.
    cascadePrompts = [];
    await runExtract(
      {
        action: 'update',
        slug: 'stats',
        content: 'Anchor watch checklist',
        related_slugs: [],
      },
      'Anchor watch checklist stats fallback.',
      () => [{ slug: 'watch-handover', append_text: 'Synced from fallback create.' }],
    );

    const { rows: statsRows } = await client.query<{ slug: string }>(
      `SELECT slug FROM wiki_pages WHERE org_id = $1 AND slug IN ('stats', 'stats-page')`,
      [orgId],
    );
    assert.deepEqual(statsRows.map((row) => row.slug), ['stats-page']);
    assert.equal(cascadePrompts.length, 1);
    assert.ok(cascadePrompts[0]!.includes('New information added to "stats-page":'));
    assert.deepEqual(await cascadeTriggersFor(candidateId), ['log', 'stats-page']);
  } finally {
    await clearOrgWikiState();
  }
});
