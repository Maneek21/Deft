import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';
import { reconcilePersistedProposalContent } from '../src/lib/agent-action-proposals.js';
import { splitStepsNote, stepsLeftOut, stepsNote, withStepsNote, type ProposedStep } from '../src/lib/agent-asked-steps.js';

const priority = (key = 'BCN-17'): ProposedStep => ({ action: 'set_priority', params: { task_identifier: key, priority: 'p1' } });
const status = (key = 'BCN-17'): ProposedStep => ({ action: 'update_task_status', params: { task_identifier: key, new_status: 'todo' } });
const post: ProposedStep = { action: 'post_message', params: { space_name: 'random', content: 'Test C is up next.' } };
const room = (space_name: string): ProposedStep => ({ action: 'post_message', params: { space_name, content: 'x' } });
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
const act = (action: string, params: Record<string, unknown> = {}): ProposedStep => ({ action, params });
const onDoc = act('comment_on_document', { document_id: 'd' });
const assign = (key = 'BCN-17') => act('assign_task', { task_identifier: key, assignee_name: 'Mia' });
const patch = (values: Record<string, unknown>, key = 'BCN-17') => act('task_update', { task_id: key, patch: values });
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
  ['Duplicate BCN-17 and move it to To do', [status()], []],
  ['Move it to To do and move BCN-17 to Done', [status()], ['Move it to To do']],
  ['Move BCN-17 to To do and BCN-18 to Done', [status()], ['Move BCN-18 to Done']],
  ['Update BCN-17 to p1 and To do', [priority()], ['Update BCN-17 to p1 and To do (only the status)']],
  ['Clear the due date of BCN-17 and post the news in #random', [post], ['Clear the due date of BCN-17']],
  ['Set BCN-17 to p1 and reply in #random with the news', [priority()], ['reply in #random with the news']],
  ['Set BCN-17 to p1 and post it in #random. Thanks!', [priority()], ['post it in #random']],
  ['Set BCN-17 to p1, assign it to Mia and label it urgent', [priority()], ['assign it to Mia']],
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
  // A card of another kind answers for one step of any kind.
  ['Update the Acme deal and archive the Beta deal', [record], []],
  ['Update the Acme deal and post the news in #random', [record], []],
  ['Move BCN-17 to Done and post the news in #random', [mail], ['Move BCN-17 to Done']],
  ['Move LIN-17 to Done and set BCN-17 to p1', [tracker('LIN-17'), priority()], []],
  // A card that joins tasks answers for each task it names.
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority(), link('BCN-17', 'BCN-18')], []],
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority()], []],
  ['Unlink BCN-17 and BCN-18 and set BCN-17 to p1', [priority(), { ...link('BCN-18', 'BCN-17'), action: 'remove_dependency' }], []],
  ['Link BCN-17, BCN-18 and BCN-19', [link('BCN-17', 'BCN-18'), link('BCN-18', 'BCN-19')], []],
  ['Link BCN-17 to BCN-18 and link BCN-17 to BCN-19', [link('BCN-17', 'BCN-19')], []],
  ['Link the decision to BCN-17 and link the decision to BCN-18', [decided('BCN-17', 'BCN-18')], []],
  ['Set BCN-17 to p1 and link BCN-17 and BCN-18', [priority(), link('BCN-17', '986c32e8-6818-4c7a-90e3-20a616df5f3d')], []],
  // The words of a label are no priority, date or status.
  ['Add label p1 to BCN-17', [label], []],
  ['Add a label due-soon to BCN-17', [label], []],
  ['Add tag status-check to BCN-17', [label], []],
  ['Add a due-soon label to BCN-17', [label], []],
  ['Add the wiki label to BCN-17', [label], []],
  ['Set the label of BCN-17 to due-soon', [label], []],
  ['Add label p1 to BCN-17 and move it to To do', [status()], []],
  // A new task is no answer for a step on another one.
  ["Rename BCN-17 to 'Ship v2' and create a task to notify support", [create()], []],
  ["Create a task called 'Fix login' and assign it to Mia", [create({ assignee_name: 'Mia' })], []],
  ['Set LIN-4 to p1 and create a task to notify support', [create({ priority: 'p1' })], ['Set LIN-4 to p1']],
  ['Duplicate BCN-17', [create()], []],
  // Orders on a text are not read.
  ['Update the canvas of #random and add this to the wiki', [canvas], []],
  ['Update the canvas of #random and add this to the wiki', [page], []],
  ['Update the launch doc and add this to the wiki', [edit], []],
  ['Update the launch doc and create a note about badges', [edit], []],
  ['Update the launch doc and create a note about badges', [note], []],
  ['Update the budget sheet and update the launch doc', [sheet], []],
  ['Update the canvas of #random and update the wiki page about badges', [edit], []],
  ['Update the launch doc and add a page to the doc', [edit], []],
  ['Update the canvas of #random and change the canvas again', [canvas], []],
  ['Update the budget sheet and change the page again', [sheet], []],
  ['Update the budget sheet and update the canvas of #random', [sheet], []],
  // A kind that is not read is never named, whatever its card is.
  ['Remove the dependency between BCN-17 and BCN-18', [{ ...link('BCN-17', 'BCN-18'), action: 'remove_dependency' }], []],
  ['Remove Mia from BCN-17', [assign()], []],
  ['Remove BCN-17 from the backlog', [status()], []],
  ['Add this to the wiki and create a note for the team', [act('create_document', { title: 'x' })], []],
  ['Set BCN-17 to p1, comment on the launch doc, and comment on BCN-17', [priority(), onDoc, comment], []],
  ['Set BCN-17 to p1, comment on the launch doc, and comment on BCN-17', [priority(), onDoc], ['comment on BCN-17']],
  ["Create a task called 'Ship v2' and add a subtask called 'Write tests'", [create({ subtasks: [{ title: 'Write tests' }] })], []],
  // Bullet lists.
  ['<p>Please do this:</p><ol><li><p>Set BCN-17 to p1</p></li><li><p>Delete BCN-18</p></li><li><p>Comment on BCN-17 that it is next</p></li></ol>', [priority()], ['Delete BCN-18', 'Comment on BCN-17 that it is next']],
  ['- Create a task to call Ada and send the list\n- Post the news in #random', [create()], ['Post the news in #random']],
  ['1. set BCN-17 to p1\n2) rename BCN-18 to Test E', [priority()], []],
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
  ['Rename BCN-17 to Update billing and post receipts in #random', [status()], []],
  ['Change the description of BCN-17 to include the deadline and set due date to Friday', [due], []],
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

// What people type in a chat, with the cards of a good answer: never a note.
const EVERYDAY: Array<[request: string, cards: ProposedStep[]]> = [
  ['hey can u move bcn-17 to done and bump bcn-18 to p1 pls', [status(), priority('BCN-18')]],
  ['pls assign bcn-17 to mia and set it due friday', [assign(), due]],
  ['set BCN-17 to p1 and add mia as assignee', [priority(), assign()]],
  ['mark order the badges as done and tell leo in #general', [status(), room('general')]],
  ['move bcn-17 and bcn-18 to in review', [status(), status('BCN-18')]],
  ['move bcn-17 and bcn-18 to in review, assign both to mia', [status(), status('BCN-18'), assign(), assign('BCN-18')]],
  ['make bcn-17 p0 and drop a line in #general that the badges are late', [priority(), room('general')]],
  ['create a task for leo to book the van, due monday, p2', [create({ assignee_name: 'Leo', due_date: 'x', priority: 'p2' })]],
  ['add a task: call the printer. assign it to mia', [create({ assignee_name: 'Mia' })]],
  ['create a task to book the van and another to call the printer', [create(), create()]],
  ['create a task to book the van and create a task to call the printer, set the first one to p1', [create({ priority: 'p1' }), create()]],
  ['make a ticket for the login bug and set it to p1 and put it in progress', [create({ priority: 'p1', status: 'in_progress' })]],
  ['comment on bcn-17 that the badges ship on monday and close bcn-18', [comment, status('BCN-18')]],
  ['add a comment to bcn-17 saying looks good, then mark it done', [comment, status()]],
  ['comment on the launch doc that the date is wrong and fix the date', [onDoc, edit]],
  ['open the launch doc and comment on it that the intro is long', [onDoc]],
  ['comment on it that the intro is too long', [onDoc]],
  ['update the launch doc: set the deadline to friday and mark it as final', [edit]],
  ['update the launch doc, set the deadline to friday, change the status to final', [edit]],
  ['change the deadline in the launch doc to friday', [edit]],
  ['create a doc for the kickoff and add a task list to it', [act('create_document', { title: 'x' })]],
  ['create a doc called kickoff and share it in #general', [act('create_document', { title: 'x' }), room('general')]],
  ['write a note about the call with ines and post a summary in #general', [note, room('general')]],
  ['summarize #general from today and post it to #random', [room('random')]],
  ['remind me on friday to post the numbers in #general and close bcn-17', [remind]],
  ['send ines the address and close bcn-17', [act('send_message', { user_id: 'i' }), status()]],
  ['dm mia about bcn-17 and move it to in progress', [act('send_message', { user_id: 'm' }), status()]],
  ['delete bcn-17 and bcn-18', [act('delete_task', { id: 'BCN-17' }), act('delete_task', { id: 'BCN-18' })]],
  ['delete bcn-17, its a duplicate of bcn-18', [act('delete_task', { id: 'BCN-17' })]],
  ['remove the due date from bcn-17 and set it to p3', [due, priority()]],
  ['remove the urgent label from bcn-17 and set the priority to p2', [act('remove_label'), priority()]],
  ['remove bcn-17 from the sprint and move it to backlog', [status()]],
  ['1. bcn-17 to p1\n2. bcn-18 to done\n3. tell #general', [priority(), status('BCN-18'), room('general')]],
  ['hi defty,\n- set bcn-17 to p1\n- set bcn-18 to p1\n- post an update in #general\nthanks', [bulk(['BCN-17', 'BCN-18'], { priority: 'p1' }), room('general')]],
  ['- close bcn-17\n- rename bcn-18 to print the big posters\n- add mia to bcn-19', [status(), patch({ title: 'x' }, 'BCN-18'), assign('BCN-19')]],
  ['move all p1 tasks to in progress and assign them to leo', [bulk(['BCN-17', 'BCN-18'], { status: 'in_progress', assignee_name: 'Leo' })]],
  ['move the high priority tasks to done', [bulk(['BCN-17', 'BCN-18'], { status: 'done' })]],
  ['move the tasks due friday to monday', [due, act('set_due_date', { task_identifier: 'BCN-18' })]],
  ['set the due date of bcn-17 to the same as bcn-18', [due]],
  ['set the deadline for bcn-17 to jan 8 and let mia know in #general', [due, room('general')]],
  ['reassign bcn-17 from leo to mia and comment on it that she knows the vendor', [assign(), comment]],
  ['assign mia to bcn-17 and leo to bcn-18', [assign(), assign('BCN-18')]],
  ['assign bcn-17 to mia, bcn-18 to leo and bcn-19 to ines', [assign(), assign('BCN-18'), assign('BCN-19')]],
  ['duplicate bcn-17, assign the copy to leo and set it to p2', [create(), assign('BCN-20'), priority('BCN-20')]],
  ['convert bcn-17 to a subtask of bcn-18 and mark it done', [patch({ parent_task_id: 'x' }), status()]],
  ['bcn-17 blocks bcn-18, link them and set both to p1', [act('add_dependency'), priority(), priority('BCN-18')]],
  ['link bcn-17 to bcn-18 and move bcn-18 to backlog', [act('add_dependency'), status('BCN-18')]],
  ['update the acme deal to won and post in #general', [record, room('general')]],
  ['update the acme deal, set the stage to won and the due date to friday', [record]],
  ['add this decision to the wiki and link it to bcn-17', [page, act('link_decision_to_tasks')]],
  ['turn this thread into a task and assign it to me', [create({ assignee_id: 'me' })]],
  ['set fix login page to p1 and move it to in progress, then share the link in #general', [priority('BCN-19'), status('BCN-19'), room('general')]],
  ['set BCN-17 to p1 and done', [patch({ priority: 'p1', status: 'done' })]],
  ['set bcn-17 to done and bcn-18 to p1 and due tomorrow', [status(), priority('BCN-18'), act('set_due_date', { task_identifier: 'BCN-18' })]],
  ['mark bcn-17 done, was due yesterday', [status()]],
  ['cancel the meeting with ines and close bcn-17', [act('mcp__cal__cancel'), status()]],
  ['schedule a call with ines on friday and create a task to prepare the slides', [act('create_calendar_event'), create()]],
  ['update the priority list in the wiki and set bcn-17 to p1', [page, priority()]],
  ['please set the status to in review and assign to mia', [status(), assign()]],
  ['clear the assignee on bcn-17 and reopen it', [assign(), status()]],
  ['set the priority of bcn-17 to p1 and also of bcn-18', [priority(), priority('BCN-18')]],
  ['post "doors open at 10" in #general and #random', [room('general'), room('random')]],
  ['post the agenda in #general, and in #random too', [room('general'), room('random')]],
  ['reply in this thread that we are on it and move bcn-17 to in progress', [act('post_thread_reply', { parent_message_id: 'x' }), status()]],
  ['add a subtask to bcn-17 to call the printer and set it to p1', [create({ parent_task_identifier: 'BCN-17', priority: 'p1' })]],
  ['create a project called spring fair and add a task to it to book the hall', [act('create_project'), create()]],
  ['create a channel #spring-fair and post a welcome message in #spring-fair', [act('create_space'), room('spring-fair')]],
  ['change bcn-17s title to order badges and set due date to friday', [patch({ title: 'x', due_date: 'x' })]],
  ['set the description of bcn-17 to "call Ada, then close it"', [patch({ description: 'x' })]],
  ['draft a reply to ines and post it in #general, then close bcn-17', [room('general'), status()]],
];

test('requests as they are typed in a chat give no note when each step has its card', () => {
  const titled = [{ identifier: 'BCN-17', title: 'Order the badges' }, { identifier: 'BCN-18', title: 'Print the posters' }, { identifier: 'BCN-19', title: 'Fix login page' }];
  assert.deepEqual(EVERYDAY.flatMap(([request, cards]) => [titled, []].flatMap((tasks) => left(request, cards, tasks).map((named) => ({ request, named })))), []);
});

test('ordinary requests: the note names the steps that seem to have no card, and nothing else', () => {
  const wrong = REQUESTS.flatMap(([request, cards, named, tasks = testC]) => {
    const note = stepsNote(stepsLeftOut(request, cards, tasks));
    const wanted = named.length ? MISSED(...named) : '';
    return note === wanted ? [] : [{ request, note, wanted }];
  });
  assert.deepEqual(wrong, []);
  assert.ok(REQUESTS.length >= 40);
});

test('a plain step is named beside any other step, and an order of another kind never is', () => {
  for (const step of ['create an urgent follow-up task for Ada', 'make it p1', 'delete BCN-18', 'comment on BCN-18 that it is next', 'assign BCN-18 to Mia']) {
    assert.deepEqual(left(`Post the news in #random and ${step}`, [post]), [step], step);
  }
  for (const step of ['add this to the wiki', 'create a project called Harbor', 'remove BCN-18', 'remove BCN-18 from the backlog', 'remove Mia from BCN-18', 'comment on the launch doc', 'rename BCN-18 to "Test E"', 'add a subtask to BCN-18', 'remind me tomorrow']) {
    assert.deepEqual(left(`Post the news in #random and ${step}`, [post]), [], step);
  }
  assert.deepEqual(left('Delete BCN-17 and delete BCN-18', [{ action: 'delete_task', params: { id: 'BCN-18' } }]), ['Delete BCN-17']);
});

test('a card that is not clearly about something else answers for one step, and a new task for all without a key', () => {
  assert.deepEqual(left('Delete BCN-17 and delete BCN-18', [edit]), ['delete BCN-18'], 'one step');
  assert.deepEqual(left('Set BCN-17 to p1 and set BCN-18 to p1', [{ action: 'update_task_status', params: { task_id: 'unknown' } }]), ['set BCN-18 to p1'], 'its task is not clear');
  assert.deepEqual(left('Set BCN-17 to p1 and set BCN-18 to p1', [priority(), status('BCN-19')]), ['set BCN-18 to p1'], 'its task is clear');
  assert.deepEqual(left('Set BCN-17 to p1 and comment on BCN-17', [onDoc]), ['comment on BCN-17'], 'a comment on a document');
  assert.deepEqual(left('Create a task called "A", create a task called "B", assign it to Mia and set BCN-17 to p1', [create()]), ['set BCN-17 to p1']);
  assert.deepEqual(left('Post "a" in #random and post "b" in #sales', [post]), ['post "b" in #sales'], 'another room');
});

// Plain steps, each with the card that belongs to it: first of kinds that are read, then of others.
const PLAIN: Array<[step: string, card: ProposedStep]> = [
  ['set BCN-1 to p1', priority('BCN-1')],
  ['move BCN-2 to Done', status('BCN-2')],
  ['assign BCN-3 to Mia', assign('BCN-3')],
  ['set the due date of BCN-4 to Friday', act('set_due_date', { task_identifier: 'BCN-4', due_date: '2026-12-25' })],
  ['comment on BCN-6 "it is next"', act('comment_on_task', { task_identifier: 'BCN-6', content: 'It is next' })],
  ['create a task called "Fix login"', create({ title: 'Fix login', status: 'todo', priority: 'p2', assignee_name: 'Mia' })],
  ['post "the doors open" in #random', post],
];
const OTHERS: Array<[step: string, card: ProposedStep]> = [
  ['add label p2 to BCN-5', act('add_label', { task_identifier: 'BCN-5', label_name: 'p2' })],
  ['rename BCN-7 to "Ship v2"', patch({ title: 'Ship v2' }, 'BCN-7')],
  ['link BCN-8 and BCN-9', link('BCN-8', 'BCN-9')],
  ['update the launch doc', edit],
  ['add this to the wiki', page],
  ['remove the dependency between BCN-10 and BCN-11', { ...link('BCN-10', 'BCN-11'), action: 'remove_dependency' }],
  ['remove BCN-12 from the backlog', status('BCN-12')],
  ['remove Mia from BCN-13', assign('BCN-13')],
  ['change the description of BCN-14 to "Two doors"', patch({ description: 'Two doors' }, 'BCN-14')],
  ['comment on the launch doc', onDoc],
  ['create a note called "Badges"', note],
  ['update the budget sheet', sheet],
  ['update the canvas of #random', edit],
  ['update the Acme deal', record],
  ['remind me on Friday to call Ada', remind],
  ['duplicate BCN-15', act('create_task', { title: 'Copy' })],
  ['convert BCN-16 to a subtask of BCN-1', patch({ parent_task_id: 'BCN-1' }, 'BCN-16')],
];

test('two or three plain steps, joined in any way: with every card no note, without one card only its step', () => {
  const wrong: unknown[] = [];
  const read = new Set(PLAIN.map(([step]) => step)), every = [...PLAIN, ...OTHERS];
  let requests = 0, noted = 0;
  const check = (chosen: typeof PLAIN) => {
    const words = chosen.map(([step]) => step);
    for (const request of [words.join(' and '), words.join(', then '), words.join('\n'), words.map((step) => `- ${step}`).join('\n')]) {
      requests++;
      const all = left(request, chosen.map(([, card]) => card));
      if (all.length) wrong.push({ request, all });
      for (const [step] of chosen) {
        const named = left(request, chosen.filter((one) => one[0] !== step).map(([, card]) => card));
        noted += named.length;
        // Among steps that are read, with none that makes a task, the one without a card is always named.
        const sure = words.every((one) => read.has(one)) && !words.some((one) => one.startsWith('create')) ? named.length === 1 : true;
        if (!sure || named.some((one) => one !== step || !read.has(one))) wrong.push({ request, without: step, named });
      }
    }
  };
  for (const a of every) for (const b of every) if (a !== b) {
    check([a, b]);
    for (const c of every) if (c !== a && c !== b) check([a, b, c]);
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} wrong`);
  assert.equal(requests, 4 * (24 * 23 + 24 * 23 * 22));
  assert.ok(noted > 5_000, `${noted} steps named`);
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
  assert.deepEqual(stepsLeftOut('Set BCN-17 to p1, post "a" in #sales and post "b" in #random', [priority()], testC, ['post_message']),
    { refused: ['post message'], missed: ['post "a" in #sales', 'post "b" in #random'] }, 'which of the two is not known');
  assert.deepEqual(stepsLeftOut('Update the launch doc and post "a" in #sales', [edit], [], ['post_message']), { refused: ['post "a" in #sales'], missed: [] }, 'another card does not answer for a refused step');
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
