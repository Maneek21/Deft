/**
 * Task 2.3 — decisions is_reversed integration test.
 *
 * Run: pnpm --filter @deft/api test -- decisions-is-reversed
 *
 * Verifies that:
 *  1. PATCH /api/decisions/:id with { is_reversed: true } appends 'reversed' to tags
 *     on the wiki_pages row and leaves its confidence as it is.
 *  2. PATCH with { is_reversed: false } removes 'reversed' and leaves the confidence too.
 *  3. The tag alone says that a decision is reversed, at any confidence.
 *
 * Uses a real Postgres DB (defaults to postgres://postgres:postgres@localhost:5432/deft).
 * All inserted rows are cleaned up in finally blocks.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Hono } from 'hono';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';

const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';
const USER_ID = '329fe0f6-39b3-4f66-8e6d-539ad7f4906a'; // Alex PM

let testApp: Hono | null = null;
let wikiPageId: string | null = null;
let seededUser = false;
let seededMemberId: string | null = null;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

before(async () => {
  // Seed an active org member (role='member') so fail-closed org-memory writes pass,
  // plus a wiki_pages row with type='decision', confidence=0.9, tags=[].
  wikiPageId = await withClient(async (c) => {
    const userRes = await c.query(
      `INSERT INTO users (id, email, name)
       VALUES ($1, $2, 'Alex PM')
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [USER_ID, `decisions-reversed-${USER_ID}@test.local`],
    );
    seededUser = userRes.rowCount === 1;

    const memberRes = await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING
       RETURNING id`,
      [ORG_ID, USER_ID],
    );
    seededMemberId = memberRes.rows[0]?.id ?? null;

    const r = await c.query(
      `INSERT INTO wiki_pages
        (id, org_id, type, title, slug, content, confidence, tags, is_deleted, version)
       VALUES
        (gen_random_uuid()::text, $1, 'decision', 'Ship the monorepo',
         'ship-the-monorepo-' || extract(epoch from now())::text,
         'We decided to ship the monorepo by end of Q2.', 0.9, ARRAY[]::text[], false, 1)
       RETURNING id`,
      [ORG_ID],
    );
    return r.rows[0].id as string;
  });

  // Build a test Hono app that injects an authenticated user, bypassing JWT
  const { decisionRoutes } = await import('../src/routes/decisions.js');
  testApp = new Hono();
  testApp.use('*', async (c, next) => {
    c.set('user', {
      id: USER_ID,
      email: 'maneek@test.com',
      org_id: ORG_ID,
      role: 'member',
    } as any);
    await next();
  });
  testApp.route('/api/decisions', decisionRoutes);
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  testApp.route('/api/wiki', wikiRoutes);
});

after(async () => {
  await withClient(async (c) => {
    if (wikiPageId) {
      await c.query(`DELETE FROM wiki_ops_log WHERE page_id = $1`, [wikiPageId]);
      await c.query(`DELETE FROM wiki_pages WHERE id = $1`, [wikiPageId]);
    }
    if (seededMemberId) {
      await c.query(`DELETE FROM org_members WHERE id = $1`, [seededMemberId]);
    }
    if (seededUser) {
      await c.query(`DELETE FROM users WHERE id = $1`, [USER_ID]);
    }
  });
});

function app(): Hono {
  if (!testApp) throw new Error('test app not initialized');
  return testApp;
}

// ─────────────────────────────────────────────────────────────────────────────

test('PATCH /api/decisions/:id with is_reversed=true keeps the confidence and sets tags=["reversed"]', async () => {
  assert.ok(wikiPageId, 'wikiPageId must be set');

  const res = await app().request(`/api/decisions/${wikiPageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_reversed: true }),
  });

  const body = await res.json();
  assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(body)}`);
  assert.equal(body.is_reversed, true, 'response should include is_reversed=true');

  // Verify wiki_pages row updated
  await withClient(async (c) => {
    const r = await c.query(
      `SELECT confidence, tags FROM wiki_pages WHERE id = $1`,
      [wikiPageId],
    );
    assert.equal(r.rows.length, 1, 'wiki page row must exist');
    assert.ok(
      Math.abs(parseFloat(r.rows[0].confidence) - 0.9) < 1e-6,
      `confidence should stay 0.9, got ${r.rows[0].confidence}`,
    );
    assert.ok(
      r.rows[0].tags.includes('reversed'),
      `tags should contain 'reversed', got ${JSON.stringify(r.rows[0].tags)}`,
    );
  });
});

test('PATCH /api/decisions/:id with is_reversed=false keeps the confidence and removes "reversed" from tags', async () => {
  assert.ok(wikiPageId, 'wikiPageId must be set');

  const res = await app().request(`/api/decisions/${wikiPageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_reversed: false }),
  });

  const body = await res.json();
  assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(body)}`);
  assert.equal(body.is_reversed, false, 'response should include is_reversed=false');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT confidence, tags FROM wiki_pages WHERE id = $1`,
      [wikiPageId],
    );
    assert.equal(r.rows.length, 1, 'wiki page row must exist');
    assert.ok(
      Math.abs(parseFloat(r.rows[0].confidence) - 0.9) < 1e-6,
      `confidence should stay 0.9, got ${r.rows[0].confidence}`,
    );
    assert.ok(
      !r.rows[0].tags.includes('reversed'),
      `tags should NOT contain 'reversed', got ${JSON.stringify(r.rows[0].tags)}`,
    );
  });
});

test('GET /api/decisions returns decisions from wiki_pages type=decision', async () => {
  assert.ok(wikiPageId, 'wikiPageId must be set');

  const res = await app().request('/api/decisions', { method: 'GET' });
  assert.equal(res.status, 200, `Expected 200, got ${res.status}`);

  const body = await res.json();
  assert.ok(Array.isArray(body.decisions), 'response should have decisions array');

  const found = body.decisions.find((d: any) => d.id === wikiPageId);
  assert.ok(found, 'seeded wiki_pages decision should appear in GET /api/decisions');
  assert.ok(found.decision_text, 'decision_text field should be present');
});

test('only the tag makes a decision reversed, whatever its confidence', async () => {
  const read = async () => {
    const one = await (await app().request(`/api/decisions/${wikiPageId}`)).json();
    const { decisions } = await (await app().request('/api/decisions?limit=100')).json();
    const listed = decisions.find((d: any) => d.id === wikiPageId);
    assert.equal(listed.is_reversed, one.is_reversed);
    assert.equal(listed.confidence, one.confidence);
    return [one.is_reversed, Number(one.confidence.toFixed(2))];
  };
  const store = (confidence: number, tags: string[] | null) =>
    withClient((c) => c.query('UPDATE wiki_pages SET confidence = $2, tags = $3 WHERE id = $1', [wikiPageId, confidence, tags]));
  const patch = async (body: unknown) => {
    const res = await app().request(`/api/decisions/${wikiPageId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  for (const tags of [null, [], ['infra']]) {
    await store(0.2, tags);
    assert.deepEqual(await read(), [false, 0.2], `not reversed with the tags ${JSON.stringify(tags)}`);
  }
  const tagged = await patch({ tags: ['billing'] });
  assert.equal(tagged.is_reversed, false, 'the answer to a change says the same');
  assert.ok(Math.abs(tagged.confidence - 0.2) < 1e-6);
  for (const confidence of [0.2, 0.9, 1]) {
    await store(confidence, ['infra', 'reversed']);
    assert.deepEqual(await read(), [true, confidence]);
  }

  // Reversing one and making it active again changes the tag and nothing else.
  for (const confidence of [0.4, 1]) {
    await store(confidence, ['infra']);
    await patch({ is_reversed: true });
    assert.deepEqual(await read(), [true, confidence]);
    await patch({ is_reversed: false });
    assert.deepEqual(await read(), [false, confidence]);
  }
});

test('the list of Knowledge pages gives the tags, by which its page shows a decision as reversed', async () => {
  for (const tags of [['infra'], ['infra', 'reversed']]) {
    await withClient((c) => c.query('UPDATE wiki_pages SET confidence = 0.2, tags = $2 WHERE id = $1', [wikiPageId, tags]));
    for (const search of ['', '&q=monorepo']) {
      const { pages } = await (await app().request(`/api/wiki?type=decision&limit=100${search}`)).json();
      assert.deepEqual(pages.find((page: any) => page.id === wikiPageId)?.tags, tags);
    }
  }
});

test('PATCH /api/decisions/:id returns 404 for unknown id', async () => {
  const res = await app().request('/api/decisions/nonexistent-id-xyz', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_reversed: true }),
  });
  assert.equal(res.status, 404);
});
