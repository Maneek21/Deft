import assert from 'node:assert/strict';
import test from 'node:test';
import { canWriteWorkflowRules, workflowRulesReadOnlyReason, WORKFLOW_RULES_READ_ONLY_REASON } from './workflow-rules-access';

// Lane SECFIX: a task rule acts on every task in the workspace, so only an
// owner or admin creates, changes or deletes one (the API refuses everyone
// else: routes/workflows.ts). The Task rules page offers its write controls by
// the same rule, and tells a member or a guest why they see none.

test('only an owner or admin is offered the task rule write controls', () => {
  assert.equal(canWriteWorkflowRules('owner'), true);
  assert.equal(canWriteWorkflowRules('admin'), true);
  for (const role of ['member', 'guest', 'agent', 'Owner', 'ADMIN', '', null, undefined]) {
    assert.equal(canWriteWorkflowRules(role), false, `role ${JSON.stringify(role)}`);
  }
});

test('a member and a guest read who can change the rules; an owner and an admin are told nothing', () => {
  assert.equal(WORKFLOW_RULES_READ_ONLY_REASON, 'Only workspace owners and admins can create, change or delete task rules.');
  assert.equal(workflowRulesReadOnlyReason('member'), WORKFLOW_RULES_READ_ONLY_REASON);
  assert.equal(workflowRulesReadOnlyReason('guest'), WORKFLOW_RULES_READ_ONLY_REASON);
  assert.equal(workflowRulesReadOnlyReason('owner'), null);
  assert.equal(workflowRulesReadOnlyReason('admin'), null);
});

test('nothing is said while the role is not known yet', () => {
  for (const role of [undefined, null, '']) {
    assert.equal(canWriteWorkflowRules(role), false);
    assert.equal(workflowRulesReadOnlyReason(role), null, `role ${JSON.stringify(role)}`);
  }
});
