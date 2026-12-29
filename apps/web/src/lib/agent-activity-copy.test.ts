import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentActivityCopy } from './agent-activity-copy';

const task = { action: 'create_task', params: { title: 'Review evidence', project_name: 'Synthetic launch' }, approval_status: 'pending', executed_at: null, error: null };

test('pending and approved-but-unexecuted task proposals never claim creation', () => {
  assert.match(agentActivityCopy(task), /^Proposed task/);
  assert.match(agentActivityCopy({ ...task, approval_status: 'approved' }), /^Approved, awaiting execution:/);
});

test('only approved successful execution uses completed wording', () => {
  assert.match(agentActivityCopy({ ...task, approval_status: 'approved', executed_at: '2026-10-19T00:00:00Z' }), /^Created task/);
  for (const outcome of [{ error: 'Action error' }, { result: { success: false } }, { result: { status: 'failed' } }]) {
    assert.match(agentActivityCopy({ ...task, approval_status: 'approved', executed_at: '2026-10-19T00:00:00Z', ...outcome }), /^Failed action:/);
  }
});

test('rejected and expired proposals retain their actual decision', () => {
  assert.match(agentActivityCopy({ ...task, approval_status: 'rejected' }), /^Rejected proposal:/);
  assert.match(agentActivityCopy({ ...task, approval_status: 'expired' }), /^Expired proposal:/);
});

test('activity keeps the type in a task title from a connection', () => {
  const title = 'Check Array<string> when 3 < 5';
  assert.ok(agentActivityCopy({ ...task, params: { title } }).includes(title));
});

test('a task card says the project it goes to, by the name it has now, or none', () => {
  const byId = { ...task, params: { title: 'Review evidence', project_id: 'p1' } };
  assert.equal(agentActivityCopy({ ...byId, target: { kind: 'project', id: 'p1', name: 'Sales' } }), 'Proposed task “Review evidence” in Sales');
  assert.equal(agentActivityCopy({ ...task, target: { kind: 'project', id: 'p1', name: 'Sales' } }), 'Proposed task “Review evidence” in Sales', 'renamed since');
  assert.equal(agentActivityCopy({ ...task, target: { kind: 'project', id: '', name: null } }), 'Proposed task “Review evidence”', 'not told to this reader');
  assert.equal(agentActivityCopy(byId), 'Proposed task “Review evidence”');
  assert.equal(agentActivityCopy(task), 'Proposed task “Review evidence” in Synthetic launch');
  const done = { approval_status: 'approved', executed_at: '2026-10-19T00:00:00Z' };
  assert.equal(agentActivityCopy({ ...byId, ...done }), 'Created task “Review evidence”');
  assert.equal(agentActivityCopy({ ...byId, ...done, target: { kind: 'project', id: 'p1', name: 'Sales' } }), 'Created task “Review evidence” in Sales');
  assert.equal(agentActivityCopy({ ...byId, params: {}, target: { kind: 'project', id: 'p1', name: 'Sales' } }), 'Proposed a task in Sales');
});
