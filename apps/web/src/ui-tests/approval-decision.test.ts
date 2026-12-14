// Approve and dismiss, for every place that shows an approval card: what the
// server answered is what is shown, what nobody could read is never taken for
// the decision that was asked, and nothing reaches the next person in the tab.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AgentAction } from '../components/agent-action-card';
import { roomActions } from '../hooks/use-room-receipts';
import { checkApproval, decideApproval, isCheckingApproval, keptActions, RUNNING_ACTION_READ_MS, watchApprovals } from '../lib/approval-decision';
import { ROOM_PENDING_APPROVALS_REFRESH_MS } from '../hooks/use-room-pending-approvals-refresh';
import { cannotUndo, undoAgentAction, undoneHere } from '../lib/agent-action-undo';
import { setActiveSessionCacheScope } from '../lib/session-cache';

const RECEIPT = { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: '2026-12-14T10:00:00.000Z', undone_at: null, undone_by_name: null, can_undo: true, undo_until: '2026-12-14T10:05:00.000Z', handed_to_name: null };
// What routes/agent.ts answers when the action ran on the spot: no `status`.
const RAN = { success: true, result: { message_id: 'm9', space_id: 'r9' }, executed_at: '2026-12-14T10:00:00.000Z', review_level: 'card', proposer: 'defty', receipt: RECEIPT };
const row = (extra: object) => ({ id: 'a1', action: 'post_message', params: { content: 'Ten.' }, source: 'mention', approval_status: 'approved', executed_at: '2026-12-14T10:00:00.000Z', result: { message_id: 'm9' }, error: null, decided_by_viewer: true, receipt: RECEIPT, ...extra });
const waiting = (id = 'a1'): AgentAction => ({ id, action: 'post_message', params: { content: 'Ten.' }, source: 'mention', approval_status: 'pending' });

type Reply = { status?: number; body?: unknown; text?: string } | 'broken';
const realFetch = globalThis.fetch;
let asked: string[] = [];
let posts: Reply = 'broken';
let reads: Reply = 'broken';
let person = 0;
beforeEach(() => {
  asked = []; posts = 'broken'; reads = 'broken';
  setActiveSessionCacheScope(`org:u${person += 1}:s:0`);
  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? 'GET';
    asked.push(`${method} ${String(input).replace(/^https?:\/\/[^/]+/, '')}`);
    const reply = method === 'POST' ? posts : reads;
    if (reply === 'broken') throw new TypeError('network');
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
});
afterEach(() => { globalThis.fetch = realFetch; setActiveSessionCacheScope(null); });
const keptIn = (group: string) => keptActions().filter((entry) => entry.group === group).map((entry) => entry.action);

test('the answer as the server really sends it keeps the receipt, with its Undo', async () => {
  posts = { body: RAN };
  const answer = await decideApproval('needs_you', waiting(), 'approve');
  assert.equal(answer.status, 'approved');
  const [kept] = keptIn('needs_you');
  assert.equal(kept?.approval_status, 'approved');
  assert.deepEqual(kept?.receipt, RECEIPT);
  assert.deepEqual(kept?.result, RAN.result);
  assert.deepEqual(asked, ['POST /api/agent/actions/a1/approve'], 'one request, nothing read again');
});

test('a dismissal leaves nothing behind, and a failure keeps its reason', async () => {
  posts = { body: { success: true } };
  assert.equal((await decideApproval('needs_you', waiting(), 'reject')).status, 'rejected');
  assert.deepEqual(keptActions(), []);
  posts = { body: { status: 'failed', error: 'The channel is archived.', receipt: null } };
  await decideApproval('needs_you', waiting(), 'approve');
  assert.equal(keptIn('needs_you')[0]?.error, 'The channel is archived.');
});

test('an answer nobody can read is read again, and the decision is never assumed', async () => {
  for (const unread of ['broken', { text: '<html>' }, { status: 502, text: 'Bad gateway' }, { body: [] }, { body: {} }] as Reply[]) {
    const name = JSON.stringify(unread);
    posts = unread;
    reads = { body: row({}) };
    const seen: boolean[] = [];
    const stop = watchApprovals(() => seen.push(isCheckingApproval('a1')));
    const answer = await decideApproval('m1', waiting(), 'approve');
    stop();
    assert.equal(seen[0], true, `${name}: it says it is checking`);
    assert.equal(isCheckingApproval('a1'), false, name);
    assert.deepEqual([answer.status, answer.decision_note], ['approved', undefined], name);
    reads = { body: row({ approval_status: 'pending', executed_at: null, result: null }) };
    assert.deepEqual(await decideApproval('m1', waiting('a2'), 'approve'), { status: 'pending', retryable: true }, name);
    await assert.rejects(decideApproval('m1', waiting('a2'), 'reject'), /not dismissed\. Try again/, name);
    reads = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    await assert.rejects(decideApproval('m1', waiting('a2'), 'approve'), /no longer here/, name);
  }
});

test('when it cannot be read again either, the card says so, and settles when it can', async () => {
  assert.equal((await decideApproval('m1', waiting(), 'approve')).status, 'unknown');
  assert.equal(keptIn('m1')[0]?.status, 'unknown');
  assert.equal((await checkApproval('a1')).status, 'unknown');
  reads = { body: row({}) };
  assert.equal((await checkApproval('a1')).status, 'approved');
  assert.equal(keptIn('m1')[0]?.status, 'approved');
  // One that turns out to wait still goes back to its list.
  reads = 'broken';
  await decideApproval('m1', waiting('a2'), 'approve');
  reads = { body: row({ id: 'a2', approval_status: 'pending', executed_at: null, result: null }) };
  await checkApproval('a2');
  assert.deepEqual(keptIn('m1').map((action) => action.id), ['a1']);
});

test('somebody else was first: what is true is shown, with a line that says so', async () => {
  const others = { decided_by_viewer: false };
  for (const [decision, reply, now, status] of [
    ['approve', { body: { status: 'rejected', message: 'already rejected' } }, { approval_status: 'rejected', executed_at: null, result: null }, 'rejected'],
    ['approve', { body: { status: 'approved', message: 'already approved' } }, {}, 'approved'],
    ['approve', { status: 409, body: { error: 'x', code: 'APPROVAL_SUPERSEDED' } }, {}, 'approved'],
    ['reject', { body: { success: true, status: 'approved', message: 'already approved - cannot reject after approval' } }, {}, 'approved'],
    ['reject', { status: 409, body: { error: 'x', code: 'INVALID_STATE' } }, { approval_status: 'rejected', executed_at: null, result: null }, 'rejected'],
    ['reject', { status: 404, body: { error: 'x', code: 'NOT_FOUND' } }, { error: 'The channel is archived.', result: null }, 'failed'],
  ] as const) {
    posts = reply; reads = { body: row({ ...others, ...now }) };
    const answer = await decideApproval('m1', waiting(), decision);
    assert.deepEqual([answer.status, answer.decision_note], [status, 'Someone else already decided this.'], JSON.stringify(reply));
    assert.equal(keptIn('m1')[0]?.decision_note, 'Someone else already decided this.');
  }
  posts = { body: { status: 'approved', message: 'already approved' } }; reads = { body: row({}) };
  assert.equal((await decideApproval('m1', waiting(), 'approve')).decision_note, 'You already decided this.');
  // Any other refusal is said as the server said it, and the card stays.
  posts = { status: 403, body: { error: 'Only the person who asked can approve this.', code: 'NOT_REQUESTER' } };
  await assert.rejects(decideApproval('m1', waiting('a3'), 'approve'), /Only the person who asked/);
  assert.equal(keptIn('m1').some((action) => action.id === 'a3'), false);
});

test('what comes back after another person signed in is dropped', async () => {
  for (const next of ['org:someone-else:s:0', null]) {
    setActiveSessionCacheScope(`org:first-${next}:s:0`);
    const answer = globalThis.fetch;
    globalThis.fetch = async (...args) => { setActiveSessionCacheScope(next); return answer(...args); };
    posts = { body: RAN };
    await assert.rejects(decideApproval('needs_you', waiting(), 'approve'), /Someone else is signed in now/);
    assert.deepEqual(keptActions(), []);
    setActiveSessionCacheScope(`org:first-${next}:s:0`);
    assert.equal((await undoAgentAction('a1')).ok, false);
    assert.equal(undoneHere('a1'), null);
    globalThis.fetch = answer;
  }
  setActiveSessionCacheScope('org:nadia:s:0');
  posts = { body: RAN };
  await decideApproval('needs_you', waiting(), 'approve');
  await undoAgentAction('a1');
  assert.equal(keptActions().length, 1);
  assert.ok(undoneHere('a1'));
  setActiveSessionCacheScope('org:ines:s:0');
  assert.deepEqual(keptActions(), []);
  assert.equal(undoneHere('a1'), null);
});

test('a running action stays, and settles by a read that is no more frequent than the room\'s own', async (t) => {
  assert.equal(RUNNING_ACTION_READ_MS, ROOM_PENDING_APPROVALS_REFRESH_MS);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
  posts = { status: 202, body: { status: 'executing', message: 'execution is already in progress' } };
  const stop = watchApprovals(() => undefined);
  await decideApproval('m1', waiting(), 'approve');
  assert.equal(keptIn('m1')[0]?.status, 'executing');
  reads = { body: row({ executed_at: null, result: null, receipt: null }) };
  asked = [];
  t.mock.timers.tick(RUNNING_ACTION_READ_MS - 1);
  await settled();
  assert.deepEqual(asked, []);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual(asked, ['GET /api/agent/actions/a1']);
  assert.equal(keptIn('m1')[0]?.status, 'executing', 'it still runs');
  reads = { body: row({}) };
  t.mock.timers.tick(RUNNING_ACTION_READ_MS);
  await settled();
  assert.equal(keptIn('m1')[0]?.status, 'approved');
  t.mock.timers.tick(RUNNING_ACTION_READ_MS * 3);
  await settled();
  assert.equal(asked.length, 2, 'nothing is read once it is done');
  stop();
  // Nothing is read while nobody looks.
  await decideApproval('m1', waiting('a2'), 'approve');
  asked = [];
  t.mock.timers.tick(RUNNING_ACTION_READ_MS);
  await settled();
  assert.deepEqual(asked, []);
});

test('an undo somebody was first with says so; one that can no longer be done stays gone', async () => {
  posts = { status: 409, body: { error: 'Already undone', code: 'UNDO_REFUSED' } };
  reads = { body: row({ receipt: { ...RECEIPT, can_undo: false, undone_at: '2026-12-14T10:02:00.000Z', undone_by_name: 'Ines' } }) };
  assert.deepEqual(await undoAgentAction('a1'), { ok: false, message: 'Already undone.' });
  assert.deepEqual(undoneHere('a1'), { at: '2026-12-14T10:02:00.000Z', mine: false, by: 'Ines' });
  posts = { status: 409, body: { error: 'Someone has replied to this post.', code: 'UNDO_REFUSED' } };
  reads = { body: row({ receipt: { ...RECEIPT, can_undo: false, undo_until: null } }) };
  assert.deepEqual(await undoAgentAction('a2'), { ok: false, message: 'Someone has replied to this post.' });
  assert.equal(cannotUndo('a2'), true);
  // Nobody knows what came of it: it can be pressed again.
  posts = 'broken'; reads = 'broken';
  assert.match((await undoAgentAction('a3') as { message: string }).message, /Could not reach the server/);
  assert.equal(cannotUndo('a3'), false);
  // It had arrived after all.
  reads = { body: row({ receipt: { ...RECEIPT, can_undo: false, undone_at: '2026-12-14T10:02:00.000Z', undone_by_name: 'Nadia' } }) };
  assert.deepEqual(await undoAgentAction('a4'), { ok: true });
  assert.equal(undoneHere('a4')?.by, 'Nadia');
});

test('under a message a finished action wins over an older copy of it that waits', () => {
  const done = { ...waiting('a1'), approval_status: 'approved', receipt: RECEIPT } as AgentAction;
  assert.deepEqual(roomActions([waiting('a1'), waiting('a2')], [done], []).map((action) => [action.id, action.approval_status]), [['a2', 'pending'], ['a1', 'approved']]);
  const kept = { ...done, approval_status: 'rejected', decision_note: 'Someone else already decided this.' };
  assert.deepEqual(roomActions([waiting('a1')], [], [kept]), [kept]);
  assert.equal(roomActions([], [done], [kept])[0]!.approval_status, 'approved', 'the server\'s receipt is the newest');
  assert.equal(roomActions([], [done], [kept])[0]!.decision_note, kept.decision_note);
});

test('every place that approves goes through the one helper', () => {
  for (const path of ['../app/(app)/inbox/page.tsx', '../components/notification-panel.tsx', '../components/space-chat.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /\bdecide\(/, path);
    assert.doesNotMatch(source, /agent\/actions\/\$\{[^}]+\}\/(approve|reject)/, path);
  }
});
