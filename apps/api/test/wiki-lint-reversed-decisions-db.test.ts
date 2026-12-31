/**
 * The daily wiki-lint looks and notes. It never changes or removes a page.
 *
 * Reversing a decision via PATCH /api/decisions/:id leaves its confidence and
 * appends 'reversed' to wiki_pages.tags. Nobody relies on it any more,
 * so a reversed decision is not noted as low confidence; other pages are.
 * Each kind of note about a page is written once in 90 days.
 *
 * Run against a disposable DB:
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/deft_test \
 *   DEFT_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/deft_test \
 *   pnpm --filter @deft/api exec tsx --test test/wiki-lint-reversed-decisions-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, mock, test } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';

import { wikiOpsLog, wikiPages } from '@deft/db/schema';
import { upgradeManifest } from '../../../packages/db/upgrades/manifest.ts';
import { closeDb, db } from '../src/lib/db.js';
import { decisionRoutes } from '../src/routes/decisions.js';
import { handleWikiLint } from '../src/workers/handlers/wiki-lint.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const testDatabaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(testDatabaseUrl);

after(async () => {
  await closeDb();
});

type Fixture = {
  client: pg.Client;
  orgId: string;
  userId: string;
  app: Hono;
};

async function withFixture(run: (f: Fixture) => Promise<void>) {
  assert.ok(testDatabaseUrl, 'disposable DEFT_TEST_DATABASE_URL matching DATABASE_URL is required');
  const client = new pg.Client({ connectionString: testDatabaseUrl });
  await client.connect();

  const orgId = randomUUID();
  const userId = randomUUID();

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      email: `${userId}@wiki-lint.test`,
      org_id: orgId,
      role: 'member',
    } as any);
    await next();
  });
  app.route('/api/decisions', decisionRoutes);

  try {
    await client.query(
      'INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)',
      [orgId, `Wiki Lint ${orgId.slice(0, 8)}`, `wiki-lint-${orgId.slice(0, 8)}`],
    );
    await client.query(
      'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, false, true)',
      [userId, `${userId}@wiki-lint.test`, 'Wiki Lint Tester', 'human'],
    );
    await client.query(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), orgId, userId, 'member'],
    );

    await run({ client, orgId, userId, app });
  } finally {
    try {
      await client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM wiki_links WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM wiki_pages WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM org_members WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM orgs WHERE id = $1', [orgId]);
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
    } finally {
      await client.end();
    }
  }
}

async function insertWikiPage(
  f: Fixture,
  opts: {
    type?: 'decision' | 'fact';
    title: string;
    confidence: number;
    tags?: string[] | null;
    updatedAt?: Date;
  },
): Promise<string> {
  const id = randomUUID();
  const updatedAt = opts.updatedAt ?? new Date();
  await f.client.query(
    `INSERT INTO wiki_pages
      (id, org_id, scope, type, title, slug, content, confidence, tags, is_deleted, version, created_at, updated_at)
     VALUES
      ($1, $2, 'org', $3, $4, $5, $6, $7, $8, false, 1, $9, $9)`,
    [
      id,
      f.orgId,
      opts.type ?? 'decision',
      opts.title,
      `wiki-lint-${id}`,
      `Content for ${opts.title}`,
      opts.confidence,
      opts.tags === undefined ? [] : opts.tags,
      updatedAt,
    ],
  );
  return id;
}

async function lintNotes(f: Fixture, pageId: string): Promise<Array<{ issue: string; message: string }>> {
  return (await f.client.query(
    `SELECT details->>'issue' AS issue, details->>'message' AS message FROM wiki_ops_log
     WHERE org_id = $1 AND page_id = $2 AND operation = 'lint' ORDER BY created_at`,
    [f.orgId, pageId],
  )).rows;
}

/**
 * Scope only handleWikiLint's top-level org discovery to the disposable fixture org (or orgs)
 * so canonical CI seed orgs in deft_test are never modified; every query inside
 * lintOrg runs unmocked against real Postgres.
 */
async function runWikiLintForOrg(orgId: string | string[], workers = 1): Promise<void> {
  const selectDistinct = db.selectDistinct.bind(db);
  const stub = mock.method(db, 'selectDistinct', ((...args: any[]) => {
    const query = (selectDistinct as any)(...args);
    const from = query.from.bind(query);
    query.from = (table: unknown) => {
      const builder = from(table);
      if (table !== wikiPages) return builder;
      const where = builder.where.bind(builder);
      builder.where = (condition: any) => where(and(condition, inArray(wikiPages.org_id, [orgId].flat())));
      return builder;
    };
    return query;
  }) as typeof db.selectDistinct);

  try {
    await Promise.all(Array.from({ length: workers }, () =>
      handleWikiLint({ id: randomUUID(), name: 'wiki-lint', data: {}, attempts: 0 })));
  } finally {
    stub.mock.restore();
  }
}

test('reversing a decision and running wiki-lint keeps the decision visible and marked reversed', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const decisionId = await insertWikiPage(f, {
      type: 'decision',
      title: 'Adopt single-region queue first',
      confidence: 0.9,
      tags: ['infra'],
    });

    const patchRes = await f.app.request(`/api/decisions/${decisionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_reversed: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.is_reversed, true);
    assert.ok(Math.abs(patched.confidence - 0.9) < 1e-6);
    assert.ok(patched.tags.includes('reversed'));

    await runWikiLintForOrg(f.orgId);

    const row = (await f.client.query(
      'SELECT is_deleted, confidence, tags FROM wiki_pages WHERE id = $1',
      [decisionId],
    )).rows[0];
    assert.equal(row.is_deleted, false, 'reversed decision must NOT be soft-deleted by wiki-lint');
    assert.ok(Math.abs(Number(row.confidence) - 0.9) < 1e-6, 'its confidence stays as it was');
    assert.ok(row.tags.includes('reversed'), 'reversed tag remains intact');

    const notes = await lintNotes(f, decisionId);
    assert.ok(!notes.some((note) => note.issue === 'low_confidence'), 'a reversed decision is not noted as low confidence');

    const getOne = await f.app.request(`/api/decisions/${decisionId}`);
    assert.equal(getOne.status, 200, 'reversed decision remains readable via GET /api/decisions/:id');
    const oneBody = await getOne.json();
    assert.equal(oneBody.is_reversed, true);

    const getList = await f.app.request('/api/decisions');
    assert.equal(getList.status, 200);
    const listBody = await getList.json();
    const listed = listBody.decisions.find((d: any) => d.id === decisionId);
    assert.ok(listed, 'reversed decision still appears in GET /api/decisions');
    assert.equal(listed.is_reversed, true);
  });
});

test('stale 90+ day reversed decision stays as it is', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const oldReversedId = await insertWikiPage(f, {
      type: 'decision',
      title: 'Legacy billing vendor choice',
      confidence: 0.2,
      tags: ['billing', 'reversed'],
      updatedAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000),
    });

    await runWikiLintForOrg(f.orgId);

    const row = (await f.client.query(
      'SELECT is_deleted, confidence, tags FROM wiki_pages WHERE id = $1',
      [oldReversedId],
    )).rows[0];
    assert.ok(Math.abs(Number(row.confidence) - 0.2) < 1e-6, 'its confidence stays 0.2');
    assert.equal(row.is_deleted, false, 'old reversed decision must not be soft-deleted');
    assert.ok(row.tags.includes('reversed'));
  });
});

test('wiki-lint keeps low-confidence pages: non-reversed pages, NULL tags, non-decision reversed tags, and reactivated decisions', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const lowFactId = await insertWikiPage(f, {
      type: 'fact',
      title: 'Low confidence fact',
      confidence: 0.2,
      tags: [],
    });
    const nullTagsFactId = await insertWikiPage(f, {
      type: 'fact',
      title: 'Low confidence fact with NULL tags',
      confidence: 0.2,
      tags: null,
    });
    const nonDecisionTaggedReversedId = await insertWikiPage(f, {
      type: 'fact',
      title: 'Non-decision fact tagged reversed',
      confidence: 0.2,
      tags: ['reversed'],
    });
    const unreversedLowDecisionId = await insertWikiPage(f, {
      type: 'decision',
      title: 'Unreversed low confidence decision',
      confidence: 0.2,
      tags: [],
    });
    const nullTagsDecisionId = await insertWikiPage(f, {
      type: 'decision',
      title: 'Unreversed low confidence decision with NULL tags',
      confidence: 0.2,
      tags: null,
    });
    const boundaryFactId = await insertWikiPage(f, {
      type: 'fact',
      title: 'Boundary 0.3 confidence fact',
      confidence: 0.3,
      tags: [],
    });
    const reactivatedDecisionId = await insertWikiPage(f, {
      type: 'decision',
      title: 'Reversed then reactivated decision',
      confidence: 0.9,
      tags: [],
    });

    // Reverse then re-activate via API, then drop confidence to 0.2
    const revRes = await f.app.request(`/api/decisions/${reactivatedDecisionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_reversed: true }),
    });
    assert.equal(revRes.status, 200);
    const reactRes = await f.app.request(`/api/decisions/${reactivatedDecisionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_reversed: false }),
    });
    assert.equal(reactRes.status, 200);
    await f.client.query('UPDATE wiki_pages SET confidence = 0.2 WHERE id = $1', [reactivatedDecisionId]);

    const pages = async () => (await f.client.query(
      'SELECT id, is_deleted, confidence, version, updated_at::text FROM wiki_pages WHERE org_id = $1 ORDER BY id',
      [f.orgId],
    )).rows;
    const before = await pages();
    assert.equal(before.length, 7);

    await runWikiLintForOrg(f.orgId);

    assert.deepEqual(await pages(), before, 'all seven are still there, with their confidence and date');
    for (const id of [lowFactId, nullTagsFactId, nonDecisionTaggedReversedId, unreversedLowDecisionId, nullTagsDecisionId, boundaryFactId, reactivatedDecisionId]) {
      assert.deepEqual((await lintNotes(f, id)).map((note) => note.issue).sort(), ['low_confidence', 'orphaned']);
    }
  });
});

test('an old page gets each note once in 90 days and keeps its confidence and date, so Health check lists it', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    f.app.route('/api/wiki', wikiRoutes);
    const updatedAt = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    const oldId = await insertWikiPage(f, { type: 'fact', title: 'Printer setup', confidence: 0.4, updatedAt });
    const veryLowId = await insertWikiPage(f, { type: 'fact', title: 'Door code', confidence: 0.2, updatedAt });

    await runWikiLintForOrg(f.orgId);
    await runWikiLintForOrg(f.orgId);

    for (const [id, confidence] of [[oldId, 0.4], [veryLowId, 0.2]] as const) {
      const [page] = await db.select().from(wikiPages).where(and(eq(wikiPages.org_id, f.orgId), eq(wikiPages.id, id)));
      assert.equal(page!.is_deleted, false);
      assert.equal(page!.confidence, confidence);
      assert.equal(page!.version, 1);
      assert.equal(page!.updated_at.getTime(), updatedAt.getTime());
      const notes = await lintNotes(f, id);
      assert.deepEqual(notes.map((note) => note.issue).sort(), ['low_confidence', 'orphaned', 'stale'], 'two nights, one note of each kind');
      for (const note of notes) assert.doesNotMatch(note.message, /→|soft-deleted/);
    }

    const doctor = await (await f.app.request('/api/wiki/doctor')).json();
    assert.deepEqual(doctor.issues.stale.map((page: any) => page.id).sort(), [oldId, veryLowId].sort());
    for (const page of doctor.issues.stale) assert.equal(new Date(page.updated_at).getTime(), updatedAt.getTime());
    assert.deepEqual(doctor.issues.low_confidence.map((page: any) => page.id), [veryLowId, oldId]);

    await f.client.query("UPDATE wiki_ops_log SET created_at = created_at - interval '91 days' WHERE org_id = $1", [f.orgId]);
    await runWikiLintForOrg(f.orgId);
    assert.deepEqual((await lintNotes(f, oldId)).map((note) => note.issue).sort(),
      ['low_confidence', 'low_confidence', 'orphaned', 'orphaned', 'stale', 'stale'], 'noted again after 90 days');
  });
});

test('Health check reads the pages once before the first link is made', { skip: !canRun }, async (t) => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    f.app.route('/api/wiki', wikiRoutes);
    const sent = t.mock.method(pg.Client.prototype, 'query');
    assert.equal((await f.app.request('/api/wiki/doctor')).status, 200);
    sent.mock.restore();
    const statements = sent.mock.calls.map(({ arguments: args }) => {
      const [query, values] = args as unknown as [string | pg.QueryConfig, unknown[]];
      return typeof query === 'string' ? { text: query, values } : { text: query.text, values: query.values ?? values };
    }).filter(({ text }) => text.includes('wiki_links'));
    // Orphaned pages and their total count are fetched in one query via count(*) OVER().
    assert.equal(statements.length, 1, 'orphaned pages and their count in one query');

    // Fresh tables have the usual indexes but no statistics. Only this connection sees them.
    await f.client.query('SET jit = off');
    await f.client.query('CREATE TEMP TABLE wiki_pages (LIKE public.wiki_pages INCLUDING ALL)');
    await f.client.query('CREATE TEMP TABLE wiki_links (LIKE public.wiki_links INCLUDING ALL)');
    const pages = 40;
    await f.client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content)
      SELECT 'page-' || n, $1, 'org', 'fact', 'Page', 'page-' || n, 'Text' FROM generate_series(1, $2::int) n`, [f.orgId, pages]);

    type Plan = { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Plan[] };
    const pageReads = (step: Plan): number =>
      (step['Relation Name'] === 'wiki_pages' ? step['Actual Rows'] * step['Actual Loops'] : 0)
      + (step.Plans ?? []).reduce((sum, child) => sum + pageReads(child), 0);
    for (const { text, values } of statements) {
      const result = await f.client.query(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${text}`, values);
      const reads = pageReads(result.rows[0]['QUERY PLAN'][0].Plan);
      assert.equal(reads, pages, 'each page is read once');
    }
  });
});

test('Health check and Stats list what has a low confidence, not a decision that was reversed', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    f.app.route('/api/wiki', wikiRoutes);
    await insertWikiPage(f, { title: 'Reversed', confidence: 0.2, tags: ['reversed'] });
    const open = await insertWikiPage(f, { title: 'Active and unsure', confidence: 0.1, tags: null });
    const fact = await insertWikiPage(f, { type: 'fact', title: 'A fact with that tag', confidence: 0.2, tags: ['reversed'] });
    const read = async (path: string) => (await f.app.request(`/api/wiki/${path}`)).json();
    const [doctor, stats] = [await read('doctor'), await read('stats')];
    assert.deepEqual(doctor.issues.low_confidence.map((page: any) => page.id), [open, fact]);
    assert.equal(doctor.summary.low_confidence, 2);
    assert.deepEqual(stats.needs_review.map((page: any) => page.id), [open, fact]);
  });
});

test('notes that earlier versions wrote count, those of another workspace do not, and the log line says what was found', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (other) => {
    await withFixture(async (f) => {
      const updatedAt = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
      const old = await insertWikiPage(f, { type: 'fact', title: 'Printer setup', confidence: 0.4, updatedAt });
      const note = async (orgId: string, pageId: string, issue: string, daysAgo: number, message = 'Earlier note') => f.client.query(
        `INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
         VALUES ($1, $2, 'lint', $3, $4::jsonb, 'system', now() - $5 * interval '1 day')`,
        [randomUUID(), orgId, pageId, JSON.stringify({ issue, message }), daysAgo]);
      const written = async (id: string) => (await lintNotes(f, id)).filter((entry) => !entry.message.startsWith('Earlier')).map((entry) => entry.issue).sort();

      await note(f.orgId, old, 'orphaned', 89, 'Earlier: Page "Printer setup" has no links to or from other pages');
      await note(f.orgId, old, 'stale', 30, 'Earlier: Page "Printer setup" is stale (90+ days, confidence 0.5 → 0.4)');
      await note(f.orgId, old, 'low_confidence', 91);
      const lines: string[] = [];
      const log = mock.method(console, 'log', (line: string) => { lines.push(String(line)); });
      try {
        await runWikiLintForOrg(f.orgId);
      } finally {
        log.mock.restore();
      }
      assert.deepEqual(await written(old), ['low_confidence'], 'only the note older than 90 days is written again');
      assert.match(lines.at(-1)!, /orphaned: 1, stale: 1, low-confidence: 1,/);

      const mine = await insertWikiPage(f, { type: 'fact', title: 'Door code', confidence: 0.4, updatedAt });
      for (const issue of ['orphaned', 'stale', 'low_confidence']) await note(other.orgId, mine, issue, 1);
      await runWikiLintForOrg(f.orgId);
      assert.deepEqual(await written(mine), ['low_confidence', 'orphaned', 'stale']);
      await f.client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [other.orgId]);
    });
  });
});

test('Activity starts with the pages that are back, before the notes of the same night', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    f.app.route('/api/wiki', wikiRoutes);
    const updatedAt = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    const back = [];
    for (const title of ['Parking', 'Lunch']) back.push(await insertWikiPage(f, { type: 'fact', title, confidence: 0.2, updatedAt }));
    for (const id of back) await removeAsBefore(f, id);
    for (let n = 0; n < 40; n++) await insertWikiPage(f, { type: 'fact', title: `Old page ${n}`, confidence: 0.4, updatedAt });

    for (const night of ['first', 'second']) {
      await runWikiLintForOrg(f.orgId);
      const pages = [];
      for (const page of [1, 2, 3, 4, 5]) pages.push(...(await (await f.app.request(`/api/wiki/log?limit=30&page=${page}`)).json()).entries);
      assert.deepEqual(pages.slice(0, 2).map((entry: any) => entry.page_id).sort(), [...back].sort(), `${night} night`);
      for (const entry of pages.slice(0, 2)) assert.equal(entry.details.issue, 'restored');
      for (const id of back) assert.deepEqual((await lintNotes(f, id)).map((note) => note.issue).sort(), ['decayed', 'low_confidence', 'orphaned', 'restored']);
      assert.equal(pages.length, 2 * 4 + 40 * 3, 'every entry is there, page by page');
      assert.equal(new Set(pages.map((entry: any) => entry.id)).size, pages.length, 'and once');
    }
  });
});

test('the notes about a workspace have the time of its own check, not of the one before it', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (one) => withFixture(async (two) => {
    for (const f of [one, two]) {
      // Two linked pages, so that the model is asked, and a third to note.
      const linked = [await insertWikiPage(f, { type: 'fact', title: 'Office hours', confidence: 0.9 }), await insertWikiPage(f, { type: 'fact', title: 'Opening', confidence: 0.9 })];
      await f.client.query('INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id) VALUES ($1, $2, $3, $4)', [randomUUID(), f.orgId, ...linked]);
      await insertWikiPage(f, { type: 'fact', title: 'Door code', confidence: 0.4 });
      await f.client.query('UPDATE orgs SET ai_config = $2::jsonb WHERE id = $1', [f.orgId, JSON.stringify({ ai_models: { extract: { provider: 'ollama', model: 'made-up', baseUrl: 'http://model.test' } } })]);
    }
    const now = async () => String((await one.client.query('SELECT localtimestamp::text AS now')).rows[0].now);
    const answered: string[] = [];
    const realFetch = globalThis.fetch;
    const stub = mock.method(globalThis, 'fetch', (async (input: any, init?: any) => {
      if (!String(input?.url ?? input).startsWith('http://model.test/')) return realFetch(input, init);
      answered.push(await now());
      return new Response(JSON.stringify({ message: { content: '[]' } }), { status: 200 });
    }) as typeof fetch);
    try {
      await runWikiLintForOrg([one.orgId, two.orgId]);
    } finally {
      stub.mock.restore();
    }
    assert.equal(answered.length, 2);
    const { rows } = await one.client.query(
      `SELECT count(DISTINCT created_at)::int AS times, min(created_at) > $2::timestamp AS after_first FROM wiki_ops_log
       WHERE org_id = ANY($1::text[]) GROUP BY org_id ORDER BY 2`, [[one.orgId, two.orgId], answered[0]]);
    assert.deepEqual(rows, [{ times: 1, after_first: false }, { times: 1, after_first: true }]);
  }));
});

test('the notes are written many at a time, and none is lost where one batch ends', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    await f.client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, confidence, tags, is_deleted, version, created_at, updated_at)
      SELECT $1 || n, $1, 'org', 'fact', 'Page ' || n, 'wiki-lint-' || $1 || n, 'Text', 0.4, '{}', false, 1, now() - interval '120 days', now() - interval '120 days'
      FROM generate_series(1, 501) n`, [f.orgId]);
    const insert = db.insert.bind(db);
    let statements = 0;
    const stub = mock.method(db, 'insert', ((table: any) => { if (table === wikiOpsLog) statements++; return insert(table); }) as typeof db.insert);
    try {
      await runWikiLintForOrg(f.orgId);
    } finally {
      stub.mock.restore();
    }
    assert.equal(statements, 3 * 2);
    const { rows } = await f.client.query(
      `SELECT details->>'issue' AS issue, count(*)::int AS notes, count(DISTINCT page_id)::int AS pages FROM wiki_ops_log
       WHERE org_id = $1 AND details->>'message' LIKE 'Page "' || (SELECT title FROM wiki_pages WHERE id = page_id) || '" %' GROUP BY 1 ORDER BY 1`, [f.orgId]);
    assert.deepEqual(rows, ['low_confidence', 'orphaned', 'stale'].map((issue) => ({ issue, notes: 501, pages: 501 })));
  });
});

test('a contradiction entry has the time the pages were read, not the time the model answered', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    const author = randomUUID();
    await f.client.query("INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Author', 'human', false, true)", [author, `${author}@wiki-lint.test`]);
    await f.client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)", [randomUUID(), f.orgId, author]);
    const open = await insertWikiPage(f, { type: 'fact', title: 'Office hours', confidence: 0.9 });
    const own = await insertWikiPage(f, { type: 'fact', title: 'Notes', confidence: 0.9 });
    await f.client.query("UPDATE wiki_pages SET scope = 'user', user_id = $2 WHERE id = $1", [own, author]);
    await f.client.query('INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id) VALUES ($1, $2, $3, $4)', [randomUUID(), f.orgId, open, own]);
    await f.client.query('UPDATE orgs SET ai_config = $2::jsonb WHERE id = $1', [f.orgId, JSON.stringify({
      ai_models: { extract: { provider: 'ollama', model: 'made-up', baseUrl: 'http://model.test' } },
    })]);
    f.app.route('/api/wiki', wikiRoutes);
    const told = async () => {
      const answers = await Promise.all(['contradictions', 'log', 'doctor'].map((path) => f.app.request(`/api/wiki/${path}`)));
      assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200]);
      return (await Promise.all(answers.map((answer) => answer.text()))).join('\n');
    };
    /** Runs the check with a model that says `description` after `meanwhile` has happened. */
    const lint = async (description: string, meanwhile: () => Promise<unknown>) => {
      let asked = 0;
      const realFetch = globalThis.fetch;
      const stub = mock.method(globalThis, 'fetch', (async (input: any, init?: any) => {
        if (!String(input?.url ?? input).startsWith('http://model.test/')) return realFetch(input, init);
        asked++;
        await meanwhile();
        return new Response(JSON.stringify({ message: { content: JSON.stringify([{ pair: 1, page_a: 'a', page_b: 'b', description }]) } }), { status: 200 });
      }) as typeof fetch);
      try {
        await runWikiLintForOrg(f.orgId);
      } finally {
        stub.mock.restore();
      }
      assert.equal(asked, 1);
      const written = await f.client.query("SELECT count(*)::int AS n FROM wiki_ops_log WHERE org_id = $1 AND details->>'description' = $2", [f.orgId, description]);
      assert.equal(written.rows[0].n, 1);
    };

    // The page gets other readers while the model is asked, as wiki_update does it.
    await lint('First clash', async () => {
      await f.client.query("UPDATE wiki_pages SET scope = 'org', version = 2 WHERE id = $1", [own]);
      await f.client.query("INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by) VALUES ($1, $2, 'update', $3, $4::jsonb, $5)",
        [randomUUID(), f.orgId, own, JSON.stringify({ changed_fields: ['scope'], previous_version: 1, version: 2 }), author]);
    });
    assert.ok(!(await told()).includes('First clash'));
    await lint('Second clash', async () => {});
    assert.ok((await told()).includes('Second clash'), 'what is found afterwards is told');

    await f.client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [f.orgId]);
    await f.client.query('DELETE FROM wiki_links WHERE org_id = $1', [f.orgId]);
    await f.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [f.orgId]);
    await f.client.query('DELETE FROM org_members WHERE user_id = $1', [author]);
    await f.client.query('DELETE FROM users WHERE id = $1', [author]);
  });
});

/** Removes a page the way earlier versions of the check did. */
async function removeAsBefore(f: Fixture, pageId: string): Promise<void> {
  await db.update(wikiPages).set({ is_deleted: true }).where(eq(wikiPages.id, pageId));
  await db.insert(wikiOpsLog).values({
    org_id: f.orgId, operation: 'lint', page_id: pageId, performed_by: 'system',
    details: { issue: 'decayed', message: 'Page soft-deleted due to confidence below 0.3' },
  });
}

const pageRow = async (f: Fixture, pageId: string) => (await f.client.query(
  'SELECT is_deleted, confidence, version, updated_at::text FROM wiki_pages WHERE org_id = $1 AND id = $2', [f.orgId, pageId],
)).rows[0];

const timesRestored = async (f: Fixture, pageId: string) =>
  (await lintNotes(f, pageId)).filter((note) => note.issue === 'restored').length;

test('a page the check removed comes back as it was, once', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  await withFixture(async (f) => {
    f.app.route('/api/wiki', wikiRoutes);
    // The only page of the workspace: nothing is left in it.
    const id = await insertWikiPage(f, { type: 'fact', title: 'Parking "rules"', confidence: 0.2 });
    await f.client.query('UPDATE wiki_pages SET version = 3 WHERE id = $1', [id]);
    await removeAsBefore(f, id);
    const removed = await pageRow(f, id);

    await runWikiLintForOrg(f.orgId);
    assert.deepEqual(await pageRow(f, id), { ...removed, is_deleted: false });
    assert.equal(removed.version, 3);
    const { entries } = await (await f.app.request('/api/wiki/log')).json();
    const back = entries.filter((entry: any) => entry.details.issue === 'restored');
    assert.deepEqual(back.map((entry: any) => [entry.operation, entry.performed_by, entry.details.message]),
      [['lint', 'system', 'Page "Parking "rules"" is back. The daily check had removed it for its low confidence.']]);

    await runWikiLintForOrg(f.orgId);
    assert.equal(await timesRestored(f, id), 1);

    const slug = `wiki-lint-${id}`;
    assert.equal((await f.app.request(`/api/wiki/${slug}`, { method: 'DELETE' })).status, 200);
    await runWikiLintForOrg(f.orgId);
    assert.equal((await pageRow(f, id)).is_deleted, true, 'a page somebody deletes afterwards stays deleted');
    assert.equal(await timesRestored(f, id), 1);
  });
});

test('a page removed by the check stays deleted when it was changed or deleted again since', { skip: !canRun, concurrency: false }, async () => {
  const { knowledgeRoutes } = await import('../src/routes/knowledge.js');
  const { takeOverAgent } = await import('../src/lib/agent-ownership.js');
  await withFixture(async (f) => {
    f.app.route('/api/spaces', knowledgeRoutes);
    const spaceId = randomUUID();
    await f.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Garden', 'private', $3)", [spaceId, f.orgId, f.userId]);
    await f.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), spaceId, f.userId]);
    const page = (title: string) => insertWikiPage(f, { type: 'fact', title, confidence: 0.2 });
    const [former, agentUser, employee] = [randomUUID(), randomUUID(), randomUUID()];
    /** `f.userId` takes over the agent this page belongs to; its owner has left. */
    const takeOver = async (pageId: string) => {
      const logged = async () => (await f.client.query('SELECT count(*)::int AS n FROM wiki_ops_log WHERE page_id = $1', [pageId])).rows[0].n;
      const before = await logged();
      const taken = await takeOverAgent({ orgId: f.orgId, userId: f.userId }, employee);
      assert.ok('value' in taken && taken.value.taken, JSON.stringify(taken));
      assert.equal(await logged(), before);
    };
    /** Moves the removal into the past, page and note together. */
    const daysAgo = async (id: string) => {
      await f.client.query("UPDATE wiki_pages SET updated_at = updated_at - interval '3 days' WHERE id = $1", [id]);
      await f.client.query("UPDATE wiki_ops_log SET created_at = created_at - interval '3 days' WHERE page_id = $1", [id]);
    };
    try {
      const untouched = await page('Untouched');
      const laterEntry = await page('Later entry');
      const panel = await page('Deleted in the room panel');
      const takenOver = await page('Agent taken over');
      const sameTime = await page('Entry of the same time');
      const byPerson = await page('Deleted by a person');
      await f.client.query("UPDATE wiki_pages SET scope = 'space', space_id = $2 WHERE id = $1", [panel, spaceId]);
      await f.client.query("UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2", [f.orgId, f.userId]);
      for (const [id, kind] of [[former, 'human'], [agentUser, 'agent']] as const) {
        await f.client.query('INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)', [id, `${id}@wiki-lint.test`, `Former ${kind}`, kind, kind === 'agent']);
        await f.client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', $4)", [randomUUID(), f.orgId, id, kind === 'agent']);
      }
      await f.client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
        VALUES ($1, $2, $3, 'Gardener', $4, 'project_manager', 'Fixture', 'conservative', true, true, $5)`, [employee, f.orgId, agentUser, `agent-${employee}`, former]);
      await f.client.query("UPDATE wiki_pages SET scope = 'user', agent_employee_id = $2 WHERE id = $1", [takenOver, employee]);
      for (const id of [untouched, laterEntry, panel, takenOver, sameTime]) {
        await removeAsBefore(f, id);
        await daysAgo(id);
      }
      await db.insert(wikiOpsLog).values({ org_id: f.orgId, operation: 'cascade_update', page_id: laterEntry, performed_by: 'system', details: {} });
      await f.client.query(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, performed_by, created_at)
        SELECT gen_random_uuid()::text, org_id, 'delete', page_id, $2, created_at FROM wiki_ops_log WHERE page_id = $1`, [sameTime, f.userId]);
      // Neither of these two writes an entry.
      assert.equal((await f.app.request(`/api/spaces/${spaceId}/knowledge/${panel}`, { method: 'DELETE' })).status, 200);
      await takeOver(takenOver);
      await db.update(wikiPages).set({ is_deleted: true }).where(eq(wikiPages.id, byPerson));
      await db.insert(wikiOpsLog).values({ org_id: f.orgId, operation: 'delete', page_id: byPerson, performed_by: f.userId });

      await runWikiLintForOrg(f.orgId);
      assert.equal((await pageRow(f, untouched)).is_deleted, false);
      for (const id of [laterEntry, panel, takenOver, sameTime, byPerson]) assert.equal((await pageRow(f, id)).is_deleted, true);

      // The room panel writes no entry for a page that came back either.
      await f.client.query("UPDATE wiki_pages SET scope = 'space', space_id = $2 WHERE id = $1", [untouched, spaceId]);
      assert.equal((await f.app.request(`/api/spaces/${spaceId}/knowledge/${untouched}`, { method: 'DELETE' })).status, 200);
      await runWikiLintForOrg(f.orgId);
      assert.equal((await pageRow(f, untouched)).is_deleted, true);
    } finally {
      await f.client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [f.orgId]);
      await f.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [f.orgId]);
      await f.client.query('DELETE FROM space_members WHERE space_id = $1', [spaceId]);
      await f.client.query('DELETE FROM spaces WHERE id = $1', [spaceId]);
      const accounts = (await f.client.query('SELECT user_id FROM org_members WHERE org_id = $1 AND user_id <> $2', [f.orgId, f.userId])).rows.map((row) => row.user_id);
      await f.client.query('UPDATE users SET agent_employee_id = NULL WHERE id = ANY($1)', [accounts]);
      for (const table of ['audit_log', 'agent_employees', 'org_members']) await f.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [f.orgId]);
      await f.client.query('DELETE FROM users WHERE id = ANY($1)', [accounts]);
    }
  });
});

test('a page comes back for the readers it had', { skip: !canRun, concurrency: false }, async () => {
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const { employeeMcpWikiVisibilityCondition } = await import('../src/lib/mcp-tools/employee-wiki-visibility.js');
  await withFixture(async (f) => {
    const [mate, guest, agent, otherAgent] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [employee, otherEmployee, spaceId] = [randomUUID(), randomUUID(), randomUUID()];
    const people = [[mate, 'member', 'human'], [guest, 'guest', 'human'], [agent, 'member', 'agent'], [otherAgent, 'member', 'agent']] as const;
    try {
      for (const [id, role, kind] of people) {
        await f.client.query('INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)', [id, `${id}@wiki-lint.test`, role, kind, kind === 'agent']);
        await f.client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)', [randomUUID(), f.orgId, id, role]);
      }
      for (const [id, userId] of [[employee, agent], [otherEmployee, otherAgent]] as const) {
        await f.client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
          VALUES ($1, $2, $3, 'Agent', $4, 'project_manager', 'Fixture', 'conservative', true, true, $5)`, [id, f.orgId, userId, `agent-${id}`, f.userId]);
      }
      await f.client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Garden', 'private', $3)", [spaceId, f.orgId, f.userId]);
      await f.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), spaceId, f.userId]);

      const open = await insertWikiPage(f, { type: 'fact', title: 'Open', confidence: 0.2 });
      const own = await insertWikiPage(f, { type: 'fact', title: 'Own', confidence: 0.2 });
      const room = await insertWikiPage(f, { type: 'fact', title: 'Room', confidence: 0.2 });
      const memory = await insertWikiPage(f, { type: 'fact', title: 'Memory', confidence: 0.2 });
      await f.client.query("UPDATE wiki_pages SET scope = 'user', user_id = $2 WHERE id = $1", [own, mate]);
      await f.client.query("UPDATE wiki_pages SET scope = 'space', space_id = $2 WHERE id = $1", [room, spaceId]);
      await f.client.query("UPDATE wiki_pages SET scope = 'user', agent_employee_id = $2 WHERE id = $1", [memory, employee]);

      const readBy = async (userId: string, role: string) => {
        const app = new Hono();
        app.use('*', async (c, next) => {
          c.set('user', { id: userId, email: `${userId}@wiki-lint.test`, org_id: f.orgId, role } as any);
          await next();
        });
        app.route('/api/wiki', wikiRoutes);
        const list = await (await app.request('/api/wiki?limit=100')).json();
        const log = await (await app.request('/api/wiki/log?limit=100')).json();
        const ids = list.pages.map((page: any) => page.id).sort();
        assert.deepEqual([...new Set(log.entries.map((entry: any) => entry.page_id))].sort(), ids, 'Activity names the same pages');
        return ids;
      };
      const readByAgent = async (employeeId: string, userId: string) => (await db.select({ id: wikiPages.id }).from(wikiPages)
        .where(and(eq(wikiPages.org_id, f.orgId), eq(wikiPages.is_deleted, false), employeeMcpWikiVisibilityCondition(employeeId, userId, f.orgId))))
        .map((page) => page.id).sort();
      const readers = async () => ({
        member: await readBy(f.userId, 'member'), mate: await readBy(mate, 'member'), guest: await readBy(guest, 'guest'),
        agent: await readByAgent(employee, agent), otherAgent: await readByAgent(otherEmployee, otherAgent),
      });

      for (const id of [open, own, room, memory]) await removeAsBefore(f, id);
      assert.deepEqual(await readers(), { member: [], mate: [], guest: [], agent: [], otherAgent: [] });
      await runWikiLintForOrg(f.orgId);
      assert.deepEqual(await readers(), {
        member: [open, room].sort(), mate: [open, own].sort(), guest: [], agent: [open, memory].sort(), otherAgent: [open],
      });
    } finally {
      await f.client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [f.orgId]);
      await f.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [f.orgId]);
      await f.client.query('DELETE FROM space_members WHERE space_id = $1', [spaceId]);
      await f.client.query('DELETE FROM spaces WHERE id = $1', [spaceId]);
      await f.client.query('DELETE FROM agent_employees WHERE org_id = $1', [f.orgId]);
      const ids = people.map(([id]) => id);
      await f.client.query('DELETE FROM org_members WHERE user_id = ANY($1)', [ids]);
      await f.client.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
    }
  });
});

/** Upgrade 171.4: adds the entry that names the version the history of a page starts with. */
async function addStartingEntries(f: Fixture): Promise<void> {
  const migration = upgradeManifest.migrations.find(({ version }) => version === '0.3.0-preview.171.4');
  assert.ok(migration, 'the upgrade is in the manifest');
  await f.client.query(readFileSync(new URL(`../../../packages/db/upgrades/${migration.file}`, import.meta.url), 'utf8'));
}

/**
 * A page at version 3, opened to the workspace without an entry of it, then removed by the check.
 * Its last change is `changed` after the note. The note has the local time of `zone`.
 */
async function openedAndRemoved(f: Fixture, title: string, changed: string, zone = 'UTC'): Promise<string> {
  const id = await insertWikiPage(f, { type: 'fact', title, confidence: 0.2 });
  for (const version of [1, 2]) {
    await f.client.query(`INSERT INTO wiki_page_versions (id, page_id, version, title, content, created_at)
      VALUES ($1, $2, $3, $4, $5, now() AT TIME ZONE 'UTC' - interval '3 days')`, [randomUUID(), id, version, title, `Text ${version}`]);
  }
  await removeAsBefore(f, id);
  await f.client.query(`UPDATE wiki_pages SET version = 3, created_via = 'hermes_memory_sync',
    updated_at = now() AT TIME ZONE 'UTC' - interval '1 day' + $2::interval WHERE id = $1`, [id, changed]);
  await f.client.query(`UPDATE wiki_ops_log SET created_at = (page.updated_at - $2::interval) AT TIME ZONE 'UTC' AT TIME ZONE $3
    FROM wiki_pages page WHERE page.id = $1 AND page_id = page.id`, [id, changed, zone]);
  return id;
}

for (const [name, changed, zone] of [
  ['changed just before its note', '-1 second'],
  ['changed at the time of its note', '0 seconds'],
  ['changed 3 seconds after its note', '3 seconds'],
  ['the database in a time zone behind UTC', '-1 second', 'America/New_York'],
] as const) {
  test(`a page opened to the workspace comes back after its starting entry was added: ${name}`, { skip: !canRun, concurrency: false }, async () => {
    const { wikiRoutes } = await import('../src/routes/wiki.js');
    await withFixture(async (f) => {
      f.app.route('/api/wiki', wikiRoutes);
      const id = await openedAndRemoved(f, 'Opened', changed, zone);
      const removed = await pageRow(f, id);
      await addStartingEntries(f);
      const added = (await f.client.query(`SELECT operation, performed_by, details->'version' AS version, created_at::text AS at
        FROM wiki_ops_log WHERE page_id = $1 AND details ? 'changed_fields'`, [id])).rows;
      assert.deepEqual(added, [{ operation: 'update', performed_by: 'system', version: 3, at: removed.updated_at }]);

      const transaction = db.transaction.bind(db);
      const session = mock.method(db, 'transaction', ((run: any, config: any) => transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('TimeZone', ${zone ?? 'UTC'}, true)`);
        return run(tx);
      }, config)) as typeof db.transaction);
      try {
        await runWikiLintForOrg(f.orgId);
        assert.deepEqual(await pageRow(f, id), { ...removed, is_deleted: false });
        await runWikiLintForOrg(f.orgId);
        assert.equal(await timesRestored(f, id), 1);
      } finally {
        session.mock.restore();
      }

      const path = `/api/wiki/wiki-lint-${id}`;
      const history = async () => (await (await f.app.request(`${path}/history`)).json()).versions.map((kept: any) => kept.version);
      assert.deepEqual(await history(), []);
      const edited = await f.app.request(path, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'Text 4' }),
      });
      assert.equal(edited.status, 200);
      assert.deepEqual(await history(), [3], 'its history starts with the version it was opened with');
      assert.equal((await f.app.request(`${path}/history/3`)).status, 200);
      for (const version of [1, 2]) assert.equal((await f.app.request(`${path}/history/${version}`)).status, 404, `version ${version}`);
    });
  });
}

test('a page a person deleted after the note stays deleted, also when its starting entry was added', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const deleted: string[] = [];
    // The delete of a page writes an entry and leaves updated_at; the room panel does the opposite.
    for (const changed of ['-1 second', '0 seconds', '3 seconds']) for (const after of ['0 seconds', '1 second', '1 hour']) {
      const id = await openedAndRemoved(f, `Deleted ${after} later`, changed);
      await f.client.query(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, performed_by, created_at)
        SELECT gen_random_uuid()::text, org_id, 'delete', page_id, $2, created_at + $3::interval FROM wiki_ops_log WHERE page_id = $1`, [id, f.userId, after]);
      deleted.push(id);
    }
    deleted.push(await openedAndRemoved(f, 'Deleted in the room panel', '1 minute'));
    const untouched = await openedAndRemoved(f, 'Untouched', '3 seconds');
    const live = async () => (await f.client.query('SELECT id FROM wiki_pages WHERE org_id = $1 AND is_deleted = false', [f.orgId])).rows.map((row) => row.id);

    await runWikiLintForOrg(f.orgId);
    assert.deepEqual(await live(), [untouched]);
    await addStartingEntries(f);
    const { rows: [added] } = await f.client.query("SELECT count(*)::int AS n FROM wiki_ops_log WHERE page_id = ANY($1) AND details ? 'changed_fields'", [deleted]);
    assert.equal(added.n, deleted.length);
    await runWikiLintForOrg(f.orgId);
    assert.deepEqual(await live(), [untouched]);
  });
});

test('two checks at once bring a page back once, 500 pages in a run, and only in their workspace', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (other) => {
    const elsewhere = await insertWikiPage(other, { type: 'fact', title: 'Elsewhere', confidence: 0.2 });
    await removeAsBefore(other, elsewhere);
    await withFixture(async (f) => {
      await f.client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, confidence, is_deleted, created_at, updated_at)
        SELECT gen_random_uuid()::text, $1, 'org', 'fact', 'Page ' || n, 'page-' || n, 'Text', 0.2, true, now(), now() AT TIME ZONE 'UTC' - interval '1 day' FROM generate_series(1, 510) n`, [f.orgId]);
      await f.client.query(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
        SELECT gen_random_uuid()::text, org_id, 'lint', id, '{"issue":"decayed"}'::jsonb, 'system', now() - interval '1 day' FROM wiki_pages WHERE org_id = $1`, [f.orgId]);
      const counts = async () => (await f.client.query(`SELECT
        (SELECT count(*)::int FROM wiki_pages WHERE org_id = $1 AND is_deleted = false) AS live,
        (SELECT count(*)::int FROM wiki_ops_log WHERE org_id = $1 AND details->>'issue' = 'restored') AS notes`, [f.orgId])).rows[0];

      await runWikiLintForOrg(f.orgId);
      assert.deepEqual(await counts(), { live: 500, notes: 500 });
      await runWikiLintForOrg(f.orgId, 2);
      assert.deepEqual(await counts(), { live: 510, notes: 510 });
    });
    assert.equal((await pageRow(other, elsewhere)).is_deleted, true);
  });
});

test('501 removed pages come back in two nights, whatever else people deleted', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    // The table statistics are those of a new workspace: no pages, and nothing known about the log. Only a superuser may set them.
    const superuser = (await f.client.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper;
    if (superuser) {
      for (const table of ['wiki_ops_log', 'wiki_pages']) await f.client.query(`VACUUM ${table}`);
      await f.client.query(`DELETE FROM pg_statistic WHERE starelid IN ('wiki_pages'::regclass, 'wiki_ops_log'::regclass)`);
      await f.client.query(`UPDATE pg_class SET reltuples = 0, relpages = 1 WHERE oid = 'wiki_pages'::regclass`);
      await f.client.query(`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE oid = 'wiki_ops_log'::regclass`);
    }
    // Every second page was deleted by a person: some with an entry of theirs after the check's, some with no removal by the check at all.
    await f.client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, confidence, is_deleted, created_at, updated_at)
      SELECT gen_random_uuid()::text, $1, 'org', 'fact', CASE WHEN n % 2 = 0 THEN 'Removed' WHEN n % 4 = 1 THEN 'By a person since' ELSE 'By a person' END,
        'page-' || n, 'Text', 0.2, true, now(), now() AT TIME ZONE 'UTC' - interval '2 days' + n * interval '1 minute' FROM generate_series(1, 1002) n`, [f.orgId]);
    await f.client.query(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
      SELECT gen_random_uuid()::text, org_id, 'lint', id, '{"issue":"decayed"}'::jsonb, 'system', updated_at AT TIME ZONE 'UTC' FROM wiki_pages WHERE org_id = $1 AND title <> 'By a person'`, [f.orgId]);
    await f.client.query(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, performed_by, created_at)
      SELECT gen_random_uuid()::text, org_id, 'delete', id, $2, updated_at AT TIME ZONE 'UTC' + interval '1 minute' FROM wiki_pages WHERE org_id = $1 AND title <> 'Removed'`, [f.orgId, f.userId]);
    const live = async () => (await f.client.query('SELECT title, count(*)::int AS n FROM wiki_pages WHERE org_id = $1 AND is_deleted = false GROUP BY title', [f.orgId])).rows;

    await runWikiLintForOrg(f.orgId);
    assert.deepEqual(await live(), [{ title: 'Removed', n: 500 }]);
    await runWikiLintForOrg(f.orgId);
    assert.deepEqual(await live(), [{ title: 'Removed', n: 501 }]);
    // The next tests find the pages table as in a new database: nothing known about it.
    if (superuser) await f.client.query(`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE oid = 'wiki_pages'::regclass`);
  });
});
