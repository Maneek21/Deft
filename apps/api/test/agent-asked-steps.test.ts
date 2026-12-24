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
const left = (request: string, proposed: ProposedStep[], tasks: Array<{ identifier: string; title: string }> = [], refused: ProposedStep[] = []) => {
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

// The same, in more shapes: single cards, one card for several steps, a patch, a connected tool, a plan.
const connected = (params: Record<string, unknown> = {}) => act('mcp__Tracker__update_issue', params);
const deal = (patch: Record<string, unknown>) => act('module_record_update', { record_id: 'r', patch });
const planOf = (...cards: ProposedStep[]) => act('create_plan', { title: 'P', steps: cards.map(({ action, params }) => ({ tool: action, params })) });
const label2 = (key: string) => act('add_label', { task_identifier: key, label_name: 'x' });
const CHAT: Array<[request: string, cards: ProposedStep[]]> = [
  // Reasons and side remarks.
  ['set bcn-17 to p1, due to the outage', [priority()]],
  ['set bcn-17 to p1 because the printer is closed on monday', [priority()]],
  ['move bcn-17 to in progress so that leo can start', [status()]],
  ['bump bcn-17 to p1 to finish the badges this week', [priority()]],
  ['set bcn-17 to p0 to complete the release on time', [priority()]],
  ['assign bcn-17 to mia, she has time to close it this week', [assign()]],
  ['move bcn-17 to done, thanks!', [status()]],
  ['fyi the hall is booked. set bcn-17 to p2', [priority()]],
  ['bcn-17 is late. move it to monday and tell #general', [due, room('general')]],
  ['set bcn-17 to p1 for tomorrows call with ines', [priority()]],
  ['raise bcn-17 to p1, the due date is close', [priority()]],
  ['make bcn-17 p1, leo is waiting to close the order', [priority()]],
  ['put bcn-17 in review, its done from my side', [status()]],
  ['reopen bcn-17, the status was wrong', [act('reopen_task', { task_identifier: 'BCN-17' })]],
  ['set bcn-17 due friday, the priority is fine as it is', [due]],
  ['lower bcn-17 to p3 since the deadline moved to march', [priority()]],
  ['close bcn-17 as done and thank leo in #general', [close, room('general')]],
  ['pls close bcn-17 thx', [close]],
  ['close bcn-17, its done', [close]],
  ['close bcn-17 please, the badges are here', [close]],
  ['mark bcn-17 as done pls, leo finished it yesterday', [status()]],
  ['cancel bcn-17, we order from a new shop, and let #general know', [status(), room('general')]],
  ['set bcn-17 to p1 and in progress so mia can finish the badges for tomorrows call', [priority(), status()]],
  ['move bcn-17 to backlog due to missing budget', [status()]],
  ['assign bcn-17 to leo due to mia being away', [assign()]],
  ['extend bcn-17 to friday due to the holiday', [due]],
  ['bump bcn-17 up to p1, in order to finish before... well, soon', [priority()]],
  ['change the due date of bcn-17 from monday to friday', [due]],
  ['change bcn-17 from p2 to p1', [priority()]],
  ['move bcn-17 from in progress to in review', [status()]],
  ['move bcn-17 from backlog to todo and set it due friday', [status(), due]],
  ['change the assignee of bcn-17 from leo to mia', [assign()]],
  ['change priority on bcn-17 to p1 pls, status stays', [priority()]],
  ['postpone bcn-17 by a week, the priority can stay', [due]],
  ['mark bcn-17 as p1 and as in progress', [priority(), status()]],
  // Posts, with more than one room or with a room that is only talked about.
  ['post what happened in #engineering to #general', [room('general')]],
  ['send a link to #design in #random', [room('random')]],
  ['share the notes from #design to #general pls', [room('general')]],
  ['post a short recap in #general of what we said in #design', [room('general')]],
  ['summarize what was decided in #design and post it in #general', [room('general')]],
  ['post a summary of what happened in #engineering', [room('general')]],
  ['share what was said in #design with the team', [room('general')]],
  ['send leo what ines wrote in #design', [act('send_message', { user_id: 'l' })]],
  ['post the numbers from the sheet in #general, thx', [room('general')]],
  ['announce the new date in #general and #random', [room('general'), room('random')]],
  ['announce in #general that bcn-17 is done and move it to done', [room('general'), status()]],
  ['post in #general that the badges are late, and set bcn-17 to p1', [room('general'), priority()]],
  ['reply to leo in #design that bcn-17 is due friday', [room('design')]],
  ['tell #general the doors open at ten and post the map in #random', [room('general'), room('random')]],
  ['post the agenda for tomorrows call in #general', [room('general')]],
  ['send the invoice question to #finance and set bcn-17 to in review', [room('finance'), status()]],
  ['post an update to #general, so that everyone knows the hall is booked', [room('general')]],
  ['share the doc in #general and ask leo to review it', [room('general')]],
  ['publish the wiki page and post the link in #general', [page, room('general')]],
  ['post it here and in #general', [room('general')]],
  ['send a heads up to #general that bcn-17, bcn-18 and bcn-19 are late', [room('general')]],
  ['write to #general that we close bcn-17 tomorrow', [room('general')]],
  ['draft a post for #general and share it in #marketing first', [room('marketing')]],
  ['post good morning in general', [room('general')]],
  ['post in general and random that lunch is here', [room('general'), room('random')]],
  ['send the summary to mia and post it in #general', [act('send_message', { user_id: 'm' }), room('general')]],
  ['post the results in #general (the ones from #sales)', [room('general')]],
  // One card for several steps.
  ['set bcn-17 to p1, assign it to mia and make it due friday', [patch({ priority: 'p1', assignee_id: 'm', due_date: 'x' })]],
  ['bcn-17: p1, due friday, mia', [patch({ priority: 'p1', assignee_id: 'm', due_date: 'x' })]],
  ['move bcn-17 and bcn-18 to done', [bulk(['BCN-17', 'BCN-18'], { status: 'done' })]],
  ['move bcn-17, bcn-18, bcn-19 to done and set them to p3', [bulk(['BCN-17', 'BCN-18', 'BCN-19'], { status: 'done', priority: 'p3' })]],
  ['set bcn-17 and bcn-18 to p1 and assign both to leo', [bulk(['BCN-17', 'BCN-18'], { priority: 'p1', assignee_name: 'Leo' })]],
  ['assign bcn-17 & bcn-18 to mia', [bulk(['BCN-17', 'BCN-18'], { assignee_name: 'Mia' })]],
  ['push bcn-17 and bcn-18 to next week', [bulk(['BCN-17', 'BCN-18'], { due_date: 'x' })]],
  ['set all my tasks to due friday and p2', [bulk(['BCN-17', 'BCN-18'], { due_date: 'x', priority: 'p2' })]],
  ['close the three oldest ones and tell leo', [bulk(['BCN-17', 'BCN-18', 'BCN-19'], { status: 'done' }), act('send_message', { user_id: 'l' })]],
  ['add label print to bcn-17 and bcn-18 and set them to p1', [bulk(['BCN-17', 'BCN-18'], { add_label_names: ['print'], priority: 'p1' })]],
  ['add label urgent to bcn-17 and add label print to bcn-18', [label, label2('BCN-18')]],
  ['label bcn-17 urgent and set it to p0', [label, priority()]],
  ['tag bcn-17 with print, thanks', [label]],
  ['set order the badges to p1 and print the posters to p2', [priority(), priority('BCN-18')]],
  ['move order the badges to done and print the posters to in review', [status(), status('BCN-18')]],
  ['assign order the badges to mia and fix login page to leo', [assign(), assign('BCN-19')]],
  ['Set "Order the badges" to p1 and "Print the posters" to p2', [priority(), priority('BCN-18')]],
  ['rename bcn-17 to order the new badges and set it to p1', [patch({ title: 'x', priority: 'p1' })]],
  ['set the title of bcn-17 to due diligence and assign it to leo', [patch({ title: 'x' }), assign()]],
  ['change the description of bcn-17 to say its due to the outage, and set it to p1', [patch({ description: 'x' }), priority()]],
  // Connected tools and records.
  ['set the priority to high and the status to in progress, its LIN-4', [connected({ issue: 'LIN-4', priority: 'high', status: 'started' })]],
  ['move the login ticket to done and set it to p1', [connected({ issue: 'x' })]],
  ['set it to p1, move it to done and assign it to mia', [connected({ issue: 'x', state: 'done' })]],
  ['close it, set the due date to friday and change the priority to p2', [connected({ id: '4' })]],
  ['change the status to done and the priority to p3 in the tracker', [connected({ id: '4' })]],
  ['move LIN-4 to done', [connected({ issue: 'LIN-4' })]],
  ['move LIN-4 to done and assign it to mia', [connected({ issue: 'LIN-4', updates: { status: 'done', assignee_id: 'm' } })]],
  ['set LIN-4 to p1 and move it to in progress', [act('mcp__Tracker__save_issue', { issue: 'LIN-4', updates: { priority: 1, status: 'started' } })]],
  ['mark the acme deal as won and set the due date to friday', [deal({ stage: 'won', due_date: 'x' })]],
  ['set the priority to high and the due date to friday on the acme deal', [deal({ importance: 'high' })]],
  ['set the status to won, set the priority to low and clear the due date', [deal({ stage: 'won' })]],
  ['update the status to won and the deadline to may 3', [deal({ stage: 'won' })]],
  ['add ines as a contact and link her to the acme deal', [act('module_record_create'), act('module_record_link')]],
  ['log a call with ines and set the next step to friday', [act('module_record_create', { fields: {} })]],
  ['invite ines to the kickoff on friday and move bcn-17 to in progress', [act('mcp__cal__update_event', { id: 'e' }), status()]],
  ['book a room for friday at 3 and post the time in #general', [act('mcp__cal__create_event', { title: 'x' }), room('general')]],
  ['open an issue on github for the login bug and set bcn-19 to in progress', [act('create_github_issue', { title: 'x' }), status('BCN-19')]],
  ['email ines the offer and mark bcn-17 done', [mail, status()]],
  // Plans.
  ['make a plan: move bcn-17 to in progress, assign it to mia and post an update in #general', [planOf(status(), assign(), room('general'))]],
  ['set bcn-17 to p1, set bcn-18 to p2, set bcn-19 to p3 and post it in #general', [planOf(priority(), priority('BCN-18'), priority('BCN-19'), room('general'))]],
  ['close bcn-17, close bcn-18, close bcn-19 and thank the team in #general', [planOf(close, act('close_task', { task_identifier: 'BCN-18' }), act('close_task', { task_identifier: 'BCN-19' }), room('general'))]],
  ['1) book the van 2) tell leo 3) move bcn-17 to done', [planOf(create(), act('send_message', { user_id: 'l' }), status())]],
  ['plan the spring fair: create tasks for the hall, the badges and the food, then post the plan in #general', [planOf(create(), create(), create(), room('general'))]],
  ['create a task for the hall, create a task for the food, assign them to leo and mia', [planOf(create({ assignee_name: 'Leo' }), create({ assignee_name: 'Mia' }))]],
  // New tasks and what is said of them.
  ['add a task to finish the slides by friday, p1, for mia', [create({ priority: 'p1', assignee_name: 'Mia', due_date: 'x' })]],
  ['create a task to complete the tax form and set it to p1', [create({ priority: 'p1' })]],
  ['new task: order lunch for tomorrows call. due today, assign to leo', [create({ assignee_name: 'Leo', due_date: 'x' })]],
  ['create a task "close the books" and make it due friday', [create({ due_date: 'x' })]],
  ['add a ticket for the broken badge printer, put it in the backlog', [create({ status: 'backlog' })]],
  ['create a task from this thread and link it to bcn-17', [create(), link('BCN-20', 'BCN-17')]],
  ['log a bug for the login page, assign it to leo and set the priority to p0', [create({ assignee_name: 'Leo', priority: 'p0' })]],
  ['create a task for each open point and post the list in #general', [act('workspace_plan_import', {}), room('general')]],
  ['add three subtasks to bcn-17: call, order, pay', [create({ parent_task_identifier: 'BCN-17' })]],
  ['open a task to send the badges to print and mark it p1', [create({ priority: 'p1' })]],
  ['create a follow up task for bcn-17, due next week, and close bcn-17', [create({ due_date: 'x' }), close]],
  ['split bcn-17 into two tasks and close the old one', [create(), create(), close]],
  ['make a task out of this and give it to mia with p2', [create({ assignee_name: 'Mia', priority: 'p2' })]],
  // Comments.
  ['comment on bcn-17 that its due to the printer, and move it to in review', [comment, status()]],
  ['leave a comment on bcn-17: waiting for ines to close the order', [comment]],
  ['add a note to bcn-17 that leo has the key and set it to p2', [comment, priority()]],
  ['comment "done, thanks" on bcn-17 and close it', [comment, close]],
  ['add a comment on bcn-17 and bcn-18 that the shop is closed', [comment, act('comment_on_task', { task_identifier: 'BCN-18', content: 'x' })]],
  ['comment on bcn-17 with the summary from #design', [comment]],
  ['put a comment on bcn-17 to complete the address, then assign it to leo', [comment, assign()]],
  ['ask leo on bcn-17 for the invoice and set it due monday', [comment, due]],
  // Documents, notes, wiki, reminders.
  ['update the kickoff doc with the new date and post the link in #general', [edit, room('general')]],
  ['add the decision to the wiki, then close bcn-17', [page, close]],
  ['write a doc about the fair and set the due date of bcn-17 to friday', [act('create_document', { title: 'x' }), due]],
  ['make a note of this and assign bcn-17 to me', [note, assign()]],
  ['put the numbers in the budget sheet, mark bcn-17 as done', [sheet, status()]],
  ['fix the typo in the launch doc, change the deadline to may 3, thx', [edit]],
  ['remind me tomorrow to close bcn-17 and set bcn-18 to p1', [remind]],
  ['remind me at 3 about the call, and move bcn-17 to in review', [remind, status()]],
  ['set a reminder for friday and set bcn-17 to p1', [remind, priority()]],
  ['change the status in the launch doc to final and post it in #general', [edit, room('general')]],
  ['update the fair page: due date, priority and owner', [page]],
  // Deletes, links and undoing.
  ['delete bcn-17, its a test', [act('delete_task', { id: 'BCN-17' })]],
  ['delete bcn-17 pls and bcn-18 too', [act('delete_task', { id: 'BCN-17' }), act('delete_task', { id: 'BCN-18' })]],
  ['unassign bcn-17 and move it back to todo', [assign(), status()]],
  ['unassign leo from bcn-17 and set it to p3', [assign(), priority()]],
  ['remove the due date of bcn-17 and move it to backlog, we have no budget', [due, status()]],
  ['mark bcn-17 as blocked by bcn-18 and set bcn-18 to p1', [link('BCN-18', 'BCN-17'), priority('BCN-18')]],
  ['merge bcn-17 into bcn-18 and close bcn-17', [connected(), close]],
  // Slips, small letters, greetings and lists.
  ['hey, set bcn-17 too p1 and move it too done', [priority(), status()]],
  ['cn you move bcn-17 to in progres and set prio p1', [status(), priority()]],
  ['ok set bcn-17 to p1. thx', [priority()]],
  ['hi! please move bcn-17 to done. have a nice weekend', [status()]],
  ['morning defty, pls set bcn-17 to p1 n assign to mia', [priority(), assign()]],
  ['set bcn-17 priority to p1, status to in progress, due date to friday', [priority(), status(), due]],
  ['set bcn-17 status done priority p3', [status(), priority()]],
  ['bcn-17 done, bcn-18 in review, bcn-19 p1', [status(), status('BCN-18'), priority('BCN-19')]],
  ['for tomorrows call: set bcn-17 to p1, move bcn-18 to in review', [priority(), status('BCN-18')]],
  ['quick ones:\n- bcn-17 done\n- bcn-18 to mia\n- post the menu in #general', [status(), assign('BCN-18'), room('general')]],
  ['- set bcn-17 to p1 (outage)\n- move bcn-18 to done, leo finished it\n- tell ines', [priority(), status('BCN-18'), act('send_message', { user_id: 'i' })]],
  ['1. close bcn-17\n2. set bcn-18 due to friday\n3. post both in #general', [close, act('set_due_date', { task_identifier: 'BCN-18' }), room('general')]],
  ['please also set the due date to friday, and the priority to p1, for bcn-17', [due, priority()]],
  ['can you set the status of bcn-17 to in progress and let leo know its his', [status(), act('send_message', { user_id: 'l' })]],
  ['could you please assign bcn-17 to mia and also bcn-18, she asked for both', [assign(), assign('BCN-18')]],
  ['set bcn-17 to p1 & move to in progress', [priority(), status()]],
  ['set bcn-17 to high priority and finish it by friday', [priority(), due]],
  ['close bcn-17 and 18', [close, status('BCN-18')]],
  ['move bcn-17 to done & bcn-18 to todo pls', [status(), status('BCN-18')]],
  ['move bcn-17 up, its due friday', [priority()]],
  // One change said twice, one card for two texts, a field that is only a word, and more connected tools.
  ['raise the priority of bcn-17, set bcn-17 to p1', [priority()]],
  ['close bcn-17 and move bcn-17 to done', [close]],
  ['post the agenda in #general and post the map in #general', [room('general')]],
  ['comment on bcn-17 "its late" and comment on bcn-17 "leo has it"', [comment]],
  ['update the status for the client and post it in #general', [room('general')]],
  ['change the priority list for the fair and share it in #general', [edit, room('general')]],
  ['update the deadline overview and post it in #general', [room('general')]],
  ['set LIN-4 to p1, move it to done and assign it to mia', [connected({ issue: 'LIN-4', priority: 1, state: 'done', assignee: 'mia' })]],
  ['set bcn-17 to p1 and move bcn-17 to done', [act('mcp__Tracker__save_issue', { id: 'BCN-17', priority: 1, state: 'done' })]],
  ['close LIN-4 and set it to p1', [act('mcp__Tracker__save_issue', { id: 'LIN-4', updates: { priority: 1, state: 'done' } })]],
  ['send bcn-17 to #design for review and move it to in review', [room('design'), status()]],
  ['publish the post to #blog and set bcn-17 to done', [act('mcp__Blog__publish', { id: 'p' }), status()]],
  ['open a ticket with the printer company and set bcn-17 to in progress', [act('mcp__Desk__create_ticket', { subject: 'x' }), status()]],
  ['add a todo to the launch doc and share it in #general', [edit, room('general')]],
  ['comment on bcn-17 that leo has the key and set it to p1', [patch({ comment: 'x', priority: 'p1' })]],
  ['set bcn-17 to p1 and done with that for today, thanks', [priority()]],
  ['assign bcn-17 to mia, p1 and due friday', [assign(), priority(), due]],
  ['mark bcn-17 done, and finish bcn-18 by monday', [status(), act('set_due_date', { task_identifier: 'BCN-18' })]],
  ['make it p1 and due friday', [priority(), due]],
  ['mark it as done and tell #general', [edit, room('general')]],
  ['move the status meeting to friday and set bcn-17 to p1', [act('mcp__cal__update_event', { id: 'e' }), priority()]],
  ['set bcn-17 and bcn-18 to p1, bcn-19 to p2', [bulk(['BCN-17', 'BCN-18'], { priority: 'p1' }), priority('BCN-19')]],
  ['share the photos in #general every monday', [remind]],
  ['send it to #general tomorrow at 9 and close bcn-17', [act('mcp__Later__schedule', { at: 'x' }), close]],
  ['raise bcn-17 to p1 as the deadline is on friday', [priority()]],
  ['raise bcn-17 to p1 and the due date is friday already', [priority()]],
  ['set bcn-17 to in review as due diligence is done', [status()]],
  ['set bcn-17 to p1, p2 is too low', [priority()]],
  ['move bcn-17 to done, p1 was too high', [status()]],
  ['move bcn-17 to in progress, done by friday hopefully', [status()]],
  ['set bcn-17 to p1, due friday anyway', [priority()]],
  ['assign bcn-17 to mia and thank leo', [assign()]],
  ['move bcn-17 to todo, assign to leo, prio p2', [bulk(['BCN-17'], { status: 'todo', assignee_name: 'Leo', priority: 'p2' })]],
  ['close bcn-17 and post "thanks, team" to #general', [close, room('general')]],
  ['set the due date of bcn-17 to friday, the deadline of the printer', [due]],
  // Again other words for the same kinds of requests.
  ['bcn-17 can go to done, and set bcn-18 to p1 while youre at it', [status(), priority('BCN-18')]],
  ['set bcn-17 to p1. leo waits for it. move bcn-18 to done', [priority(), status('BCN-18')]],
  ['set bcn-17 to in progress and to p1', [status(), priority()]],
  ['move bcn-17 to in progress and assign to leo, due tomorrow', [status(), assign(), due]],
  ['close bcn-17 and bcn-18 and thank mia in #general', [close, status('BCN-18'), room('general')]],
  ['finish bcn-17 and share the result in #general', [close, room('general')]],
  ['complete bcn-17, bcn-18 and bcn-19', [bulk(['BCN-17', 'BCN-18', 'BCN-19'], { status: 'done' })]],
  ['cancel bcn-17 and delete bcn-18', [status(), act('delete_task', { id: 'BCN-18' })]],
  ['add a comment on bcn-17 to thank leo and close it', [comment, close]],
  ['write a comment on bcn-17: done. and set it to done', [comment, status()]],
  ['create a new task for the hall, comment on it that ines has the key', [create()]],
  ['create a task for the hall and post it in #general', [create(), room('general')]],
  ['create a task for the hall, move it to in progress, set it to p1, assign it to leo', [create({ status: 'in_progress', priority: 'p1', assignee_name: 'Leo' })]],
  ['add a new ticket for leo: broken lamp. set the priority to p2', [create({ priority: 'p2' })]],
  ['set the due date to friday for all of them', [bulk(['BCN-17', 'BCN-18'], { due_date: 'x' })]],
  ['set them to p1 and assign them to mia', [bulk(['BCN-17', 'BCN-18'], { priority: 'p1', assignee_name: 'Mia' })]],
  ['change it to p1, change it to in review', [act('mcp__Tracker__edit', { ref: '9' })]],
  ['clear the due date and the assignee of bcn-17', [due, assign()]],
  ['clear the assignee of bcn-17, set the priority of bcn-17 to p3', [patch({ assignee_id: null, priority: 'p3' })]],
  ['reset the due date on bcn-17 and bcn-18', [bulk(['BCN-17', 'BCN-18'], { due_date: null })]],
  ['increase the priority of bcn-17 to p1 and of bcn-18 to p2', [priority(), priority('BCN-18')]],
  ['send the menu to #general and the bill to #finance', [room('general'), room('finance')]],
  ['send the menu to #general, send the bill to ines', [room('general'), act('send_message', { user_id: 'i' })]],
  ['share the wiki page about badges in #general', [room('general')]],
  ['reply to #design with the new date and set the deadline of bcn-17 to friday', [room('design'), due]],
  ['announce in #random that lunch is at 12 and post the menu there', [room('random')]],
  ['post it in #general, but shorter', [room('general')]],
  ['post it to #general pls, and mark the doc as final', [room('general'), edit]],
  ['share a photo in #random and one in #general', [room('random'), room('general')]],
  ['make a channel for the fair and post the plan in #fair', [act('create_space'), room('fair')]],
  ['move bcn-17 to the fair project and set it to p2', [patch({ project_id: 'f' }), priority()]],
  ['move bcn-17 to march, set bcn-18 to april', [due, act('set_due_date', { task_identifier: 'BCN-18' })]],
  ['put bcn-17 on hold and tell leo in #general', [status(), room('general')]],
  ['mark bcn-17 as waiting, mark bcn-18 as done', [label, status('BCN-18')]],
  ['set bcn-17 to p1 (was p3), move to in review', [priority(), status()]],
  ['set bcn-17 to done / bcn-18 to p1', [status(), priority('BCN-18')]],
  ['delete bcn-17. thanks and have a nice day', [act('mcp__Tracker__delete', { issue: 'BCN-17' })]],
  ['assign bcn-17 to @mia and @leo', [act('task_update', { task_id: 'BCN-17', patch: { assignee_ids: ['m', 'l'] } })]],
  ['assign it to mia, she knows the shop', [act('assign_task', { task_identifier: 'BCN-17', assignee_name: 'Mia' })]],
  ['set bcn-17 to p1 and assign it to leo and post it in #general and close bcn-18', [planOf(patch({ priority: 'p1', assignee_id: 'l' }), room('general'), act('close_task', { task_identifier: 'BCN-18' }))]],
];

test('requests as they are typed in a chat give no note when each step has its card', () => {
  const titled = [{ identifier: 'BCN-17', title: 'Order the badges' }, { identifier: 'BCN-18', title: 'Print the posters' }, { identifier: 'BCN-19', title: 'Fix login page' }];
  assert.deepEqual([...EVERYDAY, ...CHAT].flatMap(([request, cards]) => [titled, []].flatMap((tasks) => left(request, cards, tasks).map((named) => ({ request, named })))), []);
  assert.ok(CHAT.length >= 150);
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

test('the steps of a plan count', () => {
  const plan: ProposedStep = { action: 'create_plan', params: { title: 'P', steps: [{ tool: 'set_priority', params: { task_identifier: 'BCN-17' } }, { tool: 'post_message', params: {} }] } };
  assert.deepEqual(stepsLeftOut(THREE, [plan], testC), { refused: [], missed: ['move it to To do'] });
});

const labelled = (key: string, label_name: string) => act('add_label', { task_identifier: key, label_name });
const [RANDOM, NOWHERE] = ['post a summary in #random', 'post a summary in #nowhere'];
// A request, its cards, the writes that were turned down, and how they are named.
const REFUSED: Array<[request: string, cards: ProposedStep[], refused: ProposedStep[], named: string[], missed?: string[], tasks?: typeof testC]> = [
  // In the words of the one open step that fits.
  [THREE, [priority()], [post], [RANDOM], ['move it to To do'], testC],
  [`${RANDOM} and ${NOWHERE}`, [post], [room('nowhere')], [NOWHERE]],
  [`${NOWHERE} and ${RANDOM}`, [post], [room('nowhere')], [NOWHERE]],
  ['Update the launch doc and post "a" in #sales', [edit], [room('sales')], ['post "a" in #sales']],
  ['Set BCN-17 and BCN-18 to p1', [priority()], [priority('BCN-18')], ['Set BCN-17 and BCN-18 to p1 (only BCN-18)']],
  ['Set Test C to p1 and set Test D to p1', [priority()], [priority('BCN-18')], ['set Test D to p1'], [], testD],
  // By its own name, with the task or the room that the asker wrote.
  ['Add label urgent to BCN-17 and add label missing to BCN-18', [labelled('BCN-17', 'urgent')], [labelled('BCN-18', 'missing')], ['add label (BCN-18)']],
  ['add label urgent to bcn-17 and label missing to bcn-18', [labelled('BCN-17', 'urgent')], [labelled('BCN-18', 'missing')], ['add label (BCN-18)']],
  ['Add labels urgent and missing to BCN-17', [labelled('BCN-17', 'urgent')], [labelled('BCN-17', 'missing')], ['add label (BCN-17)']],
  ['Post a summary in #random and #nowhere', [post], [room('nowhere')], ['post message (#nowhere)']],
  ['Link BCN-17 to BCN-18 and to BCN-19', [link('BCN-17', 'BCN-18')], [link('BCN-17', 'BCN-19')], ['add dependency (BCN-17, BCN-19)']],
  ['Move LIN-3 and LIN-4 on in the tracker', [tracker('LIN-3')], [tracker('LIN-4')], ['move (LIN-4)']],
  ['Post "a" in #a-team, post "b" in #b-team and post "c" in #c-team', [room('a-team')], [room('b-team')], ['post "b" in #b-team'], ['post "c" in #c-team']],
  ['Tell #a-team, #b-team and #c-team', [room('a-team')], [room('b-team')], ['post message (#b-team)']],
  // By its name alone.
  ['Sort out Test C and Test D', [priority()], [act('comment_on_task', { task_identifier: 'BCN-18' })], ['comment on task']],
  ['Tell the sales team, and set BCN-17 to p1', [priority()], [room('nowhere')], ['post message']],
  ['Remind me to post the news in #random', [remind], [act('mcp__Harbormail__send_invoice')], ['send invoice']],
  ['create a task to book the van and another to call the printer', [create()], [act('create_task', { title: 'Call the printer' })], ['create task']],
  ['comment on both docs', [onDoc], [act('comment_on_document', { document_id: 'e' })], ['comment on document']],
  // Which of the open steps it was is not known, so they are not listed too.
  ['Set BCN-17 to p1, post "a" in #sales and post "b" in #random', [priority()], [act('post_message', { content: 'x' })], ['post message']],
  // Two that could be the same step are both said.
  ['Set BCN-17 to p1 and post the news', [priority()], [room('a-team'), room('b-team')], ['post message']],
  ['Set BCN-17 to p1, move it to To do', [priority()], [status(), status('BCN-18')], ['move it to To do', 'update task status']],
  // Tried again, and then proposed.
  ['Set BCN-17 to p1', [priority()], [priority()], []],
  ['Set Test C to p1', [act('set_priority', { task_identifier: 'BCN-17' })], [act('set_priority', { task_identifier: 'Test C' })], [], [], testC],
  ['create a task to book the crane', [create({ project_name: 'Fair' })], [create({ project_name: 'Fairs' })], []],
  ['post it in #rand', [act('post_message', { space_name: 'random', requested_space_name: 'rand', content: 'x' })], [room('rand')], []],
  ['comment on the launch doc', [act('comment_on_document', { document_id: 'd', thread_id: 't' })], [act('comment_on_document', { document_id: 'd', content: 'x' })], []],
  // The same change of another kind of write is no second try.
  ['Move BCN-17 to To do', [bulk(['BCN-17'], { status: 'todo' })], [status()], ['update task status (BCN-17)']],
];

test('a refused write is always said, in the words of its step or by its own name', () => {
  assert.deepEqual(REFUSED.flatMap(([request, cards, refused, named, missed = [], tasks = []]) => {
    const got = stepsLeftOut(request, cards, tasks, refused);
    return JSON.stringify(got) === JSON.stringify({ refused: named, missed }) ? [] : [{ request, got, named, missed }];
  }), []);
});

test('a post with more than one room in its order has no sure room', () => {
  for (const request of ['Post what happened in #engineering to #general', 'Send a link to #design in #random']) {
    assert.deepEqual(left(request, [room('general')]), []);
    assert.deepEqual(left(`Set BCN-17 to p1 and ${request}`, [priority()]), [request]);
  }
});

test('"due to" is no due date, and a status stands at the end of its part of an order', () => {
  for (const request of ['Set BCN-17 to p1, due to the outage', 'Set BCN-17 to p1 to complete the release', 'Set BCN-17 to p1 to finish the slides', 'Set BCN-17 to p1 to close the books']) assert.deepEqual(left(request, [priority()]), [], request);
  for (const [end, rest] of [['', ''], [', please', ''], ['. Thanks', null], [' and p1', ' (only the status)']]) assert.deepEqual(left(`Delete BCN-18 and move BCN-17 to done${end}`, [priority(), act('delete_task', { id: 'BCN-18' })]), [`move BCN-17 to done${rest === null ? '' : end + rest}`], end);
});

test('a card with a patch is read for its fields, and an unclear card answers for all fields without a task', () => {
  const both = 'Set BCN-17 to p1 and move BCN-17 to To do';
  for (const params of [{ patch: { priority: 'p1', status: 'todo' } }, { updates: { priority: 'p1', status: 'todo' } }]) assert.deepEqual(left(both, [act('mcp__Tracker__save', { task_id: 'BCN-17', ...params })]), []);
  assert.deepEqual(left(both, [act('mcp__Tracker__save', { task_id: 'BCN-17', patch: { priority: 'p1' } })]), ['move BCN-17 to To do']);
  const fields = 'Set the priority to p1, set the due date to friday and move it to done';
  for (const card of [record, act('mcp__Tracker__save', { id: '4' })]) {
    assert.deepEqual(left(fields, [card]), []);
    assert.deepEqual(left(`${both} and delete BCN-18`, [card]), ['move BCN-17 to To do', 'delete BCN-18'], 'steps on a named task');
  }
});

test('the words in brackets are only keys that the step itself holds', () => {
  assert.deepEqual(left('Set BCN-17 and BCN-18 to p1', [priority()], testD), ['Set BCN-17 and BCN-18 to p1 (only BCN-18)']);
  assert.deepEqual(left('Set Test C and Test D to p1', [priority()], testD), ['Set Test C and Test D to p1']);
});

test('no more than four leading words are read', () => {
  assert.deepEqual(left('Set BCN-17 to p1. Please pls kindly now delete BCN-18', [priority()]), ['delete BCN-18']);
  assert.deepEqual(left('Set BCN-17 to p1. Please pls kindly now finally delete BCN-18', [priority()]), []);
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
