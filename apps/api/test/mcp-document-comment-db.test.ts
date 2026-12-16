/**
 * S1 fix round 1: MCP document_comment for people and agent employees.
 *
 * - Public personal calls are unavailable. The independent comment writer
 *   still checks the actor, records attribution and deduplicates delivery.
 * - One request is the caller (a person and their client, or the employee),
 *   its idempotency_key, the document, the block, the quote and the body, as
 *   document_edit's requests are: a retry replays the first call's outcome
 *   by references only, and makes no second thread, action or notification,
 *   even when the two calls race.
 * - An employee comments as its own user, through its own grants and its
 *   trust; while it is unhealthy its comment waits for approval.
 *
 *   pnpm --filter @deft/api test test/mcp-document-comment-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { jsonToText } from '@deft/doc-schema';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
const { commentAsPerson, commentRequestKey, CommentRefusal } = await import('../src/lib/document-comments.js');
const { ALL_TOOLS } = await import('../src/lib/mcp-tools/index.js');
const { closeDb } = await import('../src/lib/db.js');
const { agentRoutes } = await import('../src/routes/agent.js');
const { _getScheduledJobHandlerForTest } = await import('../src/workers/index.js');
const { APPROVAL_INTERRUPTED_ERROR } = await import('../src/lib/agent-action-execution-lease.js');

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().replace(/-/g, '').slice(0, 10);
let fx: DrivesFixture;
let employeeId: string;
let employeeSlug: string;

type JSONContent = Parameters<typeof jsonToText>[0];
type Answer = { isError: boolean; content: any; text: string };

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('s1mcp', { routes: [{ path: '/api/agent', app: agentRoutes }] });
  const { rows: [employee] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  employeeId = employee.id;
  employeeSlug = employee.slug;
});

after(async () => {
  if (skip) return;
  if (fx) {
    const q = (text: string) => fx.client.query(text, [[fx.orgId, fx.otherOrgId]]);
    for (const table of ['document_comment_replies', 'document_comments', 'attention_events', 'attention_items', 'action_receipts',
      'agent_action_approvers', 'agent_actions', 'job_queue', 'agent_mcp_call_audit']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

const text = (value: unknown) => JSON.stringify(value) ?? '';
const token = (label: string) => `s1m${label}${run}`;
const paragraph = (id: string, body: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text: body }] });

async function twoBlocks(driveId: string, prefix: string, title: string): Promise<{ id: string; a: string; b: string }> {
  const a = `${prefix}-a`;
  const b = `${prefix}-b`;
  const id = await fx.insertDocument({ driveId, title, json: { type: 'doc', content: [paragraph(a, 'Alpha intro'), paragraph(b, 'Beta body')] } });
  return { id, a, b };
}

function personCtx(userId: string, client = `s1-client-${run}`) {
  return { org_id: fx.orgId, user_id: userId, role: 'member' as const, scopes: ['read:workspace', 'write:workspace'], token_id: `s1-person-${run}`,
    client_id: client, principal_kind: 'human' as const };
}

function employeeCtx(trust: 'conservative' | 'standard' | 'autonomous' = 'standard') {
  return { org_id: fx.orgId, employee_id: employeeId, employee_slug: employeeSlug, trust_level: trust, token_id: `s1-employee-${run}`,
    scopes: ['read:modules', 'read:workspace', 'write:workspace'] };
}

async function answer(result: Promise<{ content: Array<{ text: string }>; isError?: boolean }>): Promise<Answer> {
  const { content, isError } = await result;
  const body = content[0]?.text ?? '';
  let parsed: unknown = body;
  try { parsed = JSON.parse(body); } catch { /* text */ }
  return { isError: isError === true, content: parsed, text: body };
}

const person = (args: Record<string, unknown>, ctx = personCtx(fx.people.member)) => answer(HUMAN_TOOLS.document_comment!(args, ctx as any) as any);
const employee = (args: Record<string, unknown>, ctx = employeeCtx()) =>
  answer(ALL_TOOLS.document_comment!({ ...args, caller_employee_slug: ctx.employee_slug }, ctx as any) as any);

async function setTrust(level: 'conservative' | 'standard' | 'autonomous', unhealthy = false): Promise<void> {
  await fx.client.query('UPDATE orgs SET trust_level = $1 WHERE id = $2', [level, fx.orgId]);
  await fx.client.query('UPDATE agent_employees SET trust_level = $1, daily_action_count = 0, unhealthy = $2 WHERE id = $3', [level, unhealthy, employeeId]);
}

async function threadsOf(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query('SELECT * FROM document_comments WHERE org_id = $1 AND document_id = $2 ORDER BY created_at, id', [fx.orgId, documentId]);
  return rows;
}

async function actionsOf(documentId: string): Promise<any[]> {
  const { rows } = await fx.client.query(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'comment_on_document'
    AND params->>'document_id' = $2 ORDER BY created_at, id`, [fx.orgId, documentId]);
  return rows;
}

async function noticeCount(commentId: string): Promise<number> {
  const { rows: [row] } = await fx.client.query(`SELECT count(*)::int AS n FROM notifications WHERE org_id = $1 AND metadata->>'comment_id' = $2`,
    [fx.orgId, commentId]);
  return row.n;
}

/** A private drive where the member has full access, and a document in it. */
async function memberDocument(label: string) {
  const drive = await fx.insertDrive({ kind: 'private', name: `S1 MCP ${label}` });
  await fx.addDriveMember(drive, { user: fx.people.member }, 'full');
  return twoBlocks(drive, token(label), `MCP ${label}`);
}

async function domainComment(input: Record<string, unknown>, ctx: ReturnType<typeof personCtx>) {
  const key = commentRequestKey(ctx.org_id, ['person', ctx.user_id, ctx.client_id, String(input.idempotency_key)], input);
  assert.ok(key);
  return commentAsPerson(ctx.user_id, ctx.org_id, input, key);
}

async function assertUnavailable(input: Record<string, unknown>, ctx: ReturnType<typeof personCtx>) {
  const result = await person(input, ctx);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, { code: 'TOOL_UNAVAILABLE', error: 'This tool is not available yet.' });
}

test('personal comments are unavailable regardless of key or target access', { skip }, async () => {
  const { member2, guest } = fx.people;
  const doc = await memberDocument('person');
  await fx.share(doc.id, { user: member2 }, 'comment');
  await fx.share(doc.id, { user: guest }, 'view');
  const body = token('pbody');

  const input = { document_id: doc.id, block_id: doc.a, quote: 'Alpha', body_markdown: `Question ${body}`, idempotency_key: `p-${run}` };
  const denied = { document_id: doc.id, body_markdown: 'Nope', idempotency_key: `v-${run}` };
  await assertUnavailable(input, personCtx(member2));
  await assertUnavailable(denied, personCtx(guest));
  await assertUnavailable(denied, personCtx(fx.people.outsider));
  await assertUnavailable({ document_id: doc.id, body_markdown: 'No key' }, personCtx(member2));
  assert.deepEqual(await threadsOf(doc.id), []);

  // Retain the real writer's ACL, anchor and attribution checks independently.
  await assert.rejects(domainComment(denied, personCtx(guest)), { code: 'FORBIDDEN_ROLE' });
  await assert.rejects(domainComment(denied, personCtx(fx.people.outsider)), CommentRefusal);
  const made = await domainComment(input, personCtx(member2));
  assert.equal(made.replayed, false);
  assert.equal(made.document_id, doc.id);
  const [thread, ...more] = await threadsOf(doc.id);
  assert.equal(more.length, 0);
  assert.equal(made.id, thread.id);
  assert.deepEqual([thread.author_user_id, thread.agent_user_id, thread.block_id, thread.is_deleted], [member2, null, doc.a, false]);
  assert.deepEqual(thread.anchor, { quote: 'Alpha' });
  assert.ok(thread.body_text.includes(body));
  assert.ok(!JSON.stringify(made).includes(body), 'the writer returns references only');
  assert.equal((await threadsOf(doc.id)).length, 1);
});

test('the public comment never replays and the independent writer deduplicates by client', { skip }, async () => {
  const { member2 } = fx.people;
  const doc = await memberDocument('retry');
  await fx.share(doc.id, { user: member2 }, 'comment');
  const body = token('rbody');
  // The member is mentioned, so the first call tells someone.
  const args = { document_id: doc.id, block_id: doc.b, body_markdown: `Retry ${body} [[deft:person:${fx.people.member}]]`, idempotency_key: `r-${run}` };

  const raced = { ...args, idempotency_key: `race-${run}` };
  const other = personCtx(member2, `s1-other-client-${run}`);
  await assertUnavailable(args, personCtx(member2));
  await assertUnavailable(args, personCtx(member2));
  await Promise.all([assertUnavailable(raced, personCtx(member2)), assertUnavailable(raced, personCtx(member2))]);
  await assertUnavailable(args, other);
  assert.deepEqual(await threadsOf(doc.id), []);

  const first = await domainComment(args, personCtx(member2));
  assert.equal(first.replayed, false);
  const commentId = first.id;
  const notices = await noticeCount(commentId);
  assert.equal(notices, 1, 'the mentioned member is told once');
  const again = await domainComment(args, personCtx(member2));
  assert.equal(again.id, commentId);
  assert.equal(again.replayed, true);
  assert.ok(!JSON.stringify(again).includes(body), 'the replay holds no comment text');
  assert.equal((await threadsOf(doc.id)).length, 1, 'no second thread');
  assert.equal(await noticeCount(commentId), notices, 'no second notification');

  // Two calls at once with a new key: one thread, both answers name it.
  const [x, y] = await Promise.all([domainComment(raced, personCtx(member2)), domainComment(raced, personCtx(member2))]);
  assert.notEqual(x.replayed, y.replayed);
  assert.equal(x.id, y.id);
  assert.equal((await threadsOf(doc.id)).length, 2, 'one more thread for the raced request');

  // The key is the caller's: another client, or another person, with the same key is its own request.
  const otherClient = await domainComment(args, other);
  assert.notEqual(otherClient.id, commentId);
  assert.equal((await threadsOf(doc.id)).length, 3);
});

test('document_comment: an employee comments as itself through its grants; a retry makes no second thread, action or notification', { skip }, async () => {
  const { agentUser } = fx.people;
  await setTrust('standard');
  const doc = await memberDocument('employee');
  const body = token('ebody');
  const args = { document_id: doc.id, block_id: doc.a, body_markdown: `Agent ${body} [[deft:person:${fx.people.member}]]`, idempotency_key: `e-${run}` };

  // Without access (an agent gets nothing through an open drive, nor here), it is refused and nothing is written.
  const refused = await employee(args);
  assert.equal(refused.isError, true, refused.text);
  assert.deepEqual(await threadsOf(doc.id), []);
  assert.deepEqual(await actionsOf(doc.id), []);
  await fx.share(doc.id, { user: agentUser }, 'view');
  const viewer = await employee(args);
  assert.equal(viewer.isError, true);
  assert.equal(viewer.content.code, 'FORBIDDEN_ROLE', viewer.text);
  assert.deepEqual(await actionsOf(doc.id), []);

  await fx.share(doc.id, { user: agentUser }, 'comment');
  const keyless = await employee({ document_id: doc.id, body_markdown: 'No key' });
  assert.equal(keyless.content.code, 'IDEMPOTENCY_KEY_REQUIRED', keyless.text);

  const made = await employee(args);
  assert.equal(made.isError, false, made.text);
  assert.equal(made.content.commented, true);
  const [thread, ...more] = await threadsOf(doc.id);
  assert.equal(more.length, 0);
  assert.equal(made.content.comment_id, thread.id);
  assert.deepEqual([thread.author_user_id, thread.agent_user_id, thread.is_deleted], [agentUser, agentUser, false]);
  const [action, ...moreActions] = await actionsOf(doc.id);
  assert.equal(moreActions.length, 0);
  assert.equal(made.content.action_id, action.id);
  assert.equal(action.source, 'mcp');
  assert.equal(action.approval_status, 'approved');
  assert.ok(!text(action).includes(body), 'the action keeps no comment text');
  const notices = await noticeCount(thread.id);
  assert.equal(notices, 1, 'the mentioned member is told once');

  const again = await employee(args);
  assert.equal(again.isError, false, again.text);
  assert.equal(again.content.comment_id, thread.id);
  assert.equal(again.content.action_id, action.id);
  assert.equal(again.content.replayed, true);
  assert.ok(!again.text.includes(body));
  assert.equal((await threadsOf(doc.id)).length, 1, 'no second thread');
  assert.equal((await actionsOf(doc.id)).length, 1, 'no second action');
  assert.equal(await noticeCount(thread.id), notices, 'no second notification');
});

test('document_comment: an unhealthy employee\'s comment waits for approval, and its retry replays the queued approval', { skip }, async () => {
  const { agentUser } = fx.people;
  await setTrust('autonomous', true);
  try {
    const doc = await memberDocument('unhealthy');
    await fx.share(doc.id, { user: agentUser }, 'comment');
    const args = { document_id: doc.id, body_markdown: `Waits ${token('ubody')}`, idempotency_key: `u-${run}` };
    const queued = await employee(args, employeeCtx('autonomous'));
    assert.equal(queued.isError, false, queued.text);
    assert.equal(queued.content.status, 'queued_for_approval', queued.text);
    const [action] = await actionsOf(doc.id);
    assert.equal(queued.content.approval_id, action.id);
    assert.equal(action.approval_status, 'pending');
    const [thread] = await threadsOf(doc.id);
    assert.equal(thread.is_deleted, true, 'hidden until approved');
    assert.equal(await noticeCount(thread.id), 0, 'nobody told yet');

    const again = await employee(args, employeeCtx('autonomous'));
    assert.equal(again.content.status, 'queued_for_approval', again.text);
    assert.equal(again.content.approval_id, action.id);
    assert.equal((await actionsOf(doc.id)).length, 1);
    assert.equal((await threadsOf(doc.id)).length, 1);
  } finally {
    await setTrust('standard');
  }
});

// ---------------------------------------------------------------------------
// Owner review (a): a retry never adds a notice, even once the queued notice job runs.

const NOTICE_JOB = 'document-notice';

/** Runs every notice job queued for the thread `commentId` through the registered handler, `times` times each. */
async function runCommentNoticeJobs(commentId: string, times = 1): Promise<number> {
  const { rows } = await fx.client.query(`SELECT id, data FROM job_queue WHERE org_id = $1 AND name = $2 AND data->>'commentId' = $3`,
    [fx.orgId, NOTICE_JOB, commentId]);
  const handler = await _getScheduledJobHandlerForTest(NOTICE_JOB);
  assert.ok(handler, 'the notice job is registered');
  for (let round = 0; round < times; round++) {
    for (const job of rows) await handler({ id: job.id, name: NOTICE_JOB, data: job.data, attempts: 1, orgId: fx.orgId });
  }
  return rows.length;
}

test('owner review (a): independent comment retries make one job and notice, however often the job runs', { skip }, async () => {
  const { member2 } = fx.people;
  const doc = await memberDocument('durable-retry');
  await fx.share(doc.id, { user: member2 }, 'comment');
  const args = { document_id: doc.id, body_markdown: `Durable ${token('drbody')} [[deft:person:${fx.people.member}]]`, idempotency_key: `dr-${run}` };
  await assertUnavailable(args, personCtx(member2));
  await assertUnavailable(args, personCtx(member2));
  assert.deepEqual(await threadsOf(doc.id), []);
  const first = await domainComment(args, personCtx(member2));
  assert.equal(first.replayed, false);
  const commentId = first.id;
  const again = await domainComment(args, personCtx(member2));
  assert.equal(again.replayed, true);
  assert.equal(await runCommentNoticeJobs(commentId, 2), 1, 'one notice job for the comment, not one per call');
  assert.equal((await threadsOf(doc.id)).length, 1, 'one thread');
  assert.equal(await noticeCount(commentId), 1, 'the mentioned member is told once');
});

// ---------------------------------------------------------------------------
// Owner review (e): the comment_on_document approval lifecycle. An unhealthy
// employee's comment waits for approval; its requester is the employee's own
// user, an agent, so an owner or admin reviews it as the fallback.

const previewPath = (actionId: string) => `/api/agent/actions/${actionId}/comment-preview`;

/** An unhealthy employee's comment on a new document of the member's, waiting for approval: its action, document and words. */
async function queuedEmployeeComment(label: string) {
  const doc = await memberDocument(label);
  await fx.share(doc.id, { user: fx.people.agentUser }, 'comment');
  const phrase = token(`${label}words`);
  await setTrust('autonomous', true);
  try {
    const queued = await employee({ document_id: doc.id, body_markdown: `Please tighten ${phrase}`, idempotency_key: `${label}-${run}` },
      employeeCtx('autonomous'));
    assert.equal(queued.content.status, 'queued_for_approval', queued.text);
  } finally {
    await setTrust('standard');
  }
  const [action] = await actionsOf(doc.id);
  assert.equal(action.approval_status, 'pending');
  assert.equal(action.user_id, fx.people.agentUser, 'the employee is the requester');
  const [thread] = await threadsOf(doc.id);
  return { action, doc, phrase, threadId: thread.id as string };
}

const EMPTY_BODY = { type: 'doc', content: [] };

test('owner review (e): the fallback reviewer reads the pending comment while they can open the document; nobody else does', { skip }, async () => {
  const { admin, owner, member } = fx.people;
  const { action, doc, phrase } = await queuedEmployeeComment('fallback-preview');
  const refused = async (userId: string, who: string) => {
    const response = await fx.request(userId, 'GET', previewPath(action.id));
    const raw = await response.text();
    assert.equal(response.status, 404, `${who}: ${raw}`);
    assert.ok(!raw.includes(phrase) && !raw.includes(doc.id), `${who}: nothing of the comment or the document`);
  };
  await refused(admin, 'the admin who can\'t open the document');
  await refused(member, 'a member who can open it but doesn\'t review the action');

  await fx.share(doc.id, { user: admin }, 'view');
  const read = await fx.request(admin, 'GET', previewPath(action.id));
  assert.equal(read.status, 200, await read.clone().text());
  const { comment } = await read.json();
  assert.equal(comment.document.id, doc.id);
  assert.ok(text(comment.body_json).includes(phrase), 'the words the agent proposes');
  await refused(owner, 'the other fallback reviewer, who can\'t open it');
});

test('owner review (e): approved after the employee lost comment access, the approval fails for good and the hidden comment\'s text is cleared', { skip }, async () => {
  const { admin } = fx.people;
  const { action, doc, phrase, threadId } = await queuedEmployeeComment('lost-access');
  await fx.share(doc.id, { user: fx.people.agentUser }, 'view');
  await fx.request(admin, 'POST', `/api/agent/actions/${action.id}/approve`);
  const { rows: [after] } = await fx.client.query('SELECT approval_status, error, executed_at FROM agent_actions WHERE id = $1', [action.id]);
  assert.notEqual(after.approval_status, 'pending', 'not reopened');
  assert.equal(after.approval_status, 'approved', 'settled as approved and failed');
  assert.ok(after.error, 'with a plain error');
  assert.ok(after.executed_at, 'and settled');
  const { rows: [thread] } = await fx.client.query('SELECT is_deleted, body_json, body_text FROM document_comments WHERE id = $1', [threadId]);
  assert.equal(thread.is_deleted, true, 'never published');
  assert.deepEqual(thread.body_json, EMPTY_BODY);
  assert.equal(thread.body_text, '');
  assert.ok(!text(thread).includes(phrase));
  assert.equal(await noticeCount(threadId), 0, 'nobody told');
});

test('owner review (e): a rejected comment\'s hidden text is cleared; the row stays, deleted', { skip }, async () => {
  const { admin } = fx.people;
  const { action, phrase, threadId } = await queuedEmployeeComment('rejected');
  const rejected = await fx.request(admin, 'POST', `/api/agent/actions/${action.id}/reject`, {});
  assert.equal(rejected.status, 200, await rejected.clone().text());
  const { rows: [after] } = await fx.client.query('SELECT approval_status FROM agent_actions WHERE id = $1', [action.id]);
  assert.equal(after.approval_status, 'rejected');
  const { rows: [thread] } = await fx.client.query('SELECT is_deleted, body_json, body_text FROM document_comments WHERE id = $1', [threadId]);
  assert.ok(thread, 'the row stays');
  assert.equal(thread.is_deleted, true);
  assert.deepEqual(thread.body_json, EMPTY_BODY);
  assert.equal(thread.body_text, '');
  assert.ok(!text(thread).includes(phrase));
});

// Owner review fix round 1 (the re-review's issue 2): an approval whose
// process went away after it claimed the action is settled as failed by
// recovery; its comment, still hidden, keeps no text. One the approval had
// already published keeps its words.

/** Marks the action as claimed by an approval of the admin's whose process then went away: no outcome recorded. */
async function interruptedApproval(actionId: string): Promise<void> {
  await fx.client.query(`UPDATE agent_actions SET approval_status = 'approved', approved_at = clock_timestamp(), approved_by_user_id = $2,
    result = '{"lifecycle_state":"executing"}' WHERE id = $1`, [actionId, fx.people.admin]);
}

test('fix round 1: an interrupted comment approval, settled as failed by recovery, clears the hidden comment\'s text; a published one keeps it', { skip }, async () => {
  const { admin } = fx.people;
  const { action, phrase, threadId } = await queuedEmployeeComment('interrupted');
  await interruptedApproval(action.id);
  // The next approval holds the lease, finds no live executor and settles it as failed.
  await fx.request(admin, 'POST', `/api/agent/actions/${action.id}/approve`);
  const { rows: [after] } = await fx.client.query('SELECT approval_status, error, executed_at FROM agent_actions WHERE id = $1', [action.id]);
  assert.equal(after.approval_status, 'approved');
  assert.equal(after.error, APPROVAL_INTERRUPTED_ERROR, 'settled by recovery');
  assert.ok(after.executed_at);
  const { rows: [thread] } = await fx.client.query('SELECT is_deleted, body_json, body_text FROM document_comments WHERE id = $1', [threadId]);
  assert.ok(thread, 'the row stays');
  assert.equal(thread.is_deleted, true, 'never published');
  assert.deepEqual(thread.body_json, EMPTY_BODY);
  assert.equal(thread.body_text, '');
  assert.ok(!text(thread).includes(phrase));
  assert.equal(await noticeCount(threadId), 0, 'nobody told');

  // An approval that published the comment before its process went away: recovery leaves the comment as it is.
  const published = await queuedEmployeeComment('interrupted-published');
  await fx.client.query('UPDATE document_comments SET is_deleted = false WHERE id = $1', [published.threadId]);
  await interruptedApproval(published.action.id);
  await fx.request(admin, 'POST', `/api/agent/actions/${published.action.id}/approve`);
  const { rows: [settled] } = await fx.client.query('SELECT error FROM agent_actions WHERE id = $1', [published.action.id]);
  assert.equal(settled.error, APPROVAL_INTERRUPTED_ERROR);
  const { rows: [kept] } = await fx.client.query('SELECT is_deleted, body_text FROM document_comments WHERE id = $1', [published.threadId]);
  assert.equal(kept.is_deleted, false);
  assert.ok(kept.body_text.includes(published.phrase), 'the published words stay');
});
