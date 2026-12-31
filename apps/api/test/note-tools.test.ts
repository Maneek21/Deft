/**
 * Block 2.1 — note agent tools tests, since notes became documents (F15).
 *
 * Run: pnpm --filter @deft/api test test/note-tools.test.ts
 *
 * Exercises the executeAction switch cases for search_notes, create_note,
 * read_note and note_to_wiki: they keep their names and parameters and read
 * and write documents (lib/legacy-notes.ts). Runs in its own fixture
 * workspace (setupDrivesFixture), removed afterwards.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeDb } from '../src/lib/db.js';
import { executeAction, executeActionDirect } from '../src/lib/agent-actions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let user: string;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('note-tools');
  user = fx.people.member;
});

after(async () => {
  if (skip) return;
  if (fx) {
    for (const table of ['action_receipts', 'agent_action_approvers']) {
      await fx.client.query(`DELETE FROM ${table} WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id = $1)`, [fx.orgId]).catch(() => {});
    }
    await fx.client.query('DELETE FROM agent_actions WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM wiki_pages WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

const run = (action: string, params: Record<string, unknown>, tier: 'auto' | 'quick' = 'quick') =>
  executeActionDirect(action, params, fx.orgId, user, null, tier);

/**
 * note_to_wiki never runs directly (lane SECFIX): a direct call stores a
 * full-review card for its requester, and the executor runs once that card is
 * approved (test/security-rank0-http-db.test.ts covers the approval itself).
 * The executor publishes only under a known approval; here, the requester's own.
 */
async function publish(params: Record<string, unknown>) {
  const queued = await run('note_to_wiki', params);
  assert.deepEqual([queued.success, queued.requiresApproval, queued.approvalTier], [false, true, 'full'], JSON.stringify(queued));
  return executeAction(queued.actionId, 'note_to_wiki', params, fx.orgId, user, { approvedByUserId: user });
}

test('create_note creates a document in My drive and returns its id', { skip }, async () => {
  const r = await run('create_note', { title: 'Block 2.1 test note', content: '<p>body</p>' });
  assert.equal(r.success, true, `expected success, got ${JSON.stringify(r)}`);
  assert.ok(r.result.note_id, 'note_id returned');
  assert.equal(r.result.document_id, r.result.note_id);
  const { rows: [row] } = await fx.client.query(`SELECT d.title, d.content_text, drive.kind, drive.owner_user_id
    FROM documents d JOIN drives drive ON drive.id = d.drive_id WHERE d.id = $1`, [r.result.note_id]);
  assert.equal(row.title, 'Block 2.1 test note');
  assert.equal(row.content_text.trim(), 'body');
  assert.deepEqual([row.kind, row.owner_user_id], ['personal', user], 'private by default: My drive');
  assert.equal((await fx.client.query('SELECT 1 FROM notes WHERE org_id = $1', [fx.orgId])).rowCount, 0, 'no note row');
});

test('create_note rejects empty title', { skip }, async () => {
  const r = await run('create_note', { title: '' });
  assert.equal(r.success, false);
  assert.ok(r.error?.includes('title is required'));
});

test('create_note rejects visibility=space without space id', { skip }, async () => {
  const r = await run('create_note', { title: 'bad', visibility: 'space' });
  assert.equal(r.success, false);
  assert.ok(r.error?.includes('visibility_space_id'));
});

test('search_notes matches on title + content + scope', { skip }, async () => {
  const mark = `FOO${randomUUID().slice(0, 6)}`;
  const c1 = await run('create_note', { title: `Unique ${mark} marker`, content: '' });
  const c2 = await run('create_note', { title: `Another with ${mark} inside`, content: `<p>Also ${mark} in content</p>`, visibility: 'org' });
  assert.ok(c1.success && c2.success);

  const r = await run('search_notes', { query: mark }, 'auto');
  assert.equal(r.success, true);
  const titles = r.result.notes.map((n: any) => n.title);
  assert.ok(titles.includes(`Unique ${mark} marker`));
  assert.ok(titles.includes(`Another with ${mark} inside`));

  // Both are mine.
  const rMine = await run('search_notes', { query: mark, scope: 'mine' }, 'auto');
  assert.equal(rMine.result.count, 2);

  // Scope org: documents in open drives (an org note is in Shared notes).
  const rOrg = await run('search_notes', { query: mark, scope: 'org' }, 'auto');
  const orgTitles = rOrg.result.notes.map((n: any) => n.title);
  assert.ok(orgTitles.includes(`Another with ${mark} inside`));
  assert.ok(!orgTitles.includes(`Unique ${mark} marker`), 'private note excluded from org scope');
});

test('search_notes rejects empty query', { skip }, async () => {
  const r = await run('search_notes', { query: '' }, 'auto');
  assert.equal(r.success, false);
});

test('read_note returns the document, its content as Markdown', { skip }, async () => {
  const c = await run('create_note', { title: 'Readable', content: '<p>body</p>' });
  const r = await run('read_note', { note_id: c.result.note_id }, 'auto');
  assert.equal(r.success, true);
  assert.equal(r.result.title, 'Readable');
  assert.equal(r.result.content.trim(), 'body');
  assert.equal(r.result.content_format, 'markdown');
  assert.equal(r.result.url, `/d/${c.result.note_id}`);
});

test('read_note rejects non-existent id with a clear error', { skip }, async () => {
  const r = await run('read_note', { note_id: randomUUID() }, 'auto');
  assert.equal(r.success, false);
  assert.ok(r.error?.includes('Note not found'));
});

test('note_to_wiki promotes a document and returns the new wiki slug', { skip }, async () => {
  const c = await run('create_note', { title: 'Quarterly OKRs summary', content: '<p>Q2 priorities…</p>', visibility: 'org' });
  const r = await publish({ note_id: c.result.note_id, type: 'resource' });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(r.result.wiki_page_id);
  assert.equal(r.result.slug, 'quarterly-okrs-summary');
  const { rows: [page] } = await fx.client.query('SELECT title, content, type FROM wiki_pages WHERE id = $1', [r.result.wiki_page_id]);
  assert.equal(page.title, 'Quarterly OKRs summary');
  assert.equal(page.content.trim(), 'Q2 priorities…', 'the document\'s Markdown');
  assert.equal(page.type, 'resource');
});

async function assertSlugMatchesRowAndAudit(wikiPageId: string, expectedSlug: string) {
  const { rows: [page] } = await fx.client.query<{ slug: string }>(
    'SELECT slug FROM wiki_pages WHERE org_id = $1 AND id = $2',
    [fx.orgId, wikiPageId],
  );
  const { rows: [audit] } = await fx.client.query<{ slug: string | null }>(
    `SELECT after_state->>'slug' AS slug FROM audit_log
     WHERE org_id = $1 AND action = 'note_to_wiki' AND entity_id = $2`,
    [fx.orgId, wikiPageId],
  );
  assert.equal(page?.slug, expectedSlug);
  assert.equal(audit?.slug, expectedSlug);
}

test('note_to_wiki generates a unique slug when one collides', { skip }, async () => {
  const c1 = await run('create_note', { title: 'Colliding name', content: 'a', visibility: 'org' });
  const c2 = await run('create_note', { title: 'Colliding name', content: 'b', visibility: 'org' });
  const w1 = await publish({ note_id: c1.result.note_id });
  const w2 = await publish({ note_id: c2.result.note_id });
  assert.notEqual(w1.result.slug, w2.result.slug, 'second slug disambiguated');
  assert.equal(w1.result.slug, 'colliding-name');
  assert.equal(w2.result.slug, 'colliding-name-2');
  for (const w of [w1, w2]) await assertSlugMatchesRowAndAudit(w.result.wiki_page_id, w.result.slug);
});

test('note_to_wiki guards reserved and empty-normalizing titles, keeps distinct normalization, and handles concurrent duplicates', { skip }, async () => {
  for (const word of ['Graph', 'Log', 'Stats', 'Contradictions', 'Export', 'Doctor']) {
    const doc = await run('create_note', { title: word, content: `body ${word}`, visibility: 'org' });
    assert.equal(doc.success, true, JSON.stringify(doc));
    const promoted = await publish({ note_id: doc.result.note_id });
    assert.equal(promoted.success, true, JSON.stringify(promoted));
    const expected = `${word.toLowerCase()}-page`;
    assert.equal(promoted.result.slug, expected);
    await assertSlugMatchesRowAndAudit(promoted.result.wiki_page_id, expected);
  }

  const empty1 = await run('create_note', { title: '!!!', content: 'empty 1', visibility: 'org' });
  const empty2 = await run('create_note', { title: '???', content: 'empty 2', visibility: 'org' });
  const pEmpty1 = await publish({ note_id: empty1.result.note_id });
  const pEmpty2 = await publish({ note_id: empty2.result.note_id });
  assert.equal(pEmpty1.success, true, JSON.stringify(pEmpty1));
  assert.equal(pEmpty2.success, true, JSON.stringify(pEmpty2));
  assert.equal(pEmpty1.result.slug, 'untitled-note');
  assert.equal(pEmpty2.result.slug, 'untitled-note-2');
  await assertSlugMatchesRowAndAudit(pEmpty1.result.wiki_page_id, pEmpty1.result.slug);
  await assertSlugMatchesRowAndAudit(pEmpty2.result.wiki_page_id, pEmpty2.result.slug);

  // Distinct normalization turns punctuation runs into hyphens.
  const punctuated = await run('create_note', { title: 'Q2/API_Review', content: 'notes', visibility: 'org' });
  const pPunctuated = await publish({ note_id: punctuated.result.note_id });
  assert.equal(pPunctuated.success, true, JSON.stringify(pPunctuated));
  assert.equal(pPunctuated.result.slug, 'q2-api-review');
  await assertSlugMatchesRowAndAudit(pPunctuated.result.wiki_page_id, 'q2-api-review');

  // Hold the base slug in an uncommitted row so two promotions race for the same address.
  const n1 = await run('create_note', { title: 'Concurrent note', content: 'first', visibility: 'org' });
  const n2 = await run('create_note', { title: 'Concurrent note', content: 'second', visibility: 'org' });
  const q1 = await run('note_to_wiki', { note_id: n1.result.note_id });
  const q2 = await run('note_to_wiki', { note_id: n2.result.note_id });
  assert.ok(q1.actionId && q2.actionId);

  let req1: ReturnType<typeof executeAction> | undefined;
  let req2: ReturnType<typeof executeAction> | undefined;
  await fx.client.query('BEGIN');
  try {
    await fx.client.query("SET LOCAL lock_timeout = '5s'");
    await fx.client.query(
      `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content)
       VALUES ($1, $2, 'org', 'fact', 'Concurrent note', 'concurrent-note', 'hold')`,
      [randomUUID(), fx.orgId],
    );
    req1 = executeAction(q1.actionId, 'note_to_wiki', { note_id: n1.result.note_id }, fx.orgId, user, { approvedByUserId: user });
    req2 = executeAction(q2.actionId, 'note_to_wiki', { note_id: n2.result.note_id }, fx.orgId, user, { approvedByUserId: user });

    const deadline = Date.now() + 4_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      const { rows } = await fx.client.query<{ n: number }>(
        `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
         WHERE NOT granted AND locktype = 'transactionid'
           AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
      );
      waiting = rows[0]?.n ?? 0;
      if (waiting === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(waiting, 2, 'both concurrent promotions reach the page insert together');
  } finally {
    await fx.client.query('ROLLBACK');
    await Promise.allSettled([req1, req2]);
  }

  const [r1, r2] = await Promise.all([req1!, req2!]);
  assert.equal(r1.success, true, JSON.stringify(r1));
  assert.equal(r2.success, true, JSON.stringify(r2));
  assert.notEqual(r1.result.wiki_page_id, r2.result.wiki_page_id);
  assert.notEqual(r1.result.slug, r2.result.slug);
  assert.ok([r1.result.slug, r2.result.slug].includes('concurrent-note'));
  const suffixed = r1.result.slug === 'concurrent-note' ? r2.result.slug : r1.result.slug;
  assert.equal(suffixed, 'concurrent-note-2');
  await assertSlugMatchesRowAndAudit(r1.result.wiki_page_id, r1.result.slug);
  await assertSlugMatchesRowAndAudit(r2.result.wiki_page_id, r2.result.slug);
});

test('note_to_wiki refuses a document shared with the caller alone', { skip }, async () => {
  const theirs = await executeActionDirect('create_note', { title: 'Their private note', content: 'x' }, fx.orgId, fx.people.member2, null, 'quick');
  await fx.share(theirs.result.note_id, { user }, 'view');
  const r = await publish({ note_id: theirs.result.note_id });
  assert.equal(r.success, false);
  assert.equal(r.error, 'That document cannot be published to Knowledge. You can publish a document you created, or one in a drive open to the whole workspace.');
});
