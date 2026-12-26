import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { loadPendingDeftyDraft } from '../src/lib/defty-pending-action.js';
import { closeDb } from '../src/lib/db.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { dequeueJob, enqueue, QUEUE_NAMES, RetryLaterJobError } from '../src/lib/queues.js';
import { handleAgentReply } from '../src/workers/handlers/agent-reply.js';
import { _processDequeuedJobForTest } from '../src/workers/index.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID(), ownerId = randomUUID(), agentId = randomUUID(), spaceId = randomUUID();
let client: pg.Client | undefined;

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Pending resolution', `pending-${orgId}`]);
  await client.query('INSERT INTO users(id,email,name,is_agent) VALUES($1,$2,$3,false),($4,NULL,$5,true)', [ownerId, `${ownerId}@example.test`, 'Pending Owner', agentId, 'Defty']);
  await client.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,\'owner\')', [randomUUID(), orgId, ownerId]);
  await client.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,\'public\',$4)', [spaceId, orgId, 'Pending room', ownerId]);
  await client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, ownerId]);
});

after(async () => {
  if (client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM attention_items WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[ownerId, agentId]]);
    await client.end();
  }
  await closeDb();
});

test('proposal creation resolves every clarification for its original request and cannot revive an older draft', { skip: !url }, async () => {
  const requestId = randomUUID(), firstQuestionId = randomUUID(), secondQuestionId = randomUUID();
  const unrelatedRequestId = randomUUID(), unrelatedQuestionId = randomUUID();
  const now = Date.now();
  for (const [id, parentId, time] of [[requestId, null, now - 20000], [unrelatedRequestId, null, now - 19000]] as const) {
    await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, orgId, spaceId, ownerId, 'Make a task', parentId, new Date(time)]);
  }
  for (const [id, originalId, question, time] of [
    [firstQuestionId, requestId, 'Which project?', now - 15000],
    [secondQuestionId, requestId, 'Which owner?', now - 10000],
    [unrelatedQuestionId, unrelatedRequestId, 'Which project?', now - 5000],
  ] as const) {
    const metadata = { defty_pending: { kind: 'action_draft', request_message_id: originalId, request_text: 'Make a task', question,
      created_at: new Date(time).toISOString(), draft: { actions: [{ action: 'create_task', params: { title: 'Write rollback script' } }] } } };
    await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, orgId, spaceId, agentId, question, originalId, new Date(time), metadata]);
  }
  // The answer follows the second question within the very same millisecond.
  const answerId = randomUUID();
  await client!.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at)
    SELECT $1,org_id,space_id,$2,'Sam',parent_id,created_at + interval '800 microseconds'
    FROM messages WHERE org_id=$3 AND id=$4`, [answerId, ownerId, orgId, secondQuestionId]);
  const answer = { orgId, spaceId, threadParentId: requestId, triggerMessageId: answerId,
    requesterId: ownerId, agentUserId: agentId };
  assert.equal((await loadPendingDeftyDraft(answer))?.messageId, secondQuestionId);
  const saved = await persistAgentReplyWithActions({
    orgId, spaceId, userId: ownerId, agentUserId: agentId, parentId: requestId,
    content: 'Drafted for approval.', metadata: {}, resolvePendingMessageId: secondQuestionId,
    pendingActions: [{ action: 'create_task', params: { title: 'Write rollback script', project_name: 'Deft v1', source_message_id: requestId }, approval_tier: 'quick' }],
  });
  assert.equal(saved.actions.length, 1);
  const rows = (await client!.query('SELECT id,metadata FROM messages WHERE id=ANY($1::text[])', [[firstQuestionId, secondQuestionId, unrelatedQuestionId]])).rows;
  for (const id of [firstQuestionId, secondQuestionId]) {
    assert.ok(rows.find(row => row.id === id)?.metadata.defty_pending_resolved_at, `${id} remains active`);
  }
  assert.equal(rows.find(row => row.id === unrelatedQuestionId)?.metadata.defty_pending_resolved_at, undefined);
  const loaded = await loadPendingDeftyDraft({ orgId, spaceId, threadParentId: requestId,
    triggerMessageId: saved.message.id, requesterId: ownerId, agentUserId: agentId });
  assert.equal(loaded, null, 'a subsequent thanks must not reload the older clarification');
});

test('a reply that produces no proposal retires every clarification for its request', { skip: !url }, async () => {
  const requestId = randomUUID(), firstQuestionId = randomUUID(), secondQuestionId = randomUUID();
  const now = Date.now();
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,$5,$6)', [requestId, orgId, spaceId, ownerId, 'Make a task', new Date(now - 20000)]);
  for (const [id, time] of [[firstQuestionId, now - 15000], [secondQuestionId, now - 10000]] as const) {
    const metadata = { defty_pending: { kind: 'action_draft', request_message_id: requestId,
      request_text: 'Make a task', question: 'Which project?',
      created_at: new Date(time).toISOString(), draft: { actions: [] } } };
    await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, orgId, spaceId, agentId, 'Which project?', requestId, new Date(time), metadata]);
  }
  const saved = await persistAgentReplyWithActions({
    orgId, spaceId, userId: ownerId, agentUserId: agentId, parentId: requestId,
    content: 'No problem, I will not create it.', metadata: {}, resolvePendingMessageId: secondQuestionId, pendingActions: [],
  });
  assert.equal(saved.actions.length, 0);
  const rows = (await client!.query('SELECT id,metadata FROM messages WHERE id=ANY($1::text[])', [[firstQuestionId, secondQuestionId]])).rows;
  for (const id of [firstQuestionId, secondQuestionId]) {
    assert.ok(rows.find(row => row.id === id)?.metadata.defty_pending_resolved_at, `${id} remains active after the request was cancelled`);
  }
  const loaded = await loadPendingDeftyDraft({ orgId, spaceId, threadParentId: requestId,
    triggerMessageId: saved.message.id, requesterId: ownerId, agentUserId: agentId });
  assert.equal(loaded, null);
});

test('a duplicate-only proposal resolves every clarification for its original request', { skip: !url }, async () => {
  const requestId = randomUUID(), firstQuestionId = randomUUID(), secondQuestionId = randomUUID();
  const now = Date.now();
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,$5,$6)', [requestId, orgId, spaceId, ownerId, 'Create a release checklist task', new Date(now - 20000)]);
  for (const [id, time] of [[firstQuestionId, now - 15000], [secondQuestionId, now - 10000]] as const) {
    const metadata = { defty_pending: { kind: 'action_draft', request_message_id: requestId,
      request_text: 'Create a release checklist task', question: 'Which project?',
      created_at: new Date(time).toISOString(), draft: { actions: [] } } };
    await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [id, orgId, spaceId, agentId, 'Which project?', requestId, new Date(time), metadata]);
  }
  const idempotencyKey = `pending-duplicate-${requestId}`;
  const action = { action: 'create_task', approval_tier: 'quick' as const, idempotency_key: idempotencyKey,
    params: { title: 'Prepare release checklist', project_name: 'Deft v1', source_message_id: requestId, idempotency_key: idempotencyKey } };
  const input = { orgId, spaceId, userId: ownerId, agentUserId: agentId, parentId: requestId,
    content: 'Drafted for approval.', metadata: {}, pendingActions: [action] };
  const initial = await persistAgentReplyWithActions(input);
  assert.equal(initial.actions.length, 1);
  const duplicate = await persistAgentReplyWithActions({ ...input, stepNotMade: 'One step could not be carried out.', resolvePendingMessageId: secondQuestionId });
  assert.match(duplicate.message.content, /^I already drafted this request\..*\n\nOne step could not be carried out\.$/);
  assert.equal(duplicate.actions.length, 0, 'this must exercise the duplicate-only branch');
  assert.equal(duplicate.duplicates.length, 1);
  const rows = (await client!.query('SELECT id,metadata FROM messages WHERE id=ANY($1::text[])', [[firstQuestionId, secondQuestionId]])).rows;
  for (const id of [firstQuestionId, secondQuestionId]) {
    assert.ok(rows.find(row => row.id === id)?.metadata.defty_pending_resolved_at, `${id} remains active after the duplicate proposal was recognized`);
  }
});

/** A question the assistant asked about `requestId`, still open. */
async function openQuestion(requestId: string, author = agentId, room = spaceId, ageMs = 10_000): Promise<string> {
  const id = randomUUID();
  const at = new Date(Date.now() - ageMs);
  const metadata = { defty_pending: { kind: 'action_draft', request_message_id: requestId, request_text: 'Remind me to send the report',
    question: 'When?', created_at: at.toISOString(), draft: { actions: [] } } };
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id, orgId, room, author, 'When?', at, metadata]);
  return id;
}
async function request(room = spaceId): Promise<string> {
  const id = randomUUID();
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,$5,$6)',
    [id, orgId, room, ownerId, 'Remind me to send the report', new Date(Date.now() - 20_000)]);
  return id;
}
const reminder = (content: string) => ({ action: 'create_reminder', params: { content, remind_at: '2030-01-01T09:00:00Z' }, approval_tier: 'quick' as const });
const answerTo = (questionId: string, content: string, extra: Partial<Parameters<typeof persistAgentReplyWithActions>[0]> = {}) =>
  persistAgentReplyWithActions({ orgId, spaceId, userId: ownerId, agentUserId: agentId, content, metadata: {},
    resolvePendingMessageId: questionId, pendingActions: [reminder(content)], ...extra });
const cards = async (content: string) =>
  (await client!.query(`SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1 AND params->>'content'=$2`, [orgId, content])).rows[0].n;
const replies = async (content: string) =>
  (await client!.query('SELECT count(*)::int AS n FROM messages WHERE org_id=$1 AND content=$2', [orgId, content])).rows[0].n;

test('of two answers to one question saved at the same time, only the first is saved; the other asks to run again soon', { skip: !url }, async () => {
  const questionId = await openQuestion(await request());
  let reached!: () => void, release!: () => void;
  const firstIsSaving = new Promise<void>((resolve) => { reached = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const first = answerTo(questionId, 'first answer', { beforeCommit: async () => { reached(); await held; } });
  await firstIsSaving;
  const second = answerTo(questionId, 'second answer').then(() => null, (error: unknown) => error);
  // It waits for the first to finish instead of saving beside it.
  assert.equal(await Promise.race([second.then(() => 'settled'), new Promise((resolve) => setTimeout(resolve, 300, 'waiting'))]), 'waiting');
  release();
  assert.equal((await first).actions.length, 1);
  const refused = await second;
  assert.ok(refused instanceof RetryLaterJobError, String(refused));
  assert.ok(refused.delayMs <= 5_000, 'soon');
  assert.equal(await cards('second answer'), 0);
  assert.equal(await replies('second answer'), 0);
});

test('a reply already saved for the trigger is returned before the question is looked at', { skip: !url }, async () => {
  const questionId = await openQuestion(await request());
  const saved = await answerTo(questionId, 'replayed answer');
  const again = await answerTo(questionId, 'replayed answer', { replyGuard: async () => saved.message });
  assert.equal(again.replayed, true);
  assert.equal(again.message.id, saved.message.id);
});

test('answers to two open questions of one request neither deadlock nor both save', { skip: !url }, async () => {
  for (let round = 0; round < 5; round += 1) {
    const requestId = await request();
    const questions = [await openQuestion(requestId, agentId, spaceId, 12_000), await openQuestion(requestId)];
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => { open = resolve; });
    const together = async () => { arrived += 1; if (arrived === 2) open(); await both; return null; };
    const outcomes = await Promise.allSettled(questions.map((id) => answerTo(id, `crossed ${requestId}`, { replyGuard: together })));
    const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
    assert.equal(refused.length, 1);
    assert.ok(refused[0]!.reason instanceof RetryLaterJobError, String(refused[0]!.reason));
    assert.equal(await cards(`crossed ${requestId}`), 1);
  }
});

test('a question that was deleted, is gone or is no longer a draft does not hold its answer back', { skip: !url }, async () => {
  const deleted = await openQuestion(await request());
  await client!.query(`UPDATE messages SET is_deleted=true, metadata=metadata || '{"defty_pending_resolved_at":"2026-01-01T00:00:00Z"}' WHERE id=$1`, [deleted]);
  const plain = await openQuestion(await request());
  await client!.query(`UPDATE messages SET metadata='{"defty_pending_resolved_at":"2026-01-01T00:00:00Z"}' WHERE id=$1`, [plain]);
  for (const [name, id] of [['deleted', deleted], ['not a draft', plain], ['gone', randomUUID()]] as const) {
    assert.equal((await answerTo(id, `answer: ${name}`)).actions.length, 1, name);
  }
});

test('a question in a direct chat answered flat and in its thread at once gives one approval card', { skip: !url }, async () => {
  const defty = await ensureDeftyMembership(orgId);
  const dm = randomUUID();
  await client!.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,\'dm\',$4)', [dm, orgId, `dm-${dm}`, ownerId]);
  for (const member of [ownerId, defty]) await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), dm, member]);
  const questionId = await openQuestion(await request(dm), defty, dm);
  for (const parentId of [null, questionId]) {
    const id = randomUUID();
    await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id) VALUES($1,$2,$3,$4,$5,$6)', [id, orgId, dm, ownerId, 'Tomorrow at nine', parentId]);
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { orgId, spaceId: dm, messageId: id, ...(parentId ? { parentId } : {}),
      userId: ownerId, orgName: 'Pending resolution', content: 'Tomorrow at nine' }, { orgId });
  }
  const working: Array<{ thread_id: string | null; state: string }> = [];
  const io = { to: () => ({ emit: (event: string, payload: any) => { if (event === 'agent:working') working.push(payload); } }) };
  let compiled = 0;
  let open!: () => void;
  const both = new Promise<void>((resolve) => { open = resolve; });
  const compileDraft = (async () => {
    // Both replies have read the open question before either is saved.
    compiled += 1;
    if (compiled === 2) open();
    await both;
    return { actions: [reminder('send the report')], graph: { actions: [] }, metrics: { duration_ms: 0, tokens_in: 0, tokens_out: 0, model: 'stub' } };
  }) as any;
  const runQuery = (async () => ({ text: 'You are welcome.', pendingActions: [], executedActions: [], citations: [], assistantBlocks: [],
    model: 'stub', tokensIn: 0, tokensOut: 0 })) as any;
  const run = (job: Awaited<ReturnType<typeof dequeueJob>>) => _processDequeuedJobForTest(QUEUE_NAMES.AGENT_JOBS, job!,
    { resolveHandler: async () => (claimed) => handleAgentReply(claimed, { io, runQuery, compileDraft } as any) });
  const claim = () => dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId, jobName: 'agent-reply', leaseMs: 30_000 });
  const jobs = [await claim(), await claim()];
  assert.ok(jobs[0] && jobs[1], 'both run at the same time');
  await Promise.all(jobs.map(run));

  assert.equal(compiled, 2);
  assert.equal(await cards('send the report'), 1, 'one approval card');
  const states = (await client!.query(`SELECT status, attempts, run_at - now() < interval '5 seconds' AS soon FROM job_queue
    WHERE id=ANY($1::text[]) ORDER BY status`, [jobs.map((job) => job!.id)])).rows;
  assert.deepEqual(states, [{ status: 'completed', attempts: 1, soon: true }, { status: 'pending', attempts: 0, soon: true }]);
  // Each start of the working indicator has its end, in both places.
  for (const thread of [null, questionId]) {
    assert.deepEqual(working.filter((event) => event.thread_id === thread).map((event) => event.state), ['started', 'finished']);
  }

  // The second run no longer sees the question: it is answered as an ordinary message.
  await client!.query(`UPDATE job_queue SET run_at=now() WHERE org_id=$1 AND status='pending'`, [orgId]);
  await run(await claim());
  assert.equal(compiled, 2, 'no draft was continued');
  assert.equal(await cards('send the report'), 1);
  assert.equal(await replies('You are welcome.'), 1);
  assert.equal(await claim(), null);
  assert.equal(working.filter((event) => event.state === 'started').length, 3);
  assert.equal(working.at(-1)!.state, 'finished');
});
