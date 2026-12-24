import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { splitStepsNote, stepsLeftOut, stepsNote, type ProposedStep } from '../src/lib/agent-asked-steps.js';

const priority = (key = 'BCN-17'): ProposedStep => ({ action: 'set_priority', params: { task_identifier: key, priority: 'p1' } });
const status = (key = 'BCN-17'): ProposedStep => ({ action: 'update_task_status', params: { task_identifier: key, new_status: 'todo' } });
const post: ProposedStep = { action: 'post_message', params: { space_name: 'random', content: 'Test C is up next.' } };
const create = (extra = {}): ProposedStep => ({ action: 'create_task', params: { title: 'Book the crane', ...extra } });
const THREE = 'Set the priority of Test C to p1, move it to To do, then post a summary in #random';
const testC = [{ identifier: 'BCN-17', title: 'Test C' }];

test('of three steps asked, the ones without a card are named in the words they were asked in', () => {
  for (const [proposed, left] of [
    [[priority()], ['move it to To do', 'post a summary in #random']],
    [[post], ['Set the priority of Test C to p1', 'move it to To do']],
    [[priority(), status()], ['post a summary in #random']],
    [[status(), post], ['Set the priority of Test C to p1']],
    [[post, status(), priority()], []],
    [[{ action: 'bulk_update_tasks', params: { task_identifiers: ['BCN-17', 'BCN-18'], updates: { status: 'todo', priority: 'p1' } } }, post], []],
  ] as Array<[ProposedStep[], string[]]>) assert.deepEqual(stepsLeftOut(THREE, proposed, testC), left);
});

test('one plain step, a question or a request with everything on its card leaves nothing out', () => {
  const nothing: Array<[string, ProposedStep[]]> = [
    ['Set the priority of Test C to p1', [priority()]],
    ['@defty please move BCN-17 to To do', [status()]],
    ['<p>Can you close BCN-17?</p>', [{ action: 'close_task', params: { task_identifier: 'BCN-17' } }]],
    ['Summarize this thread and post it in #random', [post]],
    ['Tell me what is late and move BCN-17 to to do', [status()]],
    ['Set BCN-17 to p1. Do not post anything about it.', [priority()]],
    ['Move BCN-17 to To do, but don\'t change the priority', [status()]],
    ['Post in #random: the doors open at ten, bring the list and send Ada the plan. Please update your notes.', [post]],
    ['Post this in #random:\nHello all,\nupdate your notes and close your tasks', [post]],
    ['Post "Test C is next, move your things and close the door" in #random', [post]],
    ['Create a task to call the venue and send the list, assign it to Mia', [create({ assignee_name: 'Mia' })]],
    ['Remind me tomorrow to call Ada and send the list', [{ action: 'create_reminder', params: { content: 'Call Ada' } }]],
    ['Update the stage of the Acme deal and set its owner to Ines', [{ action: 'module_record_update', params: { patch: {} } }]],
    ['Draft a message to Ada and post it in #sales', [post]],
    ['Write a short summary of the review and share it with #design', [post]],
    ['Set BCN-17 to high importance', [priority()]],
    ['Create a plan for this task: launch the newsletter, and set BCN-17 to p1', [priority()]],
    ['Make a checklist for this task and set BCN-17 to p1', [priority()]],
    ['Add this to the wiki', [{ action: 'wiki_write', params: {} }]],
    ['In the launch doc add a table of dates, remove the old ones and change the title', [{ action: 'edit_document', params: { document_id: 'd' } }]],
    ['Save this decision to the wiki', [{ action: 'add_knowledge', params: {} }]],
    ['Set the priority and label of BCN-17', [priority(), { action: 'add_label', params: { task_identifier: 'BCN-17', label_name: 'x' } }]],
  ];
  for (const [request, proposed] of nothing) assert.deepEqual(stepsLeftOut(request, proposed, testC), [], request);
});

test('a step is matched to its own task, and a part of a step that is missing is named', () => {
  assert.deepEqual(stepsLeftOut('Set the priority of Test C to p1 and set the priority of Test D to p1', [priority('BCN-18')], [{ identifier: 'BCN-18', title: 'Test D' }]),
    ['Set the priority of Test C to p1']);
  assert.deepEqual(stepsLeftOut('Move BCN-17, BCN-18 and BCN-19 to To do', [status('BCN-17'), status('BCN-19')]), ['Move BCN-17, BCN-18 and BCN-19 to To do (only BCN-18)']);
  assert.deepEqual(stepsLeftOut('Set BCN-17 to p1, due Friday', [priority()]), ['Set BCN-17 to p1, due Friday (only the due date)']);
  assert.deepEqual(stepsLeftOut('Create a task to book the crane and assign it to Mia', [create()]), ['assign it to Mia']);
  assert.deepEqual(stepsLeftOut('Update the Acme deal and post the news in #random', [{ action: 'module_record_update', params: {} }]), ['post the news in #random']);
});

test('what comes after the words of a task still counts, and a change no card speaks of is not taken for another', () => {
  assert.deepEqual(stepsLeftOut('Create a task to order badges and post the project update to the team channel', [create()]), ['post the project update to the team channel']);
  assert.deepEqual(stepsLeftOut('Schedule a meeting with Mia tomorrow and create a task to prepare it', [create({ due_date: '2026-12-30' })]), ['Schedule a meeting with Mia tomorrow']);
});

test('a change of a document does not answer for a task', () => {
  const edit: ProposedStep = { action: 'edit_document', params: { document_id: 'd' } };
  assert.deepEqual(stepsLeftOut('Update the launch doc, set the priority to p1 and delete BCN-17', [edit]), ['set the priority to p1', 'delete BCN-17']);
});

test('what is made is told from what it is for', () => {
  for (const step of ['add this to the wiki', 'create an urgent follow-up task for Ada', 'create a project called Harbor', 'make it p1', 'add Mia to the project']) {
    assert.deepEqual(stepsLeftOut(`Post the news in #random and ${step}`, [post]), [step], step);
  }
});

test('a very long request is read in little time', () => {
  for (const text of ['and then ', 'please, ', 'move BCN-1 and ', "post in #x: 'and post "]) {
    const started = performance.now();
    stepsLeftOut(text.repeat(20_000), [priority()]);
    assert.ok(performance.now() - started < 2000, text);
  }
});

test('lists, numbers and line breaks are steps too, and so are things Defty cannot do', () => {
  assert.deepEqual(stepsLeftOut('<p>Please do this:</p><ol><li><p>Set BCN-17 to p1</p></li><li><p>Delete BCN-18</p></li><li><p>Comment on BCN-17 that it is next</p></li></ol>', [priority()]),
    ['Delete BCN-18', 'Comment on BCN-17 that it is next']);
  assert.deepEqual(stepsLeftOut('1. set BCN-17 to p1\n2) rename BCN-18 to Test E', [priority()]), ['rename BCN-18 to Test E']);
});

test('the steps of a plan count, and a refused write that no asked step names is said by its own name', () => {
  const plan: ProposedStep = { action: 'create_plan', params: { title: 'P', steps: [{ tool: 'set_priority', params: { task_identifier: 'BCN-17' } }, { tool: 'post_message', params: {} }] } };
  assert.deepEqual(stepsLeftOut(THREE, [plan], testC), ['move it to To do']);
  assert.deepEqual(stepsLeftOut('Sort out Test C and Test D', [priority()], testC, ['comment_on_task']), ['comment on task']);
  assert.deepEqual(stepsLeftOut(THREE, [priority(), status()], testC, ['post_message']), ['post a summary in #random'], 'said once');
  assert.deepEqual(stepsLeftOut('Set BCN-17 to p1', [priority()], testC, ['set_priority']), [], 'refused, then proposed');
});

test('the note says how to go on, and stays when the words around it are rewritten or the card is settled', () => {
  assert.equal(stepsNote([]), '');
  const note = stepsNote(['move it to To do', 'approve the card with *Ines*']);
  assert.equal(note, 'These steps are not on a card yet:\n- move it to To do\n- approve the card with \\*Ines\\*\n\nAsk me for them again, one at a time.');
  assert.equal(stepsNote(['move it to To do']), 'This step is not on a card yet:\n- move it to To do\n\nAsk me for it again on its own.');
  const reply = `${normalizeApprovalSurfaceCopy('I drafted the change.')}\n\n${note}`;
  assert.deepEqual(splitStepsNote(reply)[1], note);
  assert.equal(reconcileApprovalReplyText(reply, ''), `I drafted the change.\n\n${note}`);
  assert.equal(reconcilePersistedProposalContent(reply, ['set_priority'], ['comment_on_document'], {}).endsWith(`\n\n${note}`), true);
  assert.deepEqual(splitStepsNote('Nothing special.'), ['Nothing special.', '']);
});
