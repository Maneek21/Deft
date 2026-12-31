/**
 * New `wiki_write` proposals derive a guarded, non-empty create slug that
 * matches between proposal and approval, refuse unusable frozen targets and
 * occupied slugs without substitution, and preserve updates on existing pages
 * by exact slug and revision.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/wiki-proposal-target-slug.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { TARGET_KEY, wikiProposalTargetValues } from '../src/lib/wiki-proposal-target.js';
import {
  durabilityDatabaseUrl,
  setupDurabilityFixture,
  type DurabilityFixture,
} from './fixtures/agent-action-durability-fixture.js';

const canRun = Boolean(durabilityDatabaseUrl);
const CHANGED = 'The wiki page changed after this update was proposed, so it was not applied. Review the current page and propose the update again.';
const EXISTS = 'This page could not be created as proposed. Ask for the proposal again.';
const UNVERIFIABLE = 'This wiki proposal does not record the page revision it was made against, so it was not applied. Ask for the update again.';

let f: DurabilityFixture;
let agentUserId: string;

before(async () => {
  if (!canRun) return;
  f = await setupDurabilityFixture('WS');
  agentUserId = randomUUID();
  await f.client.query(
    `INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Wiki slug agent', 'agent', true, true)`,
    [agentUserId, `wiki-slug-agent-${agentUserId}@example.test`],
  );
  await f.client.query(
    'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
    [randomUUID(), f.orgId, agentUserId, 'member'],
  );
});

after(async () => {
  if (f) await f.teardown();
});

async function chatProposal(params: Record<string, unknown>): Promise<string> {
  const persisted = await persistAgentReplyWithActions({
    orgId: f.orgId,
    spaceId: f.spaceId,
    userId: f.requesterId,
    agentUserId,
    content: 'Prepared a wiki change for review.',
    metadata: {},
    pendingActions: [{ action: 'wiki_write', params, approval_tier: 'quick', tool_use_id: null, source: 'action_compiler' }],
  });
  assert.equal(persisted.actions.length, 1);
  return persisted.actions[0]!.id;
}

async function planProposal(params: Record<string, unknown>): Promise<string> {
  const result = await executeActionDirect('wiki_write', params, f.orgId, f.requesterId, null, 'quick', {
    source: 'plan',
    forceApproval: true,
  });
  assert.equal(result.requiresApproval, true);
  return result.actionId;
}

async function approve(actionId: string) {
  const response = await f.as(f.requesterId, `/api/agent/actions/${actionId}/approve`, { method: 'POST' });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function actionRow(actionId: string) {
  const [row] = (await f.client.query(
    'SELECT approval_status, executed_at, error, result, before_state FROM agent_actions WHERE org_id = $1 AND id = $2',
    [f.orgId, actionId],
  )).rows;
  return row;
}

async function pagesAt(slug: string) {
  return (await f.client.query(
    'SELECT id, title, content, version FROM wiki_pages WHERE org_id = $1 AND slug = $2',
    [f.orgId, slug],
  )).rows;
}

async function totalPages(): Promise<number> {
  return Number((await f.client.query('SELECT count(*)::int AS n FROM wiki_pages WHERE org_id = $1', [f.orgId])).rows[0].n);
}

async function ensureSlugOccupied(slug: string): Promise<{ id: string; title: string; content: string; version: number }> {
  const existing = await pagesAt(slug);
  if (existing[0]) return existing[0];
  const id = randomUUID();
  await f.client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, version)
     VALUES ($1, $2, 'org', 'fact', 'Existing owner', $3, 'Existing content', 1)`,
    [id, f.orgId, slug],
  );
  return (await pagesAt(slug))[0]!;
}

test('wikiProposalTargetValues guards reserved and non-Latin create titles while preserving ordinary normalization', async () => {
  const cases = [
    ['Graph', 'graph-page'],
    ['log', 'log-page'],
    ['  STATS! ', 'stats-page'],
    ['Contradictions', 'contradictions-page'],
    ['Export', 'export-page'],
    ['---Doctor---', 'doctor-page'],
    ['決定事項', 'page'],
    ['🚀', 'page'],
    ['!!!', 'page'],
    ["Release v1.2 / API's guide", 'release-v1-2-api-s-guide'],
    ['Graph overview', 'graph-overview'],
    ['graph-page', 'graph-page'],
  ] as const;

  for (const [title, expected] of cases) {
    const target = await wikiProposalTargetValues('wiki_write', { title, content: 'Body', type: 'fact' }, 'org-1', 'user-1');
    assert.deepEqual(target.before_state?.[TARGET_KEY], { v: 1, mode: 'create', slug: expected }, title);
  }
});

test('wiki_write create proposals freeze and create identical guarded slugs for reserved, non-Latin and ordinary titles', { skip: !canRun }, async () => {
  const reservedCases = [
    ['Graph', 'graph-page', 'graph', chatProposal],
    ['Log', 'log-page', 'log', chatProposal],
    ['Stats', 'stats-page', 'stats', chatProposal],
    ['Contradictions', 'contradictions-page', 'contradictions', planProposal],
    ['Export', 'export-page', 'export', planProposal],
    ['Doctor', 'doctor-page', 'doctor', planProposal],
  ] as const;

  for (const [title, expectedSlug, reservedSlug, propose] of reservedCases) {
    const actionId = await propose({ title, content: `Content for ${title}`, type: 'fact', wiki_write_mode: 'create' });
    const before = await actionRow(actionId);
    assert.deepEqual(before.before_state?.[TARGET_KEY], { v: 1, mode: 'create', slug: expectedSlug });

    const answer = await approve(actionId);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const after = await actionRow(actionId);
    assert.equal(after.result?.action, 'created');
    assert.equal(after.result?.slug, expectedSlug);
    const created = await pagesAt(expectedSlug);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, title);
    assert.equal((await pagesAt(reservedSlug)).length, 0);
  }

  const nonLatinId = await chatProposal({ title: '決定事項', content: 'Non-Latin body', type: 'fact', wiki_write_mode: 'create' });
  assert.deepEqual((await actionRow(nonLatinId)).before_state?.[TARGET_KEY], { v: 1, mode: 'create', slug: 'page' });
  const nonLatinApproved = await approve(nonLatinId);
  assert.equal(nonLatinApproved.status, 200, JSON.stringify(nonLatinApproved.body));
  assert.equal((await actionRow(nonLatinId)).result?.slug, 'page');
  assert.equal((await pagesAt('page')).length, 1);
  assert.equal((await pagesAt('')).length, 0);

  const ordinaryId = await chatProposal({ title: 'Guide v1.2', content: 'Ordinary body', type: 'fact', wiki_write_mode: 'create' });
  assert.deepEqual((await actionRow(ordinaryId)).before_state?.[TARGET_KEY], { v: 1, mode: 'create', slug: 'guide-v1-2' });
  const ordinaryApproved = await approve(ordinaryId);
  assert.equal(ordinaryApproved.status, 200, JSON.stringify(ordinaryApproved.body));
  assert.equal((await actionRow(ordinaryId)).result?.slug, 'guide-v1-2');
  assert.equal((await pagesAt('guide-v1-2')).length, 1);
});

test('wiki_write create refuses when the guarded target slug is occupied without substituting another slug', { skip: !canRun }, async () => {
  for (const [title, guardedSlug] of [['Stats!', 'stats-page'], ['会議メモ', 'page']] as const) {
    const actionId = await chatProposal({ title, content: 'Conflicting content', type: 'fact', wiki_write_mode: 'create' });
    assert.deepEqual((await actionRow(actionId)).before_state?.[TARGET_KEY], { v: 1, mode: 'create', slug: guardedSlug });

    const existing = await ensureSlugOccupied(guardedSlug);
    const beforeCount = await totalPages();

    const first = await approve(actionId);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'failed');
    assert.equal(first.body.code, 'WIKI_PAGE_NOT_CREATED');
    assert.equal(first.body.error, EXISTS);

    const row = await actionRow(actionId);
    assert.equal(row.approval_status, 'approved');
    assert.ok(row.executed_at);
    assert.equal(row.error, EXISTS);

    const replay = await approve(actionId);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.status, 'failed');
    assert.equal(replay.body.code, 'WIKI_PAGE_NOT_CREATED');
    assert.equal(await totalPages(), beforeCount);
    assert.deepEqual(await pagesAt(guardedSlug), [existing]);
  }
});

test('wiki_write safely refuses previously frozen reserved or blank create targets as unverifiable', { skip: !canRun }, async () => {
  const legacyCases = [
    ['Graph', 'graph'],
    ['Doctor', 'DOCTOR'],
    ['Export', 'export'],
    ['決定メモ', ''],
    ['Blank', '   '],
  ] as const;

  for (const [title, badSlug] of legacyCases) {
    const actionId = randomUUID();
    await f.client.query(
      `INSERT INTO agent_actions (id, org_id, user_id, source, action, params, before_state, approval_tier, approval_status)
       VALUES ($1, $2, $3, 'mention', 'wiki_write', $4::jsonb, $5::jsonb, 'quick', 'pending')`,
      [
        actionId,
        f.orgId,
        f.requesterId,
        JSON.stringify({ title, content: 'Legacy body', type: 'fact', wiki_write_mode: 'create' }),
        JSON.stringify({ [TARGET_KEY]: { v: 1, mode: 'create', slug: badSlug } }),
      ],
    );
    const beforeCount = await totalPages();

    const first = await approve(actionId);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'failed');
    assert.equal(first.body.code, 'WIKI_PROPOSAL_UNVERIFIABLE');
    assert.equal(first.body.error, UNVERIFIABLE);

    const row = await actionRow(actionId);
    assert.equal(row.approval_status, 'approved');
    assert.ok(row.executed_at);
    assert.equal(row.error, UNVERIFIABLE);

    const replay = await approve(actionId);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.code, 'WIKI_PROPOSAL_UNVERIFIABLE');
    assert.equal(await totalPages(), beforeCount);
    assert.equal((await pagesAt(badSlug)).length, 0);
  }
});

test('wiki_write updates an existing page with a reserved slug by exact slug and revision', { skip: !canRun }, async () => {
  const existingId = randomUUID();
  await f.client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, version)
     VALUES ($1, $2, 'org', 'fact', 'Legacy graph', 'graph', 'Original summary', 'Original graph content', 1)`,
    [existingId, f.orgId],
  );

  const updateId = await chatProposal({
    slug: 'graph',
    title: 'Legacy graph',
    content: 'Updated graph content',
    type: 'fact',
    wiki_write_mode: 'update',
  });
  const frozen = (await actionRow(updateId)).before_state?.[TARGET_KEY];
  assert.equal(frozen?.mode, 'update');
  assert.equal(frozen?.slug, 'graph');
  assert.equal(frozen?.page_id, existingId);
  assert.ok(frozen?.revision);

  const applied = await approve(updateId);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const updated = await pagesAt('graph');
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, existingId);
  assert.equal(updated[0].content, 'Updated graph content');
  assert.equal(updated[0].version, 2);

  const staleId = await chatProposal({
    slug: 'graph',
    content: 'Stale graph update',
    wiki_write_mode: 'update',
  });
  await f.client.query("UPDATE wiki_pages SET content = 'Edited in between' WHERE org_id = $1 AND id = $2", [f.orgId, existingId]);
  const refused = await approve(staleId);
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  assert.equal(refused.body.status, 'failed');
  assert.equal(refused.body.code, 'WIKI_PAGE_CHANGED');
  assert.equal(refused.body.error, CHANGED);
  assert.equal((await pagesAt('graph'))[0].content, 'Edited in between');
});
