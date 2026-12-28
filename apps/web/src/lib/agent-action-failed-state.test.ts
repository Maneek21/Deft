// Lane W2-a2 — E04: an approved action whose execution failed renders as
// failed (with its error), never as a green "done", on every surface that
// renders the shared approval card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  getAgentActionDisplayStatus,
  getApprovalMutationStatus,
  retryableApprovalMessage,
} from './agent-action-presentation';
import { actionFromApproval } from './approval-action';

test('E04: an approved native action with an error is shown as failed', () => {
  assert.equal(getAgentActionDisplayStatus({
    action: 'create_note', approval_status: 'approved', error: 'Note could not be saved',
  }), 'failed');
  assert.equal(getAgentActionDisplayStatus({ action: 'create_note', approval_status: 'approved', error: null }), 'approved');
  assert.equal(getAgentActionDisplayStatus({ action: 'create_note', approval_status: 'approved', error: '  ' }), 'approved');
});

test('E04: a claimed approval that is still running is shown as executing', () => {
  assert.equal(getAgentActionDisplayStatus({
    action: 'create_task', approval_status: 'approved', result: { lifecycle_state: 'executing' },
  }), 'executing');
});

test('E04: pending and rejected rows keep their status even with an error recorded', () => {
  assert.equal(getAgentActionDisplayStatus({ action: 'create_task', approval_status: 'pending', error: 'retry me' }), 'pending');
  assert.equal(getAgentActionDisplayStatus({ action: 'create_task', approval_status: 'rejected', error: 'reason' }), 'rejected');
});

test('E04: App Run actions keep their own run-state presentation', () => {
  assert.equal(getAgentActionDisplayStatus({
    action: 'app_run_invoke', approval_status: 'approved', error: 'provider failed',
  }), 'approved');
});

test('E04: approve answers map failed and executing instead of defaulting to approved', () => {
  assert.equal(getApprovalMutationStatus({ status: 'failed', error: 'x' }, 'approved'), 'failed');
  assert.equal(getApprovalMutationStatus({ status: 'executing' }, 'approved'), 'executing');
  assert.equal(getApprovalMutationStatus({ status: 'approved', success: false }, 'approved'), 'failed');
  assert.equal(getApprovalMutationStatus({ status: 'approved' }, 'approved'), 'approved');
  assert.equal(getApprovalMutationStatus({ status: 'rejected' }, 'approved'), 'rejected');
  assert.equal(getApprovalMutationStatus(undefined, 'rejected'), 'rejected');
});

test('Fix 5: a retryable approve failure gives a plain message and is not shown as approved or failed', () => {
  const answer = { status: 'pending', retryable: true, message: 'approved, but it did not complete', error: 'Project not found' };
  const message = retryableApprovalMessage(answer);
  assert.ok(message);
  assert.match(message, /still waiting for approval/);
  assert.match(message, /Project not found/);
  const noUse = retryableApprovalMessage({ ...answer, approve_again: false, error: 'Invalid status transition from done to done.' });
  assert.match(noUse!, /approving it again will not change that\. You can dismiss it\. Reason: Invalid status transition/);
  assert.doesNotMatch(noUse!, /you can approve it again/);
  assert.match(retryableApprovalMessage({ ...answer, error: 'INVALID_STATUS_TRANSITION: Cannot move every selected task to done' })!, /Reason: Cannot move every selected task to done$/);
  assert.equal(retryableApprovalMessage({ status: 'failed', error: 'x' }), null);
  assert.equal(retryableApprovalMessage({ status: 'pending' }), null);
  assert.equal(retryableApprovalMessage(undefined), null);
  const card = readFileSync(new URL('../components/agent-action-card.tsx', import.meta.url), 'utf8');
  assert.match(card, /const retryMessage = retryableApprovalMessage\(result\);/);
});

test('E04: the card derives its server status from the shared display status', () => {
  const card = readFileSync(new URL('../components/agent-action-card.tsx', import.meta.url), 'utf8');
  assert.match(card, /const serverStatus = getAgentActionDisplayStatus\(action\);/);
  assert.match(card, /getApprovalMutationStatus\(result, asked\);[\s\S]*settle\(result, 'approved'\)/);
});

test('E04: inbox and Needs-you hydration pass the execution outcome to the card', () => {
  for (const path of ['../app/(app)/inbox/page.tsx', '../components/notification-panel.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /const action: AgentAction = actionFromApproval\(item\);/, path);
  }
  // Both build the card in one place, which keeps the outcome (170).
  const outcome = { error: 'It did not complete', approval_status: 'approved', result: { task_id: 't1' } };
  const action = actionFromApproval({ id: 'item', created_at: 'now', approval: { id: 'a', action: 'create_task', params: {}, ...outcome } });
  assert.deepEqual({ error: action.error, approval_status: action.approval_status, result: action.result }, outcome);
});
