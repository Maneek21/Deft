import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { refusedWritesNote, sameTarget, sameWrite, splitStepsNote, withStepsNote, type Write } from '../src/lib/agent-refused-writes.js';

const act = (action: string, params: Record<string, unknown> = {}): Write => ({ action, params });
const room = (space_name: string) => act('post_message', { space_name, content: 'x' });
const comment = (task_identifier: string, content = 'x') => act('comment_on_task', { task_identifier, content });
const link = (source_task_identifier: string, target_task_identifier: string) => act('add_dependency', { source_task_identifier, target_task_identifier, type: 'blocks' });
const ONE = (step: string) => `This step is not on a card yet:\n- ${step}\n\nAsk me for it again on its own.`;

test('a refused write is named by its action, with the task or the room that the request holds', () => {
  const cases: Array<[request: string, write: Write, named: string]> = [
    ['Post a summary in #random and #nowhere', room('nowhere'), 'post message (#nowhere)'],
    ['Post a summary in #random and #nowhere', room('#Nowhere'), 'post message (#nowhere)'],
    ['Tell the sales team', room('nowhere'), 'post message'],
    ['add label urgent to bcn-17 and label missing to bcn-18', act('add_label', { task_identifier: 'BCN-18', label_name: 'missing' }), 'add label (BCN-18)'],
    ['Say it on BCN-180', comment('BCN-18'), 'comment on task'],
    ['Say it on BCN-17', comment('t-17'), 'comment on task (BCN-17)'],
    ['Link BCN-17 to BCN-18 and to BCN-19', link('BCN-17', 'BCN-19'), 'add dependency (BCN-17, BCN-19)'],
    ['Move LIN-3 and LIN-4 on in the tracker', act('mcp__Tracker__move_issue', { issue: 'LIN-4' }), 'move issue (LIN-4)'],
    ['Update the launch plan', act('edit_document', { document_id: 'd', summary: 'Launch plan' }), 'edit document'],
  ];
  for (const [request, write, named] of cases) assert.equal(refusedWritesNote([write], request, [{ id: 't-17', identifier: 'BCN-17' }]), ONE(named), request);
});

test('a later write has the same target by its task, else its room, document, record or page, else its title, else its text', () => {
  const same: Array<[Write, Write]> = [
    [comment('BCN-17', 'a'), comment('bcn-17', 'b')],
    [room('rand'), act('post_message', { space_name: '#Rand', content: 'y', source_message_id: 'm' })],
    [act('wiki_write', { slug: 'plan', title: 'Plan', content: 'a' }), act('wiki_write', { title: 'plan', content: 'b' })],
    [act('edit_document', { document_id: 'd', summary: 'a' }), act('edit_document', { document_id: 'd', ops: [] })],
    [act('create_task', { title: 'Book the crane', project_name: 'Fairs' }), act('create_task', { title: 'Book the crane', project_name: 'Fair' })],
    [act('create_reminder', { content: 'Call' }), act('create_reminder', { content: 'call', remind_at: 'x' })],
    [act('module_record_create', { data: { a: 1 }, idempotency_key: 'k' }), act('module_record_create', { data: { a: 1 } })],
  ];
  for (const [write, later] of same) assert.equal(sameTarget(write, later), true, JSON.stringify([write, later]));
  const other: Array<[Write, Write]> = [
    [comment('BCN-17'), comment('BCN-18')],
    [comment('BCN-17'), act('set_priority', { task_identifier: 'BCN-17' })],
    [room('a-team'), room('b-team')],
    [link('BCN-17', 'BCN-19'), link('BCN-17', 'BCN-18')],
    [act('create_task', { title: 'Call the printer' }), act('create_task', { title: 'Book the crane' })],
    [act('module_record_create', { data: { a: 1 } }), act('module_record_create', { data: { a: 2 } })],
  ];
  for (const [write, later] of other) assert.equal(sameTarget(write, later), false, JSON.stringify([write, later]));
  assert.equal(sameWrite(comment('BCN-17', 'a'), act('comment_on_task', { task_identifier: 'BCN-17', content: 'a', source_message_id: 'm' })), true);
  assert.equal(sameWrite(comment('BCN-17', 'a'), comment('BCN-17', 'b')), false);
});

test('the note says how to go on, and stays when the words around it are rewritten or the card is settled', () => {
  assert.equal(refusedWritesNote([], ''), '');
  assert.equal(refusedWritesNote([room('a'), room('b')], 'Tell them'), ONE('post message'), 'nothing is named twice');
  assert.equal(refusedWritesNote([act('mcp__Mail__*send*')], ''), ONE('\\*send\\*'));
  const several = refusedWritesNote([room('nowhere'), comment('BCN-18')], 'Post in #nowhere and comment on BCN-18');
  assert.equal(several, 'These steps are not on a card yet:\n- post message (#nowhere)\n- comment on task (BCN-18)\n\nAsk me for them again, one at a time.');
  const many = refusedWritesNote(Array.from({ length: 12 }, (_, index) => act(`write_${index}`)), '');
  assert.equal(many.match(/^- /gm)?.length, 11);
  assert.ok(many.includes('- write 9\n- and 2 more\n\nAsk me'), many);
  for (const note of [ONE('post message'), several]) {
    const reply = withStepsNote(normalizeApprovalSurfaceCopy('I drafted the change.'), note);
    assert.deepEqual(splitStepsNote(reply)[1], note);
    assert.equal(reconcileApprovalReplyText(reply, ''), `I drafted the change.\n\n${note}`);
    assert.equal(reconcilePersistedProposalContent(reply, ['set_priority'], ['comment_on_document'], {}).endsWith(`\n\n${note}`), true);
  }
  assert.deepEqual(splitStepsNote('Nothing special.'), ['Nothing special.', '']);
});
