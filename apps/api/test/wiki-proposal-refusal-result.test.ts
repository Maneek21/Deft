/**
 * Approving a wiki proposal that can no longer be applied as proposed returns
 * a failed result with the reason and its code (HTTP 200), the same answer on
 * the first approve and on every replay. The page is never written and the
 * action is terminal. Any other execution error keeps its error response.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/wiki-proposal-refusal-result.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { withApprovalLease } from '../src/lib/agent-action-execution-lease.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { _setWikiUpdateRevisionCheckedHookForTest, wikiCreate, wikiUpdate } from '../src/lib/mcp-tools/wiki-create.js';
import { humanApprovalApprove } from '../src/lib/mcp-tools/human.js';
import { _setWikiWriteRevisionCheckedHookForTest, wikiProposalRefusal, wikiProposalRefusalCode } from '../src/lib/wiki-proposal-target.js';
import { durabilityDatabaseUrl, setupDurabilityFixture, type DurabilityFixture } from './fixtures/agent-action-durability-fixture.js';

const canRun = Boolean(durabilityDatabaseUrl);
const CHANGED = 'The wiki page changed after this update was proposed, so it was not applied. Review the current page and propose the update again.';
const UNAVAILABLE = 'The wiki page this update was proposed for is no longer available to the requester, so it was not applied.';
const NOT_CREATED = 'This page could not be created as proposed. Ask for the proposal again.';
const UNVERIFIABLE = 'This wiki proposal does not record the page revision it was made against, so it was not applied. Ask for the update again.';

let f: DurabilityFixture;
let ctx: ToolContext;
let agentUserId: string;
let shadowId: string;

before(async () => {
  if (!canRun) return;
  f = await setupDurabilityFixture('WR');
  shadowId = randomUUID();
  const employeeId = randomUUID();
  const slug = `wiki-refusal-${employeeId.slice(0, 8)}`;
  await f.client.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Wiki employee', 'agent', true, true)`,
    [shadowId, `wiki-refusal-${shadowId}@example.test`]);
  await f.client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)", [randomUUID(), f.orgId, shadowId]);
  await f.client.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
     VALUES ($1, $2, $3, 'Wiki employee', $4, 'project_manager', 'Wiki refusal test', 'conservative', true, true, $5)`,
    [employeeId, f.orgId, shadowId, slug, f.requesterId]);
  await f.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), f.spaceId, shadowId]);
  ctx = { org_id: f.orgId, employee_id: employeeId, employee_slug: slug, trust_level: 'conservative' };
  agentUserId = randomUUID();
  await f.client.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, 'Wiki agent', 'agent', true, true)`,
    [agentUserId, `wiki-refusal-agent-${agentUserId}@example.test`]);
  await f.client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)", [randomUUID(), f.orgId, agentUserId]);
});

after(async () => {
  if (!f) return;
  for (const statement of ['DELETE FROM wiki_citations WHERE org_id = $1', 'DELETE FROM agent_actions WHERE org_id = $1',
    'DELETE FROM work_intents WHERE org_id = $1']) await f.client.query(statement, [f.orgId]).catch(() => undefined);
  await f.teardown();
});

const textOf = (result: ToolResult) => result.content[0]?.text ?? '';

async function createPage() {
  const id = randomUUID();
  const slug = `wr-${id.slice(0, 8)}`;
  await f.client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, version)
     VALUES ($1, $2, 'org', 'fact', $3, $4, 'Original summary', 'Original content', 1)`,
    [id, f.orgId, `Refusal page ${id.slice(0, 8)}`, slug]);
  return { id, slug };
}

async function pageState(id: string) {
  return (await f.client.query('SELECT title, summary, content, version, is_deleted FROM wiki_pages WHERE id = $1', [id])).rows[0];
}

async function approve(actionId: string) {
  let answer = { status: 404, body: {} as Record<string, unknown> };
  for (const reviewer of [f.requesterId, f.adminId]) {
    const response = await f.as(reviewer, `/api/agent/actions/${actionId}/approve`, { method: 'POST' });
    answer = { status: response.status, body: await response.json() as Record<string, unknown> };
    if (response.status !== 404) break;
  }
  return answer;
}

async function mcpUpdate(page: { id: string }): Promise<string> {
  const result = await wikiUpdate({ caller_employee_slug: ctx.employee_slug, page_id: page.id, patch: { content: 'Proposed content' } }, ctx);
  assert.equal(result.isError, false, textOf(result));
  return (await f.client.query(
    "SELECT id FROM agent_actions WHERE org_id = $1 AND action = 'wiki_update' ORDER BY created_at DESC LIMIT 1", [f.orgId])).rows[0].id;
}

async function mcpCreate(title: string): Promise<string> {
  const result = await wikiCreate({ caller_employee_slug: ctx.employee_slug, title, content: 'Proposed content' }, ctx);
  assert.equal(result.isError, false, textOf(result));
  return JSON.parse(textOf(result)).approval_id;
}

async function chatWrite(params: Record<string, unknown>): Promise<string> {
  const persisted = await persistAgentReplyWithActions({
    orgId: f.orgId, spaceId: f.spaceId, userId: f.requesterId, agentUserId,
    content: 'I prepared a wiki change for review.', metadata: {},
    pendingActions: [{ action: 'wiki_write', params, approval_tier: 'quick', tool_use_id: null, source: 'action_compiler' }],
  });
  return persisted.actions[0]!.id;
}

const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
const writeUpdate = (page: { slug: string }) => ({ slug: page.slug, content: 'Proposed content', wiki_write_mode: 'update' });

/** What the answer adds for the card: the facts of the action, and no receipt, because a receipt says that something was done. */
function assertFailedAnswer(body: Record<string, unknown>, error: string, code: string) {
  const { status, message, error: shown, code: shownCode, receipt, review_level, connected_tool, content_withheld, target, proposer, requested_by_name: asked, requested_by_viewer: own, asked: requested, ...rest } = body;
  assert.deepEqual({ status, message, error: shown, code: shownCode }, { status: 'failed', message: 'approved, but it did not complete', error, code });
  assert.deepEqual(rest, {}, 'nothing else is in the answer');
  assert.equal(receipt, null);
  assert.ok(Object.hasOwn(body, 'receipt'));
  assert.deepEqual([typeof review_level, connected_tool, content_withheld], ['string', false, false]);
  assert.ok(asked === null || typeof asked === 'string');
  assert.ok(requested === undefined || requested === false, 'said only when nobody asked');
  assert.equal(typeof own, 'boolean');
  assert.ok(target === null || typeof target === 'object', JSON.stringify(target));
  assert.ok(proposer === 'employee' || proposer === 'defty', String(proposer));
}

/** First approve and replay both answer 200 with the same failed result; nothing is written; the row is terminal. */
async function assertFailedResult(actionId: string, error: string, code: string, pageId: string) {
  const before = await pageState(pageId);
  const first = await approve(actionId);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assertFailedAnswer(first.body, error, code);
  const [row] = (await f.client.query('SELECT approval_status, executed_at, error FROM agent_actions WHERE id = $1', [actionId])).rows;
  assert.equal(row.approval_status, 'approved');
  assert.ok(row.executed_at, 'the refusal is terminal');
  assert.equal(row.error, error);
  const replay = await approve(actionId);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, first.body);
  assert.deepEqual(await pageState(pageId), before);
}

const takeSlug = async (slug: string) => {
  const id = randomUUID();
  await f.client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content) VALUES ($1, $2, 'org', 'fact', 'Someone else', $3, 'Other content')`,
    [id, f.orgId, slug]);
  return id;
};

test('wiki_update: a page edited after the proposal', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  await f.client.query("UPDATE wiki_pages SET content = 'Edited by a person' WHERE id = $1", [page.id]);
  await assertFailedResult(actionId, CHANGED, 'WIKI_PAGE_CHANGED', page.id);
});

test('wiki_update: a page deleted after the proposal', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  await f.client.query('UPDATE wiki_pages SET is_deleted = true WHERE id = $1', [page.id]);
  await assertFailedResult(actionId, UNAVAILABLE, 'WIKI_PAGE_UNAVAILABLE', page.id);
});

test('wiki_update: a proposal without a recorded target', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  await f.client.query('UPDATE agent_actions SET before_state = NULL WHERE id = $1', [actionId]);
  await assertFailedResult(actionId, UNVERIFIABLE, 'WIKI_PROPOSAL_UNVERIFIABLE', page.id);
});

test('wiki_create: a slug taken after the proposal', { skip: !canRun }, async () => {
  const title = `Refusal create ${randomUUID().slice(0, 8)}`;
  const actionId = await mcpCreate(title);
  const [row] = (await f.client.query("SELECT before_state->'wiki_proposal_target'->>'slug' AS slug FROM agent_actions WHERE id = $1", [actionId])).rows;
  const takenId = await takeSlug(row.slug);
  await assertFailedResult(actionId, NOT_CREATED, 'WIKI_PAGE_NOT_CREATED', takenId);
});

test('wiki_write: a page edited after the proposal', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await chatWrite(writeUpdate(page));
  await f.client.query("UPDATE wiki_pages SET content = 'Edited by a person' WHERE id = $1", [page.id]);
  await assertFailedResult(actionId, CHANGED, 'WIKI_PAGE_CHANGED', page.id);
});

test('wiki_write: a page deleted after the proposal', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await chatWrite(writeUpdate(page));
  await f.client.query('UPDATE wiki_pages SET is_deleted = true WHERE id = $1', [page.id]);
  await assertFailedResult(actionId, UNAVAILABLE, 'WIKI_PAGE_UNAVAILABLE', page.id);
});

test('wiki_write: a new page whose slug was taken after the proposal', { skip: !canRun }, async () => {
  const title = `Refusal write ${randomUUID().slice(0, 8)}`;
  const actionId = await chatWrite({ title, content: 'Proposed content', type: 'fact', wiki_write_mode: 'create' });
  const takenId = await takeSlug(slugOf(title));
  await assertFailedResult(actionId, NOT_CREATED, 'WIKI_PAGE_NOT_CREATED', takenId);
});

test('wiki_write: a proposal without a recorded target', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await chatWrite(writeUpdate(page));
  await f.client.query('UPDATE agent_actions SET before_state = NULL WHERE id = $1', [actionId]);
  await assertFailedResult(actionId, UNVERIFIABLE, 'WIKI_PROPOSAL_UNVERIFIABLE', page.id);
});

// Fix 5: an execution failure after approval is an answer, never a server error.
test('an unexpected execution error answers 200: final on the resolver path, retryable on the ordinary path', { skip: !canRun }, async () => {
  const updatePage = await createPage();
  const updateAction = await mcpUpdate(updatePage);
  _setWikiUpdateRevisionCheckedHookForTest(async () => { throw new Error('simulated failure'); });
  try {
    const answer = await approve(updateAction);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.status, 'failed');
    assert.equal(answer.body.message, 'approved, but it did not complete');
    assert.match(String(answer.body.error), /simulated failure/);
    const [row] = (await f.client.query('SELECT approval_status, executed_at FROM agent_actions WHERE id = $1', [updateAction])).rows;
    assert.equal(row.approval_status, 'approved');
    assert.ok(row.executed_at, 'the resolver failure is final');
  } finally {
    _setWikiUpdateRevisionCheckedHookForTest(null);
  }

  const writePage = await createPage();
  const writeAction = await chatWrite(writeUpdate(writePage));
  _setWikiWriteRevisionCheckedHookForTest(async () => { throw new Error('simulated failure'); });
  try {
    const answer = await approve(writeAction);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.status, 'pending');
    assert.equal(answer.body.retryable, true);
    assert.match(String(answer.body.message), /still pending and can be approved again/);
    assert.match(String(answer.body.error), /simulated failure/);
    const [row] = (await f.client.query('SELECT approval_status, executed_at FROM agent_actions WHERE id = $1', [writeAction])).rows;
    assert.equal(row.approval_status, 'pending', 'a retryable failure leaves the action pending');
  } finally {
    _setWikiWriteRevisionCheckedHookForTest(null);
  }
  // The retry runs the action again and now succeeds.
  const retried = await approve(writeAction);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.notEqual(retried.body.status, 'pending');
  assert.equal((await pageState(updatePage.id)).content, 'Original content');
});

test('only a wiki proposal action with a known code and its exact message is a typed refusal', () => {
  const typed = wikiProposalRefusal('WIKI_PAGE_CHANGED');
  assert.equal(wikiProposalRefusalCode('wiki_update', typed, CHANGED), 'WIKI_PAGE_CHANGED');
  assert.equal(wikiProposalRefusalCode('wiki_write', typed, CHANGED), 'WIKI_PAGE_CHANGED');
  assert.equal(wikiProposalRefusalCode('create_task', typed, CHANGED), null);
  assert.equal(wikiProposalRefusalCode('mcp__tools__write', typed, CHANGED), null);
  assert.equal(wikiProposalRefusalCode('wiki_update', typed, UNAVAILABLE), null);
  assert.equal(wikiProposalRefusalCode('wiki_update', null, CHANGED), null);
  assert.equal(wikiProposalRefusalCode('wiki_update', { refusal_code: 'WIKI_PAGE_CHANGED' }, CHANGED), null);
  assert.equal(wikiProposalRefusalCode('wiki_update', { terminal_refusal: true, refusal_code: 'WIKI_OTHER' }, CHANGED), null);
  assert.equal(wikiProposalRefusalCode('wiki_update', { terminal_refusal: true, refusal_code: 'toString' }, CHANGED), null);
});

test('an approve that starts while another approve is executing answers with its failed result', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  const reviewer = await reviewerFor(actionId);
  let second: Promise<{ status: number; body: Record<string, unknown> }> | null = null;
  // Another approve holds the lease: it has claimed the action and has not settled it yet.
  await withApprovalLease(actionId, async () => {
    await f.client.query(
      `UPDATE agent_actions SET approval_status = 'approved', approved_at = clock_timestamp(), approved_by_user_id = $2,
              result = '{"lifecycle_state":"executing"}'::jsonb WHERE id = $1`, [actionId, reviewer]);
    second = Promise.resolve(f.as(reviewer, `/api/agent/actions/${actionId}/approve`, { method: 'POST' }))
      .then(async (response) => ({ status: response.status, body: await response.json() as Record<string, unknown> }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await f.client.query('UPDATE agent_actions SET executed_at = now(), error = $2, result = $3::jsonb WHERE id = $1',
      [actionId, CHANGED, JSON.stringify(wikiProposalRefusal('WIKI_PAGE_CHANGED'))]);
  });
  const answer = await second!;
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assertFailedAnswer(answer.body, CHANGED, 'WIKI_PAGE_CHANGED');
  assert.equal((await pageState(page.id)).content, 'Original content');
});

test('personal MCP approval_approve returns the same failed error result on the first call and on replay', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  await f.client.query('UPDATE wiki_pages SET is_deleted = true WHERE id = $1', [page.id]);
  const reviewer = await reviewerFor(actionId);
  const humanCtx = { org_id: f.orgId, user_id: reviewer, role: (reviewer === f.adminId ? 'admin' : 'member') as 'admin' | 'member',
    scopes: ['read:workspace', 'write:workspace', 'write:tasks', 'write:messages', 'write:wiki'], token_id: `refusal-${actionId.slice(0, 8)}` };
  const answers = [];
  for (let i = 0; i < 2; i += 1) {
    const result = await humanApprovalApprove({ action_id: actionId }, humanCtx);
    // A final failure is an MCP error; the structured outcome stays in the content.
    assert.equal(result.isError, true, textOf(result));
    answers.push(JSON.parse(textOf(result)));
  }
  for (const answer of answers) {
    assert.equal(answer.status, 'failed');
    assert.equal(answer.error, UNAVAILABLE);
    assert.equal(answer.code, 'WIKI_PAGE_UNAVAILABLE');
  }
  assert.equal((await pageState(page.id)).content, 'Original content');
});

/** An admin reviews the employee's own requests; the requester reviews the rest. */
async function reviewerFor(actionId: string): Promise<string> {
  const [row] = (await f.client.query('SELECT user_id FROM agent_actions WHERE id = $1', [actionId])).rows;
  return row?.user_id === shadowId ? f.adminId : f.requesterId;
}

function humanContextFor(reviewer: string, tag: string) {
  return { org_id: f.orgId, user_id: reviewer, role: (reviewer === f.adminId ? 'admin' : 'member') as 'admin' | 'member',
    scopes: ['read:workspace', 'write:workspace', 'write:tasks', 'write:messages', 'write:wiki'], token_id: `${tag}-${randomUUID().slice(0, 8)}` };
}

// Fix 5 (MCP): an outside agent that reads only isError must not take a failed approval as done.
test('personal MCP approval_approve: a final failure is an error with the structured outcome', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await mcpUpdate(page);
  _setWikiUpdateRevisionCheckedHookForTest(async () => { throw new Error('simulated failure'); });
  try {
    const result = await humanApprovalApprove({ action_id: actionId }, humanContextFor(await reviewerFor(actionId), 'final'));
    assert.equal(result.isError, true, textOf(result));
    const body = JSON.parse(textOf(result));
    assert.equal(body.status, 'failed');
    assert.equal(body.message, 'approved, but it did not complete');
    assert.match(body.error, /simulated failure/);
  } finally {
    _setWikiUpdateRevisionCheckedHookForTest(null);
  }
});

test('personal MCP approval_approve: a retryable failure is pending, retryable and not an error', { skip: !canRun }, async () => {
  const page = await createPage();
  const actionId = await chatWrite(writeUpdate(page));
  _setWikiWriteRevisionCheckedHookForTest(async () => { throw new Error('simulated failure'); });
  try {
    const result = await humanApprovalApprove({ action_id: actionId }, humanContextFor(await reviewerFor(actionId), 'retry'));
    assert.notEqual(result.isError, true, textOf(result));
    const body = JSON.parse(textOf(result));
    assert.equal(body.status, 'pending');
    assert.equal(body.retryable, true);
    assert.equal(body.message, 'The action did not complete. It is still pending and can be approved again.');
    const [row] = (await f.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [actionId])).rows;
    assert.equal(row.approval_status, 'pending');
  } finally {
    _setWikiWriteRevisionCheckedHookForTest(null);
  }
});

// Fix 5 (review item 2): a database error never reaches the approver as SQL or values.
const DB_ERROR = 'Failed query: update "wiki_pages" set "content" = $1 where "wiki_pages"."id" = $2\nparams: secret-value-123,page-id-456';
for (const [label, propose, setHook] of [
  ['resolver path', mcpUpdate, _setWikiUpdateRevisionCheckedHookForTest],
  ['ordinary path', (page: { id: string; slug: string }) => chatWrite(writeUpdate(page)), _setWikiWriteRevisionCheckedHookForTest],
] as const) {
  test(`a database error during an approved action returns no SQL, values or table names (${label})`, { skip: !canRun }, async () => {
    const page = await createPage();
    const actionId = await propose(page);
    (setHook as (hook: (() => Promise<void>) | null) => void)(async () => { throw new Error(DB_ERROR); });
    try {
      const answer = await approve(actionId);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const text = JSON.stringify(answer.body);
      for (const leak of ['Failed query', 'wiki_pages', 'secret-value-123', 'page-id-456', 'params:']) {
        assert.ok(!text.includes(leak), `${leak} leaked: ${text}`);
      }
      assert.match(String(answer.body.error), /server error\. Reference: [0-9a-f]{8}/);
      const [row] = (await f.client.query('SELECT error FROM agent_actions WHERE id = $1', [actionId])).rows;
      assert.ok(!String(row.error).includes('secret-value-123'), 'the stored error carries no values either');
    } finally {
      (setHook as (hook: null) => void)(null);
    }
  });
}
