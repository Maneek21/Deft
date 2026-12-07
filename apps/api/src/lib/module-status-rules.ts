import { and, asc, eq, inArray, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { moduleStatusRules } from '@deft/db/module-status-rules';
import {
  ModuleFieldKeySchema,
  ModuleKeySchema,
  type DeftModuleManifest,
} from '@deft/shared/modules';
import type { ModuleDbExecutor } from './module-service.js';

// Status rules for app records: when a record's status field changes to a
// chosen value, set its owner (assign_to) or stamp today's date
// (set_date_today).
//
// Who a rule runs as: the person or agent who made the status change. The
// effect is folded into that same record update (one revision, one audit row,
// attributed to that actor), so a rule can only write a field its trigger
// could already write. There is no system identity and no background job.
//
// This file holds the rule shape, the checks and the evaluation. It imports
// nothing from module-service at run time, so the record update there can call
// it; rule management (owners and admins only) lives in
// module-status-rule-service.ts.

export const MODULE_STATUS_RULE_LIMIT = 20;
export const MODULE_STATUS_RULE_ACTIONS = ['assign_to', 'set_date_today'] as const;
export type ModuleStatusRuleAction = (typeof MODULE_STATUS_RULE_ACTIONS)[number];
export type ModuleStatusRuleRow = typeof moduleStatusRules.$inferSelect;

const RuleShape = {
  collection_key: ModuleKeySchema,
  trigger_field_key: ModuleFieldKeySchema,
  to_value: z.string().min(1).max(200),
  action: z.enum(MODULE_STATUS_RULE_ACTIONS),
  target_field_key: ModuleFieldKeySchema,
  assignee_user_id: z.string().min(1).max(128).nullable().default(null),
  only_if_empty: z.boolean().default(false),
  is_enabled: z.boolean().default(true),
};

function refineRule(
  rule: { action?: string; assignee_user_id?: string | null; trigger_field_key?: string; target_field_key?: string },
  ctx: z.RefinementCtx,
): void {
  if (rule.action === 'assign_to' && !rule.assignee_user_id) {
    ctx.addIssue({ code: 'custom', path: ['assignee_user_id'], message: 'Choose who this rule assigns' });
  }
  if (rule.action === 'set_date_today' && rule.assignee_user_id) {
    ctx.addIssue({ code: 'custom', path: ['assignee_user_id'], message: 'A date rule has no assignee' });
  }
  if (rule.trigger_field_key && rule.trigger_field_key === rule.target_field_key) {
    ctx.addIssue({ code: 'custom', path: ['target_field_key'], message: 'A rule cannot change the field that triggers it' });
  }
}

export const ModuleStatusRuleCreateSchema = z.strictObject(RuleShape).superRefine(refineRule);

/** A rule keeps its record type; everything else can change. The merged rule is validated again as a whole. */
export const ModuleStatusRuleUpdateSchema = z
  .strictObject({
    trigger_field_key: RuleShape.trigger_field_key.optional(),
    to_value: RuleShape.to_value.optional(),
    action: RuleShape.action.optional(),
    target_field_key: RuleShape.target_field_key.optional(),
    assignee_user_id: z.string().min(1).max(128).nullable().optional(),
    only_if_empty: z.boolean().optional(),
    is_enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Rule update must change something' });

export type ModuleStatusRuleCreate = z.infer<typeof ModuleStatusRuleCreateSchema>;
export type ModuleStatusRuleUpdate = z.infer<typeof ModuleStatusRuleUpdateSchema>;

type RuleFields = Pick<
  ModuleStatusRuleRow,
  'collection_key' | 'trigger_field_key' | 'to_value' | 'action' | 'target_field_key' | 'assignee_user_id'
>;

/**
 * Why a rule cannot run against this app file, or null when it can. An app
 * update can remove a field or an option a rule names, and a removed member
 * leaves an assign rule with no assignee; such a rule is skipped, never
 * guessed at.
 */
export function moduleStatusRuleProblem(manifest: DeftModuleManifest, rule: RuleFields): string | null {
  const collection = manifest.collections.find((candidate) => candidate.key === rule.collection_key);
  if (!collection) return 'This record type is no longer in the app';
  const trigger = collection.fields.find((field) => field.key === rule.trigger_field_key);
  if (!trigger) return 'The status field is no longer in the app';
  if (trigger.type !== 'single_select') return 'The status field must be a single choice';
  if (!trigger.options.some((option) => option.value === rule.to_value)) return 'The status value is no longer an option';
  const target = collection.fields.find((field) => field.key === rule.target_field_key);
  if (!target) return 'The field this rule sets is no longer in the app';
  if (target.key === trigger.key) return 'A rule cannot change the field that triggers it';
  if (rule.action === 'assign_to') {
    if (target.type !== 'member') return 'An assign rule must set a person field';
    if (!rule.assignee_user_id) return 'The person this rule assigned is no longer a member';
    return null;
  }
  if (rule.action === 'set_date_today') {
    return target.type === 'date' || target.type === 'datetime' ? null : 'A date rule must set a date field';
  }
  return 'Unknown rule action';
}

/**
 * The people a rule may assign, out of `userIds`: active, full (not guest)
 * human members of this workspace. Apps have no per-record visibility, so
 * these are exactly the people who can open the app and every record in it.
 * Guests cannot open apps at all, and an agent's app access is a per-app
 * setting, so neither can be assigned by a rule.
 */
export async function loadModuleStatusRuleAssignees(
  executor: ModuleDbExecutor,
  orgId: string,
  userIds: readonly string[],
  options?: { lockIfFree?: boolean },
): Promise<Set<string>> {
  const requested = [...new Set(userIds)];
  if (requested.length === 0) return new Set();
  const query = executor
    .select({ user_id: orgMembers.user_id })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
      ne(orgMembers.role, 'guest'),
      eq(users.kind, 'human'),
      inArray(orgMembers.user_id, requested),
    ));
  // `lockIfFree` share-locks the rows it returns and leaves out a row another
  // transaction holds, without waiting. It is only for a row that could not
  // be locked in the right order (see lockModuleStatusRuleAssigneeCandidates).
  const rows = options?.lockIfFree
    ? await query.for('share', { of: orgMembers, skipLocked: true })
    : await query;
  return new Set(rows.map((row) => row.user_id));
}

/**
 * Thrown inside a record update when a rule's assignee could not be locked in
 * order because the rule appeared or changed after the update started. The
 * update is rolled back and run again, and then sees that rule from the start.
 */
export class ModuleStatusRuleRetry extends Error {
  constructor() {
    super('Status rules changed while a record update was starting');
    this.name = 'ModuleStatusRuleRetry';
  }
}

/** How many times a record update starts over for ModuleStatusRuleRetry before it stops asking. */
export const MODULE_STATUS_RULE_RETRY_LIMIT = 2;

/**
 * The status changes a record update asks for, as [field key, new value]
 * pairs. Only a text value can match a rule's `to_value`; a field that is
 * being cleared cannot.
 */
export function moduleStatusRuleTriggers(patch: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(patch).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value] as [string, string]] : []));
}

/**
 * Share-lock the membership rows of everyone an assign rule could name for
 * this update, and return their user ids: the enabled assign rules of the
 * record's own type whose trigger field is being set to the rule's value.
 * An update that could not fire such a rule (another record type, another
 * field, another value) reads no membership row and waits for none. Call it
 * in the record update's transaction BEFORE the app is locked, and only
 * after the caller's access to the app has been checked.
 *
 * Membership, then app, then record is the order app management locks in
 * (assertCurrentModuleManagerWithExecutor). Keeping to it means this waits
 * for a membership change in flight and then sees its result, and can never
 * deadlock with an owner or admin who is changing the app while also being a
 * rule's assignee. Held to commit, the lock keeps a person found eligible
 * from being removed, deactivated or made a guest before the record is saved.
 */
export async function lockModuleStatusRuleAssigneeCandidates(
  executor: ModuleDbExecutor,
  orgId: string,
  installationId: string,
  collectionKey: string,
  triggers: ReadonlyArray<readonly [fieldKey: string, value: string]>,
): Promise<Set<string>> {
  if (triggers.length === 0) return new Set();
  const candidates = await executor
    .select({ user_id: moduleStatusRules.assignee_user_id })
    .from(moduleStatusRules)
    .where(and(
      eq(moduleStatusRules.org_id, orgId),
      eq(moduleStatusRules.installation_id, installationId),
      eq(moduleStatusRules.collection_key, collectionKey),
      eq(moduleStatusRules.is_deleted, false),
      eq(moduleStatusRules.is_enabled, true),
      eq(moduleStatusRules.action, 'assign_to'),
      or(...triggers.map(([fieldKey, value]) => and(
        eq(moduleStatusRules.trigger_field_key, fieldKey),
        eq(moduleStatusRules.to_value, value),
      ))),
    ));
  const userIds = [...new Set(candidates.flatMap((row) => (row.user_id ? [row.user_id] : [])))];
  if (userIds.length === 0) return new Set();
  const locked = await executor
    .select({ user_id: orgMembers.user_id })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, userIds)))
    .orderBy(asc(orgMembers.id))
    .for('share');
  return new Set(locked.map((row) => row.user_id));
}

export async function loadModuleStatusRules(
  executor: ModuleDbExecutor,
  orgId: string,
  installationId: string,
  collectionKey?: string,
): Promise<ModuleStatusRuleRow[]> {
  return executor
    .select()
    .from(moduleStatusRules)
    .where(and(
      eq(moduleStatusRules.org_id, orgId),
      eq(moduleStatusRules.installation_id, installationId),
      eq(moduleStatusRules.is_deleted, false),
      ...(collectionKey ? [eq(moduleStatusRules.collection_key, collectionKey)] : []),
    ))
    .orderBy(asc(moduleStatusRules.created_at), asc(moduleStatusRules.id));
}

/** Today's calendar day in the workspace's timezone (orgs.timezone), UTC when that is unusable. */
export async function workspaceCalendarDay(executor: ModuleDbExecutor, orgId: string, now: Date): Promise<string> {
  const [org] = await executor.select({ timezone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return calendarDayInTimezone(now, org?.timezone ?? 'UTC');
}

export function calendarDayInTimezone(now: Date, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const part = (type: string) => parts.find((candidate) => candidate.type === type)?.value ?? '';
    const day = `${part('year')}-${part('month')}-${part('day')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  } catch {
    // An unknown timezone name: fall through to UTC.
  }
  return now.toISOString().slice(0, 10);
}

export type ModuleStatusRuleOutcome = {
  rule_id: string;
  action: ModuleStatusRuleAction;
  target_field_key: string;
  outcome: 'applied' | 'skipped';
  /** Why a triggered rule did nothing. */
  reason?: 'rule_invalid' | 'explicit_value' | 'not_empty' | 'assignee_not_eligible' | 'already_set' | 'set_by_earlier_rule';
};

export type ModuleStatusRuleResult = {
  data: Record<string, unknown>;
  /** One entry per rule whose trigger fired, applied or not. */
  outcomes: ModuleStatusRuleOutcome[];
  /** Field keys a rule wrote in this update. */
  ruleFields: string[];
};

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/**
 * Apply a record type's rules to one update. Pure: every fact it needs is
 * passed in.
 *
 * A rule fires only when the update itself changes the trigger field to the
 * rule's value (`before` differs, `merged` matches). Rules run once, in the
 * order they were created, and cannot chain: a rule's target is never a
 * trigger field's own change. A field the same update sets or clears
 * explicitly is left alone, and the first rule to write a field keeps it.
 */
export function applyModuleStatusRules(input: {
  manifest: DeftModuleManifest;
  rules: readonly ModuleStatusRuleRow[];
  before: Readonly<Record<string, unknown>>;
  merged: Readonly<Record<string, unknown>>;
  /** Field keys the update patches or unsets. */
  explicitFields: ReadonlySet<string>;
  eligibleAssignees: ReadonlySet<string>;
  today: string;
  now: string;
}): ModuleStatusRuleResult {
  const data: Record<string, unknown> = { ...input.merged };
  const outcomes: ModuleStatusRuleOutcome[] = [];
  const written = new Set<string>();

  for (const rule of input.rules) {
    if (!rule.is_enabled || rule.is_deleted) continue;
    // Only a change made by this update triggers a rule; values rules write never do.
    if (!input.explicitFields.has(rule.trigger_field_key)) continue;
    if (input.merged[rule.trigger_field_key] !== rule.to_value) continue;
    if (input.before[rule.trigger_field_key] === rule.to_value) continue;

    const base = { rule_id: rule.id, action: rule.action, target_field_key: rule.target_field_key };
    const skip = (reason: NonNullable<ModuleStatusRuleOutcome['reason']>) => {
      outcomes.push({ ...base, outcome: 'skipped', reason });
    };
    if (moduleStatusRuleProblem(input.manifest, rule)) { skip('rule_invalid'); continue; }
    if (input.explicitFields.has(rule.target_field_key)) { skip('explicit_value'); continue; }
    if (written.has(rule.target_field_key)) { skip('set_by_earlier_rule'); continue; }
    const current = data[rule.target_field_key];
    if (rule.only_if_empty && !isEmptyValue(current)) { skip('not_empty'); continue; }

    const field = input.manifest.collections
      .find((collection) => collection.key === rule.collection_key)!
      .fields.find((candidate) => candidate.key === rule.target_field_key)!;

    if (rule.action === 'assign_to') {
      const assignee = rule.assignee_user_id!;
      if (!input.eligibleAssignees.has(assignee)) { skip('assignee_not_eligible'); continue; }
      if (field.type === 'member' && field.multiple) {
        const existing = Array.isArray(current) ? current.filter((value): value is string => typeof value === 'string') : [];
        if (existing.includes(assignee)) { skip('already_set'); continue; }
        data[rule.target_field_key] = [...existing, assignee];
      } else {
        if (current === assignee) { skip('already_set'); continue; }
        data[rule.target_field_key] = assignee;
      }
    } else {
      const next = field.type === 'datetime' ? input.now : input.today;
      if (current === next) { skip('already_set'); continue; }
      data[rule.target_field_key] = next;
    }
    written.add(rule.target_field_key);
    outcomes.push({ ...base, outcome: 'applied' });
  }

  return { data, outcomes, ruleFields: [...written].sort() };
}

/**
 * Load and apply the rules for one record update, inside its transaction.
 * Returns null when no rule's trigger is touched, so an ordinary update costs
 * one indexed read and nothing else.
 */
export async function applyModuleStatusRulesForUpdate(
  executor: ModuleDbExecutor,
  input: {
    orgId: string;
    installationId: string;
    collectionKey: string;
    manifest: DeftModuleManifest;
    before: Readonly<Record<string, unknown>>;
    merged: Readonly<Record<string, unknown>>;
    explicitFields: ReadonlySet<string>;
    /** User ids whose membership rows this transaction locked before the app (lockModuleStatusRuleAssigneeCandidates). */
    lockedAssignees: ReadonlySet<string>;
    /** False while the update may still start over; true on its last run. */
    lastAttempt: boolean;
    now?: Date;
  },
): Promise<ModuleStatusRuleResult | null> {
  if (input.explicitFields.size === 0) return null;
  const rules = (await loadModuleStatusRules(executor, input.orgId, input.installationId, input.collectionKey))
    .filter((rule) => rule.is_enabled && input.explicitFields.has(rule.trigger_field_key));
  if (rules.length === 0) return null;
  const now = input.now ?? new Date();
  // The app is locked by now, so this rule set cannot change before commit.
  const named = [...new Set(
    rules.flatMap((rule) => (rule.action === 'assign_to' && rule.assignee_user_id ? [rule.assignee_user_id] : [])),
  )];
  // Rows locked before the app are read as they are: nobody can change them now.
  // (One query at a time: all of this runs on the update's own connection.)
  const eligibleAssignees = await loadModuleStatusRuleAssignees(
    executor,
    input.orgId,
    named.filter((id) => input.lockedAssignees.has(id)),
  );
  // A rule saved between this update's first read and its lock on the app
  // names someone whose row was not locked in order. Lock it only if it is
  // free. If it is busy, start the update over so the row is taken in order;
  // being busy is never read as "not eligible", except on the last run, where
  // the person is left unassigned so the save itself still goes through.
  const late = named.filter((id) => !input.lockedAssignees.has(id));
  if (late.length > 0) {
    const lockedLate = await loadModuleStatusRuleAssignees(executor, input.orgId, late, { lockIfFree: true });
    const eligibleLate = await loadModuleStatusRuleAssignees(executor, input.orgId, late);
    if (!input.lastAttempt && [...eligibleLate].some((id) => !lockedLate.has(id))) throw new ModuleStatusRuleRetry();
    for (const id of lockedLate) eligibleAssignees.add(id);
  }
  const today = await workspaceCalendarDay(executor, input.orgId, now);
  const result = applyModuleStatusRules({
    manifest: input.manifest,
    rules,
    before: input.before,
    merged: input.merged,
    explicitFields: input.explicitFields,
    eligibleAssignees,
    today,
    now: now.toISOString(),
  });
  return result.outcomes.length > 0 ? result : null;
}
