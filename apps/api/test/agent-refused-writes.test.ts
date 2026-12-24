import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { refusedWritesNote, splitStepsNote, surelyOther, withStepsNote, type Write } from '../src/lib/agent-refused-writes.js';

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

const TASKS = [{ id: 't-17', identifier: 'BCN-17' }, { id: 't-18', identifier: 'BCN-18' }];
const UNKNOWN = '3f0c2f52-6a0e-4c0c-8b56-5f0d2b0f7c11';
const PERSON = '[[deft:person:0b7c6f0e-8a57-4c1f-9a44-1f6f0f8b2a10]]';
const edit = (params: Record<string, unknown>) => act('edit_document', params);

test('a write that could be about the same target is not another one, whichever way round', () => {
  const could: Array<[what: string, write: Write, other: Write]> = [
    ['a room by name, then by id', room('random'), act('post_message', { space_id: 's-1', content: 'y' })],
    ['a room by name, then by id and name', room('random'), act('post_message', { space_id: 's-1', space_name: 'random', content: 'y' })],
    ['a room in other letters', room('Launch Team'), act('post_message', { space_name: '#launch-team', content: 'y', source_message_id: 'm' })],
    ['a room with the id where the name goes', room('s-1'), act('post_message', { space_id: 's-1', space_name: 'random', content: 'y' })],
    ['a room with one field that agrees', act('post_message', { space_id: 's-1', space_name: 'rand' }), act('post_message', { space_id: 's-1', space_name: 'random' })],
    ['a page by slug, then by title', act('wiki_write', { slug: 'plan', content: 'a' }), act('wiki_write', { title: 'Launch plan', content: 'b' })],
    ['a task by key, then by id', comment('BCN-17'), comment('t-17', 'b')],
    ['a task by key, then by an id that is not known', comment('BCN-17'), comment(UNKNOWN, 'b')],
    ['a task by an id that is not known, then by key', comment(UNKNOWN), comment('BCN-17', 'b')],
    ['a task in other letters', comment('BCN-17'), comment('bcn-17', 'b')],
    ['a dependency to a task that is not known', link('BCN-17', 'BCN-19'), link('BCN-17', UNKNOWN)],
    ['a title without its mention', act('create_task', { title: `Book the crane ${PERSON}` }), act('create_task', { title: 'Book the crane', project_name: 'Fairs' })],
    ['a title that says more', act('create_task', { title: 'Book the crane' }), act('create_task', { title: 'Book the  Crane for Saturday' })],
    ['a text without its mention', act('create_reminder', { content: `${PERSON} call` }), act('create_reminder', { content: 'Call', remind_at: 'x' })],
    ['a title on one side only', act('create_note', { title: 'Plan' }), act('create_note', { content: 'Words' })],
    ['a room on one side only', room('random'), act('post_message', { content: 'Quite another text' })],
    ['a write that says no target', act('module_record_create', { data: { a: 1 } }), act('module_record_create', { data: { a: 2 } })],
    ['the same write with its fields in another order', act('set_priority', { task_identifier: 'BCN-17', priority: 'p1' }), act('set_priority', { priority: 'p1', task_identifier: 'BCN-17' })],
    ['the same new record with its fields in another order', act('module_record_create', { module: 'm', data: 1 }), act('module_record_create', { data: 1, module: 'm' })],
    ['a direct document edit', edit({ document_id: 'd', ops: [{ op: 'insert' }] }), edit({ document_id: 'd', ops: '1 operation' })],
    ['cells of a sheet', act('write_sheet_cells', { document_id: 'd', cells: [] }), edit({ document_id: 'd', summary: 'Cells' })],
    ["a document edit with mode 'suggest'", edit({ document_id: 'd', mode: 'suggest', ops: [] }), edit({ document_id: 'd', summary: 'Words' })],
  ];
  for (const [what, write, other] of could) for (const [one, two] of [[write, other], [other, write]] as const) assert.equal(surelyOther(one, two, TASKS), false, what);
});

test('another action, task, room, document or title is surely another target', () => {
  const others: Array<[what: string, write: Write, other: Write]> = [
    ['another action', comment('BCN-17'), act('set_priority', { task_identifier: 'BCN-17' })],
    ['another task', comment('BCN-18'), comment('BCN-17')],
    ['another task by id', comment('BCN-18'), comment('t-17')],
    ['a dependency to another task', link('BCN-17', 'BCN-19'), link('BCN-17', 'BCN-18')],
    ['one task more', act('bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18'] }), act('bulk_update_tasks', { task_identifiers: ['BCN-17'] })],
    ['another room', room('a-team'), act('post_message', { space_id: 's-1', space_name: 'b-team' })],
    ['another document', edit({ document_id: 'd' }), edit({ document_id: 'e' })],
    ['cells of another document', act('write_sheet_cells', { document_id: 'd' }), edit({ document_id: 'e' })],
    ['quite another title', act('create_task', { title: 'Call the printer' }), act('create_task', { title: 'Book the crane' })],
    ['quite another text', act('create_reminder', { content: 'Call' }), act('create_reminder', { content: 'Pack' })],
  ];
  for (const [what, write, other] of others) assert.equal(surelyOther(write, other, TASKS), true, what);
  assert.equal(surelyOther(act('bulk_update_tasks', { task_identifiers: ['BCN-17'] }), act('bulk_update_tasks', { task_identifiers: ['BCN-17', 'BCN-18'] }), TASKS), false, 'all of its tasks are in the other one');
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
