import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeApprovalSurfaceCopy } from '../src/lib/agent-approval-copy.js';
import {
  buildReferentialStatusUpdateActions,
  extractExplicitCreateTaskAction,
  extractPostMessageAction,
  extractReferentialStatusUpdateRequest,
  extractStatusUpdateAction,
  extractTaskReferencesFromAgentReply,
  hasExplicitRegisteredWriteIntent,
  isDiscussionTaskCommand,
  isThreadTaskContinuationCommand,
  preferSubtaskReferences,
  mergeWikiUpdateContent,
  shouldCompileRuntimeWikiSuggestion,
  hasAppBindingInvokeAttempt,
  shouldRecoverWithActionCompiler,
  shouldAttemptActionCompiler,
  selectGroundedOrFallbackActions,
  runAgentQueryThenRecover,
} from '../src/workers/handlers/agent-reply.js';

test('production runner-first seam invokes the runner before compiler recovery', async () => {
  const events: string[] = [];
  const grounded = { text: 'grounded', pendingActions: [{ action: 'module_record_update' }], executedActions: [] };
  const result = await runAgentQueryThenRecover(
    async () => { events.push('runner'); return grounded; },
    (queryResult) => shouldRecoverWithActionCompiler({
      readOnlyRequest: false,
      wantsDiscussionTask: false,
      hasWriteIntent: true,
      runnerPendingActions: queryResult.pendingActions,
      runnerExecutedActions: queryResult.executedActions,
    }),
    async () => { events.push('compiler'); return [{ action: 'create_task' }]; },
  );
  assert.deepEqual(events, ['runner']);
  assert.equal(result.compiledActionDraft, null);
  assert.deepEqual(result.result.pendingActions, grounded.pendingActions);

  const empty = await runAgentQueryThenRecover(
    async () => { events.push('runner-empty'); return { text: 'empty', pendingActions: [], executedActions: [] }; },
    (queryResult) => shouldRecoverWithActionCompiler({
      readOnlyRequest: false,
      wantsDiscussionTask: false,
      hasWriteIntent: true,
      runnerPendingActions: queryResult.pendingActions,
      runnerExecutedActions: queryResult.executedActions,
    }),
    async () => { events.push('compiler-empty'); return null; },
  );
  assert.deepEqual(events, ['runner', 'runner-empty', 'compiler-empty']);
  assert.equal(empty.compiledActionDraft, null);

  const failedAppInvoke = await runAgentQueryThenRecover(
    async () => ({ text: 'provider failed', pendingActions: [], executedActions: [{ action: 'app_binding_invoke', success: false }] }),
    (queryResult) => shouldRecoverWithActionCompiler({
      readOnlyRequest: false,
      wantsDiscussionTask: false,
      hasWriteIntent: true,
      runnerPendingActions: queryResult.pendingActions,
      runnerExecutedActions: queryResult.executedActions,
    }),
    async () => { events.push('compiler-after-app'); return [{ action: 'create_task' }]; },
  );
  assert.deepEqual(events, ['runner', 'runner-empty', 'compiler-empty']);
  assert.equal(failedAppInvoke.compiledActionDraft, null);
});

test('ordinary write routing keeps grounded runner proposals and only recovers when runner is empty', () => {
  const grounded = [{ action: 'module_record_update', params: { record_id: 'record-1' } }];
  const compiler = [{ action: 'create_task', params: { title: 'compiler fallback' } }];
  assert.equal(hasAppBindingInvokeAttempt([{ action: 'app_binding_invoke' }]), true);
  assert.equal(hasAppBindingInvokeAttempt([{ action: 'read_contacts' }]), false);
  assert.equal(shouldRecoverWithActionCompiler({
    readOnlyRequest: false,
    wantsDiscussionTask: false,
    hasWriteIntent: true,
    runnerPendingActions: grounded,
    runnerExecutedActions: [],
  }), false);
  assert.equal(shouldAttemptActionCompiler({
    attempted: true,
    readOnlyRequest: false,
    wantsDiscussionTask: false,
    hasWriteIntent: true,
    runnerPendingActions: [],
    runnerExecutedActions: [],
  }), false);
  assert.deepEqual(selectGroundedOrFallbackActions({
    readOnlyRequest: false,
    runnerPendingActions: grounded,
    runnerExecutedActions: [],
    fallbackActions: compiler,
  }), grounded);
});

test('empty runner may use compiler/fallback recovery, except after App invocation', () => {
  const fallback = [{ action: 'create_task', params: { title: 'fallback' } }];
  assert.equal(shouldRecoverWithActionCompiler({
    readOnlyRequest: false,
    wantsDiscussionTask: false,
    hasWriteIntent: true,
    runnerPendingActions: [],
    runnerExecutedActions: [],
  }), true);
  assert.deepEqual(selectGroundedOrFallbackActions({
    readOnlyRequest: false,
    runnerPendingActions: [],
    runnerExecutedActions: [],
    fallbackActions: fallback,
  }), fallback);
  assert.deepEqual(selectGroundedOrFallbackActions({
    readOnlyRequest: false,
    runnerPendingActions: [],
    runnerExecutedActions: [{ action: 'app_binding_invoke' }],
    fallbackActions: fallback,
  }), []);
  assert.deepEqual(selectGroundedOrFallbackActions({
    readOnlyRequest: true,
    runnerPendingActions: [],
    runnerExecutedActions: [],
    fallbackActions: fallback,
  }), []);
});

test('compiler recovery gate recognizes the registered write families without choosing one', () => {
  assert.equal(hasExplicitRegisteredWriteIntent('Use module_record_task_links to find open and completed tasks. Read only.'), false);
  assert.equal(hasExplicitRegisteredWriteIntent('Read the existing record and its tasks. Do not create or update any records or actions.'), false);
  for (const prompt of [
    'Create a wiki fact page about Cherokee Purple watering.',
    'Save this as an org note.',
    'Update the shared canvas with the launch outline.',
    'Link this decision to MKT-18.',
    'Post an update to #marketing.',
    'Mark all three tasks done.',
    'Create and share a Markdown report in this chat.',
    'Write a CSV file with the reviewed launch plan.',
  ]) {
    assert.equal(hasExplicitRegisteredWriteIntent(prompt), true, prompt);
  }
  assert.equal(hasExplicitRegisteredWriteIntent('What does the wiki say about watering?'), false);
  assert.equal(hasExplicitRegisteredWriteIntent('Do not create a wiki page for this lunch chat.'), false);
  assert.equal(hasExplicitRegisteredWriteIntent('Do not create a document from this draft.'), false);
});

test('resolved wiki suggestion triggers governed compilation for a natural update follow-up', () => {
  assert.equal(
    shouldCompileRuntimeWikiSuggestion(
      'Update Buyer Trial Certification 2026 to add the reviewed summary rule.',
      [{ action: 'wiki_suggest_update' }],
    ),
    true,
  );
  assert.equal(
    shouldCompileRuntimeWikiSuggestion(
      'What does Buyer Trial Certification 2026 say?',
      [{ action: 'wiki_suggest_update' }],
    ),
    false,
  );
  assert.equal(
    shouldCompileRuntimeWikiSuggestion(
      'Update MKT-25 to done.',
      [{ action: 'read_task' }],
    ),
    false,
  );
});

test('wiki append updates preserve existing durable content and dedupe repeats', () => {
  assert.equal(
    mergeWikiUpdateContent('Original durable fact.', 'New reviewed rule.', 'append'),
    'Original durable fact.\n\nNew reviewed rule.',
  );
  assert.equal(
    mergeWikiUpdateContent('Original durable fact.\n\nNew reviewed rule.', 'New reviewed rule.', 'append'),
    'Original durable fact.\n\nNew reviewed rule.',
  );
  assert.equal(
    mergeWikiUpdateContent('Old content.', 'Replacement content.', 'replace'),
    'Replacement content.',
  );
});

test('discussion task command accepts explicit discussion-to-task prompts', () => {
  assert.equal(
    isDiscussionTaskCommand('Defty, read this thread and create a task for the resolved buyer-label blocker.'),
    true,
  );
  assert.equal(
    isDiscussionTaskCommand('Can you summarize the conversation above into tasks for the launch team?'),
    true,
  );
  assert.equal(
    isDiscussionTaskCommand('Turn this chat into one ticket with the final resolution and owner.'),
    true,
  );
});

test('discussion task command rejects negated task creation prompts', () => {
  assert.equal(
    isDiscussionTaskCommand('Please summarize this discussion, but do not create tasks yet.'),
    false,
  );
  assert.equal(
    isDiscussionTaskCommand("Don't make todos from this conversation; I only need a recap."),
    false,
  );
  assert.equal(
    isDiscussionTaskCommand('Avoid opening tickets from the thread until Maya confirms scope.'),
    false,
  );
});

test('discussion task command does not treat ordinary task chatter as a command', () => {
  assert.equal(isDiscussionTaskCommand('I created the task from the greenhouse conversation.'), false);
  assert.equal(isDiscussionTaskCommand('Please create a task called "Check crates" in the packing project.'), false);
  assert.equal(isDiscussionTaskCommand('This discussion was useful.'), false);
});

test('explicit create-task fallback handles natural chat commands without quoted title', () => {
  const action = extractExplicitCreateTaskAction(
    '@Defty create a task with a deadline for next monday. a social media post needs to go out to praise our lord emperor zorgon, the lord of all tomatoes. assign it to lina.',
    'msg_123',
    {
      projectName: 'Pilot Marketing Launch',
      now: new Date('2026-07-08T00:00:00.000Z'),
    },
  );

  assert.ok(action);
  assert.equal(action.action, 'create_task');
  assert.equal(action.params.project_name, 'Pilot Marketing Launch');
  assert.equal(action.params.assignee_name, 'lina');
  assert.equal(action.params.due_date, '2026-07-13');
  assert.match(action.params.title, /Social Media Post/i);
  assert.equal(action.params.source_message_id, 'msg_123');
});

test('explicit create-task fallback handles quoted title from prior thread context', () => {
  const action = extractExplicitCreateTaskAction(
    '@defty assign a task named "peepee poopoo" for next thursday to marigold. place it in the marketing pilot project',
    'thread_reply_123',
    {
      projectName: 'Pilot Marketing Launch',
      now: new Date('2026-07-09T00:00:00.000Z'),
    },
  );

  assert.ok(action);
  assert.equal(action.action, 'create_task');
  assert.equal(action.params.title, 'peepee poopoo');
  assert.equal(action.params.project_name, 'Pilot Marketing Launch');
  assert.equal(action.params.assignee_name, 'marigold');
  assert.equal(action.params.due_date, '2026-07-16');
  assert.equal(action.params.source_message_id, 'thread_reply_123');
});

test('explicit create-task fallback handles name-it title phrasing', () => {
  const action = extractExplicitCreateTaskAction(
    '@Defty can you create a task in pilot project, name it "33 Gun Salute" and assign it to me?',
    'msg_name_it_123',
    {
      projectName: 'Pilot Marketing Launch',
      callerName: 'Diego Vargas',
      now: new Date('2026-07-09T00:00:00.000Z'),
    },
  );

  assert.ok(action);
  assert.equal(action.action, 'create_task');
  assert.equal(action.params.title, '33 Gun Salute');
  assert.equal(action.params.project_name, 'Pilot Marketing Launch');
  assert.equal(action.params.assignee_name, 'Diego Vargas');
  assert.equal(action.params.source_message_id, 'msg_name_it_123');
});

test('explicit create-task fallback handles assign-name and tomorrow phrasing', () => {
  const action = extractExplicitCreateTaskAction(
    '@Defty create one task draft from the recent blocker. Assign Tomas and make it due tomorrow.',
    'msg_tomorrow_123',
    {
      projectName: 'Route + Packing Reliability',
      now: new Date('2026-07-09T00:00:00.000Z'),
    },
  );

  assert.ok(action);
  assert.equal(action.action, 'create_task');
  assert.equal(action.params.project_name, 'Route + Packing Reliability');
  assert.equal(action.params.assignee_name, 'Tomas');
  assert.equal(action.params.due_date, '2026-07-10');
  assert.match(action.params.title, /Recent Blocker/i);
});

test('today, tomorrow and next Friday are days where the person who asked is', () => {
  // Thursday 9 July 2026, 20:00 UTC: already Friday in Kolkata, still Thursday in New York.
  const now = new Date('2026-07-09T20:00:00.000Z');
  const due = (when: string, timezone?: string) => extractExplicitCreateTaskAction(
    `@Defty create a task called "Pack crates" due ${when}`, 'msg_zone', { projectName: 'Packing', now, timezone })?.params.due_date;
  for (const [timezone, today, tomorrow, friday] of [
    ['Asia/Kolkata', '2026-07-10', '2026-07-11', '2026-07-17'],
    ['America/New_York', '2026-07-09', '2026-07-10', '2026-07-10'],
    [undefined, '2026-07-09', '2026-07-10', '2026-07-10'],
  ] as const) {
    assert.deepEqual([due('today', timezone), due('tomorrow', timezone), due('next Friday', timezone), due('2026-08-01', timezone)],
      [today, tomorrow, friday, '2026-08-01'], timezone);
  }
});

test('status update fallback creates update_task_status approval action', () => {
  const action = extractStatusUpdateAction('@Defty mark MKT-18 done once the final buyer copy ships.', 'msg_status_123');

  assert.ok(action);
  assert.equal(action.action, 'update_task_status');
  assert.equal(action.params.task_identifier, 'MKT-18');
  assert.equal(action.params.new_status, 'done');
  assert.equal(action.params.source_message_id, 'msg_status_123');
  assert.equal(action.approval_tier, 'quick');
});

test('referential status fallback maps all 3 to prior Defty task references', () => {
  const actions = buildReferentialStatusUpdateActions(
    '@Defty mark all 3 as complete.',
    'msg_referential_123',
    ['BUY-1', 'OPS-2', 'MKT-9'],
  );

  assert.ok(actions);
  assert.equal(actions.length, 3);
  assert.deepEqual(
    actions.map((action) => action.params.task_identifier),
    ['BUY-1', 'OPS-2', 'MKT-9'],
  );
  assert.deepEqual(
    actions.map((action) => action.params.new_status),
    ['done', 'done', 'done'],
  );
  assert.equal(actions[0].source, 'deterministic_referential_status_update_fallback');
  assert.deepEqual(
    actions.map((action) => action.approval_tier),
    ['quick', 'quick', 'quick'],
  );
});

test('referential status fallback supports first two and both without inventing extra tasks', () => {
  const firstTwo = buildReferentialStatusUpdateActions(
    '@Defty mark the first two done.',
    'msg_first_two_123',
    ['BUY-1', 'OPS-2', 'MKT-9'],
  );

  assert.ok(firstTwo);
  assert.deepEqual(
    firstTwo.map((action) => action.params.task_identifier),
    ['BUY-1', 'OPS-2'],
  );

  const both = buildReferentialStatusUpdateActions(
    '@Defty close both.',
    'msg_both_123',
    ['BUY-1', 'OPS-2'],
  );

  assert.ok(both);
  assert.deepEqual(
    both.map((action) => action.params.task_identifier),
    ['BUY-1', 'OPS-2'],
  );
  assert.equal(both[0].params.new_status, 'done');
});

test('referential status fallback follows the words people use for the tasks just listed', () => {
  const asked: Array<[string, string, object]> = [
    ['mark those as done', 'done', { mode: 'all' }],
    ['Can you mark them all as done?', 'done', { mode: 'all' }],
    ['please close all of those tasks', 'done', { mode: 'all' }],
    ['mark all of the above complete, please', 'done', { mode: 'all' }],
    ['set the status of those tasks to in progress', 'in_progress', { mode: 'all' }],
    ['move these back to to do', 'todo', { mode: 'all' }],
    ['change the tasks to in review', 'in_review', { mode: 'all' }],
    ['mark all three of them done', 'done', { mode: 'all', count: 3 }],
    ['change the status for all 3 to backlog', 'backlog', { mode: 'all', count: 3 }],
    ['reopen the last 2 please', 'todo', { mode: 'last', count: 2 }],
    ['move only the first two tasks into in review', 'in_review', { mode: 'first', count: 2 }],
    ['close both and post a summary in #random', 'done', { mode: 'all', count: 2 }],
    ['mark them done, then move Test C to backlog', 'done', { mode: 'all' }],
  ];
  for (const [words, new_status, selector] of asked) {
    assert.deepEqual(extractReferentialStatusUpdateRequest(`@Defty ${words}`), { new_status, selector }, words);
  }
});

test('referential status fallback leaves a request alone that names its own task', () => {
  for (const words of [
    'Make a plan with these steps: set the priority of Test C to p1, then move Test C to to do, then post a summary in #random.',
    'move Test C to to do and add these labels to it',
    'move Test C to done with both labels',
    'update these labels and move Test C to done',
    'set both to p1, then move Test C to done',
    'set the priority of all three to p1 and close Test C',
    'post the first two lines in #random and mark Test C as done',
    'mark the tasks Test C and Test D as done',
    'close the tasks for Kai in Beacon',
    'tell them that I will move Test C to done',
  ]) {
    assert.equal(extractReferentialStatusUpdateRequest(`@Defty ${words}`), null, words);
    assert.equal(buildReferentialStatusUpdateActions(`@Defty ${words}`, 'msg_own_task', ['BUY-1']), null, words);
  }
});

test('referential status fallback rejects negation and overlarge ambiguous sets', () => {
  assert.equal(
    extractReferentialStatusUpdateRequest('@Defty do not mark all 3 complete.'),
    null,
  );

  assert.equal(
    buildReferentialStatusUpdateActions(
      '@Defty mark those complete.',
      'msg_too_many_123',
      ['BUY-1', 'OPS-2', 'MKT-9', 'OPS-7'],
    ),
    null,
  );
});

test('task references prefer the prior reply list before noisy source/citation tails', () => {
  const references = extractTaskReferencesFromAgentReply(
    [
      'I found 3 open Chef Amara/sample-box tasks:',
      '- BUY-1 — Confirm Chef Amara sample-box size',
      '- OPS-2 — Stage sample-box crates beside cold-room door',
      '- MKT-9 — Call Chef Amara about first Sun Gold sample box',
      'Sources: BUY-7, OPS-7',
    ].join('\n'),
    {
      citations: [
        { type: 'task', id: 'task-buy-7', title: 'BUY-7: Prepare Saturday booth buyer handout' },
      ],
    },
  );

  assert.deepEqual(references, ['BUY-1', 'OPS-2', 'MKT-9']);
});

test('subtask follow-ups replace a parent reference with every child before applying the three-card cap', () => {
  assert.deepEqual(
    preferSubtaskReferences(
      ['MKT-17', 'MKT-18', 'MKT-19', 'MKT-20'],
      [
        { identifier: 'MKT-17', parent_task_id: null },
        { identifier: 'MKT-18', parent_task_id: 'parent-17' },
        { identifier: 'MKT-19', parent_task_id: 'parent-17' },
        { identifier: 'MKT-20', parent_task_id: 'parent-17' },
      ],
      [
        { identifier: 'MKT-20', number: 20 },
        { identifier: 'MKT-18', number: 18 },
        { identifier: 'MKT-19', number: 19 },
      ],
    ),
    ['MKT-18', 'MKT-19', 'MKT-20'],
  );
});

test('post message fallback creates channel approval action but refuses DM wording', () => {
  const action = extractPostMessageAction(
    '@Defty put a message in sales-and-buyers: We need to close at least two major clients before harvest.',
    'msg_post_123',
  );

  assert.ok(action);
  assert.equal(action.action, 'post_message');
  assert.equal(action.params.space_name, 'sales-and-buyers');
  assert.match(action.params.content, /close at least two major clients/i);
  assert.equal(action.params.source_message_id, 'msg_post_123');

  assert.equal(
    extractPostMessageAction('@Defty send Marigold a DM saying the deck is ready.', 'msg_dm_123'),
    null,
  );
});

test('thread continuation commands only activate when the thread already contains task intent', () => {
  assert.equal(
    isThreadTaskContinuationCommand('@Defty do the above', [
      {
        id: 'root_1',
        userName: 'Diego',
        content: '@defty assign a task named "peepee poopoo" for next thursday to marigold.',
      },
    ]),
    true,
  );

  assert.equal(
    isThreadTaskContinuationCommand('@Defty do the above', [
      {
        id: 'root_2',
        userName: 'Diego',
        content: 'I think the pizza order should be half thin crust and half deep dish.',
      },
    ]),
    false,
  );
});

test('explicit create-task fallback rejects negated task commands', () => {
  assert.equal(
    extractExplicitCreateTaskAction(
      "Defty, do not create a task for this yet. I'm only thinking out loud.",
      'msg_456',
      { projectName: 'Pilot Marketing Launch' },
    ),
    null,
  );
});

test('approval copy points to the inline card before Notifications', () => {
  const normalized = normalizeApprovalSurfaceCopy(
    'The task is ready. Please check your Inbox under the Approvals tab to approve or reject this task creation.',
  );

  assert.match(normalized, /approval card below this message/i);
  assert.match(normalized, /Notifications under Needs you/);
  assert.doesNotMatch(normalized, /Inbox/);
  assert.doesNotMatch(normalized, /check your Inbox under the Approvals tab/i);
});


test('W2-AI-003 task read questions are never create intents; explicit creation stays supported', async () => {
  const { hasExplicitCreateTaskIntent } = await import('../src/workers/handlers/agent-reply.js');
  const reads = [
    "Can you summarise the task 'X' for me, including its comments?",
    "Can you summarize the task 'X' for me, including its comments?",
    'Show the task for me', 'Please explain the task for Sam',
    'What is the task for the launch?', 'List the tasks for me',
    'Find the task for the launch', 'Tell me about the task for Sam',
    'Read the task for me', 'Describe the task for tomorrow',
    'Could you give me the task for Sam?', 'Look up the task for me',
    'Summarize the task "create a task for launch" for me',
  ];
  const creates = [
    'Add a task for Sam to prepare the launch', 'Create a task for the launch',
    'Can you create a task for me?', 'Please make a task for Sam',
    'Open a ticket for the launch', 'Track this as a task for me',
    'Add a todo for tomorrow', 'Create a ticket for the bug',
    'Make a task to review the docs', 'Could you add a task for Sam?',
    'The task needs to track the launch', 'Show the task and create a task for the follow-up',
  ];
  for (const phrase of reads) assert.equal(hasExplicitCreateTaskIntent(phrase), false, phrase);
  for (const phrase of creates) assert.equal(hasExplicitCreateTaskIntent(phrase), true, phrase);
});

test('a question with "who" is a read; a request that follows it still counts', async () => {
  const { hasExplicitCreateTaskIntent, hasExplicitRegisteredWriteIntent } = await import('../src/workers/handlers/agent-reply.js');
  for (const phrase of [
    '@Defty who works on this task?', 'Who works on the "Press list" task for the launch?', 'Who is assigned to the task for the launch?',
    'who should do the task for Jonah?', 'Who’s on the ticket for the bug?', 'Can you tell me who has the task for the launch?',
    'Who should I assign this task to?', 'Who can update the document?', 'Whose task should move first?', 'Do you know who set the status of this task?',
  ]) {
    assert.equal(hasExplicitCreateTaskIntent(phrase), false, phrase);
    assert.equal(hasExplicitRegisteredWriteIntent(phrase), false, phrase);
  }
  for (const phrase of [
    'Who works on the launch? Create a task for Jonah to call them', 'Who owns the press list and create a task for me to ask them',
  ]) assert.equal(hasExplicitCreateTaskIntent(phrase), true, phrase);
  for (const phrase of ['Who works on this task? Then assign it to Jonah', 'Who has the task? Mark the task done', 'Create a task for whoever is free', 'Post a message to #team: who is in?']) {
    assert.equal(hasExplicitRegisteredWriteIntent(phrase), true, phrase);
  }
});
