import { and, sql, type SQL } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';
import { captureActionSql, employeeActionSql, type ReviewGateScope } from './agent-action-review-gate.js';
import { visibleCaptureActionSql } from './agent-action-visibility.js';
import {
  ACTION_TARGETS, MODULE_GOVERNED_WRITE_ACTION_NAMES, actionNamesRoomSql, actionNamesWikiSql, namedTargetSql, restrictedEmployeeActionSql, visibleModuleActionSql, type ActionTarget,
} from './module-action-visibility.js';

/**
 * Which `agent_actions` rows a statement asks the visibility and content rules
 * about (`visibleModuleActionSql`, `actionContentVisibleSql`), so PostgreSQL
 * plans only the checks they need, as `ReviewGateScope` does for the review
 * gate. Each part that is false leaves its check out, and the rule then
 * answers false on a row that needs it: a row the scope was not read from is
 * hidden, never shown. On every row it was read from the rule answers as the
 * whole rule does (action-rules-db.test.ts).
 */
export type ActionRuleScope = Readonly<{
  /** Outside agents' actions, captures, and whether an agent's action has a channel event. */
  gate: ReviewGateScope;
  /** Defty's own actions that are no capture. */
  defty: boolean;
  /** Some of those name a room or a message. */
  deftyRooms: boolean;
  plans: boolean;
  /** An agent's action that only its reviewer sees (`restrictedEmployeeActionSql`). */
  restricted: boolean;
  moduleWrites: boolean;
  /** Some name a Knowledge page whose words they can repeat (`actionNamesWikiSql`). */
  knowledge: boolean;
  /** The kinds of object the actions name. */
  targets: ReadonlySet<ActionTarget>;
}>;

type Reader = { execute(query: SQL): Promise<{ rows: unknown[] }> };

/**
 * The scope of the `agent_actions` rows (the table's own name, no alias) that
 * `fromWhere` (a FROM and WHERE clause) selects, or null when it selects none.
 * Run the rules on the same snapshot: a REPEATABLE READ transaction
 * (`ONE_SNAPSHOT`).
 */
export async function readActionRuleScope(tx: Reader, fromWhere: SQL): Promise<ActionRuleScope | null> {
  const any = (condition: SQL) => sql`COALESCE(bool_or(${condition}), false)`;
  const employee = employeeActionSql(), capture = captureActionSql();
  const { rows } = await tx.execute(sql`SELECT count(*)::int AS rows, ${any(employee)} AS employee, ${any(capture)} AS capture,
    ${any(sql`${agentActions.channel_event_id} IS NOT NULL`)} AS event,
    ${any(sql`NOT ${employee} AND NOT ${capture}`)} AS defty,
    ${any(sql`NOT ${employee} AND NOT ${capture} AND ${actionNamesRoomSql()}`)} AS defty_rooms,
    ${any(sql`${agentActions.plan_id} IS NOT NULL`)} AS plans,
    ${any(restrictedEmployeeActionSql())} AS restricted,
    ${any(sql`${agentActions.action} IN (${sql.join(MODULE_GOVERNED_WRITE_ACTION_NAMES.map((name) => sql`${name}`), sql`, `)})`)} AS module_writes, ${any(actionNamesWikiSql())} AS knowledge,
    ${sql.join(ACTION_TARGETS.map((target) => sql`${any(namedTargetSql(target))} AS ${sql.identifier(`names_${target}`)}`), sql`, `)}
    ${fromWhere}`);
  const found = rows[0] as Record<string, unknown> | undefined;
  if (!found || found.rows === 0) return null;
  const has = (name: string) => found[name] !== false;
  return Object.freeze({
    gate: Object.freeze({ employeeActions: has('employee'), captures: has('capture'), ...(has('event') ? {} : { noChannelEvents: true as const }) }),
    defty: has('defty'), deftyRooms: has('defty_rooms'), plans: has('plans'), restricted: has('restricted'), moduleWrites: has('module_writes'), knowledge: has('knowledge'),
    targets: new Set(ACTION_TARGETS.filter((target) => has(`names_${target}`))),
  });
}

/** Two reads that answer as one: the scope, then the rules it narrows. */
export const ONE_SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export function visibleActionSql(user: { id: string; org_id: string; role?: string }, scope?: ActionRuleScope) {
  return and(
    scope && !scope.gate.captures ? sql`NOT ${captureActionSql()}` : visibleCaptureActionSql(user),
    visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id }, scope),
  );
}
