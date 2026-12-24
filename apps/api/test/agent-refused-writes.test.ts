import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { refusedWritesNote, sameTarget, splitStepsNote, withStepsNote, type Write } from '../src/lib/agent-refused-writes.js';

const act = (action: string, params: Record<string, unknown> = {}): Write => ({ action, params });
const room = (space_name: string) => act('post_message', { space_name, content: 'x' });
const comment = (task_identifier: string, content = 'x') => act('comment_on_task', { task_identifier, content });
const link = (source_task_identifier: string, target_task_identifier: string) => act('add_dependency', { source_task_identifier, target_task_identifier, type: 'blocks' });
const ONE = (step: string) => `This step is not on a card yet:\n- ${step}\n\nAsk me for it again on its own.`;

test('a write without a card is named by its action, with the task or the room that the request holds', () => {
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

const TASKS = [{ id: 't-17', identifier: 'BCN-17' }, { id: 't-18', identifier: 'BCN-18' }];
const UNKNOWN = '3f0c2f52-6a0e-4c0c-8b56-5f0d2b0f7c11';
const PERSON = '[[deft:person:0b7c6f0e-8a57-4c1f-9a44-1f6f0f8b2a10]]';
const OTHER_PERSON = '[[deft:person:5d3e1c9a-2b64-4f0d-8c1e-7a9b3f6d2e48]]';
const edit = (params: Record<string, unknown>) => act('edit_document', params);

test('one target: the same task, place, title or text, whichever way round', () => {
  const same: Array<[what: string, write: Write, other: Write]> = [
    ['a status with another value', act('update_task_status', { task_identifier: 'BCN-17', new_status: 'next' }), act('update_task_status', { task_identifier: 'BCN-17', new_status: 'todo' })],
    ['a task by key, then by id', comment('BCN-17'), comment('t-17', 'b')],
    ['a task in other letters', comment('BCN-17'), comment('#bcn-17', 'b')],
    ['a task by an id that is not known', comment(UNKNOWN), comment(UNKNOWN, 'b')],
    ['one task of several', act('bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18'] }), act('bulk_update_tasks', { task_identifiers: ['BCN-17'] })],
    ['a room in other letters', room('Launch Team'), act('post_message', { space_name: '#launch-team', content: 'y' })],
    ['a room with the id where the name goes', room('s-1'), act('post_message', { space_id: 's-1', space_name: 'random', content: 'y' })],
    ['a room by a name that is not known, then by id, with one text', room('nowhere'), act('post_message', { space_id: 's-1', space_name: 'random', content: 'X' })],
    ['a page by slug, then by title, with one text', act('wiki_write', { slug: 'plan', content: 'New words.' }), act('wiki_write', { title: 'Launch plan', content: 'New words' })],
    ['a title without its mention', act('create_task', { title: `Book the crane ${PERSON}` }), act('create_task', { title: 'Book the  Crane!', project_name: 'Fairs' })],
    ['a text without its mention', act('create_reminder', { content: `${PERSON} call` }), act('create_reminder', { content: 'Call', remind_at: 'x' })],
    ['a task by the id that was found for it', comment('BCN-17'), act('comment_on_task', { resolved_task_id: 't-17', content: 'b' })],
    ['cells of a sheet', act('write_sheet_cells', { document_id: 'd', cells: [] }), edit({ document_id: 'd', summary: 'Cells' })],
  ];
  for (const [what, write, other] of same) for (const [one, two] of [[write, other], [other, write]] as const) assert.equal(sameTarget(one, two, TASKS), true, what);
});

test('another action, or nothing that agrees, is not one target', () => {
  const others: Array<[what: string, write: Write, other: Write]> = [
    ['another action', comment('BCN-17'), act('set_priority', { task_identifier: 'BCN-17', content: 'x' })],
    ['another task', act('update_task_status', { task_identifier: 'BCN-99', new_status: 'todo' }), act('update_task_status', { task_identifier: 'BCN-17', new_status: 'todo' })],
    ['another task by id', comment('BCN-18'), comment('t-17', 'b')],
    ['another room with another text', room('nowhere'), act('post_message', { space_id: 's-1', space_name: 'random', content: 'y' })],
    ['another document', edit({ document_id: 'd' }), edit({ document_id: 'e' })],
    ['a title that says more', act('create_task', { title: 'Book the crane' }), act('create_task', { title: 'Book the crane for Saturday' })],
    ['a title on one side, a text on the other', act('create_note', { title: 'Plan' }), act('create_note', { content: 'Plan' })],
    ['a write that says no target', act('module_record_create', { data: { a: 1 } }), act('module_record_create', { data: { a: 1 } })],
    ['titles that are only a mention', act('create_task', { title: PERSON }), act('create_task', { title: OTHER_PERSON })],
    ['texts that are only a mention', act('create_reminder', { content: PERSON }), act('create_reminder', { content: `${OTHER_PERSON}!` })],
    ['texts of punctuation', act('create_note', { content: '...' }), act('create_note', { content: '?!' })],
    ['rooms without a letter or digit', room('🎉'), act('post_message', { space_name: '#🚀', content: 'y' })],
    ['pages without a letter or digit', act('wiki_write', { slug: '--' }), act('wiki_write', { slug: '/' })],
    ['a task without a key', comment('#'), comment('#', 'b')],
    ['no fields at all', act('create_note'), { action: 'create_note', params: null }],
  ];
  for (const [what, write, other] of others) for (const [one, two] of [[write, other], [other, write]] as const) assert.equal(sameTarget(one, two, TASKS), false, what);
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
