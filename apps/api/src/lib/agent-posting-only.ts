import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';

/**
 * "Post messages only" for an AI employee (167 HOOKS H2).
 *
 * Stored as this marker in the employee's existing `disabled_tools` list, with
 * its channels in `space_ids`. It is an allow-list rule written into the
 * deny-list column: with the marker, every tool is off except Deft's own
 * `send_message` (and its deprecated twin `message_post`, held to the same
 * rules) and `ping_alive`, matched by exact name. Connector, App, private and
 * legacy tools are off whatever they are called, and so is any tool added
 * later. The employee may post only into the listed public or private
 * channels it can reach, gets no channel events and is never woken.
 */
export const POST_MESSAGES_ONLY_MARKER = 'deft:post-messages-only';

/** Entries in `disabled_tools` that start with this are Deft's own settings. */
export const RESERVED_DISABLED_TOOL_PREFIX = 'deft:';

const POSTING_ONLY_CALLABLE_TOOLS = new Set(['send_message', 'message_post', 'ping_alive']);
const POSTING_ONLY_LISTED_TOOLS = new Set(['send_message', 'ping_alive']);

export function isPostMessagesOnly(disabledTools: readonly string[] | null | undefined): boolean {
  return (disabledTools ?? []).includes(POST_MESSAGES_ONLY_MARKER);
}

/** Exact native name only: no provider prefix, alias or normalisation. */
export function postingOnlyCallableTool(toolName: string): boolean {
  return POSTING_ONLY_CALLABLE_TOOLS.has(toolName);
}

/** The tools a posting-only employee's tools list shows. */
export function postingOnlyListedTool(toolName: string): boolean {
  return POSTING_ONLY_LISTED_TOOLS.has(toolName);
}

/** The one `deft:` entry the server accepts in `disabled_tools`. */
export function unknownReservedDisabledTool(disabledTools: readonly string[] | null | undefined): string | null {
  return (disabledTools ?? []).find((entry) => entry.startsWith(RESERVED_DISABLED_TOOL_PREFIX)
    && entry !== POST_MESSAGES_ONLY_MARKER) ?? null;
}

/** SQL: the employee row (by its `disabled_tools` column) carries the marker. */
export function postingOnlyColumnSql(disabledToolsColumn: SQLWrapper): SQL {
  return sql`(${POST_MESSAGES_ONLY_MARKER} = any(coalesce(${disabledToolsColumn}, array[]::text[])))`;
}

/**
 * SQL: with the marker, the space must be a public or private channel listed
 * in the employee's `space_ids`. True for an employee without the marker.
 * Reads the live employee and space rows by alias.
 */
export function postingOnlySpaceRuleSql(employeeAlias: string, spaceAlias: string): SQL {
  const employee = (column: string) => sql`${sql.identifier(employeeAlias)}.${sql.identifier(column)}`;
  const space = (column: string) => sql`${sql.identifier(spaceAlias)}.${sql.identifier(column)}`;
  return sql`(not ${postingOnlyColumnSql(employee('disabled_tools'))}
    or (${space('type')} in ('public', 'private')
      and ${space('id')} = any(coalesce(${employee('space_ids')}, array[]::text[]))))`;
}

/**
 * SQL for the final write of a post: true for an employee without the marker;
 * with it, the space must be a listed public or private channel that is not
 * archived and, if private, has the employee as a member. Read from the live
 * rows inside the insert, so a change committed before it is honoured.
 */
export function postingOnlyWriteAllowedSql(orgId: SQLWrapper, employeeId: SQLWrapper, spaceId: SQLWrapper): SQL {
  return sql`(${employeeNotPostingOnlySql(orgId, employeeId)}
    or exists (select 1 from agent_employees posting_employee
      join spaces posting_space on posting_space.id = ${spaceId} and posting_space.org_id = posting_employee.org_id
      where posting_employee.id = ${employeeId} and posting_employee.org_id = ${orgId}
        and posting_employee.is_active = true and posting_employee.is_deleted = false
        and posting_space.is_archived = false
        and ${postingOnlySpaceRuleSql('posting_employee', 'posting_space')}
        and (posting_space.type = 'public' or exists (select 1 from space_members posting_member
          where posting_member.space_id = posting_space.id and posting_member.user_id = posting_employee.user_id))))`;
}

/** SQL: no employee with this id carries the marker. */
export function employeeNotPostingOnlySql(orgId: SQLWrapper, employeeId: SQLWrapper): SQL {
  return sql`not exists (select 1 from agent_employees posting_only_employee
    where posting_only_employee.id = ${employeeId} and posting_only_employee.org_id = ${orgId}
      and ${postingOnlyColumnSql(sql`posting_only_employee.disabled_tools`)})`;
}

/**
 * Drizzle condition on `agent_employees`: the row does not carry the marker.
 * Every path that queues work or events for an employee (mentions, task
 * assignments, triggers including agent webhooks, heartbeats) loads the
 * employee with it, so a "Post messages only" employee is never woken.
 */
export function employeeNotPostingOnlyCondition(): SQL {
  return sql`not ${postingOnlyColumnSql(agentEmployees.disabled_tools)}`;
}
