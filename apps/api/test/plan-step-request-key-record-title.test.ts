import assert from 'node:assert/strict';
import test from 'node:test';

import { planStepRequestKey } from '../src/lib/agent-plans.js';

// A reviewed plan step is resumed only when its input is unchanged. create_task's
// link_record_title is the linked record's current name, for the approval card:
// renaming the record while review is pending must not block the plan, but a
// different record (or any other input) must.

const step = (params: Record<string, unknown>) => planStepRequestKey('plan-1', 'step-1', 'create_task', {
  title: 'Call Acme Hosting about the renewal', project_name: 'Operations', link_record: 'module_record:rec-1', ...params,
});

test('renaming the linked record does not change a reviewed step', () => {
  assert.equal(step({ link_record_title: 'Acme Hosting' }), step({ link_record_title: 'Acme Hosting Ltd' }));
  assert.equal(step({ link_record_title: 'Acme Hosting' }), step({}));
});

test('another record, or another input, still changes it', () => {
  assert.notEqual(step({ link_record_title: 'Acme Hosting' }), step({ link_record: 'module_record:rec-2', link_record_title: 'Acme Hosting' }));
  assert.notEqual(step({}), step({ title: 'Call Acme Hosting today' }));
  assert.notEqual(step({}), planStepRequestKey('plan-1', 'step-1', 'update_task', { title: 'Call Acme Hosting about the renewal', project_name: 'Operations', link_record: 'module_record:rec-1' }));
});
