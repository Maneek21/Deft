import { sql, type SQL } from 'drizzle-orm';
import { planOnceEnd } from './plan-once.js';
import { readableSpaceSql, type SpaceReaderOptions } from './space-visibility.js';

/**
 * The rooms of the plan row `alias` (an `agent_plans` row in scope) are all
 * readable by `reader`: its conversation (`conversation_id`, a space) and the
 * room of the chat message it was made for (`context.source_message_id`),
 * under the room's own read rule (`readableSpaceSql`: a member, archived or
 * not, or an unjoined public room for a non-guest member of the workspace),
 * and `reader` is an active member of the workspace. A plan that is given to
 * an agent runs as that agent and keeps what the agent read, so its reader is
 * a member and not a guest. A reference to no room
 * of the workspace adds no room; a message whose room is missing fails
 * closed, and so does a source reference that is not a string.
 *
 * A plan made by another plan's step carries that plan's conversation (the
 * executor passes it to the `create_plan` tool) and source message, so it
 * needs no link to its parent. No earlier release stored a source message on
 * a plan (no `createPlanRow` caller set it), so no plan is bound by its
 * source message alone.
 */
function planRoomsReadableSql(alias: string, reader: SQL, options?: SpaceReaderOptions): SQL {
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  const sourceMessageId = sql`(${col('context')}->>'source_message_id')`;
  // Never NULL: a NULL here would read as "readable" where callers default a
  // missing plan to true (DFX3 F2 review).
  return sql`COALESCE((
    COALESCE(jsonb_typeof(${col('context')}->'source_message_id'), 'string') = 'string'
    -- An active member of the workspace, room or not: nobody runs a departed
    -- member's plan for them.
    AND ${options?.activeNonGuest ? sql`true` : sql`EXISTS (SELECT 1 FROM org_members plan_reader_membership
      WHERE plan_reader_membership.org_id = ${col('org_id')}
        AND plan_reader_membership.user_id = ${reader}
        AND plan_reader_membership.is_active = true
        AND (${col('agent_employee_id')} IS NULL OR plan_reader_membership.role <> 'guest')${planOnceEnd(options)})`}
    -- Check each named room through one copy of the read rule. A message
    -- with a missing or foreign room still produces a row and fails it.
    AND (SELECT COALESCE(
        bool_and(${readableSpaceSql(reader, sql`bound.room_id`, col('org_id'), options)} IS TRUE),
        -- Older plans without a room may have come from a private room.
        -- Only API-created plans and managers pass when no reference resolves.
        (${col('context')}->>'created_via') IS NOT DISTINCT FROM 'api'
          OR EXISTS (SELECT 1 FROM org_members plan_manager_membership
            WHERE plan_manager_membership.org_id = ${col('org_id')}
              AND plan_manager_membership.user_id = ${reader}
              AND plan_manager_membership.is_active = true
              AND plan_manager_membership.role IN ('owner', 'admin')${planOnceEnd(options)})
      )
      FROM (
        SELECT id AS room_id FROM spaces
        WHERE id = ${col('conversation_id')} AND org_id = ${col('org_id')}
        UNION ALL
        SELECT space_id FROM messages
        WHERE id = ${sourceMessageId} AND org_id = ${col('org_id')}
        OFFSET 0
      ) bound)
  ), false)`;
}

/**
 * True while a plan's creator (`agent_plans.user_id`) can still read every
 * room the plan came from and is an active workspace member, and not a guest
 * when the plan is given to an agent (see `planRoomsReadableSql`). For a query whose `agent_plans` row is unaliased.
 *
 * Plan reads, edits, approvals, runs and resumes, and the executor before
 * every step, require it (check 13: nothing of a room a person lost stays
 * visible or runnable for them, and an owner/admin cannot run it for them).
 */
export function planCreatorKeepsRoomsSql(): SQL {
  return planRoomsReadableSql('agent_plans', sql.raw('agent_plans.user_id'));
}

/**
 * For a query over `agent_actions`: the action is not a plan step, or `reader`
 * (default: the plan's creator) can read every room of its plan. A plan step's
 * own row may name fewer rooms than its plan.
 */
export function actionPlanRoomsReadableSql(reader?: SQL, options?: SpaceReaderOptions): SQL {
  // A scalar subquery per row with a plan (primary-key lookup), never a
  // hashed subplan over every plan: most actions are not plan steps.
  return sql`(CASE WHEN agent_actions.plan_id IS NULL THEN true ELSE COALESCE((
    SELECT ${planRoomsReadableSql('step_plan', reader ?? sql.raw('step_plan.user_id'), options)}
    FROM agent_plans step_plan
    WHERE step_plan.id = agent_actions.plan_id
      AND step_plan.org_id = agent_actions.org_id
  ), true) END)`;
}
