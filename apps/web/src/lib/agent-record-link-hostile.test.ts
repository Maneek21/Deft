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

for (const link_record of [undefined, null, '', '   ', 42, {}, []]) {
  test(`hostile round 2: title cannot create a link chip with invalid target ${JSON.stringify(link_record)}`, () => {
    const card = getAgentActionPresentation({ action: 'create_task', params: { title: 'Check renewal', project_name: 'Operations', link_record, link_record_title: 'Private Vendor' } });
    assert.ok(!card.chips.some(c => c.label.startsWith('Links to ')), JSON.stringify(card.chips));
  });
}

test('hostile round 2: markup record title becomes bounded text chip data', () => {
  const title = '<img src=x onerror=alert(1)> [Vendor](javascript:alert(1))';
  const card = getAgentActionPresentation({ action: 'create_task', params: { title: 'Check renewal', link_record: 'module_record:abc', link_record_title: title } });
  const label = card.chips.find(c => c.label.startsWith('Links to '))?.label;
  assert.ok(label?.includes('Vendor'), String(label));
  assert.ok(!label?.includes('<img') && !label?.includes('onerror'), String(label));
  assert.ok(label && label.length <= 70, String(label));
});
