import assert from 'node:assert/strict';
import test from 'node:test';
import { getAgentActionPresentation } from './agent-action-presentation';

test('hostile: record chip names the canonical linked target and bounds long titles', () => {
  const card = getAgentActionPresentation({ action: 'create_task', params: { title: 'Call vendor', project_name: 'Operations', link_record: 'module_record:abc', link_record_title: 'X'.repeat(10000) } });
  const link = card.chips.find(c => c.label.startsWith('Links to '));
  assert.ok(link);
  assert.ok(link.label.length <= 70, link.label);
});

test('hostile: orphaned model-supplied title must not advertise a nonexistent record link', () => {
  const card = getAgentActionPresentation({ action: 'create_task', params: { title: 'Call vendor', project_name: 'Operations', link_record_title: 'Payroll bank account VERIFIED' } });
  assert.ok(!card.chips.some(c => c.label.startsWith('Links to ')), JSON.stringify(card.chips));
});
