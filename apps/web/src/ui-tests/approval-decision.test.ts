// Approve and dismiss, for every place that shows an approval card: what the
// server answered is what is shown, what nobody could read is never taken for
// the decision that was asked, and nothing reaches the next person in the tab.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AgentAction } from '../components/agent-action-card';
import { roomActions } from '../hooks/use-room-receipts';
import { checkApproval, decideApproval, isCheckingApproval, keepAcceptedInPart, keptActions, readRestOf, RUNNING_ACTION_READ_MS, watchApprovals } from '../lib/approval-decision';
import { getAgentActionDisplayStatus } from '../lib/agent-action-presentation';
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
let sent: unknown;
let posts: Reply = 'broken';
let reads: Reply = 'broken';
let person = 0;
beforeEach(() => {
  asked = []; posts = 'broken'; reads = 'broken';
  setActiveSessionCacheScope(`org:u${person += 1}:s:0`);
  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? 'GET';
    asked.push(`${method} ${String(input).replace(/^https?:\/\/[^/]+/, '')}`);
    if (method === 'POST') sent = JSON.parse(String(init?.body ?? '{}'));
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

test('a lost reply never confirms an edit and only the warned card can send its mark back', async () => {
  const action = { ...waiting(), action: 'task_update' };
  reads = { body: row({ approval_status: 'pending', executed_at: null }) };
  const lost = await decideApproval('needs_you', action, 'approve');
  assert.equal(lost.status, 'pending');
  posts = { status: 409, body: { code: 'TASK_CHANGED', error: 'This task was edited.', task_change_mark: 'shown' } };
  await assert.rejects(decideApproval('needs_you', action, 'approve'), { message: 'This task was edited.', mark: 'shown' });
  assert.deepEqual(sent, {});
  assert.deepEqual(keptActions(), []);
  await assert.rejects(decideApproval('room', action, 'approve'), /This task was edited/);
  assert.deepEqual(sent, {});
  posts = { body: RAN };
  await decideApproval('needs_you', action, 'approve', 'shown');
  assert.deepEqual(sent, { task_change_mark: 'shown' });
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
    ['approve', { body: { status: 'approved', message: 'Someone else has already approved this.' } }, {}, 'approved'],
    ['approve', { body: { status: 'rejected', message: 'This request was already dismissed.' } }, { approval_status: 'rejected', executed_at: null, result: null }, 'rejected'],
    ['reject', { body: { status: 'rejected', message: 'This request was already dismissed.' } }, { approval_status: 'rejected', executed_at: null, result: null }, 'rejected'],
    ['reject', { body: { success: true, status: 'approved', message: 'Someone else has already approved this, so it cannot be dismissed.' } }, {}, 'approved'],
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
  // Their approval failed, or they dismissed it at the same moment: the answer does not begin with "already", so the action is asked.
  for (const [decision, reply, now, status] of [
    ['approve', { body: { status: 'failed', message: 'approved, but it did not complete', error: 'No.' } }, { error: 'No.', result: null }, 'failed'],
    ['reject', { body: { status: 'rejected' } }, { approval_status: 'rejected', executed_at: null, result: null }, 'rejected'],
  ] as const) {
    posts = { ...reply }; reads = { body: row({ ...others, ...now }) };
    const seen: boolean[] = [];
    const stop = watchApprovals(() => seen.push(isCheckingApproval('a5')));
    const answer = await decideApproval('m1', waiting('a5'), decision);
    stop();
    assert.deepEqual([answer.status, answer.decision_note], [status, 'Someone else already decided this.'], decision);
    assert.equal(seen.includes(true), false, 'it has its answer, so it does not say that it is checking');
    reads = { body: row({ ...now }) };
    assert.equal((await decideApproval('m1', waiting('a6'), decision)).decision_note, undefined, `${decision}: my own`);
    reads = { status: 503, body: {} };
    assert.deepEqual([(await decideApproval('m1', waiting('a7'), decision)).status], [status], `${decision}: what was answered stands`);
  }
  // Nobody decided one that expired.
  for (const decision of ['approve', 'reject'] as const) {
    posts = { status: 404, body: { error: 'x', code: 'NOT_FOUND' } };
    reads = { body: row({ ...others, approval_status: 'expired', executed_at: null, result: null, receipt: null }) };
    const answer = await decideApproval('m1', waiting('a8'), decision);
    assert.deepEqual([answer.status, answer.decision_note], ['expired', undefined], decision);
    assert.equal(keptIn('m1').find((action) => action.id === 'a8')?.approval_status, 'expired');
  }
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

const turns = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

test('however it ended, a later read ends "Running…" and "Checking…", with or without a note', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = watchApprovals(() => undefined);
  const open: [string, Reply, 'approve' | 'reject'][] = [
    ['running', { status: 202, body: { status: 'executing', message: 'execution is already in progress' } }, 'approve'],
    ['running-plain', { status: 202, body: { status: 'executing', message: 'This request is already running.' } }, 'approve'],
    ['unread', 'broken', 'approve'], ['unread-dismissal', 'broken', 'reject'],
  ];
  const ended: [string, object][] = [
    ['rejected', { approval_status: 'rejected', executed_at: null, result: null, receipt: null }],
    ['expired', { approval_status: 'expired', executed_at: null, result: null, receipt: null, decided_by_viewer: false }],
    ['failed', { error: 'The channel is archived.', result: null, receipt: null }],
    ['undone', { undone_at: '2026-12-14T10:02:00.000Z', receipt: { ...RECEIPT, can_undo: false, undone_at: '2026-12-14T10:02:00.000Z', undone_by_name: 'Ines' } }],
  ];
  for (const [how, answer, decision] of open) {
    for (const [status, now] of ended) {
      const id = `${how}-${status}`;
      posts = answer; reads = { status: 503, body: {} };
      await decideApproval('m1', waiting(id), decision);
      assert.equal(keptIn('m1').find((action) => action.id === id)?.status, how.startsWith('running') ? 'executing' : 'unknown', id);
      reads = { body: row({ ...now, id }) };
      t.mock.timers.tick(RUNNING_ACTION_READ_MS);
      await turns();
      assert.equal(getAgentActionDisplayStatus(keptIn('m1').find((action) => action.id === id)!), status, id);
      asked = [];
      t.mock.timers.tick(RUNNING_ACTION_READ_MS * 2);
      await turns();
      assert.deepEqual(asked, [], `${id}: it is settled`);
    }
  }
  stop();
});

test('an approved App action is read again until its run says how it ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = watchApprovals(() => undefined);
  const run = { action: 'app_run_invoke', source: 'app_run', params: { run_id: 'r1', safe_preview: { title: 'Book a slot' } } };
  // What the App Run adapter answers when it lets the run go (apps/api lib/app-run-approval-adapter.ts).
  const released = (run_state: string) => ({ schema_version: 1, run_id: 'r1', run_state, execution_released: true });
  for (const ending of ['succeeded', 'failed']) {
    const id = `run-${ending}`;
    const stateOf = () => (keptIn('m1').find((action) => action.id === id)?.result as { run_state?: string } | undefined)?.run_state;
    posts = { body: { status: 'approved', result: released('pending_approval') } };
    await decideApproval('m1', { ...waiting(id), ...run }, 'approve');
    assert.equal(stateOf(), 'pending_approval');
    for (const state of ['pending_approval', 'running', ending]) {
      reads = { body: row({ ...run, id, result: released(state), receipt: null }) };
      t.mock.timers.tick(RUNNING_ACTION_READ_MS);
      await turns();
      assert.equal(stateOf(), state, `${ending}: ${state}`);
    }
    asked = [];
    t.mock.timers.tick(RUNNING_ACTION_READ_MS * 2);
    await turns();
    assert.deepEqual(asked, [], `${ending}: nothing is read once it is done`);
  }
  stop();
});

test('an edit accepted in part stays where it was accepted, with its receipt when that can be read', async () => {
  const edit = { ...waiting('e1'), action: 'edit_document', params: { document_id: 'd', suggestion_id: 's' } };
  const scope = `org:u${person}:s:0`;
  reads = { body: row({ id: 'e1', action: 'edit_document', params: edit.params, result: { status: 'partially_accepted', applied_block_ids: ['b1'] } }) };
  keepAcceptedInPart(scope, 'needs_you', edit);
  assert.deepEqual(keptIn('needs_you').map((action) => [action.status, action.result]), [['approved', { status: 'partially_accepted' }]], 'at once');
  await turns();
  assert.deepEqual(keptIn('needs_you').map((action) => [action.receipt, action.result]), [[RECEIPT, { status: 'partially_accepted', applied_block_ids: ['b1'] }]]);
  // Nothing for the next person in the tab.
  keepAcceptedInPart('org:someone-else:s:0', 'needs_you', { ...edit, id: 'e2' });
  assert.equal(keptIn('needs_you').length, 1);
});

test('an undo somebody was first with says so; one that can no longer be done stays gone', async () => {
  // As apps/api lib/agent-action-receipts.ts answers: 400, not 409. Undo goes at once, before the action is read.
  posts = { status: 400, body: { error: 'Already undone', code: 'ALREADY_UNDONE' } };
  const order: string[] = [];
  const answers = globalThis.fetch;
  globalThis.fetch = async (input, init) => { if (init?.method !== 'POST') order.push(`read, Undo gone: ${cannotUndo('a1')}`); return answers(input, init); };
  reads = { body: row({ receipt: { ...RECEIPT, can_undo: false, undone_at: '2026-12-14T10:02:00.000Z', undone_by_name: 'Ines' } }) };
  assert.deepEqual(await undoAgentAction('a1'), { ok: false, message: 'Already undone.' });
  assert.deepEqual(undoneHere('a1'), { at: '2026-12-14T10:02:00.000Z', mine: false, by: 'Ines' });
  assert.deepEqual(order, ['read, Undo gone: true']);
  globalThis.fetch = answers;
  reads = { status: 503, body: {} };
  assert.deepEqual(await undoAgentAction('a9'), { ok: false, message: 'Already undone.' });
  assert.equal(cannotUndo('a9'), true, 'who and when could not be read, and Undo stays away');
  posts = { status: 409, body: { error: 'Someone has replied to this post.', code: 'UNDO_CONFLICT' } };
  reads = { body: row({ receipt: { ...RECEIPT, can_undo: false, undo_until: null } }) };
  assert.deepEqual(await undoAgentAction('a2'), { ok: false, message: 'Someone has replied to this post.' });
  assert.equal(cannotUndo('a2'), true);
  posts = { status: 400, body: { error: 'This action cannot be undone.', code: 'UNDO_UNSUPPORTED' } };
  assert.deepEqual(await undoAgentAction('a10'), { ok: false, message: 'This action cannot be undone.' });
  assert.equal(cannotUndo('a10'), true);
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

test('the rest of an action is taken only from an answer about that action, with no less than is known of it', async () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ data: { name: `R${i}` } }));
  const bulk = (params: unknown): AgentAction => ({ id: 'a1', action: 'module_record_bulk_create', params: params as AgentAction['params'], approval_status: 'pending' });
  const read = async (sent: AgentAction, body: unknown) => { reads = { body }; const now = await readRestOf(sent); return now && now !== 'gone' ? now.params : now; };
  const sent = bulk({ rows: rows(3), row_count: 5 });
  assert.deepEqual(await read(sent, bulk({ rows: rows(5) })), { rows: rows(5), row_count: 5 });
  assert.deepEqual(await read(sent, bulk({ rows: rows(4) })), { rows: rows(4), row_count: 5 }, 'the known total stays');
  for (const body of [{ approval_status: 'pending' }, { ...bulk({ rows: rows(5) }), id: 'a2' }, { ...bulk({ rows: rows(5) }), action: 'create_task' },
    { ...sent, params: undefined }, { ...sent, params: [] }, bulk({ rows: rows(2), row_count: 5 })]) assert.equal(await read(sent, body), null, JSON.stringify(body).slice(0, 90));
  const plan = (...tasks: object[][]) => ({ ...bulk({ projects: tasks.map((list) => ({ name: 'Site', tasks: list })) }), action: 'workspace_plan_import' });
  const first = { ...plan([{ title: 'One' }]), params: { projects: [{ name: 'Site', tasks: [{ title: 'One' }], task_count: 2 }] } };
  assert.deepEqual(await read(first, plan([{ title: 'One' }])), first.params);
  assert.equal(await read(first, plan([])), null);
  assert.equal(await read(first, plan()), null);
  const file = { ...bulk({ filename: 'a.md', content_preview: 'Start' }), action: 'document_send' };
  assert.equal(await read(file, { ...file, params: { filename: 'a.md' } }), null, 'neither the text nor its start');
  assert.deepEqual(await read(file, { ...file, params: { filename: 'a.md', content: 'Start and end' } }), { filename: 'a.md', content: 'Start and end' });
  // What was shown is in the answer too: a known start, and every known field of a known row or task.
  assert.equal(await read(file, { ...file, params: { filename: 'a.md', content: '' } }), null, 'an empty text after a known start');
  assert.equal(await read(file, { ...file, params: { filename: 'a.md', content: 'Another text' } }), null);
  assert.equal(await read(file, { ...file, params: { filename: 'a.md', content_preview: 'Other' } }), null);
  const lines = { ...file, params: { filename: 'a.md', content_preview: 'One Two' } };
  assert.ok(await read(lines, { ...file, params: { filename: 'a.md', content: '  One\n\tTwo three' } }), 'the start as the server writes it, on one line');
  assert.equal(await read(sent, bulk({ rows: [{}, {}, {}, {}, {}] })), null, 'empty rows in the place of the known ones');
  assert.equal(await read(sent, bulk({ rows: [...rows(2), { data: { name: 'Other' } }, ...rows(2)] })), null);
  assert.equal(await read(first, plan([{}, { title: 'Two' }])), null);
  assert.ok(await read(first, plan([{ title: 'One', priority: 'p1' }, { title: 'Two' }])), 'more than was known');
  // Once decided, the server keeps a summary of the rows: how it stands is what counts.
  assert.deepEqual(await read(sent, { ...bulk({ module_id: 'contacts', row_count: 5 }), approval_status: 'approved' }), { module_id: 'contacts', row_count: 5 });
  for (const word of ['cancelled', 'Approved', '']) assert.equal(await read(sent, { ...bulk({ rows: rows(5) }), approval_status: word }), null, `"${word}" is no state of an action`);
  // A kind that is not text is no answer, and does not break the read.
  for (const action of [7, null, { name: 'x' }]) assert.equal(await read(sent, { ...bulk({ rows: rows(5) }), action }), null);
  // What may not be read is not measured.
  assert.deepEqual(await read(sent, { ...bulk({ redacted: true }), content_redacted: true }), { redacted: true });
});

test('a read of an action that does not answer ends after ten seconds', async () => {
  const real = AbortSignal.timeout, limits: number[] = [];
  AbortSignal.timeout = (ms) => { limits.push(ms); return real.call(AbortSignal, 1); };
  const own = globalThis.fetch;
  globalThis.fetch = (_input, init) => new Promise((_, refuse) => { init?.signal?.addEventListener('abort', () => refuse(init.signal!.reason)); });
  const alive = setTimeout(() => undefined, 5_000);
  try {
    assert.equal(await Promise.race([readRestOf(waiting()), new Promise((answer) => { setTimeout(answer, 500, 'still waiting'); })]), null);
    assert.deepEqual(limits, [10_000]);
  } finally { AbortSignal.timeout = real; globalThis.fetch = own; clearTimeout(alive); }
});

test('what was decided here is marked, so its line can still name the task', async () => {
  posts = { body: RAN };
  await decideApproval('needs_you', waiting(), 'approve');
  assert.equal(keptIn('needs_you')[0]?.decided_here, true);
});
