import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { APPROVAL_ALSO_LISTED_COPY, APPROVAL_BY_NOBODY_COPY, APPROVAL_BY_OTHERS_COPY, APPROVAL_CARD_COPIES, APPROVAL_CARD_COPY, nobodyApprovesCopy, normalizeApprovalSurfaceCopy, reconcileApprovalReplyText, refusedMoveCopy, sameAnswerAgain, withoutProposalClaims } from '../src/lib/agent-approval-copy.js';
import { TASK_STATUSES } from '../src/lib/task-priority.js';

test('a status refused for a task as it is, alone or among several, is not offered for another approval', () => {
  assert.equal(sameAnswerAgain('update_task_status', 'Invalid status transition from cancelled to done. Allowed: todo'), true);
  assert.equal(sameAnswerAgain('close_task', refusedMoveCopy('done')), true);
  assert.equal(sameAnswerAgain('bulk_update_tasks', 'INVALID_STATUS_TRANSITION: Cannot move every selected task to done'), true);
  assert.equal(sameAnswerAgain('bulk_update_tasks', 'Task not found: HALL-9'), true);
  assert.equal(sameAnswerAgain('bulk_update_tasks', 'TASK_NOT_FOUND: One or more tasks were not found or are not accessible'), true);
  assert.equal(sameAnswerAgain('bulk_update_tasks', 'The database is busy'), false);
  assert.equal(sameAnswerAgain('create_task', 'Task not found'), false);
  assert.equal(sameAnswerAgain('workspace_plan_import', 'Project prefix NEW is no longer available'), true);
  assert.equal(sameAnswerAgain('workspace_plan_import', "Project name 'New one' is no longer available. Prepare the plan again"), true);
  assert.equal(sameAnswerAgain('workspace_plan_import', 'One or more assignees are no longer active in this workspace'), false);
});

test('a refused move names the status that was asked for, or says that there is none', () => {
  for (const status of TASK_STATUSES) assert.match(refusedMoveCopy(status), new RegExp(`^This task can’t go to “${status === 'todo' ? 'to do' : status.replace('_', ' ')}” from the status it has now\\.`));
  for (const none of ['finished', '', null, 7, undefined]) assert.equal(refusedMoveCopy(none), 'The status that was asked for does not exist. Nothing was changed.');
});

test('terminal approval copy removes the live awaits-approval paraphrase', () => {
  const context = 'I have prepared a task titled "QA — approval status reconciliation" in the Northstar Launch project, assigned to you.';
  const outcome = 'Done - Created NTH-37: QA — approval status reconciliation.';
  assert.equal(
    reconcileApprovalReplyText(`${context} It awaits your approval before creation.`, outcome),
    `${context}\n\n${outcome}`,
  );
});
test('terminal approval copy keeps grounding and replaces the known pending claim', () => {
  const proposal = 'The playbook is [Northstar](/knowledge/playbook).\n\nI have drafted a task. This is pending your approval before creation.\n\nUse the approval card below this message to approve or dismiss it. It is also mirrored in Inbox under Needs you.';
  const result = reconcileApprovalReplyText(proposal, 'Done - Created NTH-33.');
  assert.match(result, /\[Northstar\]\(\/knowledge\/playbook\)/);
  assert.match(result, /Done - Created NTH-33/);
  assert.doesNotMatch(result, /pending your approval|approve or dismiss/);
});
test('failed or rejected outcomes never claim execution succeeded; unrelated facts remain', () => {
  for (const outcome of ['Rejected 1 proposed action.', 'Failed to create the task.']) {
    const result = reconcileApprovalReplyText('The approval policy is conservative. Queued the **create task** action for your approval — confirm the card above to proceed.', outcome);
    assert.match(result, /approval policy is conservative/);
    assert.ok(result.includes(outcome));
    assert.doesNotMatch(result, /confirm the card above/);
  }
});

test('approval dependency sentences reconcile across wording and terminal outcomes', () => {
  const context = 'The source is [Northstar](https://example.com/playbook). The approval policy is conservative.';
  for (const pending of [
    'The task is awaiting approval.',
    'Your approval is required to create it.',
    'I need approval to proceed.',
    'I will create it once you approve.',
    'Please confirm the proposal to proceed.',
    'Queued 2 actions for your approval (create task, assign task) — confirm the cards above to proceed.',
  ]) {
    for (const outcome of ['Done - Created NTH-37.', 'Rejected 1 proposed action.', 'Failed to create the task.']) {
      assert.equal(reconcileApprovalReplyText(`${context}\n\n${pending}`, outcome), `${context}\n\n${outcome}`);
    }
  }
});

test('non-action approval context and citations survive reconciliation', () => {
  const context = 'The task is titled "QA — approval status reconciliation". Read [Approval requirements](https://example.com/approval-policy). The approval policy is conservative. Email requires approval for every send. The policy requires approval.';
  const outcome = 'Rejected 1 proposed action.';
  assert.equal(reconcileApprovalReplyText(context, outcome), `${context}\n\n${outcome}`);
});

// The sentence is removed by an exact match, and stored replies keep the words they were written with.
for (const [when, sentence] of [
  ['today', 'Use the approval card below this message to approve or dismiss it. It is also mirrored in Notifications under Needs you.'],
  ['before 170', 'Use the approval card below this message to approve or dismiss it. It is also mirrored in Inbox under Needs you.'],
  ['today, after a card was already mentioned', 'It is also mirrored in Notifications under Needs you.'],
  ['before 170, after a card was already mentioned', 'It is also mirrored in Inbox under Needs you.'],
] as const) {
  test(`the approval card sentence Defty writes (${when}) goes once the approval is settled`, () => {
    assert.ok(APPROVAL_CARD_COPIES.includes(sentence));
    const facts = 'I drafted the launch note for #launch.';
    assert.equal(reconcileApprovalReplyText(`${facts}\n\n${sentence}`, 'Done - Posted in #launch.'), `${facts}\n\nDone - Posted in #launch.`);
  });
}

test('Defty names the list Notifications', () => {
  assert.match(APPROVAL_CARD_COPY, /Notifications under Needs you/);
  assert.doesNotMatch(APPROVAL_CARD_COPY, /Inbox/);
});

// Defty writes the place from its instructions, so its own sentence is what has to be recognised.
test('Defty is told one name for the place, and its sentence about it becomes the one about the card', () => {
  const told = readFileSync(new URL('../src/lib/agent-runner.ts', import.meta.url), 'utf8');
  assert.equal(told.match(/Notifications, under Needs you/g)?.length, 2);
  assert.doesNotMatch(told, /Inbox under|Approvals tab/);

  for (const place of ['Notifications, under Needs you', 'Notifications under Needs you', 'Inbox under the Approvals tab', 'Inbox under the "Approvals" tab']) {
    const sent = normalizeApprovalSurfaceCopy(`The task is ready. Please check your ${place} to approve or reject this task creation.`);
    assert.equal(sent, `The task is ready. ${APPROVAL_CARD_COPY}`, place);
    const also = normalizeApprovalSurfaceCopy(`You'll see an Approve/Reject button here to finalize it. You can also manage this in your ${place}.`);
    assert.equal(also, `You'll see an Approve/Reject button here to finalize it. ${APPROVAL_ALSO_LISTED_COPY}`, place);
  }
  const asTold = 'I drafted the task. An Approve/Reject card will appear inline on this message, and it is also listed in your Notifications, under Needs you.';
  assert.equal(normalizeApprovalSurfaceCopy(asTold), asTold, 'said once');
  assert.equal(normalizeApprovalSurfaceCopy(asTold.replace('Notifications, under Needs you', 'Inbox under the Approvals tab')), asTold);
  assert.equal(reconcileApprovalReplyText(asTold, 'Done.'), 'I drafted the task.\n\nDone.', 'and gone once it is decided');
});

test('a guest is told who approves, and never pointed to a card', () => {
  for (const told of [
    'I drafted a message for #harbour. Use the approval card below this message to approve or dismiss it.',
    'I drafted a message for #harbour. Please check your Notifications under Needs you to approve or reject it.',
    'I drafted a message for #harbour. It is waiting for your approval. The card will appear below.',
    'I drafted a message for #harbour. Once you approve it, it is posted.',
  ]) assert.equal(normalizeApprovalSurfaceCopy(told, true), `I drafted a message for #harbour.\n\n${APPROVAL_BY_OTHERS_COPY}`);
  const plain = 'I drafted a task to print the business card for Lina.';
  assert.equal(normalizeApprovalSurfaceCopy(plain, true), `${plain}\n\n${APPROVAL_BY_OTHERS_COPY}`);
  assert.equal(reconcileApprovalReplyText(normalizeApprovalSurfaceCopy(plain, true), 'Done.'), `${plain}\n\nDone.`, 'gone once it is decided');
});

test('who has to approve is said once, also when Defty wrote it', () => {
  const plain = 'I drafted a task to print the business card for Lina.';
  for (const said of [
    'An owner or admin has to approve it.',
    'An owner or admin of the workspace has to approve it first.',
    'An owner or an admin must approve this before it is created.',
    'It needs approval from an owner or admin.',
    'It has to be approved by an admin or owner of this workspace.',
    APPROVAL_BY_OTHERS_COPY,
  ]) assert.equal(normalizeApprovalSurfaceCopy(`${plain} ${said}`, true), `${plain}\n\n${APPROVAL_BY_OTHERS_COPY}`, said);
  assert.equal(normalizeApprovalSurfaceCopy('I drafted the task, and an owner or admin has to approve it.', true), `I drafted the task.\n\n${APPROVAL_BY_OTHERS_COPY}`);
  // A sentence that says more stays.
  const more = 'An owner or admin has to approve new members, says the handbook.';
  assert.equal(normalizeApprovalSurfaceCopy(more, true), `${more}\n\n${APPROVAL_BY_OTHERS_COPY}`);
});

test('where nobody can approve, the reply names no draft, card or approval, and keeps the rest', () => {
  const facts = 'The harbour room was created in May. Lina drafted its rules.';
  for (const said of [
    'I drafted a message for #harbour.', "I've queued it for an owner or admin.", 'The message has been drafted. An owner or admin has to approve it first.',
    'Use the approval card below this message to approve or dismiss it.', APPROVAL_BY_NOBODY_COPY,
  ]) assert.equal(nobodyApprovesCopy(`${facts} ${said}`), `${facts}\n\n${APPROVAL_BY_NOBODY_COPY}`, said);
  assert.equal(nobodyApprovesCopy(''), APPROVAL_BY_NOBODY_COPY);
});

test('where nobody can approve, no sentence says that something was prepared, sent, waits or will be approved', () => {
  const facts = 'The harbour room was created in May.';
  for (const said of [
    'I have already drafted the message.', 'I’ve just now prepared it.', 'I went ahead and created the task.', 'I sent the request to an admin.', 'I have added the task.',
    'I let an admin know about it.', 'I will forward it to an owner.', 'I am sending the message now.', 'It is waiting for an admin to approve it.', 'Your request is pending review.',
    'It is waiting for approval.', 'The message has been sent to an admin.', 'The request was already submitted.', 'The task is created.', 'The draft is ready.', 'It’s been queued.',
    'An admin will review it soon.', 'Somebody will approve your request.', 'It will be posted once an admin approves it.', 'It will be approved shortly.', 'The new launch task has been created.',
    'It has been scheduled.', 'The task was assigned to Ana.', 'Drafted for approval: create "Print the card".', 'Done.', 'The reminder was created for 5 pm on Monday.', 'It is waiting for Ana, an admin, to approve it.',
  ]) {
    assert.equal(nobodyApprovesCopy(`${facts} ${said}`), `${facts}\n\n${APPROVAL_BY_NOBODY_COPY}`, said);
    assert.equal(nobodyApprovesCopy(`${said} ${facts}\n${said} ${said}`), `${facts}\n\n${APPROVAL_BY_NOBODY_COPY}`, `every time: ${said}`);
  }
});

test('where nobody can approve, what others did stays', () => {
  for (const fact of [
    'The task was created by Ana on Monday.', 'The task was created on Monday.', 'The task was created on 12 May.', 'The document was created in 2025.', 'Ana sent the message to the harbour room.', 'The message was sent to the team room last week.',
    'The request was submitted by Lina.', 'The task is waiting for Ana to approve it.', 'Lina drafted the rules and an admin approved them in May.', 'I found three open tasks.',
    'An owner or admin has to approve new members, says the handbook.', 'The board paid it after the council approved the budget.', 'The task will be done on Friday.',
    'This room is for everybody.', 'The document needs two more paragraphs.', 'The tasks are assigned to you: HAR-1 and HAR-2.', 'Your event is scheduled for Monday at 10.', 'I read the plan: the task was created three days ago.',
  ]) {
    assert.equal(nobodyApprovesCopy(fact), `${fact}\n\n${APPROVAL_BY_NOBODY_COPY}`, fact);
    assert.equal(nobodyApprovesCopy(`What I found:\n${fact}`), `What I found:\n${fact}\n\n${APPROVAL_BY_NOBODY_COPY}`, `on a line of its own: ${fact}`);
  }
});

test('beside a document change, what is said of that change stays', () => {
  const change = 'I suggested the change to the document. The change is prepared for you to look at.';
  assert.equal(withoutProposalClaims(`${change} I drafted the message. ${APPROVAL_BY_NOBODY_COPY} I sent the change to an admin.`, true), change);
  assert.equal(withoutProposalClaims('I drafted the message and prepared the change.', true), '');
});

test('a long answer is read at once', () => {
  const told = ['', 'It was sent ', 'done', 'ok and an owner or admin has to approve it', 'An owner or admin has to approve it before ', 'ok and an owner or admin has to approve it before ', 'owners will approve', 'Check your Inbox '];
  for (const part of ['I already ', 'it is waiting ', 'the a ', 'once you ', 'for ', 'the task ', 'an admin will ', 'reply ', 'ly ', ' ', '\n', '\t ', '1', 'a', ', ']) {
    for (const start of told) for (const end of ['', '?', '!x', 'x']) {
      const text = `${start}${part.repeat(Math.ceil(16000 / part.length))}${end}`;
      const from = performance.now();
      nobodyApprovesCopy(text);
      normalizeApprovalSurfaceCopy(text, true);
      const took = performance.now() - from;
      assert.ok(took < 1500, `${JSON.stringify([start, part, end])}: ${took} ms`);
    }
  }
});

test('a long run of blanks holds nothing up, and the sentence about the list is still found', () => {
  for (const blank of [' ', '\n', '\t', '. ']) {
    const text = `Done.${blank.repeat(Math.ceil(100_000 / blank.length))}x`;
    const from = performance.now();
    normalizeApprovalSurfaceCopy(text, true);
    normalizeApprovalSurfaceCopy(text);
    nobodyApprovesCopy(text);
    const took = performance.now() - from;
    assert.ok(took < 3000, `${JSON.stringify(blank)}: ${took} ms`);
  }
  for (const between of [' ', '  ', '\n', '\n\n', '\r\n', '\t']) {
    for (const said of ['You can also find it in Inbox, under Approvals.', 'It is also listed in your Notifications, under Needs you.']) {
      const copy = normalizeApprovalSurfaceCopy(`I drafted the task.${between}${said}`);
      assert.ok(!copy.includes(said), JSON.stringify([between, said]));
      assert.ok(copy.includes(APPROVAL_ALSO_LISTED_COPY), JSON.stringify([between, said]));
    }
  }
});

test('a decided proposal: a long text holds nothing up, and which sentences go is what the three patterns said before', () => {
  for (const part of ['approval ', 'once ', 'approve ', 'card ', 'needs ', 'policy ', 'once\n']) for (const end of ['', 'x', 'approval']) {
    const from = performance.now();
    reconcileApprovalReplyText(`${part.repeat(Math.ceil(100_000 / part.length))}${end}`, 'Done.');
    const took = performance.now() - from;
    assert.ok(took < 1500, `${JSON.stringify([part, end])}: ${took} ms`);
  }
  const before = [
    /\b(?:await(?:s|ing)?|pending|wait(?:s|ing)?|require(?:s|d)?|need(?:s|ed)?|queue(?:s|d)?)\b[^\n]*\bapproval\b|\bapproval\b[^\n]*\b(?:pending|required|needed)\b/iu,
    /\b(?:before|after|once|when|until)\b[^\n]*\b(?:approval|approve)\b|\b(?:approval|approve)\b[^\n]*\b(?:before|to proceed)\b/iu,
    /\b(?:approve|dismiss|confirm)\b[^\n]*\b(?:card|proposal|action)\b|\b(?:card|proposal|action)\b[^\n]*\b(?:approve|dismiss|confirm)\b/iu,
  ];
  const words = ['awaits', 'Pending', 'needs', 'queued', 'approval', 'Approval', 'approve', 'approved', 'required', 'before', 'once', 'to proceed', 'dismiss', 'confirm', 'card', 'proposal', 'action', 'actions', 'the', 'task', 'Ana', 'unapproval', 'card-approve', 'wait,', '“approval”', 'é'];
  let state = 7;
  const next = (below: number) => { state = (state * 48271) % 2147483647; return state % below; };
  let gone = 0;
  for (let i = 0; i < 4000; i += 1) {
    const sentence = `T ${Array.from({ length: 1 + next(5) }, () => words[next(words.length)]).join(next(9) === 0 ? '\u00a0' : ' ')}`;
    const goes = before.some((pattern) => pattern.test(sentence));
    gone += Number(goes);
    assert.equal(reconcileApprovalReplyText(sentence, 'Done.'), goes ? 'Done.' : `${sentence.trim()}\n\nDone.`, sentence);
  }
  assert.ok(gone > 500 && gone < 3500, `${gone} of 4000`);
});
