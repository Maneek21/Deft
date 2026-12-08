import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSupportedDeftModuleManifest } from '@deft/shared/modules';
import { appStatusRulesEnabled } from '../src/lib/app-status-rules-flag.js';
import {
  applyModuleStatusRules,
  calendarDayInTimezone,
  ModuleStatusRuleCreateSchema,
  ModuleStatusRuleUpdateSchema,
  moduleStatusRuleProblem,
  type ModuleStatusRuleRow,
} from '../src/lib/module-status-rules.js';

// The rule logic on its own: no database, every fact passed in.

const manifest = parseSupportedDeftModuleManifest({
  schema_version: '1',
  id: 'test.deft.rules-unit',
  slug: 'rules-unit',
  version: '1.0.0',
  name: 'Rules unit',
  collections: [{
    key: 'deals',
    name: 'Deals',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'stage', label: 'Stage', type: 'single_select', options: [{ value: 'lead', label: 'Lead' }, { value: 'won', label: 'Won' }] },
      { key: 'health', label: 'Health', type: 'single_select', options: [{ value: 'good', label: 'Good' }, { value: 'bad', label: 'Bad' }] },
      { key: 'deal_owner', label: 'Deal owner', type: 'member' },
      { key: 'reviewers', label: 'Reviewers', type: 'member', multiple: true },
      { key: 'closed_on', label: 'Closed on', type: 'date' },
      { key: 'closed_at', label: 'Closed at', type: 'datetime' },
    ],
    search: { title_field: 'name', fields: ['name'] },
    views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }],
  }],
});

let sequence = 0;
function rule(overrides: Partial<ModuleStatusRuleRow>): ModuleStatusRuleRow {
  sequence += 1;
  return {
    id: `rule-${sequence}`,
    org_id: 'org-1',
    installation_id: 'install-1',
    collection_key: 'deals',
    trigger_field_key: 'stage',
    to_value: 'won',
    action: 'set_date_today',
    target_field_key: 'closed_on',
    assignee_user_id: null,
    only_if_empty: false,
    is_enabled: true,
    is_deleted: false,
    deleted_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as ModuleStatusRuleRow;
}

function run(rules: ModuleStatusRuleRow[], before: Record<string, unknown>, patch: Record<string, unknown>, eligible: string[] = ['user-1', 'user-2']) {
  return applyModuleStatusRules({
    manifest,
    rules,
    before,
    merged: { ...before, ...patch },
    explicitFields: new Set(Object.keys(patch)),
    eligibleAssignees: new Set(eligible),
    today: '2026-12-08',
    now: '2026-12-07T19:30:00.000Z',
  });
}

test('the switch is off in production unless it is set, and an explicit value always wins', () => {
  const saved = { flag: process.env.DEFT_APP_STATUS_RULES_ENABLED, env: process.env.NODE_ENV };
  const check = (flag: string | undefined, env: string, expected: boolean) => {
    if (flag === undefined) delete process.env.DEFT_APP_STATUS_RULES_ENABLED; else process.env.DEFT_APP_STATUS_RULES_ENABLED = flag;
    process.env.NODE_ENV = env;
    assert.equal(appStatusRulesEnabled(), expected, `${String(flag)} in ${env}`);
  };
  try {
    check(undefined, 'production', false);
    check('', 'production', false);
    check('yes', 'production', false);
    check('true', 'production', true);
    check(' TRUE ', 'production', true);
    check('1', 'production', true);
    check(undefined, 'development', true);
    check(undefined, 'test', true);
    check('false', 'development', false);
    check('0', 'test', false);
  } finally {
    if (saved.flag === undefined) delete process.env.DEFT_APP_STATUS_RULES_ENABLED; else process.env.DEFT_APP_STATUS_RULES_ENABLED = saved.flag;
    process.env.NODE_ENV = saved.env;
  }
});

test('a rule fires only when this update moves the status to its value', () => {
  const stamp = rule({});
  const base = { name: 'Harbour contract', stage: 'lead' };
  assert.deepEqual(run([stamp], base, { stage: 'won' }).data.closed_on, '2026-12-08');
  // Already there, a different value, another field, or the status untouched.
  assert.deepEqual(run([stamp], { ...base, stage: 'won' }, { stage: 'won' }).outcomes, []);
  assert.deepEqual(run([stamp], { ...base, stage: 'won' }, { stage: 'lead' }).outcomes, []);
  assert.deepEqual(run([stamp], base, { name: 'Renamed' }).outcomes, []);
  // Turned off or deleted.
  assert.deepEqual(run([rule({ is_enabled: false })], base, { stage: 'won' }).outcomes, []);
  assert.deepEqual(run([rule({ is_deleted: true })], base, { stage: 'won' }).outcomes, []);
  // The record that goes in is never changed in place.
  const before = { ...base };
  run([stamp], before, { stage: 'won' });
  assert.deepEqual(before, base);
});

test('rules do not chain, the first writer keeps a field, and a person\'s own value wins', () => {
  const base = { name: 'Quay renewal', stage: 'lead', health: 'bad' };
  // A rule's write to another status field never starts that field's rules.
  const chained = run([
    rule({ action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: 'user-1' }),
    rule({ trigger_field_key: 'deal_owner', to_value: 'user-1' }),
    rule({ trigger_field_key: 'health', to_value: 'good', target_field_key: 'closed_at' }),
  ], base, { stage: 'won' });
  assert.deepEqual(chained.ruleFields, ['deal_owner']);
  assert.equal(chained.data.closed_at, undefined);

  const first = rule({ action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: 'user-1' });
  const second = rule({ action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: 'user-2' });
  const both = run([first, second], base, { stage: 'won' });
  assert.equal(both.data.deal_owner, 'user-1');
  assert.deepEqual(both.outcomes.map((entry) => entry.reason ?? entry.outcome), ['applied', 'set_by_earlier_rule']);

  const explicit = run([first], base, { stage: 'won', deal_owner: 'user-2' });
  assert.equal(explicit.data.deal_owner, 'user-2');
  assert.deepEqual(explicit.outcomes.map((entry) => entry.reason), ['explicit_value']);
  assert.deepEqual(explicit.ruleFields, []);
});

test('assigning respects who is eligible, lists of people and only-if-empty', () => {
  const base = { name: 'Pier survey', stage: 'lead' };
  const assign = rule({ action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: 'user-9' });
  const refused = run([assign], base, { stage: 'won' });
  assert.equal(refused.data.deal_owner, undefined);
  assert.deepEqual(refused.outcomes.map((entry) => entry.reason), ['assignee_not_eligible']);

  const many = rule({ action: 'assign_to', target_field_key: 'reviewers', assignee_user_id: 'user-1' });
  assert.deepEqual(run([many], { ...base, reviewers: ['user-2'] }, { stage: 'won' }).data.reviewers, ['user-2', 'user-1']);
  assert.deepEqual(run([many], { ...base, reviewers: ['user-1'] }, { stage: 'won' }).outcomes.map((entry) => entry.reason), ['already_set']);
  assert.deepEqual(run([{ ...many, only_if_empty: true }], { ...base, reviewers: [] }, { stage: 'won' }).data.reviewers, ['user-1']);
  assert.deepEqual(
    run([{ ...many, only_if_empty: true }], { ...base, reviewers: ['user-2'] }, { stage: 'won' }).outcomes.map((entry) => entry.reason),
    ['not_empty'],
  );

  const time = rule({ target_field_key: 'closed_at' });
  assert.equal(run([time], base, { stage: 'won' }).data.closed_at, '2026-12-07T19:30:00.000Z');
});

test('a rule that no longer fits the app is skipped and says why', () => {
  const good = rule({});
  assert.equal(moduleStatusRuleProblem(manifest, good), null);
  const problems = [
    rule({ collection_key: 'gone' }),
    rule({ trigger_field_key: 'gone' }),
    rule({ trigger_field_key: 'name' }),
    rule({ to_value: 'archived' }),
    rule({ target_field_key: 'gone' }),
    rule({ target_field_key: 'deal_owner' }),
    rule({ action: 'assign_to', target_field_key: 'closed_on', assignee_user_id: 'user-1' }),
    rule({ action: 'assign_to', target_field_key: 'deal_owner', assignee_user_id: null }),
    rule({ target_field_key: 'stage' }),
  ];
  for (const broken of problems) {
    assert.equal(typeof moduleStatusRuleProblem(manifest, broken), 'string', JSON.stringify(broken));
  }
  const skipped = run([rule({ to_value: 'won', target_field_key: 'gone' })], { name: 'Dock lease', stage: 'lead' }, { stage: 'won' });
  assert.deepEqual(skipped.outcomes.map((entry) => entry.reason), ['rule_invalid']);
  assert.deepEqual(skipped.data, { name: 'Dock lease', stage: 'won' });
});

test('rule requests accept only the fields a rule has', () => {
  const valid = {
    collection_key: 'deals', trigger_field_key: 'stage', to_value: 'won', action: 'assign_to',
    target_field_key: 'deal_owner', assignee_user_id: 'user-1',
  };
  assert.equal(ModuleStatusRuleCreateSchema.safeParse(valid).success, true);
  for (const bad of [
    { ...valid, assignee_user_id: null },
    { ...valid, action: 'set_date_today' },
    { ...valid, target_field_key: 'stage' },
    { ...valid, action: 'delete_record' },
    { ...valid, org_id: 'org-2' },
    { ...valid, installation_id: 'install-2' },
    { ...valid, to_value: '' },
  ]) {
    assert.equal(ModuleStatusRuleCreateSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(ModuleStatusRuleUpdateSchema.safeParse({ is_enabled: false }).success, true);
  assert.equal(ModuleStatusRuleUpdateSchema.safeParse({}).success, false);
  assert.equal(ModuleStatusRuleUpdateSchema.safeParse({ collection_key: 'tickets' }).success, false);
});

test('the date a rule stamps is the workspace\'s calendar day', () => {
  const instant = new Date('2026-12-07T19:30:00.000Z');
  assert.equal(calendarDayInTimezone(instant, 'UTC'), '2026-12-07');
  assert.equal(calendarDayInTimezone(instant, 'Asia/Kolkata'), '2026-12-08');
  assert.equal(calendarDayInTimezone(instant, 'America/Los_Angeles'), '2026-12-07');
  // An unusable timezone falls back to UTC instead of failing the save.
  assert.equal(calendarDayInTimezone(instant, 'Not/A_Zone'), '2026-12-07');
});
