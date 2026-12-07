import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModuleCollection } from './modules';
import {
  describeModuleStatusRule,
  moduleStatusRuleAssignees,
  moduleStatusRuleCreatePayload,
  moduleStatusRuleFieldLabels,
  moduleStatusRuleFields,
  normalizeModuleStatusRules,
} from './module-status-rules';
import { normalizeTaskModuleRecordLinks } from './module-task-links';

const field = (key: string, label: string, type: string, options: { value: string; label: string }[] = []) => ({
  key, label, type, required: false, description: null, options, multiple: false,
  targetCollection: null, targetModuleId: null, targetResourceType: null,
});

const collection = {
  key: 'deals',
  name: 'Deals',
  fields: [
    field('name', 'Name', 'text'),
    field('stage', 'Stage', 'single_select', [{ value: 'lead', label: 'Lead' }, { value: 'won', label: 'Won' }]),
    field('deal_owner', 'Deal owner', 'member'),
    field('closed_on', 'Closed on', 'date'),
    field('closed_at', 'Closed at', 'datetime'),
  ],
} as unknown as ModuleCollection;

const row = {
  id: 'rule-1',
  collection_key: 'deals',
  trigger_field_key: 'stage',
  to_value: 'won',
  action: 'assign_to',
  target_field_key: 'deal_owner',
  assignee_user_id: 'user-1',
  assignee_name: 'Dev Assignee',
  only_if_empty: false,
  is_enabled: true,
  problem: null,
};

test('rules are read strictly and described in the app\'s own words', () => {
  const rules = normalizeModuleStatusRules({ rules: [
    row,
    { ...row, id: 'rule-2', action: 'set_date_today', target_field_key: 'closed_on', assignee_user_id: null, assignee_name: null, only_if_empty: true },
    { ...row, id: 'rule-3', action: 'set_date_today', target_field_key: 'closed_at', assignee_user_id: null, assignee_name: null },
    { ...row, id: 'rule-4', assignee_user_id: null, assignee_name: null, is_enabled: false, problem: 'The person this rule assigned is no longer a member' },
    { ...row, id: 'rule-5', action: 'delete_record' },
    { ...row, id: '' },
    'nonsense',
  ] });
  assert.deepEqual(rules.map((rule) => rule.id), ['rule-1', 'rule-2', 'rule-3', 'rule-4']);
  assert.deepEqual(rules.map((rule) => describeModuleStatusRule(rule, collection)), [
    'When Stage becomes Won, set Deal owner to Dev Assignee.',
    'When Stage becomes Won, set Closed on to the current date, only if it is empty.',
    'When Stage becomes Won, set Closed at to the current date and time.',
    'When Stage becomes Won, set Deal owner to a person who has left.',
  ]);
  assert.equal(rules[3]!.isEnabled, false);
  assert.match(rules[3]!.problem ?? '', /no longer a member/);
  assert.deepEqual(normalizeModuleStatusRules(null), []);
  // A field the app no longer has falls back to its key.
  assert.equal(
    describeModuleStatusRule({ ...rules[0]!, triggerFieldKey: 'phase', toValue: 'shipped' }, collection),
    'When phase becomes shipped, set Deal owner to Dev Assignee.',
  );
});

test('only active people who are not guests can be picked as the person to assign', () => {
  const people = moduleStatusRuleAssignees({ members: [
    { id: 'u-member', name: 'Cleo Member', kind: 'human', role: 'member', is_active: true, lifecycle_status: 'active' },
    { id: 'u-owner', name: 'Asha Owner', kind: 'human', role: 'owner', is_active: true },
    { id: 'u-guest', name: 'Finn Guest', kind: 'human', role: 'guest', is_active: true },
    { id: 'u-agent', name: 'Helper', kind: 'agent', role: 'member', is_active: true },
    { id: 'u-system', name: 'Defty', kind: 'system', role: 'member', is_active: true },
    { id: 'u-gone', name: 'Edda Leaver', kind: 'human', role: 'member', is_active: false, lifecycle_status: 'inactive' },
    { id: 'u-norole', name: 'No Role', kind: 'human' },
    { name: 'No id', kind: 'human', role: 'member' },
  ] });
  assert.deepEqual(people, [{ id: 'u-owner', name: 'Asha Owner' }, { id: 'u-member', name: 'Cleo Member' }]);
  assert.deepEqual(moduleStatusRuleAssignees('nonsense'), []);
});

test('the form offers only fields a rule can use and sends only what it chose', () => {
  const fields = moduleStatusRuleFields(collection);
  assert.deepEqual(fields.triggers.map((item) => item.key), ['stage']);
  assert.deepEqual(fields.people.map((item) => item.key), ['deal_owner']);
  assert.deepEqual(fields.dates.map((item) => item.key), ['closed_on', 'closed_at']);

  const draft = { triggerFieldKey: 'stage', toValue: 'won', action: 'assign_to' as const, targetFieldKey: 'deal_owner', assigneeUserId: 'u-member', onlyIfEmpty: false };
  assert.deepEqual(moduleStatusRuleCreatePayload('deals', draft), { payload: {
    collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'assign_to',
    target_field_key: 'deal_owner', assignee_user_id: 'u-member', only_if_empty: false,
  } });
  // A date rule never carries a person, even if one was picked earlier.
  assert.deepEqual(moduleStatusRuleCreatePayload('deals', { ...draft, action: 'set_date_today', targetFieldKey: 'closed_on', onlyIfEmpty: true }), { payload: {
    collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'set_date_today',
    target_field_key: 'closed_on', only_if_empty: true,
  } });
  assert.deepEqual(moduleStatusRuleCreatePayload('deals', { ...draft, toValue: '' }), { error: 'Choose the status that starts this rule.' });
  assert.deepEqual(moduleStatusRuleCreatePayload('deals', { ...draft, targetFieldKey: '' }), { error: 'Choose the field this rule fills in.' });
  assert.deepEqual(moduleStatusRuleCreatePayload('deals', { ...draft, assigneeUserId: '' }), { error: 'Choose the person this rule assigns.' });
});

test('record history names the fields a rule set', () => {
  const label = (key: string) => ({ closed_on: 'Closed on', deal_owner: 'Deal owner' }[key] ?? key);
  assert.deepEqual(moduleStatusRuleFieldLabels({ status_rule_fields: ['closed_on', 'deal_owner', 7] }, label), ['Closed on', 'Deal owner']);
  assert.deepEqual(moduleStatusRuleFieldLabels({ changed_fields: ['stage'] }, label), []);
  assert.deepEqual(moduleStatusRuleFieldLabels({ status_rule_fields: 'closed_on' }, label), []);
});

test('a task-side app row carries the record status only when it is complete', () => {
  const link = {
    edge_id: 'edge-1',
    resource_id: 'module_record:record-1',
    record_id: 'record-1',
    module_slug: 'pipeline',
    module_name: 'Sales pipeline',
    collection_key: 'deals',
    collection_name: 'Deals',
    title: 'Harbour contract',
    url: '/modules/pipeline/deals/record-1',
    created_at: '2026-08-18T10:00:00.000Z',
  };
  const links = normalizeTaskModuleRecordLinks({ links: [
    { ...link, status: { field_name: 'Stage', value: 'won', label: 'Won' } },
    { ...link, edge_id: 'edge-2', status: null },
    { ...link, edge_id: 'edge-3' },
    { ...link, edge_id: 'edge-4', status: { field_name: 'Stage', value: 'won' } },
    { ...link, edge_id: 'edge-5', status: 'won' },
  ] });
  assert.deepEqual(links.map((item) => item.status), [
    { fieldName: 'Stage', value: 'won', label: 'Won' }, null, null, null, null,
  ]);
});
