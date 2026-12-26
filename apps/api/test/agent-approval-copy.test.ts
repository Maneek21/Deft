import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { APPROVAL_ALSO_LISTED_COPY, APPROVAL_BY_NOBODY_COPY, APPROVAL_BY_OTHERS_COPY, APPROVAL_CARD_COPIES, APPROVAL_CARD_COPY, nobodyApprovesCopy, normalizeApprovalSurfaceCopy, reconcileApprovalReplyText } from '../src/lib/agent-approval-copy.js';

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
    'Use the approval card below this message to approve or dismiss it.', 'Which project should it go in?', APPROVAL_BY_NOBODY_COPY,
  ]) assert.equal(nobodyApprovesCopy(`${facts} ${said}`), `${facts}\n\n${APPROVAL_BY_NOBODY_COPY}`, said);
  assert.equal(nobodyApprovesCopy(''), APPROVAL_BY_NOBODY_COPY);
});
