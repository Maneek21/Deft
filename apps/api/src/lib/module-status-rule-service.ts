import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { auditLog, orgMembers, users } from '@deft/db/schema';
import { moduleStatusRules } from '@deft/db/module-status-rules';
import type { DeftModuleManifest, ModuleActor } from '@deft/shared/modules';
import { db } from './db.js';
import { ModuleError } from './module-errors.js';
import {
  assertCurrentModuleManagerWithExecutor,
  getModuleInstallation,
  requireModuleInstallationWriteAccessWithExecutor,
  type ModuleDbExecutor,
} from './module-service.js';
import { appStatusRulesEnabled } from './app-status-rules-flag.js';
import {
  loadModuleStatusRuleAssignees,
  loadModuleStatusRules,
  MODULE_STATUS_RULE_LIMIT,
  ModuleStatusRuleCreateSchema,
  ModuleStatusRuleUpdateSchema,
  moduleStatusRuleProblem,
  type ModuleStatusRuleAction,
  type ModuleStatusRuleRow,
} from './module-status-rules.js';

// Managing status rules. Only a workspace owner or admin, signed in to the
// web app, can list, create, change or delete them: apps have no per-app
// manager role, and a rule changes records on other people's behalf. Full
// members, guests, Defty, agent employees and MCP tokens are refused, and the
// role is read again from org_members under a row lock inside the
// transaction, so a demoted admin's old session cannot slip a rule in.

const NOT_ELIGIBLE = 'Choose an active workspace member who is not a guest';

export type ModuleStatusRuleView = {
  id: string;
  collection_key: string;
  trigger_field_key: string;
  to_value: string;
  action: ModuleStatusRuleAction;
  target_field_key: string;
  assignee_user_id: string | null;
  assignee_name: string | null;
  only_if_empty: boolean;
  is_enabled: boolean;
  /** Why the rule cannot run right now; null when it can. */
  problem: string | null;
  created_at: string;
  updated_at: string;
};

export function assertStatusRulesEnabled(): void {
  // 404, like a route that does not exist: a workspace with the switch off shows no trace of the feature.
  if (!appStatusRulesEnabled()) throw new ModuleError('Not found', 'MODULE_STATUS_RULES_DISABLED', 404);
}

function assertRuleManager(actor: ModuleActor): void {
  if (
    actor.kind !== 'human'
    || actor.source !== 'rest'
    || (actor.role !== 'owner' && actor.role !== 'admin')
  ) {
    throw new ModuleError('Only workspace owners and admins can manage status rules', 'MODULE_ACCESS_DENIED', 403);
  }
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function toViews(
  executor: ModuleDbExecutor,
  orgId: string,
  manifest: DeftModuleManifest,
  rows: ModuleStatusRuleRow[],
): Promise<ModuleStatusRuleView[]> {
  const assigneeIds = [...new Set(rows.flatMap((row) => (row.assignee_user_id ? [row.assignee_user_id] : [])))];
  const eligible = await loadModuleStatusRuleAssignees(executor, orgId, assigneeIds);
  const names = assigneeIds.length === 0
    ? []
    : await executor.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, assigneeIds));
  // Only members of this workspace get a name: the id of anyone else stays an id.
  const nameById = new Map(names.filter((row) => eligible.has(row.id)).map((row) => [row.id, row.name]));
  return rows.map((row) => ({
    id: row.id,
    collection_key: row.collection_key,
    trigger_field_key: row.trigger_field_key,
    to_value: row.to_value,
    action: row.action,
    target_field_key: row.target_field_key,
    assignee_user_id: row.assignee_user_id,
    assignee_name: row.assignee_user_id ? nameById.get(row.assignee_user_id) ?? null : null,
    only_if_empty: row.only_if_empty,
    is_enabled: row.is_enabled,
    problem: moduleStatusRuleProblem(manifest, row)
      ?? (row.action === 'assign_to' && row.assignee_user_id && !eligible.has(row.assignee_user_id)
        ? 'The person this rule assigns can no longer open this app'
        : null),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  }));
}

function auditState(row: ModuleStatusRuleRow): Record<string, unknown> {
  return {
    installation_id: row.installation_id,
    collection_key: row.collection_key,
    trigger_field_key: row.trigger_field_key,
    to_value: row.to_value,
    action: row.action,
    target_field_key: row.target_field_key,
    assignee_user_id: row.assignee_user_id,
    only_if_empty: row.only_if_empty,
    is_enabled: row.is_enabled,
  };
}

/**
 * Rule changes are logged under their own entity type, not the app's: any
 * member who can open an app can read that app's activity, and rules are for
 * owners and admins only.
 */
async function auditRule(
  executor: ModuleDbExecutor,
  actor: ModuleActor,
  action: 'create' | 'update' | 'delete',
  ruleId: string,
  before: ModuleStatusRuleRow | null,
  after: ModuleStatusRuleRow | null,
): Promise<void> {
  await executor.insert(auditLog).values({
    org_id: actor.org_id,
    actor_type: actor.kind,
    actor_id: actor.actor_id,
    action: `module_status_rule.${action}`,
    entity_type: 'module_status_rule',
    entity_id: ruleId,
    before_state: before ? auditState(before) : null,
    after_state: after ? auditState(after) : null,
    metadata: { source: actor.source },
  });
}

async function assertRuleCanRun(
  executor: ModuleDbExecutor,
  orgId: string,
  manifest: DeftModuleManifest,
  rule: Pick<ModuleStatusRuleRow, 'collection_key' | 'trigger_field_key' | 'to_value' | 'action' | 'target_field_key' | 'assignee_user_id'>,
): Promise<void> {
  const problem = moduleStatusRuleProblem(manifest, rule);
  if (problem) throw new ModuleError(problem, 'MODULE_VALIDATION_ERROR', 400);
  if (rule.action === 'assign_to') {
    // One answer for a guest, an agent, a deactivated member, a stranger and a
    // person in another workspace, so the check tells nothing about who exists.
    const eligible = await loadModuleStatusRuleAssignees(executor, orgId, [rule.assignee_user_id!]);
    if (!eligible.has(rule.assignee_user_id!)) throw new ModuleError(NOT_ELIGIBLE, 'MODULE_VALIDATION_ERROR', 400);
  }
}

/**
 * The first locks of a rule change: the manager's own membership row and,
 * when the change names an assignee, that person's row too, both before the
 * app is locked.
 *
 * Saving a rule makes the database check the assignee's membership row (the
 * foreign key). Left until after the app lock, that check waits on an owner
 * or admin who holds their own row and is waiting for this app, and neither
 * can finish. Taken here it follows the order every app change uses:
 * membership, then app. The two rows are taken in row-id order, the order a
 * record update takes its assignees in, so two managers naming each other
 * cannot block each other either. The share lock also keeps the person from
 * being removed or made a guest before the rule is saved.
 *
 * Only a person who can be assigned is locked. A guest, an agent, a
 * deactivated member or someone who is not in the workspace is refused without
 * waiting on anything: the request never touches their row. Returns the user
 * ids whose rows this transaction now holds; an assignee who is not among
 * them must be refused (assertAssigneeWasLocked).
 */
async function lockRuleManagerAndAssignee(
  tx: ModuleDbExecutor,
  actor: ModuleActor,
  assigneeUserId: string | null | undefined,
): Promise<Set<string>> {
  if (!assigneeUserId || assigneeUserId === actor.actor_id) {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    return new Set([actor.actor_id]);
  }
  const rows = await tx
    .select({
      id: orgMembers.id,
      user_id: orgMembers.user_id,
      role: orgMembers.role,
      is_active: orgMembers.is_active,
      kind: users.kind,
    })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, actor.org_id), inArray(orgMembers.user_id, [actor.actor_id, assigneeUserId])))
    .orderBy(asc(orgMembers.id));
  const own = rows.find((row) => row.user_id === actor.actor_id);
  if (!own || !own.is_active || (own.role !== 'owner' && own.role !== 'admin')) {
    // Not a manager on this plain read: decide on their own row alone, so a
    // caller who is refused never holds a lock on someone else's row.
    await assertCurrentModuleManagerWithExecutor(tx, actor);
  }
  const locked = new Set<string>();
  for (const row of rows) {
    if (row.user_id === actor.actor_id) {
      await assertCurrentModuleManagerWithExecutor(tx, actor);
      locked.add(row.user_id);
    } else if (row.is_active && row.role !== 'guest' && row.kind === 'human') {
      await tx
        .select({ id: orgMembers.id })
        .from(orgMembers)
        .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.id, row.id)))
        .for('share');
      locked.add(row.user_id);
    }
  }
  return locked;
}

/**
 * A newly named assignee must be one whose row this transaction locked before
 * the app. Anyone else could not be assigned when the request started, and is
 * refused with the one answer every ineligible person gets.
 */
function assertAssigneeWasLocked(locked: ReadonlySet<string>, assigneeUserId: string | null | undefined): void {
  if (assigneeUserId && !locked.has(assigneeUserId)) {
    throw new ModuleError(NOT_ELIGIBLE, 'MODULE_VALIDATION_ERROR', 400);
  }
}

export async function listModuleStatusRules(
  actor: ModuleActor,
  slug: string,
  collectionKey?: string,
): Promise<ModuleStatusRuleView[]> {
  assertStatusRulesEnabled();
  assertRuleManager(actor);
  await db.transaction((tx) => assertCurrentModuleManagerWithExecutor(tx, actor, 'share'));
  const installation = await getModuleInstallation(actor, { slug }, { allowDisabledForAdmin: true });
  const rows = await loadModuleStatusRules(db, actor.org_id, installation.id, collectionKey);
  return toViews(db, actor.org_id, installation.manifest, rows);
}

export async function createModuleStatusRule(
  actor: ModuleActor,
  slug: string,
  inputValue: unknown,
): Promise<ModuleStatusRuleView> {
  assertStatusRulesEnabled();
  assertRuleManager(actor);
  const input = ModuleStatusRuleCreateSchema.parse(inputValue);
  return db.transaction(async (tx) => {
    // Membership first, then the app: the same lock order as every other app management change.
    const locked = await lockRuleManagerAndAssignee(tx, actor, input.action === 'assign_to' ? input.assignee_user_id : null);
    const installation = await requireModuleInstallationWriteAccessWithExecutor(tx, actor, { slug });
    await assertRuleCanRun(tx, actor.org_id, installation.manifest, input);
    if (input.action === 'assign_to') assertAssigneeWasLocked(locked, input.assignee_user_id);
    const [existing] = await tx
      .select({ total: count() })
      .from(moduleStatusRules)
      .where(and(
        eq(moduleStatusRules.org_id, actor.org_id),
        eq(moduleStatusRules.installation_id, installation.id),
        eq(moduleStatusRules.collection_key, input.collection_key),
        eq(moduleStatusRules.is_deleted, false),
      ));
    if ((existing?.total ?? 0) >= MODULE_STATUS_RULE_LIMIT) {
      throw new ModuleError(
        `A record type can have at most ${MODULE_STATUS_RULE_LIMIT} status rules`,
        'MODULE_STATUS_RULE_LIMIT',
        409,
      );
    }
    const [row] = await tx.insert(moduleStatusRules).values({
      org_id: actor.org_id,
      installation_id: installation.id,
      collection_key: input.collection_key,
      trigger_field_key: input.trigger_field_key,
      to_value: input.to_value,
      action: input.action,
      target_field_key: input.target_field_key,
      assignee_user_id: input.action === 'assign_to' ? input.assignee_user_id : null,
      only_if_empty: input.only_if_empty,
      is_enabled: input.is_enabled,
    }).returning();
    if (!row) throw new Error('Status rule insert returned no row');
    await auditRule(tx, actor, 'create', row.id, null, row);
    return (await toViews(tx, actor.org_id, installation.manifest, [row]))[0]!;
  });
}

async function lockRule(
  tx: ModuleDbExecutor,
  orgId: string,
  installationId: string,
  ruleId: string,
): Promise<ModuleStatusRuleRow> {
  const [row] = await tx
    .select()
    .from(moduleStatusRules)
    .where(and(
      eq(moduleStatusRules.id, ruleId),
      eq(moduleStatusRules.org_id, orgId),
      eq(moduleStatusRules.installation_id, installationId),
      eq(moduleStatusRules.is_deleted, false),
    ))
    .limit(1)
    .for('update');
  if (!row) throw new ModuleError('Status rule not found', 'MODULE_STATUS_RULE_NOT_FOUND', 404);
  return row;
}

export async function updateModuleStatusRule(
  actor: ModuleActor,
  slug: string,
  ruleId: string,
  inputValue: unknown,
): Promise<ModuleStatusRuleView> {
  assertStatusRulesEnabled();
  assertRuleManager(actor);
  const input = ModuleStatusRuleUpdateSchema.parse(inputValue);
  return db.transaction(async (tx) => {
    const locked = await lockRuleManagerAndAssignee(tx, actor, input.assignee_user_id);
    const installation = await requireModuleInstallationWriteAccessWithExecutor(tx, actor, { slug });
    const current = await lockRule(tx, actor.org_id, installation.id, ruleId);
    // A rule that no longer fits the app, or whose assignee left (the row then
    // has no assignee at all), can always be turned off: nothing else about it
    // is checked.
    if (input.is_enabled === false && Object.keys(input).length === 1) {
      const [row] = await tx
        .update(moduleStatusRules)
        .set({ is_enabled: false })
        .where(and(
          eq(moduleStatusRules.id, current.id),
          eq(moduleStatusRules.org_id, actor.org_id),
          eq(moduleStatusRules.is_deleted, false),
        ))
        .returning();
      if (!row) throw new ModuleError('Status rule not found', 'MODULE_STATUS_RULE_NOT_FOUND', 404);
      await auditRule(tx, actor, 'update', row.id, current, row);
      return (await toViews(tx, actor.org_id, installation.manifest, [row]))[0]!;
    }
    const action = input.action ?? current.action;
    if (action === 'assign_to' && (input.assignee_user_id !== undefined ? input.assignee_user_id : current.assignee_user_id) === null) {
      throw new ModuleError('Choose the person this rule assigns', 'MODULE_VALIDATION_ERROR', 400);
    }
    const merged = ModuleStatusRuleCreateSchema.parse({
      collection_key: current.collection_key,
      trigger_field_key: input.trigger_field_key ?? current.trigger_field_key,
      to_value: input.to_value ?? current.to_value,
      action,
      target_field_key: input.target_field_key ?? current.target_field_key,
      // A rule that stops assigning drops its assignee.
      assignee_user_id: action === 'assign_to'
        ? (input.assignee_user_id !== undefined ? input.assignee_user_id : current.assignee_user_id)
        : null,
      only_if_empty: input.only_if_empty ?? current.only_if_empty,
      is_enabled: input.is_enabled ?? current.is_enabled,
    });
    await assertRuleCanRun(tx, actor.org_id, installation.manifest, merged);
    // Only a change of assignee is checked here: the person a rule already names was checked just above.
    if (merged.action === 'assign_to' && input.assignee_user_id) assertAssigneeWasLocked(locked, merged.assignee_user_id);
    const [row] = await tx
      .update(moduleStatusRules)
      .set({
        trigger_field_key: merged.trigger_field_key,
        to_value: merged.to_value,
        action: merged.action,
        target_field_key: merged.target_field_key,
        assignee_user_id: merged.assignee_user_id,
        only_if_empty: merged.only_if_empty,
        is_enabled: merged.is_enabled,
      })
      .where(and(
        eq(moduleStatusRules.id, current.id),
        eq(moduleStatusRules.org_id, actor.org_id),
        eq(moduleStatusRules.is_deleted, false),
      ))
      .returning();
    if (!row) throw new ModuleError('Status rule not found', 'MODULE_STATUS_RULE_NOT_FOUND', 404);
    await auditRule(tx, actor, 'update', row.id, current, row);
    return (await toViews(tx, actor.org_id, installation.manifest, [row]))[0]!;
  });
}

export async function deleteModuleStatusRule(actor: ModuleActor, slug: string, ruleId: string): Promise<void> {
  assertStatusRulesEnabled();
  assertRuleManager(actor);
  await db.transaction(async (tx) => {
    await assertCurrentModuleManagerWithExecutor(tx, actor);
    const installation = await requireModuleInstallationWriteAccessWithExecutor(tx, actor, { slug });
    const current = await lockRule(tx, actor.org_id, installation.id, ruleId);
    await tx
      .update(moduleStatusRules)
      .set({ is_deleted: true, deleted_at: new Date(), is_enabled: false })
      .where(and(
        eq(moduleStatusRules.id, current.id),
        eq(moduleStatusRules.org_id, actor.org_id),
        eq(moduleStatusRules.is_deleted, false),
      ));
    await auditRule(tx, actor, 'delete', current.id, current, null);
  });
}
