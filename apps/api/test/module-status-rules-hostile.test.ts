import test from 'node:test';
import assert from 'node:assert/strict';
import { applyModuleStatusRules, type ModuleStatusRuleRow } from '../src/lib/module-status-rules.js';
import { parseSupportedDeftModuleManifest } from '@deft/shared/modules';

const manifest = parseSupportedDeftModuleManifest({ schema_version: '1', id: 'test.hostile.rules', slug: 'hostile-rules', name: 'Rules', version: '1.0.0', collections: [{
  key: 'items', name: 'Items', fields: [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'state', label: 'State', type: 'single_select', options: [{ value: 'done', label: 'Done' }] },
    { key: 'owner', label: 'Owner', type: 'member' }, { key: 'day', label: 'Day', type: 'date' },
  ], search: { title_field: 'name', fields: ['name'] }, views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }],
}] });
const rule = { id: 'r', collection_key: 'items', trigger_field_key: 'state', to_value: 'done', action: 'assign_to', target_field_key: 'owner', assignee_user_id: 'eligible', is_enabled: true, is_deleted: false, only_if_empty: false } as ModuleStatusRuleRow;
function run(overrides: Record<string, unknown> = {}) {
  return applyModuleStatusRules({ manifest, rules: [rule], before: { state: 'open', owner: 'old' }, merged: { state: 'done' }, explicitFields: new Set(['state', 'owner']), eligibleAssignees: new Set(['eligible']), today: '2026-12-08', now: '2026-12-08T00:00:00Z', ...overrides });
}
test('explicit unset, null and empty values always win over a rule', () => {
  for (const merged of [{ state: 'done' }, { state: 'done', owner: null }, { state: 'done', owner: '' }]) {
    const result = run({ merged });
    assert.deepEqual(result.data, merged);
    assert.deepEqual(result.ruleFields, []);
    assert.equal(result.outcomes[0]!.reason, 'explicit_value');
  }
});
test('unset status never fires and stale rules cannot poison a valid update', () => {
  assert.deepEqual(run({ merged: {}, explicitFields: new Set(['state']) }).outcomes, []);
  for (const broken of [{ target_field_key: 'removed' }, { target_field_key: 'name' }, { assignee_user_id: null }]) {
    const result = run({ rules: [{ ...rule, ...broken }], explicitFields: new Set(['state']) });
    assert.deepEqual(result.data, { state: 'done' });
    assert.equal(result.outcomes[0]!.reason, 'rule_invalid');
  }
});
test('an ineligible earlier rule cannot block a later eligible rule for the same target', () => {
  const result = run({ rules: [{ ...rule, assignee_user_id: 'deactivated' }, { ...rule, id: 'r2' }], explicitFields: new Set(['state']) });
  assert.equal(result.data.owner, 'eligible');
  assert.deepEqual(result.outcomes.map(x => x.reason ?? x.outcome), ['assignee_not_eligible', 'applied']);
});

