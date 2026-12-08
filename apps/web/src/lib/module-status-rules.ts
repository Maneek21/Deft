import type { ModuleCollection, ModuleField } from './modules';

// Status rules for app records, as the web app reads and describes them.
// Only workspace owners and admins can load or change them.

export type ModuleStatusRuleAction = 'assign_to' | 'set_date_today';

export type ModuleStatusRule = {
  id: string;
  collectionKey: string;
  triggerFieldKey: string;
  toValue: string;
  action: ModuleStatusRuleAction;
  targetFieldKey: string;
  assigneeUserId: string | null;
  assigneeName: string | null;
  onlyIfEmpty: boolean;
  isEnabled: boolean;
  /** Why the rule cannot run right now; null when it can. */
  problem: string | null;
};

export type ModuleStatusRuleAssignee = { id: string; name: string };

/** Shown wherever an agent's proposed record change is reviewed. */
export const MODULE_STATUS_RULE_APPROVAL_NOTE = 'Status rules may also change owner or date fields.';

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : {};
}

function text(row: UnknownRecord, key: string): string | null {
  return typeof row[key] === 'string' && row[key] !== '' ? row[key] as string : null;
}

export function normalizeModuleStatusRule(value: unknown): ModuleStatusRule | null {
  const row = asRecord(value);
  const id = text(row, 'id'), collectionKey = text(row, 'collection_key');
  const triggerFieldKey = text(row, 'trigger_field_key'), toValue = text(row, 'to_value');
  const targetFieldKey = text(row, 'target_field_key');
  const action = row.action === 'assign_to' || row.action === 'set_date_today' ? row.action : null;
  if (!id || !collectionKey || !triggerFieldKey || !toValue || !targetFieldKey || !action) return null;
  return {
    id,
    collectionKey,
    triggerFieldKey,
    toValue,
    action,
    targetFieldKey,
    assigneeUserId: text(row, 'assignee_user_id'),
    assigneeName: text(row, 'assignee_name'),
    onlyIfEmpty: row.only_if_empty === true,
    isEnabled: row.is_enabled !== false,
    problem: text(row, 'problem'),
  };
}

export function normalizeModuleStatusRules(value: unknown): ModuleStatusRule[] {
  const rows = asRecord(value).rules;
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const rule = normalizeModuleStatusRule(row);
    return rule ? [rule] : [];
  });
}

/**
 * The people a rule may assign, from the workspace member list: active
 * people who are not guests. Agents are left out. The server checks again.
 */
export function moduleStatusRuleAssignees(value: unknown): ModuleStatusRuleAssignee[] {
  const body = asRecord(value);
  const rows = Array.isArray(value) ? value : Array.isArray(body.members) ? body.members : [];
  return rows.flatMap((candidate) => {
    const member = asRecord(candidate);
    const id = text(member, 'id');
    if (!id || member.kind !== 'human' || member.role === 'guest' || !text(member, 'role')) return [];
    if (member.is_active === false || member.lifecycle_status === 'inactive') return [];
    return [{ id, name: text(member, 'name') ?? text(member, 'email') ?? 'Unnamed member' }];
  }).sort((left, right) => left.name.localeCompare(right.name));
}

/** The fields of a record type a rule can use. */
export function moduleStatusRuleFields(collection: ModuleCollection): {
  triggers: ModuleField[];
  people: ModuleField[];
  dates: ModuleField[];
} {
  return {
    triggers: collection.fields.filter((field) => field.type === 'single_select' && field.options.length > 0),
    people: collection.fields.filter((field) => field.type === 'member'),
    dates: collection.fields.filter((field) => field.type === 'date' || field.type === 'datetime'),
  };
}

/** One plain sentence for a rule, using the app's own field and option names. */
export function describeModuleStatusRule(rule: ModuleStatusRule, collection: ModuleCollection): string {
  const trigger = collection.fields.find((field) => field.key === rule.triggerFieldKey);
  const target = collection.fields.find((field) => field.key === rule.targetFieldKey);
  const option = trigger?.options.find((candidate) => candidate.value === rule.toValue);
  const when = `When ${trigger?.label ?? rule.triggerFieldKey} becomes ${option?.label ?? rule.toValue}`;
  const targetLabel = target?.label ?? rule.targetFieldKey;
  const effect = rule.action === 'assign_to'
    ? `set ${targetLabel} to ${rule.assigneeName ?? 'a person who has left'}`
    : `set ${targetLabel} to ${target?.type === 'datetime' ? 'the current date and time' : 'the current date'}`;
  return `${when}, ${effect}${rule.onlyIfEmpty ? ', only if it is empty' : ''}.`;
}

export type ModuleStatusRuleDraft = {
  triggerFieldKey: string;
  toValue: string;
  action: ModuleStatusRuleAction;
  targetFieldKey: string;
  assigneeUserId: string;
  onlyIfEmpty: boolean;
};

/** The request body for a new rule, or the reason the form is not ready. */
export function moduleStatusRuleCreatePayload(
  collectionKey: string,
  draft: ModuleStatusRuleDraft,
): { payload: Record<string, unknown> } | { error: string } {
  if (!draft.triggerFieldKey || !draft.toValue) return { error: 'Choose the status that starts this rule.' };
  if (!draft.targetFieldKey) return { error: 'Choose the field this rule fills in.' };
  if (draft.action === 'assign_to' && !draft.assigneeUserId) return { error: 'Choose the person this rule assigns.' };
  return {
    payload: {
      collection_key: collectionKey,
      trigger_field_key: draft.triggerFieldKey,
      to_value: draft.toValue,
      action: draft.action,
      target_field_key: draft.targetFieldKey,
      ...(draft.action === 'assign_to' ? { assignee_user_id: draft.assigneeUserId } : {}),
      only_if_empty: draft.onlyIfEmpty,
    },
  };
}

/** Field labels a status rule set in one history entry. */
export function moduleStatusRuleFieldLabels(
  metadata: Record<string, unknown>,
  labelFor: (key: string) => string,
): string[] {
  const keys = metadata.status_rule_fields;
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string').map(labelFor) : [];
}
