import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { splitStepsNote, stepsLeftOut, stepsNote, withStepsNote, type ProposedStep } from '../src/lib/agent-asked-steps.js';

const priority = (key = 'BCN-17'): ProposedStep => ({ action: 'set_priority', params: { task_identifier: key, priority: 'p1' } });
const status = (key = 'BCN-17'): ProposedStep => ({ action: 'update_task_status', params: { task_identifier: key, new_status: 'todo' } });
const post: ProposedStep = { action: 'post_message', params: { space_name: 'random', content: 'Test C is up next.' } };
const create = (extra = {}): ProposedStep => ({ action: 'create_task', params: { title: 'Book the crane', ...extra } });
const THREE = 'Set the priority of Test C to p1, move it to To do, then post a summary in #random';
const testC = [{ identifier: 'BCN-17', title: 'Test C' }];

const testD = [...testC, { identifier: 'BCN-18', title: 'Test D' }];
const close: ProposedStep = { action: 'close_task', params: { task_identifier: 'BCN-17' } };
const due: ProposedStep = { action: 'set_due_date', params: { task_identifier: 'BCN-17', due_date: '2026-12-25' } };
const comment: ProposedStep = { action: 'comment_on_task', params: { task_identifier: 'BCN-17', content: 'It is next.' } };
const rename: ProposedStep = { action: 'task_update', params: { task_id: 'BCN-17', patch: { title: 'Update billing and send receipts' } } };
const remind: ProposedStep = { action: 'create_reminder', params: { content: 'Post the announcement' } };
const record: ProposedStep = { action: 'module_record_update', params: { patch: {} } };
const edit: ProposedStep = { action: 'edit_document', params: { document_id: 'd' } };
const page: ProposedStep = { action: 'wiki_write', params: {} };
const label: ProposedStep = { action: 'add_label', params: { task_identifier: 'BCN-17', label_name: 'x' } };
const mail: ProposedStep = { action: 'mcp__Harbormail__send', params: { to: 'ada@example.test' } };
const tracker = (issue: string): ProposedStep => ({ action: 'mcp__Tracker__move', params: { issue, state: 'done' } });
const link = (from: string, to: string): ProposedStep => ({ action: 'add_dependency', params: { source_task_identifier: from, target_task_identifier: to, type: 'blocks' } });
const decided = (...keys: string[]): ProposedStep => ({ action: 'link_decision_to_tasks', params: { decision_id: 'd', task_ids: keys } });
const canvas: ProposedStep = { action: 'write_canvas', params: { space_name: 'random' } };
const sheet: ProposedStep = { action: 'write_sheet_cells', params: { document_id: 's' } };
const note: ProposedStep = { action: 'create_note', params: { title: 'Badges' } };
const bulk = (keys: string[], updates: Record<string, unknown>): ProposedStep => ({ action: 'bulk_update_tasks', params: { task_identifiers: keys, updates } });
const MISSED = (...steps: string[]) => steps.length === 1
  ? `I may have missed this:\n- ${steps[0]}\n\nIf there is no card for it, ask me for it again on its own.`
  : `I may have missed these:\n${steps.map((step) => `- ${step}`).join('\n')}\n\nIf there is no card for one of them, ask me for it again on its own.`;
/** The steps left out, however they are said. */
const left = (request: string, proposed: ProposedStep[], tasks: Array<{ identifier: string; title: string }> = [], refused: string[] = []) => {
  const { refused: sure, missed } = stepsLeftOut(request, proposed, tasks, refused);
  return [...sure, ...missed];
};

// A request, the cards it got, and the steps that the note at the end of the answer names.
const REQUESTS: Array<[request: string, cards: ProposedStep[], named: string[], tasks?: typeof testC]> = [
  // Everything has its card.
  ['Close BCN-17 and mark it as done', [close], []],
  ['Move BCN-17 to To do and assign Mia to review it', [status()], []],
  ['Finish this summary, close this thread and set BCN-17 to p1', [priority()], []],
  ['Tell Ada on BCN-17 that it is next', [comment], []],
  ['Set the priority of Test C to p1', [priority()], []],
  ['@defty please move BCN-17 to To do', [status()], []],
  ['<p>Can you close BCN-17?</p>', [close], []],
  [THREE, [post, status(), priority()], []],
  [THREE, [bulk(['BCN-17', 'BCN-18'], { status: 'todo', priority: 'p1' }), post], []],
  ['Summarize this thread and post it in #random', [post], []],
  ['Draft a message to Ada and post it in #sales', [post], []],
  ['Write a short summary of the review and share it with #design', [post], []],
  ['Set the priority and label of BCN-17', [priority(), label], []],
  ['Update BCN-17 to p1 and To do', [priority(), status()], []],
  ['Move BCN-17 to To do and BCN-18 to Done', [status(), status('BCN-18')], []],
  ['Add this to the wiki', [page], []],
  ['Update the launch doc, change the title and remove the old dates', [edit], []],
  ['Clear the due date of BCN-17 and reset its priority', [due, priority()], []],
  ['Update the canvas of #random', [{ action: 'write_canvas', params: {} }], []],
  ['Update the wiki page about badges', [{ action: 'memory_update', params: {} }], []],
  // Some steps have none.
  [THREE, [priority()], ['move it to To do', 'post a summary in #random']],
  [THREE, [post], ['Set the priority of Test C to p1', 'move it to To do']],
  [THREE, [priority(), status()], ['post a summary in #random']],
  [THREE, [status(), post], ['Set the priority of Test C to p1']],
  ['Duplicate BCN-17 and move it to To do', [status()], ['Duplicate BCN-17']],
  ['Move it to To do and move BCN-17 to Done', [status()], ['Move it to To do']],
  ['Move BCN-17 to To do and BCN-18 to Done', [status()], ['Move BCN-18 to Done']],
  ['Update BCN-17 to p1 and To do', [priority()], ['Update BCN-17 to p1 and To do (only the status)']],
  ['Clear the due date of BCN-17 and post the news in #random', [post], ['Clear the due date of BCN-17']],
  ['Set BCN-17 to p1 and reply in #random with the news', [priority()], ['reply in #random with the news']],
  ['Set BCN-17 to p1 and post it in #random. Thanks!', [priority()], ['post it in #random']],
  ['Set BCN-17 to p1, assign it to Mia and label it urgent', [priority()], ['assign it to Mia', 'label it urgent']],
  ['Move BCN-17, BCN-18 and BCN-19 to To do', [status('BCN-17'), status('BCN-19')], ['Move BCN-17, BCN-18 and BCN-19 to To do (only BCN-18)']],
  ['Set BCN-17 to p1, due Friday', [priority()], ['Set BCN-17 to p1, due Friday (only the due date)']],
  ['Set the priority of Test C to p1 and set the priority of Test D to p1', [priority('BCN-18')], ['Set the priority of Test C to p1'], testD],
  ['Set the priority of Update to p1 and move BCN-17 to To do', [status()], ['Set the priority of Update to p1'], [...testC, { identifier: 'BCN-19', title: 'Update' }]],
  ['Set BCN-17 to p1 and move BCN-18 to Done', [priority()], ['move BCN-18 to Done'], [...testC, { identifier: 'BCN-19', title: 'Set' }]],
  ['Move 9RC-1 to Done and move 9RC-2 to Done', [status('9RC-1')], ['move 9RC-2 to Done']],
  ['move bcn-17 to done and delete bcn-18', [status()], ['delete bcn-18']],
  ['Set BCN-17 to p1 and post the note of ada@example.test in #random', [priority()], ['post the note of ada@example.test in #random']],
  ['Set BCN-17 to p1 and post the address ops+@deft.io in #random', [priority()], ['post the address ops+@deft.io in #random']],
  ['Move BCN-17 to Done, BCN-18 and BCN-19 to To do', [status()], ['Move BCN-18 and BCN-19 to To do']],
  ['Set BCN-17 to p1 and mark Test D done', [priority()], ['mark Test D done'], testD],
  // One card, one step.
  ['Update the Acme deal and archive the Beta deal', [record], ['archive the Beta deal']],
  ['Update the Acme deal and post the news in #random', [record], ['post the news in #random']],
  ['Move BCN-17 to Done and post the news in #random', [mail], ['Move BCN-17 to Done']],
  ['Move LIN-17 to Done and set BCN-17 to p1', [tracker('LIN-17'), priority()], []],
  // A card that joins tasks answers for each task it names.
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority(), link('BCN-17', 'BCN-18')], []],
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority()], ['link BCN-17 and BCN-18']],
  ['Unlink BCN-17 and BCN-18 and set BCN-17 to p1', [priority(), { ...link('BCN-18', 'BCN-17'), action: 'remove_dependency' }], []],
  ['Link BCN-17, BCN-18 and BCN-19', [link('BCN-17', 'BCN-18'), link('BCN-18', 'BCN-19')], []],
  ['Link BCN-17 to BCN-18 and link BCN-17 to BCN-19', [link('BCN-17', 'BCN-19')], ['Link BCN-17 to BCN-18']],
  ['Link the decision to BCN-17 and link the decision to BCN-18', [decided('BCN-17', 'BCN-18')], []],
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority(), link('BCN-17', '986c32e8-6818-4c7a-90e3-20a616df5f3d')], []],
  // The words of a label are no priority, date or status.
  ['Add label p1 to BCN-17', [label], []],
  ['Add a label due-soon to BCN-17', [label], []],
  ['Add tag status-check to BCN-17', [label], []],
  ['Add a due-soon label to BCN-17', [label], []],
  ['Add the wiki label to BCN-17', [label], []],
  ['Set the label of BCN-17 to due-soon', [label], []],
  ['Add label p1 to BCN-17 and move it to To do', [status()], ['Add label p1 to BCN-17']],
  // A new task is no answer for a step on another one.
  ["Rename BCN-17 to 'Ship v2' and create a task to notify support", [create()], ["Rename BCN-17 to 'Ship v2'"]],
  ["Create a task called 'Fix login' and assign it to Mia", [create({ assignee_name: 'Mia' })], []],
  ['Set LIN-4 to p1 and create a task to notify support', [create({ priority: 'p1' })], ['Set LIN-4 to p1']],
  ['Duplicate BCN-17', [create()], []],
  // A card for one text is no answer for another text.
  ['Update the canvas of #random and add this to the wiki', [canvas], ['add this to the wiki']],
  ['Update the canvas of #random and add this to the wiki', [page], ['Update the canvas of #random']],
  ['Update the launch doc and add this to the wiki', [edit], ['add this to the wiki']],
  ['Update the launch doc and create a note about badges', [edit], ['create a note about badges']],
  ['Update the launch doc and create a note about badges', [note], ['Update the launch doc']],
  ['Update the budget sheet and update the launch doc', [sheet], ['update the launch doc']],
  ['Update the canvas of #random and update the wiki page about badges', [edit], ['update the wiki page about badges']],
  ['Update the launch doc and add a page to the doc', [edit], []],
  ['Update the canvas of #random and change the canvas again', [canvas], []],
  ['Update the budget sheet and change the page again', [sheet], []],
  ['Update the budget sheet and update the canvas of #random', [sheet], ['update the canvas of #random']],
  // Bullet lists.
  ['<p>Please do this:</p><ol><li><p>Set BCN-17 to p1</p></li><li><p>Delete BCN-18</p></li><li><p>Comment on BCN-17 that it is next</p></li></ol>', [priority()], ['Delete BCN-18', 'Comment on BCN-17 that it is next']],
  ['- Create a task to call Ada and send the list\n- Post the news in #random', [create()], ['Post the news in #random']],
  ['1. set BCN-17 to p1\n2) rename BCN-18 to Test E', [priority()], ['rename BCN-18 to Test E']],
  ['The list so far:\n- post the photos in #random\n- close BCN-18', [priority()], []],
  // The words of a reminder, a task, a comment, a message, a title or a description are no steps.
  ['Remind me to post the announcement in #random tomorrow', [remind], []],
  ['Remind me tomorrow to call Ada and post the list in #random', [remind], []],
  ['Create a task to post the Q3 update in the team channel', [create()], []],
  ['Create a task to call the venue and send the list, assign it to Mia', [create({ assignee_name: 'Mia' })], []],
  ['Create a task to order badges and post the project update to the team channel', [create()], []],
  ['Comment on BCN-17 saying move it to To do', [comment], []],
  ['Comment on BCN-17 that it is next and move BCN-18 to Done', [comment], []],
  ['Comment on BCN-17 "it is next" and move it to Done', [comment], ['move it to Done']],
  ['Tell Ada to close BCN-18 and delete BCN-19', [post], []],
  ['Post in #random: the doors open at ten, bring the list and close BCN-18. Please delete BCN-19.', [post], []],
  ['Post in #random the doors open at ten, and close BCN-18', [post], []],
  ['Post this in #random:\n- update BCN-17 to p1\n- close BCN-18', [post], []],
  ['Post "Test C is next, move BCN-18 to Done and close BCN-19" in #random', [post], []],
  ['Rename BCN-17 to Update billing and send receipts', [rename], []],
  ['Rename BCN-17 to Update billing and post receipts in #random', [status()], ['Rename BCN-17 to Update billing…']],
  ['Change the description of BCN-17 to include the deadline and set due date to Friday', [due], ['Change the description of BCN-17 to include the deadline…']],
  ['Create a plan for this task: launch the newsletter, and set BCN-18 to p1', [priority()], []],
  ['Post in the team channel the doors open at ten, and close BCN-18', [post], []],
  ['Post a message in the team channel the doors open at ten, bring the list and close BCN-18', [post], []],
  ['Post in the team channel and close BCN-18', [post], ['close BCN-18']],
  ['Leave a note in #random', [post], []],
  ['Leave a note in #random and set BCN-17 to p1', [post, priority()], []],
  ['Leave a note in #random: the doors open at ten, and close BCN-18', [post], []],
  ['Leave a message in the team channel the doors open at ten, and close BCN-18', [post], []],
  // A quote or a block of code holds somebody else's words.
  ['<p>Set BCN-17 to p1</p><blockquote><p>Close BCN-18</p></blockquote>', [priority()], []],
  ['<blockquote><p>Post the photos in #random</p></blockquote><p>Set BCN-17 to p1</p>', [priority()], []],
  ['<p>Set BCN-17 to p1</p><pre><code class="language-text">close BCN-18\ndelete BCN-19</code></pre>', [priority()], []],
  ['<p>Set BCN-17 to p1 and post the news in #random</p><blockquote><p>The hall is free.</p></blockquote>', [priority()], ['post the news in #random']],
  // Negations, conditions and questions.
  ['Set BCN-17 to p1. Do not post anything about it.', [priority()], []],
  ["Move BCN-17 to To do, but don't change the priority", [status()], []],
  ['Set BCN-17 to p1 and move it to To do. Actually, forget the status.', [priority()], []],
  ['Set BCN-17 to p1 and close BCN-18 if the review is done', [priority()], []],
  ['Set BCN-17 to p1 or move it to To do', [priority()], []],
  ['Should I move BCN-18 to Done and post it in #random?', [priority()], []],
  ['Tell me how to post in #random and delete BCN-18', [priority()], []],
  ['Tell me what is late and move BCN-17 to to do', [status()], []],
  // A mail that came along, before or after the request.
  ['Please post the photos in #random and close BCN-18.\nBest, Ada\n\nSet BCN-17 to p1', [priority()], []],
  ['Set BCN-17 to p1\n\nHi Ines,\nplease post the photos in #random and close BCN-18.\nThanks,\nAda', [priority()], []],
  ['The hall is free.\nPost the photos in #random.\n\nSet BCN-17 to p1', [priority()], []],
  ['Set BCN-17 to p1\nThe venue wrote to us.\nPost the photos in #random.', [priority()], []],
  // Other languages.
  ['Setze BCN-17 auf p1, verschiebe BCN-18 nach Done und poste eine Zusammenfassung in #random', [priority()], []],
  ['Cambia la prioridad de BCN-17 a p1, mueve BCN-18 a Done y publica un resumen en #random', [priority()], []],
];

test('ordinary requests: the note names the steps that seem to have no card, and nothing else', () => {
  const wrong = REQUESTS.flatMap(([request, cards, named, tasks = testC]) => {
    const note = stepsNote(stepsLeftOut(request, cards, tasks));
    const wanted = named.length ? MISSED(...named) : '';
    return note === wanted ? [] : [{ request, note, wanted }];
  });
  assert.deepEqual(wrong, []);
  assert.ok(REQUESTS.length >= 40);
});

test('what is asked for by its kind is named too, and a change of a document does not answer for a task', () => {
  for (const step of ['add this to the wiki', 'create an urgent follow-up task for Ada', 'create a project called Harbor', 'make it p1']) {
    assert.deepEqual(left(`Post the news in #random and ${step}`, [post]), [step], step);
  }
  assert.deepEqual(left('Schedule a meeting with Mia tomorrow and create a task to prepare it', [create({ due_date: '2026-12-30' })]), ['Schedule a meeting with Mia tomorrow']);
  assert.deepEqual(left('Update the launch doc, set the priority to p1 and delete BCN-17', [edit]), ['set the priority to p1', 'delete BCN-17']);
  assert.deepEqual(left('Delete BCN-17 and delete BCN-18', [{ action: 'delete_task', params: { id: 'BCN-18' } }]), ['Delete BCN-17']);
});

// Twelve plain steps, each with the card that belongs to it.
const PLAIN: Array<[step: string, card: ProposedStep]> = [
  ['set BCN-1 to p1', priority('BCN-1')],
  ['move BCN-2 to Done', status('BCN-2')],
  ['assign BCN-3 to Mia', { action: 'assign_task', params: { task_identifier: 'BCN-3', assignee_name: 'Mia' } }],
  ['set the due date of BCN-4 to Friday', { action: 'set_due_date', params: { task_identifier: 'BCN-4', due_date: '2026-12-25' } }],
  ['add label p2 to BCN-5', { action: 'add_label', params: { task_identifier: 'BCN-5', label_name: 'p2' } }],
  ['comment on BCN-6 "it is next"', { action: 'comment_on_task', params: { task_identifier: 'BCN-6', content: 'It is next' } }],
  ['rename BCN-7 to "Ship v2"', { action: 'task_update', params: { task_id: 'BCN-7', patch: { title: 'Ship v2' } } }],
  ['create a task called "Fix login"', create({ title: 'Fix login', status: 'todo', priority: 'p2', assignee_name: 'Mia' })],
  ['post "the doors open" in #random', post],
  ['link BCN-8 and BCN-9', link('BCN-8', 'BCN-9')],
  ['update the launch doc', edit],
  ['add this to the wiki', page],
];

test('two or three plain steps, joined in any way: with every card no note, without one card only its step', () => {
  const wrong: unknown[] = [];
  let requests = 0, noted = 0;
  const check = (chosen: typeof PLAIN) => {
    const words = chosen.map(([step]) => step);
    for (const request of [words.join(' and '), words.join(', then '), words.join('\n'), words.map((step) => `- ${step}`).join('\n')]) {
      requests++;
      const all = left(request, chosen.map(([, card]) => card));
      if (all.length) wrong.push({ request, all });
      for (const [step, card] of chosen) {
        const named = left(request, chosen.filter((one) => one[1] !== card).map((one) => one[1]));
        noted += named.length;
        if (named.some((one) => one !== step)) wrong.push({ request, without: step, named });
      }
    }
  };
  for (const a of PLAIN) for (const b of PLAIN) if (a !== b) {
    check([a, b]);
    for (const c of PLAIN) if (c !== a && c !== b) check([a, b, c]);
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} wrong`);
  assert.equal(requests, 4 * (12 * 11 + 12 * 11 * 10));
  assert.ok(noted > requests, `${noted} steps named`);
});

test('a text of 6,000 characters is read in under 50 ms', () => {
  for (const text of ['set BCN-17 to p1 and post a summary in #random, then ', 'in the team - channel to the ', '<blockquote>close BCN-18</blockquote><p>add label p1 to BCN-17</p>']) {
    const request = text.repeat(Math.ceil(6000 / text.length)).slice(0, 6000);
    const times = [1, 2, 3].map(() => { const started = performance.now(); stepsLeftOut(request, [priority(), post], testD); return performance.now() - started; });
    assert.ok(Math.min(...times) < 50, `${text}: ${times}`);
  }
});

test('a very long request is read in little time', () => {
  for (const text of ['and then ', 'please, ', 'move BCN-1 and ', "post in #x: 'and post "]) {
    const started = performance.now();
    stepsLeftOut(text.repeat(20_000), [priority()]);
    assert.ok(performance.now() - started < 2000, text);
  }
});

test('the steps of a plan count, and a refused write is said as sure: in the words of its step, or by its own name', () => {
  const plan: ProposedStep = { action: 'create_plan', params: { title: 'P', steps: [{ tool: 'set_priority', params: { task_identifier: 'BCN-17' } }, { tool: 'post_message', params: {} }] } };
  assert.deepEqual(stepsLeftOut(THREE, [plan], testC), { refused: [], missed: ['move it to To do'] });
  assert.deepEqual(stepsLeftOut('Sort out Test C and Test D', [priority()], testC, ['comment_on_task']), { refused: ['comment on task'], missed: [] });
  assert.deepEqual(stepsLeftOut('Remind me to post the news in #random', [remind], [], ['mcp__Harbormail__send_invoice']), { refused: ['send invoice'], missed: [] });
  assert.deepEqual(stepsLeftOut(THREE, [priority()], testC, ['post_message']), { refused: ['post a summary in #random'], missed: ['move it to To do'] }, 'said once');
  const [random, nowhere] = ['post a summary in #random', 'post a summary in #nowhere'];
  for (const request of [`${random} and ${nowhere}`, `${nowhere} and ${random}`]) {
    assert.deepEqual(stepsLeftOut(request, [post], [], ['post_message']), { refused: [nowhere], missed: [] }, request);
  }
  assert.deepEqual(stepsLeftOut('Set BCN-17 to p1', [priority()], testC, ['set_priority']), { refused: [], missed: [] }, 'refused, then proposed');
  assert.deepEqual(stepsLeftOut('Move BCN-17 to To do', [bulk(['BCN-17'], { status: 'todo' })], testC, ['update_task_status']), { refused: [], missed: [] }, 'refused, then proposed in another way');
});

test('the note says how to go on, and stays when the words around it are rewritten or the card is settled', () => {
  assert.equal(stepsNote({ refused: [], missed: [] }), '');
  assert.equal(stepsNote({ refused: [], missed: ['post "~~soon~~" in #random'] }), MISSED('post "\\~\\~soon\\~\\~" in #random'));
  assert.equal(stepsNote({ refused: [], missed: ['post a summary in #random'] }), MISSED('post a summary in #random'));
  assert.equal(stepsNote({ refused: ['move it to To do', 'comment on *Ines*'], missed: [] }), 'These steps are not on a card yet:\n- move it to To do\n- comment on \\*Ines\\*\n\nAsk me for them again, one at a time.');
  const both = stepsNote({ refused: ['move it to To do'], missed: ['post a summary in #random'] });
  assert.equal(both, `This step is not on a card yet:\n- move it to To do\n\nAsk me for it again on its own.\n\n${MISSED('post a summary in #random')}`);
  for (const note of [both, MISSED('a', 'b')]) {
    const reply = withStepsNote(normalizeApprovalSurfaceCopy('I drafted the change.'), note);
    assert.deepEqual(splitStepsNote(reply)[1], note);
    assert.equal(reconcileApprovalReplyText(reply, ''), `I drafted the change.\n\n${note}`);
    assert.equal(reconcilePersistedProposalContent(reply, ['set_priority'], ['comment_on_document'], {}).endsWith(`\n\n${note}`), true);
  }
  assert.deepEqual(splitStepsNote('Nothing special.'), ['Nothing special.', '']);
});
