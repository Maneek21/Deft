// The receipt of what an agent did (170): who, what and where, who approved it
// and when, and who undid it. Undo is offered only where the server would take
// it. action-receipt-mounted.test.ts presses it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActionReceipt } from '@/components/action-receipt';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { receiptsByMessage } from '@/hooks/use-room-receipts';
import { agentActionDone, getAgentActionDisplayStatus, settledApprovalSnapshot } from '@/lib/agent-action-presentation';
import type { AgentActionReceipt } from '@/lib/agent-action-undo';
import { AuthContext } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';

const soon = () => new Date(Date.now() + 4 * 60_000).toISOString();
const receipt = (extra: Partial<AgentActionReceipt> = {}): AgentActionReceipt => ({
  approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null,
  can_undo: true, undo_until: soon(), handed_to_name: null, ...extra,
});
const posted = (extra: Partial<AgentAction> = {}): AgentAction => ({
  id: 'a1', action: 'post_message', approval_status: 'approved', params: { space_id: 'room-9', content: 'Ten.' }, proposer: 'defty', source: 'mention',
  result: { message_id: 'm-9', space_id: 'room-9' }, target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, receipt: receipt(), ...extra,
});
const inApp = (tree: React.ReactNode) => renderToStaticMarkup(
  <AuthContext.Provider value={{ user: { id: 'u', name: 'Nadia' } } as unknown as ContextType<typeof AuthContext>}>
    <ChatContext.Provider value={{ spaces: [], orgMembers: [] } as unknown as ContextType<typeof ChatContext>}>{tree}</ChatContext.Provider>
  </AuthContext.Provider>,
);
const read = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join('').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const said = (extra: Partial<AgentAction> = {}) => read(inApp(<ActionReceipt action={posted(extra)} />));
const TIME = String.raw`\d{1,2}:\d{2}(?:\s?[AP]M)?`;

test('a receipt says who did what and where, who approved it and when, and offers to take that one thing back', () => {
  assert.match(said(), new RegExp(`^Defty posted in #beacon-2-launch\\. Nadia approved, ${TIME}\\.Open postUndo post$`, 'i'));
  assert.match(inApp(<ActionReceipt action={posted()} />), /href="\/chat\?space=room-9&amp;message=m-9"/);
  assert.match(said({ receipt: receipt({ approved_by_name: null }) }), new RegExp(`Approved, ${TIME}\\.`, 'i'));
  for (const [action, params, sentence, undo] of [
    ['create_task', { title: 'Book the van' }, 'Defty created BCN-9 Book the van.', 'Undo task'],
    ['close_task', { task_identifier: 'BCN-9' }, 'Defty closed BCN-9.', 'Undo close'],
    ['reopen_task', { task_identifier: 'BCN-9' }, 'Defty reopened BCN-9.', 'Undo reopen'],
    ['update_task_status', { task_identifier: 'BCN-9', new_status: 'done' }, 'Defty moved BCN-9.', 'Undo status change'],
    ['assign_task', { task_identifier: 'BCN-9', assignee_name: 'Ines' }, 'Defty assigned BCN-9.', 'Undo assignment'],
  ] as const) {
    const line = said({ action, params, target: null, result: { task_id: 't9', identifier: 'BCN-9' } });
    assert.ok(line.startsWith(sentence), `${action}: ${line}`);
    assert.ok(line.endsWith(`Open task${undo}`), `${action}: ${line}`);
  }
});

test('a Knowledge receipt uses the slug first and accepts page_id only for wiki actions', () => {
  const line = (action: string, result: Record<string, unknown>) =>
    inApp(<ActionReceipt action={posted({ action, result, target: null })} />);
  const changed = { page_id: 'w&1', version: 2, changed_fields: ['content'] };
  assert.match(line('wiki_update', changed), /href="\/knowledge\?id=w%261"/);
  assert.match(line('wiki_create', { result: changed }), /Open knowledge/);
  assert.match(line('wiki_update', { ...changed, slug: 'launch' }), /href="\/knowledge\?slug=launch"/);
  assert.doesNotMatch(line('edit_document', changed), /Open knowledge/);
});

test('what needed no approval says so, and a task an agent has says who has it, with no Undo', () => {
  const alone = said({ receipt: receipt({ approved_by_name: null, ran_without_approval: true }) });
  assert.match(alone, new RegExp(`Ran without approval, as this workspace allows, ${TIME}\\.`, 'i'));
  assert.doesNotMatch(alone, /approved,/i);
  const handed = said({ action: 'create_task', params: { title: 'Bind it' }, target: { kind: 'project', id: 'p', name: 'Beacon' }, result: { task_id: 't1' },
    receipt: receipt({ can_undo: false, undo_until: null, handed_to_name: 'Forge' }) });
  assert.match(handed, /^Defty created a task in Beacon: Bind it\. Nadia approved, .* Handed to Forge\./);
  assert.doesNotMatch(handed, /Undo/);
});

test('Undo is there only while the server would take it', () => {
  for (const [name, extra] of Object.entries({
    'the server would refuse': { can_undo: false, undo_until: null }, 'the five minutes are over': { undo_until: new Date(Date.now() - 1000).toISOString() },
  })) assert.doesNotMatch(said({ receipt: receipt(extra) }), /Undo/, name);
  // A connected agent's own tool is nothing Deft can take back, whatever a response says.
  const forge = said({ action: 'message_post', proposer: 'employee', employee_name: 'Forge', receipt: receipt() });
  assert.match(forge, /^Forge posted in #beacon-2-launch\. Nadia approved, /);
  assert.doesNotMatch(forge, /Undo/);
});

test('once undone it says by whom and when, also without a name, and leads nowhere that is gone', () => {
  const by = said({ receipt: receipt({ can_undo: false, undo_until: null, undone_at: new Date().toISOString(), undone_by_name: 'Nadia' }) });
  assert.match(by, new RegExp(`Nadia approved, ${TIME}\\. Undone by Nadia, ${TIME}\\.$`, 'i'));
  const older = said({ receipt: receipt({ can_undo: false, undo_until: null, undone_at: new Date().toISOString(), undone_by_name: null }) });
  assert.match(older, new RegExp(`Undone, ${TIME}\\.$`, 'i'));
});

test('the words of a finished action follow the words it asked with', () => {
  const done = (action: string, params: Record<string, unknown> = {}, extra: Partial<AgentAction> = {}) => agentActionDone({ ...posted(), result: null, target: null, action, params, ...extra });
  assert.equal(done('create_reminder'), 'Defty set a reminder');
  assert.equal(done('wiki_create'), 'Defty saved a page to Knowledge');
  assert.equal(done('set_due_date', { task_identifier: 'BCN-4', due_date: null }), 'Defty cleared when BCN-4 is due');
  assert.equal(done('comment_on_task', { task_identifier: 'BCN-4' }), 'Defty commented on BCN-4');
  assert.equal(done('edit_document'), 'Defty changed a document');
  assert.equal(done('mcp__Harbormail__send_invoice', {}, { connected_tool: true }), 'Defty sent invoice with Harbormail');
  assert.equal(done('mcp__Harbormail__resync', {}, { connected_tool: true }), 'Defty ran Resync with Harbormail');
  assert.equal(done('post_message', {}, { proposer: 'unknown' }), 'An agent posted');
  assert.equal(done('post_message', {}, { proposer: 'user', requested_by_name: 'Ines' }), 'Ines posted');
});

test('the card turns into the receipt, keeps the words of a suggested edit, and still reads without a receipt', () => {
  const card = (action: AgentAction) => read(inApp(<AgentActionCard action={action} variant="compact" onApprove={() => undefined} onReject={() => undefined} />));
  assert.match(card(posted()), /^Defty posted in #beacon-2-launch\. Nadia approved, /);
  assert.match(card(posted({ receipt: undefined })), /^(?!Defty posted).+Open post$/);
  const edit = posted({ action: 'edit_document', params: { document_id: 'd', suggestion_id: 's' }, result: null, target: null, receipt: receipt({ can_undo: false }) });
  assert.match(card(edit), /^Suggested edit accepted\. Nadia approved, /);
  const direct = { ...edit, receipt: receipt({ can_undo: false, approved_by_name: null, ran_without_approval: true }) };
  assert.match(card(direct), /^Defty changed a document\. Ran without approval, /);
  // Who does not get the content is not told how much of an edit was accepted, nor what became of a decision.
  const hidden = { params: { redacted: true }, result: { redacted: true }, target: null, content_redacted: true, receipt: receipt({ can_undo: false }) } as unknown as Partial<AgentAction>;
  assert.match(card(posted({ action: 'edit_document', ...hidden })), /^Suggested edit reviewed\. Nadia approved, /);
  assert.match(card(posted({ action: 'external_decision', proposer: 'employee', employee_name: 'Forge', source: 'external_decision', ...hidden })), new RegExp(`^Forge asked for a decision\\. Nadia approved, ${TIME}\\.$`, 'i'));
  assert.match(card(posted({ error: 'The channel is archived.', receipt: null })), /did not complete.*The channel is archived\./, 'a failure is not a receipt');
});

test('a dismissed proposal leaves one quiet line in its place: what was wanted, by whom it was dismissed and when, and nothing to press', () => {
  const card = (extra: Partial<AgentAction> = {}, dismissal: Partial<AgentActionReceipt> = {}) => inApp(<AgentActionCard variant="compact" onApprove={() => undefined} onReject={() => undefined}
    action={posted({ action: 'task_create', approval_status: 'rejected', params: { title: 'Bind it' }, proposer: 'employee', employee_name: 'Final Claude', result: null,
      target: { kind: 'project', id: 'p', name: 'Beacon' }, viewer_can_approve: true,
      receipt: receipt({ approved_by_name: null, executed_at: null, can_undo: false, undo_until: null, dismissed_by_name: 'Kai Moreno', dismissed_at: new Date().toISOString(), ...dismissal }), ...extra })} />);
  const line = card();
  assert.match(read(line), new RegExp(`^Final Claude wanted to create a task in Beacon: Bind it\\. Dismissed by Kai Moreno, ${TIME}\\.$`, 'i'));
  assert.equal([...line.matchAll(/role="status"/g)].length, 1);
  assert.doesNotMatch(line, /<button|<a /);
  assert.match(line, /--surface-container-high/, 'the quiet tone, not the one of a finished action');
  // A reader who never had the proposal reads that there was one, not what it held.
  assert.match(read(card({ params: { redacted: true }, target: null, content_redacted: true } as Partial<AgentAction>)), new RegExp(`^Final Claude wanted to create a task\\. Dismissed by Kai Moreno, ${TIME}\\.$`, 'i'));
  assert.match(read(card({}, { dismissed_by_name: null })), new RegExp(`Bind it\\. Dismissed, ${TIME}\\.$`, 'i'));
  // The kinds with a card or words of their own.
  assert.match(read(card({ action: 'external_decision', params: { summary: 'Publish the April price list' }, target: null })), /^Final Claude asked for a decision: Publish the April price list\. Dismissed by Kai Moreno, /);
  assert.match(read(card({ action: 'external_decision', params: { redacted: true }, target: null })), /^Final Claude asked for a decision\. Dismissed by Kai Moreno, /);
  assert.match(read(card({ action: 'edit_document', params: { document_id: 'd', suggestion_id: 's' }, target: null })), /^Suggested edit rejected\. Dismissed by Kai Moreno, /);
  // From a server that does not say who, the line of before.
  assert.match(read(card({ receipt: undefined })), /rejected$/);
});

test('a room puts each receipt under its message, oldest first, with what the server said about it', () => {
  const rows = ['new', 'old'].map((id) => ({ ...posted({ id }), message_id: 'm1' }));
  const map = receiptsByMessage([...rows, { ...posted({ id: 'nowhere' }), message_id: null }]);
  assert.deepEqual(Object.keys(map), ['m1']);
  assert.deepEqual(map.m1!.map((action) => action.id), ['old', 'new']);
  assert.equal(map.m1![0]!.receipt?.approved_by_name, 'Nadia');
  // Chat and thread both draw them with what still waits.
  for (const path of ['../components/space-chat.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /useRoomReceipts\(spaceId, [^,]*\b\w*[mM]essages\b/, path);
    assert.match(source, /roomActions\(pendingByMessage\?\.\[msgId\], receiptsFor\(msgId\), retainedFailures\(msgId\)\)/, path);
    // After a decision the receipts list is read again (refreshApprovals), marked stale first so a read already out
    // cannot answer for it (lib/room-approvals-read.ts, 170 retest).
    const refresh = source.slice(source.indexOf('const refreshApprovals = () => {'), source.indexOf('const refreshApprovals = () => {') + 400);
    assert.match(refresh, /if \(receiptsKey\) \{ markRoomApprovalsStale\(receiptsKey\); swrMutate\(receiptsKey\); \}/, path);
    // The card may sit under the agent's later message (lib/approval-place.ts); the decision names the message asked in.
    assert.match(source, /decide\(sourceId, action, '(approve|reject)', refreshApprovals\)/, `${path}: a decision runs it`);
  }
});

test('what was noted while it waited is never why it failed: a kept approval has the error of its answer, or none', () => {
  const note = 'Bulk create requires full human approval. No records have been created.';
  const waited = { ...posted({ approval_status: 'pending', receipt: undefined, result: null }), action: 'module_record_bulk_create', error: note };
  const answers = [{ status: 'approved', success: true, result: { created: 2 } }, { status: 'executing' }, { status: 'unknown' }, { status: 'expired' },
    { status: 'undone' }, { status: 'rejected', decision_note: 'Someone else already decided this.' }];
  for (const answer of answers) {
    const kept = settledApprovalSnapshot(waited, answer) as AgentAction;
    assert.equal(kept.error ?? null, null, answer.status);
    assert.equal(getAgentActionDisplayStatus(kept), answer.status);
    const card = read(inApp(<AgentActionCard action={kept} onApprove={() => undefined} onReject={() => undefined} />));
    assert.doesNotMatch(card, /did not complete|No records have been created/, answer.status);
  }
  const failed = settledApprovalSnapshot(waited, { status: 'failed', error: 'The app is turned off.' }) as AgentAction;
  assert.equal(getAgentActionDisplayStatus(failed), 'failed');
  assert.match(read(inApp(<AgentActionCard action={failed} onApprove={() => undefined} onReject={() => undefined} />)), /did not complete\. ?The app is turned off\./);
  // An answer that says why it ended keeps saying it.
  assert.equal((settledApprovalSnapshot(waited, { status: 'expired', error: 'The app was turned off.' }) as AgentAction).error, 'The app was turned off.');
});

test('an approval that finished, still runs or could not be read is kept; one that waits or was dismissed here is not', () => {
  const action = posted({ approval_status: 'pending', receipt: undefined, result: null });
  const kept = settledApprovalSnapshot(action, { status: 'approved', success: true, result: { message_id: 'm-9' }, receipt: receipt() }) as AgentAction;
  assert.equal(kept.approval_status, 'approved');
  assert.equal(kept.receipt?.approved_by_name, 'Nadia');
  assert.deepEqual(kept.result, { message_id: 'm-9' });
  assert.equal((settledApprovalSnapshot(action, { status: 'failed', error: 'No.' }) as AgentAction).error, 'No.');
  for (const answer of [{ status: 'pending', retryable: true, error: 'x' }, { status: 'rejected' }, null, undefined]) {
    assert.equal(settledApprovalSnapshot(action, answer), null, JSON.stringify(answer));
  }
  // In the place of one that still ran, however it ended is said; one that expired or was undone always is.
  assert.equal(settledApprovalSnapshot(action, { status: 'rejected' }, true)?.status, 'rejected');
  for (const status of ['expired', 'undone']) assert.equal(settledApprovalSnapshot(action, { status })?.status, status);
  const run = { ...action, action: 'app_run_invoke', params: { run_id: 'r1' } };
  for (const run_state of ['running', 'succeeded']) {
    assert.deepEqual(settledApprovalSnapshot(run, { status: 'approved', result: { run_id: 'r1', run_state } })?.result, { run_id: 'r1', run_state });
  }
  for (const status of ['executing', 'unknown']) assert.equal(settledApprovalSnapshot(action, { status })?.status, status);
  const card = (answer: object) => read(inApp(<AgentActionCard action={settledApprovalSnapshot(action, answer) as AgentAction} onApprove={() => undefined} onReject={() => undefined} />));
  assert.match(card({ status: 'executing' }), /^Approved\. Running…/);
  assert.match(card({ status: 'unknown' }), /^We could not read the answer, so this may or may not be done\..*Check again$/);
  // Somebody else was first: kept however it ended, and the card says so.
  const first = { decision_note: 'Someone else already decided this.' };
  assert.match(card({ status: 'rejected', ...first }), /rejectedSomeone else already decided this\.$/);
  assert.match(card({ status: 'approved', result: {}, receipt: receipt({ approved_by_name: 'Ines' }), ...first }), /Ines approved, .* Someone else already decided this\./);
});
