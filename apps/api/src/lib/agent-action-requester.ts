/**
 * Who requested an agent action, and who reviews it.
 *
 * An action's requester is its own `user_id`, except for Defty capture
 * actions (`source = 'defty_capture'`): the server writes those for a chat
 * message and stores the message author as `params.source_user_id` (or
 * `origin_user_id`), so that author is the requester. An agent employee's
 * proposal or decision card is requested by the person who asked for the work:
 * who wrote the message, assigned the task, or commented on the task or
 * document, as the server recorded it (see `askerSql`). The rule is written
 * once, in SQL (`actionRequesterIdSql`); readers in TypeScript load it for a
 * batch of rows with `loadActionRequesterIds`, which runs that same SQL.
 *
 * An action's reviewers are its requester when the requester is an active
 * human owner, admin or member of the action's workspace, and otherwise the workspace's
 * active owners and admins. An approver assignment
 * (`agent_action_approvers`) counts only when it names one of them.
 */
import { personalWorkAllowedSql } from './agent-personal-work.js';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';
import { agentEmployees, agentActionApprovers, agentActions, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { assigneeRoomSql } from './agent-action-review-gate.js';
import { agentAccessAllowsSql } from './agent-channel-authority.js';
import { visibleDocumentIdSql } from './document-access-sql.js';
import { restrictedTaskRuleSql, taskAliasColumns } from './task-visibility.js';

/** The only action source whose params name the requester. */
export const CAPTURE_ACTION_SOURCE = 'defty_capture';

/** A user id counts when it has a character other than ASCII whitespace (same set in SQL below). */
const HAS_NON_SPACE = /[^ \t\n\v\f\r]/;

/** The columns of an `agent_actions` row the requester rule reads. */
export type RequesterActionRow = {
  id: string;
  org_id: string;
  user_id: string;
  source: string | null;
  action: string;
  params: unknown;
  message_id: string | null;
  agent_employee_id: string | null;
  conversation_id: string | null;
  channel_event_id: string | null;
  created_at: Date | string;
};

/** A select of the columns in `RequesterActionRow`. */
export const requesterActionColumns = {
  id: agentActions.id,
  org_id: agentActions.org_id,
  user_id: agentActions.user_id,
  source: agentActions.source,
  action: agentActions.action,
  params: agentActions.params,
  message_id: agentActions.message_id,
  agent_employee_id: agentActions.agent_employee_id,
  conversation_id: agentActions.conversation_id,
  channel_event_id: agentActions.channel_event_id,
  created_at: agentActions.created_at,
};

/** The source message author of a capture action, or null for any other action. */
export function captureSourceUserId(row: Pick<RequesterActionRow, 'source' | 'params'>): string | null {
  if (row.source !== CAPTURE_ACTION_SOURCE) return null;
  if (!row.params || typeof row.params !== 'object' || Array.isArray(row.params)) return null;
  const params = row.params as Record<string, unknown>;
  const claimed = params.source_user_id ?? params.origin_user_id;
  return typeof claimed === 'string' && HAS_NON_SPACE.test(claimed) ? claimed : null;
}

function timestampText(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * The requester of each row, by action id: `actionRequesterIdSql` evaluated
 * over the given rows in one query, whatever their number. The rows need not
 * be committed. Pass the caller's transaction as `executor` to read on its
 * connection rather than take a second one from the pool.
 */
export async function loadActionRequesterIds(rows: readonly RequesterActionRow[],
  executor: Pick<typeof db, 'execute'> = db): Promise<Map<string, string>> {
  const requesters = new Map<string, string>();
  if (rows.length === 0) return requesters;
  const unique = [...new Map(rows.map((row) => [row.id, row])).values()];
  const input = JSON.stringify(unique.map((row) => ({
    id: row.id,
    org_id: row.org_id,
    user_id: row.user_id,
    source: row.source,
    action: row.action,
    params: row.params ?? null,
    message_id: row.message_id,
    agent_employee_id: row.agent_employee_id,
    conversation_id: row.conversation_id,
    channel_event_id: row.channel_event_id,
    created_at: timestampText(row.created_at),
  })));
  const result = await executor.execute(sql`SELECT requester_row.id, ${actionRequesterIdSql('requester_row')} AS requester_id
    FROM jsonb_to_recordset(${input}::jsonb) AS requester_row(
      id text, org_id text, user_id text, source text, action text, params jsonb,
      message_id text, agent_employee_id text, conversation_id text, channel_event_id text, created_at timestamp
    )`);
  for (const row of result.rows as Array<{ id: string; requester_id: string }>) requesters.set(row.id, row.requester_id);
  return requesters;
}

/** The requester of one row (see `loadActionRequesterIds`). */
export async function loadActionRequesterId(row: RequesterActionRow, executor: Pick<typeof db, 'execute'> = db): Promise<string> {
  return (await loadActionRequesterIds([row], executor)).get(row.id) ?? row.user_id;
}

const REQUESTER_COLUMN_NAMES = [
  'source', 'action', 'params', 'user_id', 'org_id', 'message_id', 'agent_employee_id', 'conversation_id', 'channel_event_id', 'created_at',
] as const;

function actionColumns(alias?: string): Record<(typeof REQUESTER_COLUMN_NAMES)[number], SQL> {
  if (alias && !/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`invalid agent_actions alias: ${alias}`);
  return Object.fromEntries(REQUESTER_COLUMN_NAMES.map((name) => [
    name,
    alias ? sql.raw(`${alias}.${name}`) : sql`${agentActions[name]}`,
  ])) as Record<(typeof REQUESTER_COLUMN_NAMES)[number], SQL>;
}

/** How long after the server records a delivery a proposal citing it may bind its author. */
export const MESSAGE_BINDING_WINDOW = '24 hours';

/** The deliveries a person makes by asking. A status change, a heartbeat or a webhook asks for nothing. */
const ASKING_EVENT_KINDS = ['message.created', 'task.assigned', 'task.commented', 'document.commented'] as const;

/** The proposals that name the task they are about in `params.task_id`; the id alone proves nothing (see `askerSql`). */
const TASK_PROPOSAL_ACTIONS = ['task_update', 'add_task_comment', 'external_decision'] as const;

/** Approvals followed back to the first request, as the source check follows them (lib/agent-channel-authority.ts). */
const MAX_APPROVAL_STEPS = 16;

const sqlList = (values: readonly string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);

/**
 * The person who asked an agent employee for the work behind a proposal or a
 * decision card, or null when the server recorded none. The request is a
 * delivery the server wrote for this employee, never an id the agent sent:
 *  - the delivery the call was handling (`channel_event_id`); after an
 *    approval, the one the approved action was made for, not the approver;
 *  - with no such delivery, the cited message's own delivery;
 *  - when neither is a request (a status change, a heartbeat, no delivery at
 *    all), the last time someone assigned the task in hand to this employee.
 * The asker must now be an active human member who is not a guest, and:
 *  - for a message, the server recorded their role then as not a guest, the
 *    proposal names no other message or room and was made within
 *    MESSAGE_BINDING_WINDOW, the message is not deleted, its room is not
 *    archived, they and the employee (not Defty) can read it;
 *  - for a task, they can still see it;
 *  - for a document comment, the thread still exists and they can open its document.
 */
function askerSql(c: ReturnType<typeof actionColumns>, sourceless: boolean): SQL {
  const taskNamed = (row: Pick<typeof c, 'action' | 'params'>) => sql`(CASE
    WHEN ${row.action} IN (${sqlList(TASK_PROPOSAL_ACTIONS)}) AND jsonb_typeof(${row.params}->'task_id') = 'string'
    THEN ${row.params}->>'task_id' END)`;
  // A row read in TypeScript carries milliseconds, so times compare at that precision.
  const madeAt = (at: SQL) => sql`date_trunc('milliseconds', ${at})`;
  // The next copy of a repeating task is made with no assignment of its own, so the whole series counts.
  // Pick the latest assignment across employees *before* testing its recipient
  // and time. Reassignment to a person need not have produced a delivery.
  const lastAssignment = (taskId: SQL, at: SQL, decision: SQL) => sql`(SELECT CASE
      WHEN assigned.agent_employee_id = ${c.agent_employee_id}
        AND assigned.created_at < ${madeAt(at)} + interval '1 millisecond'
        AND assigned.status <> 'cancelled'
        AND (NOT ${decision} OR (assigned.source_id = ${taskId}
          AND assigned.status IN ('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')
          AND assigned.completed_at IS NULL AND assigned.work_outcome IS NULL))
      THEN assigned.id END
    FROM agent_channel_events assigned
    WHERE assigned.org_id = ${c.org_id} AND assigned.kind = 'task.assigned' AND assigned.source_kind = 'task'
      AND coalesce(assigned.payload->>'recurrence_source_id', assigned.source_id)
        = (SELECT coalesce(named.recurrence_source_id, named.id) FROM tasks named
          WHERE named.id = ${taskId} AND named.org_id = ${c.org_id} AND named.is_deleted = false
            AND (SELECT NOT project.is_deleted FROM projects project
              WHERE project.id = named.project_id AND project.org_id = named.org_id)
            AND named.status NOT IN ('done', 'cancelled')
            AND named.assignee_id = (SELECT recipient.user_id FROM agent_employees recipient
              WHERE recipient.org_id = ${c.org_id} AND recipient.id = ${c.agent_employee_id}))
    ORDER BY assigned.created_at DESC, assigned.id DESC LIMIT 1)`;
  // Each check is its own scalar subquery so the planner treats it as a small
  // separate plan rather than one large join (the rule is inlined into many
  // statements, and a backend keeps the memory planning them took).
  const askerNow = sql`(SELECT true FROM users asker
        WHERE asker.id = asked.actor_user_id AND asker.kind = 'human' AND asker.is_agent = false
        LIMIT 1)
      AND (SELECT true FROM org_members asker_member
        WHERE asker_member.org_id = asked.org_id AND asker_member.user_id = asked.actor_user_id
          AND asker_member.is_active = true AND asker_member.role IN ('owner', 'admin', 'member')
        LIMIT 1)`;
  // `askerNow` has ruled out a guest.
  const seesTask = (taskId: SQL) => sql`(SELECT ${restrictedTaskRuleSql(sql`asked.actor_user_id`, taskAliasColumns('asked_task'))}
          FROM tasks asked_task WHERE asked_task.id = ${taskId} AND asked_task.org_id = asked.org_id AND asked_task.is_deleted = false
            AND (SELECT NOT project.is_deleted FROM projects project
              WHERE project.id = asked_task.project_id AND project.org_id = asked_task.org_id))`;
  // The employee's ability to work now does not change who asked for the
  // proposal. The person still needs the policy and room access below.
  const askedEmployee = (seat: SQL) => sql`(SELECT true FROM agent_employees asked_employee
        WHERE asked_employee.id = ${c.agent_employee_id}
          AND asked_employee.org_id = asked.org_id
          AND ${agentAccessAllowsSql({
            orgId: sql`asked_employee.org_id`, employeeId: sql`asked_employee.id`, ownerId: sql`asked_employee.created_by`,
            runtimeKind: sql`asked_employee.runtime_kind`, overrides: sql`asked_employee.heartbeat_overrides`,
          }, sql`asked.actor_user_id`)}
          AND NOT (asked_employee.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} AND asked_employee.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG})${seat}
        LIMIT 1)`;
  if (sourceless) {
    return sql`(SELECT asked.actor_user_id FROM agent_channel_events asked
      WHERE asked.id = ${lastAssignment(taskNamed(c), c.created_at, sql`(${c.action} = 'external_decision')`)}
        AND ${askerNow} AND ${askedEmployee(sql``)} AND ${seesTask(taskNamed(c))})`;
  }
  return sql`(WITH RECURSIVE request AS (
      SELECT ${c.channel_event_id} AS event_id, ${c.message_id} AS message_id, ${c.conversation_id} AS conversation_id,
        ${taskNamed(c)} AS task_id, ${c.created_at} AS made_at, (${c.action} = 'external_decision') AS decision, 0 AS step
      UNION ALL
      SELECT approved.channel_event_id, approved.message_id, approved.conversation_id,
        ${taskNamed({ action: sql`approved.action`, params: sql`approved.params` })}, approved.created_at, approved.action = 'external_decision', request.step + 1
      FROM request
      JOIN agent_channel_events resolved ON resolved.id = request.event_id AND resolved.kind = 'approval.resolved'
        AND resolved.org_id = ${c.org_id} AND resolved.agent_employee_id = ${c.agent_employee_id}
      JOIN agent_actions approved ON approved.id = split_part(resolved.idempotency_key, ':', 2)
        AND approved.org_id = ${c.org_id} AND approved.agent_employee_id = ${c.agent_employee_id}
      WHERE request.step < ${MAX_APPROVAL_STEPS}
    )
    SELECT asked.actor_user_id
    FROM (SELECT * FROM request ORDER BY step DESC LIMIT 1) request
    LEFT JOIN agent_channel_events handled ON handled.id = request.event_id
      AND handled.org_id = ${c.org_id} AND handled.agent_employee_id = ${c.agent_employee_id}
    JOIN agent_channel_events asked ON asked.id = (CASE
      WHEN request.event_id IS NOT NULL AND handled.id IS NULL THEN NULL
      WHEN handled.kind IN (${sqlList(ASKING_EVENT_KINDS)}) THEN handled.id
      ELSE coalesce(
        (SELECT cited.id FROM agent_channel_events cited
          WHERE request.event_id IS NULL AND cited.org_id = ${c.org_id} AND cited.agent_employee_id = ${c.agent_employee_id}
            AND cited.idempotency_key = 'message:' || request.message_id || ':employee:' || ${c.agent_employee_id}),
        ${lastAssignment(sql`(CASE WHEN handled.kind = 'task.status_changed' THEN handled.source_id ELSE request.task_id END)`,
          sql`request.made_at`, sql`request.decision`)})
      END)
    WHERE asked.org_id = ${c.org_id}
      AND asked.agent_employee_id = ${c.agent_employee_id}
      AND ${askerNow}
      AND ${askedEmployee(sql`
          AND (asked.kind <> 'message.created' OR (SELECT true FROM spaces asked_space
            WHERE asked_space.id = asked.space_id AND asked_space.org_id = asked.org_id
              AND asked_space.is_archived = false
              AND (asked_space.type = 'public' OR (
                (SELECT true FROM space_members seat WHERE seat.space_id = asked.space_id AND seat.user_id = asked_employee.user_id)
                AND (SELECT true FROM space_members reader WHERE reader.space_id = asked.space_id AND reader.user_id = asked.actor_user_id)
              ))))`)}
      AND (CASE
        WHEN asked.kind = 'message.created' THEN asked.source_kind = 'message'
          AND asked.payload->>'author_role' IN ('owner', 'admin', 'member')
          AND (request.message_id IS NULL OR request.message_id = asked.source_id)
          AND (request.conversation_id IS NULL OR request.conversation_id = asked.space_id)
          AND date_trunc('milliseconds', asked.created_at) <= ${madeAt(sql`request.made_at`)}
          AND ${madeAt(sql`request.made_at`)} <= date_trunc('milliseconds', asked.created_at) + ${MESSAGE_BINDING_WINDOW}::interval
          AND (SELECT true FROM messages asked_message
            WHERE asked_message.id = asked.source_id
              AND asked_message.org_id = asked.org_id
              AND asked_message.space_id = asked.space_id
              AND asked_message.user_id = asked.actor_user_id
              AND asked_message.is_deleted = false
            LIMIT 1)
        WHEN asked.source_kind = 'task' THEN ${seesTask(sql`(CASE
          WHEN handled.kind IN ('task.assigned', 'task.commented', 'task.status_changed') THEN handled.source_id
          ELSE request.task_id END)`)}
        ELSE asked.kind = 'document.commented' AND asked.source_kind = 'document_comment'
          AND (SELECT ${visibleDocumentIdSql(sql`asked.actor_user_id`, sql`asked.org_id`, sql`thread.document_id`)}
            FROM document_comments thread
            WHERE thread.id = asked.source_id AND thread.org_id = asked.org_id AND thread.is_deleted = false)
      END)
    LIMIT 1)`;
}

/**
 * Which rows a statement can meet, so it plans no more of the rule than they
 * need (the answer is the whole rule's on them):
 *  - `any`: every row, the whole rule;
 *  - `defty`: Defty's own actions and captures only, which nobody asked an employee for;
 *  - `sourceless`: rows with neither a message nor a delivery, whose only record is the task they name.
 */
export type RequesterRows = 'any' | 'defty' | 'sourceless';

/**
 * The requester of an `agent_actions` row (or of the given alias of it in the
 * surrounding query): the one statement of the rule.
 */
export function actionRequesterIdSql(alias?: string, rows: RequesterRows = 'any'): SQL<string> {
  const c = actionColumns(alias);
  const claimed = sql`(CASE
    WHEN coalesce(jsonb_typeof(${c.params}->'source_user_id'), 'null') <> 'null' THEN ${c.params}->'source_user_id'
    ELSE ${c.params}->'origin_user_id'
  END)`;
  return sql<string>`(CASE
    WHEN ${c.source} = ${CAPTURE_ACTION_SOURCE}
      AND jsonb_typeof(${claimed}) = 'string'
      AND btrim(${claimed} #>> '{}', ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13)) <> ''
    THEN ${claimed} #>> '{}'${rows === 'defty' ? sql`` : sql`
    WHEN ${c.agent_employee_id} IS NOT NULL AND ${c.channel_event_id} IS NULL AND ${c.message_id} IS NULL
      AND ${c.action} <> 'edit_document' AND EXISTS (SELECT FROM ${agentEmployees}
        WHERE ${agentEmployees.org_id} = ${c.org_id} AND ${agentEmployees.id} = ${c.agent_employee_id}
          AND ${agentEmployees.user_id} = ${c.user_id} AND ${personalEmployeeSql()})
    THEN coalesce((SELECT ${currentEmployeeOwnerSql(agentEmployees.org_id)} FROM ${agentEmployees}
      WHERE ${agentEmployees.org_id} = ${c.org_id} AND ${agentEmployees.id} = ${c.agent_employee_id}), ${c.user_id})
    WHEN ${c.source} IN ('mcp', 'external_decision') AND ${c.agent_employee_id} IS NOT NULL
    THEN coalesce(${askerSql(c, rows === 'sourceless')},
      -- Older decision cards and request_human_approval stored the maker.
      -- Other MCP rows can carry a person's own request.
      (SELECT card_employee.user_id FROM agent_employees card_employee
        WHERE card_employee.id = ${c.agent_employee_id} AND card_employee.org_id = ${c.org_id}
          AND (${c.source} = 'external_decision' OR ${c.params} ? 'requested_by_agent')
          AND card_employee.runtime_kind <> ${DEFTY_SYSTEM_RUNTIME_KIND}),
      ${c.user_id})`}
    ELSE ${c.user_id}
  END)`;
}

/**
 * True when the user (an SQL expression) is a reviewer of the action: its
 * requester when that is an active human member of the action's workspace,
 * otherwise an active owner/admin of that workspace. `requester` is the
 * row's requester when the statement already has it.
 */
export function actionReviewerSql(userId: SQL, alias?: string, requester: SQL = actionRequesterIdSql(alias)): SQL<boolean> {
  const c = actionColumns(alias);
  const personal = personalWorkAllowedSql({ kind: 'operator', orgId: c.org_id,
    employeeId: c.agent_employee_id, actor: userId, review: true });
  return sql<boolean>`(SELECT ${personal} AND CASE
    WHEN EXISTS (
      SELECT 1 FROM users requester_u
      INNER JOIN org_members requester_m ON requester_m.user_id = requester_u.id
      WHERE requester_u.id = action_requester.id
        AND requester_m.org_id = ${c.org_id}
        AND requester_m.is_active = true AND requester_m.role IN ('owner', 'admin', 'member')
        AND requester_u.is_agent = false
        AND requester_u.kind = 'human'
    ) THEN ${userId} = action_requester.id
    -- A document suggestion requires its own asker, including on reject.
    ELSE ${c.action} <> 'edit_document' AND EXISTS (
      SELECT 1 FROM org_members reviewer_m
      WHERE reviewer_m.org_id = ${c.org_id}
        AND reviewer_m.user_id = ${userId}
        AND reviewer_m.is_active = true
        AND reviewer_m.role IN ('owner', 'admin')
    )
  END FROM (SELECT ${requester} AS id OFFSET 0) action_requester)`;
}

/**
 * True for every action of `orgId` that `userId` may review, and cheap to test:
 * `actionReviewerSql` accepts a user only as the action's requester when that
 * is an active human member of the action's workspace, and otherwise as an
 * active owner/admin of it, so a reviewer is the requester, or an owner/admin
 * of an action whose requester is not an active human member. It may also be
 * true for actions the user does not review, so it only narrows which rows the
 * full review check runs on (`CASE WHEN candidate THEN check ELSE false END`).
 * For actions of `orgId` only.
 */
export function actionReviewerCandidateSql(userId: string, orgId: string, requester: SQL = actionRequesterIdSql()): SQL<boolean> {
  return sql<boolean>`(SELECT candidate_requester.id = ${userId}
    OR (EXISTS (SELECT 1 FROM ${orgMembers} candidate_admin
          WHERE candidate_admin.org_id = ${orgId} AND candidate_admin.user_id = ${userId}
            AND candidate_admin.is_active = true AND candidate_admin.role IN ('owner', 'admin'))
      AND COALESCE(candidate_requester.id NOT IN (SELECT candidate_human.id FROM users candidate_human
          INNER JOIN ${orgMembers} candidate_member ON candidate_member.user_id = candidate_human.id
          WHERE candidate_member.org_id = ${orgId} AND candidate_member.is_active = true
            AND candidate_member.role IN ('owner', 'admin', 'member')
            AND candidate_human.is_agent = false AND candidate_human.kind = 'human'), true))
    FROM (SELECT ${requester} AS id OFFSET 0) candidate_requester)`;
}

/** Bind once per action for the candidate, review gate and optional team filter. */
export function withActionRequesterSql(condition: (requester: SQL) => SQL): SQL {
  return sql`(SELECT ${condition(sql`bound_requester.id`)}
    FROM (SELECT ${actionRequesterIdSql()} AS id OFFSET 0) bound_requester)`;
}

/**
 * True when `userId` reviews the `agent_actions` row: a reviewer of it who,
 * when the action has assignments naming its reviewers who still pass its
 * room and source checks, holds one of them.
 * `pendingOnly` limits the user's own assignment to an undecided one.
 */
export function actionReviewAssignmentSql(userId: string | SQL, options: { pendingOnly?: boolean } = {}): SQL<boolean> {
  return sql<boolean>`(${actionReviewerSql(sql`${userId}`)} AND (
    EXISTS (
      SELECT 1 FROM ${agentActionApprovers} own_ap
      WHERE own_ap.action_id = ${agentActions.id}
        AND own_ap.org_id = ${agentActions.org_id}
        AND own_ap.user_id = ${userId}
        ${options.pendingOnly ? sql`AND own_ap.decision = 'pending'` : sql``}
    )
    OR NOT EXISTS (
      SELECT 1 FROM ${agentActionApprovers} any_ap
      WHERE any_ap.action_id = ${agentActions.id}
        AND any_ap.org_id = ${agentActions.org_id}
        AND ${actionReviewerSql(sql`any_ap.user_id`)}
        AND ${assigneeRoomSql(sql`any_ap.user_id`)}
    )
  ))`;
}

/**
 * The reviewers of each action, by action id, in three queries whatever the
 * number of actions.
 */
export async function loadActionReviewers(actions: readonly RequesterActionRow[]): Promise<Map<string, string[]>> {
  const reviewers = new Map<string, string[]>();
  if (actions.length === 0) return reviewers;
  const requesterOf = await loadActionRequesterIds(actions);
  const requesterId = (action: RequesterActionRow) => requesterOf.get(action.id) ?? action.user_id;
  const orgIds = [...new Set(actions.map((action) => action.org_id))];
  const requesterIds = [...new Set(actions.map(requesterId))];
  const activeHumans = new Set((await db
    .select({ user_id: users.id, org_id: orgMembers.org_id })
    .from(users)
    .innerJoin(orgMembers, eq(orgMembers.user_id, users.id))
    .where(and(
      inArray(users.id, requesterIds),
      inArray(orgMembers.org_id, orgIds),
      eq(orgMembers.is_active, true),
      inArray(orgMembers.role, ['owner', 'admin', 'member']),
      eq(users.is_agent, false),
      eq(users.kind, 'human'),
    ))).map((row) => `${row.org_id}\u0000${row.user_id}`));
  const fallbackOrgIds = [...new Set(actions
    .filter((action) => !activeHumans.has(`${action.org_id}\u0000${requesterId(action)}`))
    .map((action) => action.org_id))];
  const adminsByOrg = new Map<string, string[]>();
  if (fallbackOrgIds.length > 0) {
    for (const row of await db
      .select({ user_id: orgMembers.user_id, org_id: orgMembers.org_id })
      .from(orgMembers)
      .where(and(
        inArray(orgMembers.org_id, fallbackOrgIds),
        eq(orgMembers.is_active, true),
        inArray(orgMembers.role, ['owner', 'admin']),
      ))) {
      const admins = adminsByOrg.get(row.org_id) ?? [];
      if (!admins.includes(row.user_id)) admins.push(row.user_id);
      adminsByOrg.set(row.org_id, admins);
    }
  }
  for (const action of actions) {
    const requester = requesterId(action);
    reviewers.set(action.id, activeHumans.has(`${action.org_id}\u0000${requester}`)
      ? [requester]
      : action.action === 'edit_document' ? [] : [...(adminsByOrg.get(action.org_id) ?? [])]);
  }
  return reviewers;
}
