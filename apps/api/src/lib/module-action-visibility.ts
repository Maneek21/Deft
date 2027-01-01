import { and, inArray, notInArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentActionApprovers, agentActions, attentionItems, notes, wikiPages } from '@deft/db/schema';
import { visibleCaptureActionSql } from './agent-action-visibility.js';
import { visibleDocumentIdSql } from './document-access-sql.js';
import { isGuestRole } from './people-visibility-sql.js';
import { legacyNoteVisibleSql } from './legacy-note-rule.js';
import { SPECIAL_APPROVAL_ACTIONS } from './pending-approval-audience.js';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';
import { sinceWikiReadersChangedSql, visibleWikiPageCondition } from './wiki-visibility.js';
import { actionAskerAuthoritySql, currentAgentActionSourceAuthoritySql, currentUserSpaceAuthoritySql, type SourcePurpose } from './agent-channel-authority.js';
import { currentRoleReviewableActionSql, reviewsActionSql } from './agent-action-review-gate.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { postingOnlyColumnSql } from './agent-posting-only.js';
import { actionRequesterIdSql, actionReviewerSql, withActionRequesterSql } from './agent-action-requester.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { readableSpaceSql } from './space-visibility.js';
import { actionPlanRoomsReadableSql } from './plan-room-access.js';
import type { BoundRequester, RequesterRows } from './agent-action-requester.js';

/** The internal Defty action envelope has a different, established source contract. */
export function canonicalDeftyActionSql(
  employeeId: SQLWrapper = agentActions.agent_employee_id,
  orgId: SQLWrapper = agentActions.org_id,
): SQL {
  return sql`exists (select 1 from agent_employees internal_employee
    where internal_employee.id = ${employeeId} and internal_employee.org_id = ${orgId}
      and internal_employee.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} and internal_employee.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG}
      and internal_employee.is_byoa = false and internal_employee.is_active = true)`;
}

/**
 * The rooms a Defty action (no employee, or the Defty envelope) came from: the
 * conversation it was proposed in (`conversation_id`, a space id; plan steps
 * carry only this), the room of the chat message it is attached to
 * (`message_id`), and the room of the source message the worker verified for
 * it (`params.source_message_id`), which can be another room. Only a user who
 * can read every one of them now may review the action, and a member or guest
 * who is not an owner/admin sees it in any action list only while they can
 * (check 13, fix 1: nothing of a space a person lost stays visible to them).
 * A reference to no room of the workspace adds no room.
 *
 * `review` (the default) is the review gate's rule: the room is active and
 * the user a member, or it is public and they may read it unjoined.
 * `reviewer` is the same check after actionReviewerSql has ruled out guests.
 * `history` is the room's own read rule (`readableSpaceSql`): a member reads
 * it archived or not, so archiving a room does not empty its members'
 * action history. Captures carry their room in params
 * (`visibleCaptureActionSql`); employee actions follow their own source rule
 * (`currentAgentActionSourceAuthoritySql`).
 */
export function sourceMessageRoomSql(userId: string | SQL, rule: 'review' | 'history' | 'reviewer' = 'review'): SQL {
  // CASE keeps the order: rows without a room reference, captures and
  // employee actions never run the room lookups.
  // DFX3: a plan step, an employee's included, also needs `userId` to read
  // its plan's rooms (the step's own row may name fewer), for every reader
  // and in the review gate (pending lists, Inbox, approval retries). A scalar
  // lookup per plan step, so rows without a plan pay nothing.
  return sql`((CASE
    WHEN ${agentActions.conversation_id} IS NULL AND ${agentActions.message_id} IS NULL
      AND (${agentActions.params}->>'source_message_id') IS NULL THEN true
    WHEN COALESCE(${agentActions.source} = 'defty_capture', false) THEN true
    WHEN ${agentActions.agent_employee_id} IS NOT NULL AND NOT ${canonicalDeftyActionSql()} THEN true
    ELSE ${referencedRoomsReadableSql(userId, rule)}
    END) AND ${actionPlanRoomsReadableSql(sql`${userId}`)})`;
}

/**
 * The room lookups of `sourceMessageRoomSql`, for any action row: its
 * conversation room and the rooms of `message_id` and
 * `params.source_message_id` are each readable by `userId` under `rule`.
 */
function referencedRoomsReadableSql(userId: string | SQL, rule: 'review' | 'history' | 'reviewer'): SQL {
  // A reviewer is already an active non-guest. Check the referenced rooms
  // together so the gate needs one seat lookup and no guest lookups.
  if (rule === 'reviewer') return sql`NOT EXISTS (
    SELECT 1 FROM (
      SELECT id, type, is_archived FROM spaces
      WHERE id = ${agentActions.conversation_id} AND org_id = ${agentActions.org_id}
      UNION ALL
      SELECT room.id, room.type, room.is_archived FROM messages msg
      LEFT JOIN spaces room ON room.id = msg.space_id AND room.org_id = msg.org_id
      WHERE msg.id IN (${agentActions.message_id}, ${agentActions.params}->>'source_message_id')
        AND msg.org_id = ${agentActions.org_id}
      OFFSET 0
    ) referenced
    WHERE referenced.is_archived IS NOT FALSE OR (referenced.type IS DISTINCT FROM 'public'
      AND NOT EXISTS (SELECT 1 FROM space_members seat
        WHERE seat.space_id = referenced.id AND seat.user_id = ${userId}))
  )`;
  const readable = (room: string) => rule === 'history'
    ? readableSpaceSql(userId, sql.raw(`${room}.id`), sql.raw(`${room}.org_id`))
    : currentUserSpaceAuthoritySql(sql.raw(`${room}.org_id`), sql`${userId}`, sql.raw(`${room}.id`));
  return sql`(NOT EXISTS (
        SELECT 1 FROM spaces conversation_room
        WHERE conversation_room.id = ${agentActions.conversation_id}
          AND conversation_room.org_id = ${agentActions.org_id}
          AND NOT ${readable('conversation_room')}
      )
      AND NOT EXISTS (
        SELECT 1 FROM messages room_message
        -- A message whose room is missing or in another workspace fails closed.
        LEFT JOIN spaces message_room
          ON message_room.id = room_message.space_id AND message_room.org_id = room_message.org_id
        WHERE room_message.id IN (${agentActions.message_id}, ${agentActions.params}->>'source_message_id')
          AND room_message.org_id = ${agentActions.org_id}
          AND NOT COALESCE(${readable('message_room')}, false)
      ))`;
}

/**
 * True while the action's requester (`actionRequesterIdSql`) can still read,
 * now, every room a Defty action came from (DFX1's history rule), and is an
 * active member of the workspace whenever the action names a room. For a
 * capture the rooms include its captured room (params). False once they lost
 * one: removed from it, left it, it was made private without them, they left
 * the workspace or became a guest of it (no unjoined public rooms). An
 * employee's action follows the person whose request it answers
 * (`actionAskerAuthoritySql`). Actions that name no room are true. A reference to a room that
 * is not in the workspace adds no room. An archived room stays readable for
 * its members (an archived public room is not readable unjoined).
 *
 * DFX2: the pending-approval claims evaluate this in the claiming statement,
 * and the access changes that end a room close the pending ones in their own
 * transaction (lib/lost-room-action-cancellation.ts), with a sweep behind.
 */
export function requesterKeepsSourceRoomsSql(): SQL {
  // Read only for Defty's actions and captures (the CASE below).
  const requester = actionRequesterIdSql(undefined, 'defty');
  const isCapture = sql`COALESCE(${agentActions.source} = 'defty_capture', false)`;
  const captureRoom = sql`COALESCE(
    ${agentActions.params}->>'source_space_id',
    ${agentActions.params}->>'origin_space_id',
    ${agentActions.params}->>'space_id')`;
  const namesRoom = sql`(${agentActions.conversation_id} IS NOT NULL OR ${agentActions.message_id} IS NOT NULL
    OR (${agentActions.params}->>'source_message_id') IS NOT NULL)`;
  // A person who leaves the workspace loses its room memberships with it;
  // requiring the workspace membership too also covers a room membership
  // added concurrently with the removal.
  const activeMember = sql`EXISTS (SELECT 1 FROM org_members requester_membership
    WHERE requester_membership.org_id = ${agentActions.org_id}
      AND requester_membership.user_id = ${requester}
      AND requester_membership.is_active = true)`;
  const captureRoomReadable = sql`NOT EXISTS (
      SELECT 1 FROM spaces capture_room
      WHERE capture_room.id = ${captureRoom}
        AND capture_room.org_id = ${agentActions.org_id}
        AND NOT ${readableSpaceSql(requester, sql.raw('capture_room.id'), sql.raw('capture_room.org_id'))}
    )`;
  // A reference that resolves to no room of the workspace adds no room, so
  // the membership check applies only when one does resolve.
  const resolvesRoom = (withCapture: boolean) => sql`(EXISTS (SELECT 1 FROM spaces named_room
      WHERE named_room.org_id = ${agentActions.org_id}
        AND named_room.id IN (${agentActions.conversation_id}${withCapture ? sql`, ${captureRoom}` : sql``}))
    OR EXISTS (SELECT 1 FROM messages named_message
      WHERE named_message.org_id = ${agentActions.org_id}
        AND named_message.id IN (${agentActions.message_id}, ${agentActions.params}->>'source_message_id')))`;
  // A plan step also needs its plan's creator to keep the plan's rooms
  // (DFX3): its own row may name fewer rooms than the plan.
  const planRoomsKept = actionPlanRoomsReadableSql();
  return sql`(${planRoomsKept} AND (CASE
    WHEN ${agentActions.agent_employee_id} IS NOT NULL AND NOT ${canonicalDeftyActionSql()} AND NOT ${isCapture} THEN ${actionAskerAuthoritySql()}
    WHEN ${isCapture} THEN (${captureRoom} IS NULL AND NOT ${namesRoom})
      OR ((NOT ${resolvesRoom(true)} OR ${activeMember}) AND ${captureRoomReadable} AND ${referencedRoomsReadableSql(requester, 'history')})
    WHEN NOT ${namesRoom} THEN true
    ELSE (NOT ${resolvesRoom(false)} OR ${activeMember}) AND ${referencedRoomsReadableSql(requester, 'history')}
  END))`;
}

/** Source snapshots remain governed by their canonical source's current audience. */
export function visibleAgentActionSourceSql(options?: {
  userId?: string | SQL; orgId?: string | SQL; agentEmployeeId?: string;
  bound?: BoundRequester; noChannelEvents?: boolean; purpose?: SourcePurpose;
}): SQL {
  const reader = options?.userId ? sql`${options.userId}` : options?.agentEmployeeId ? sql`(
    select reader_employee.user_id from agent_employees reader_employee
    where reader_employee.id = ${options.agentEmployeeId}
      ${options.orgId ? sql`and reader_employee.org_id = ${options.orgId}` : sql``}
      and reader_employee.is_active = true and reader_employee.is_deleted = false
  )` : undefined;
  return sql`case when ${agentActions.agent_employee_id} is null or ${canonicalDeftyActionSql()}
    then true
    else ${currentAgentActionSourceAuthoritySql('agent_actions', reader, options?.bound, options?.noChannelEvents, options?.purpose)} end`;
}

/**
 * D-003 (release 162): a reader sees that an action happened (its type,
 * actor, time and status: owners and admins for governance, others because
 * they read the room it was asked in), but not its content when they cannot
 * read where it came from or what it touches. This is the one rule. Every
 * reader of action rows asks it of the rows it read (`withContentVisible`,
 * action-content.ts) and passes each row through `redactActionContent`.
 *
 * The same for every role: the row rule (`visibleModuleActionSql`) asks where
 * an action came from, never what it touches, and a guest reads rooms whose
 * agent writes pages and tasks the guest cannot open. True without a reader
 * (an agent's own reads). For a person it is true when:
 *  - they are the requester;
 *  - they hold an approver assignment and review the action
 *    (`assignedReviewerSql`), and read the rooms it came from, as the approve
 *    and reject routes ask: an assigned admin keeps what it needs to decide;
 *  - the action is an App Run release or record-mirror nomination, which
 *    owners/admins approve by their own path;
 *  - otherwise, they read the action's rooms (including the plan's rooms
 *    for both Defty and outside agents) and targets (`actionTargetsReadableSql`).
 *    Defty needs a room reference or a plan. Unless they decide a waiting
 *    action (`reviewsActionSql`), they also need access to the plan's tasks
 *    and the history of each Knowledge page it names (`actionSinceWikiReadersSql`).
 *    An employee action's source is already required by its row rule. What it
 *    asks to do is told to a member or guest by this point only once it was
 *    done and its result names what it touched (`agentRequestDoneSql`).
 */
export function actionContentVisibleSql(
  role: string | undefined,
  options?: { userId?: string | SQL; orgId?: string | SQL },
): SQL<boolean> {
  if (!options?.userId) return sql<boolean>`true`;
  const { asked, assigned, rooms, readable, told } = actionContentParts(role, options.userId, options.orgId);
  // Who asked is read once, for both checks of the reviewer: each costs a backend memory to plan.
  return sql<boolean>`COALESCE(${withActionRequesterSql((requester) => sql`(${asked(requester)}
    OR (${rooms} AND (${assigned(requester)} OR (${readable} AND (${told}
      OR (${agentActions.approval_status} = 'pending' AND ${reviewsActionSql(options.userId!, undefined, requester)}))))))`)}, false)`;
}

/**
 * `actionContentVisibleSql` without the check of the approve and reject
 * routes, which takes a backend as much memory to plan as the rest: 'told',
 * or 'decides' for a pending action told only to a person who decides it, or
 * null.
 */
export function actionContentStateSql(role: string | undefined, userId: string, orgId: string): SQL<'told' | 'decides' | null> {
  const { asked, assigned, rooms, readable, told } = actionContentParts(role, userId, orgId);
  return sql<'told' | 'decides' | null>`${withActionRequesterSql((requester) => sql`(CASE
    WHEN ${asked(requester)} THEN 'told'
    WHEN ${rooms} THEN CASE WHEN ${assigned(requester)} THEN 'told'
      WHEN ${readable} THEN CASE WHEN ${told} THEN 'told' WHEN ${agentActions.approval_status} = 'pending' THEN 'decides' END END
  END)`)}`;
}

/** What Deft hands an agent to pick up (workers/handlers/agent-employee-*.ts). All else of an agent is something it did, or asks to do. */
const AGENT_WORK_ACTIONS = ['chat_mention', 'task_assigned', 'heartbeat_tick', 'trigger_dispatch'] as const;

/**
 * What an agent did that says in its result what it wrote, under a key that
 * `actionTargetsReadableSql` reads. A new kind is told to nobody on this
 * ground until it is listed here and its result names all that it touched.
 */
const AGENT_DONE_ACTIONS = {
  task: ['task_create', 'task_update'],
  room: ['message_post', 'send_message'],
  page: ['wiki_create', 'wiki_update', 'memory_update'],
} as const;

const actionIs = (names: readonly string[]) => sql`${agentActions.action} IN (${sql.join(names.map((name) => sql`${name}`), sql`, `)})`;

/** The task an agent's action made or changed. `task_update` answers with the task's own fields, whose `id` the other check does not read. */
const resultTaskSql = () => sql`COALESCE(${agentActions.result}->>'task_id', ${agentActions.result}->>'id')`;

/**
 * What an agent asks to do is between it, the person it asks for and those who
 * decide it. Others read it once it was done and its result names what it
 * touched: not while it waits or is being run, not when it was dismissed, ran
 * out or failed. Owners and admins read it at any time. Never NULL.
 */
function agentRequestDoneSql(role: string | undefined, userId: string | SQL, isAgents: SQL): SQL {
  if (role === 'owner' || role === 'admin') return sql`true`;
  return sql`(NOT ${isAgents} OR ${agentActions.user_id} = ${userId} OR ${actionIs(AGENT_WORK_ACTIONS)}
    OR COALESCE(${agentActions.approval_status} = 'approved' AND ${agentActions.executed_at} IS NOT NULL AND ${agentActions.error} IS NULL AND (CASE
      WHEN ${actionIs(AGENT_DONE_ACTIONS.task)} THEN EXISTS (SELECT 1 FROM tasks done_task
        WHERE done_task.org_id = ${agentActions.org_id} AND done_task.id = ${resultTaskSql()} AND ${visibleTaskSql(userId, taskAliasColumns('done_task'))})
      WHEN ${actionIs(AGENT_DONE_ACTIONS.room)} THEN EXISTS (SELECT 1 FROM spaces done_room
        WHERE done_room.org_id = ${agentActions.org_id} AND done_room.id = ${agentActions.result}->>'space_id')
      WHEN ${actionIs(AGENT_DONE_ACTIONS.page)} THEN EXISTS (SELECT 1 FROM wiki_pages done_page
        WHERE done_page.org_id = ${agentActions.org_id} AND (done_page.id = ${agentActions.result}->>'page_id' OR done_page.slug = ${agentActions.result}->>'slug'))
      ELSE false END), false))`;
}

/**
 * A step follows both the task of its plan and the task passed down from a parent plan. Only tasks in this workspace
 * count. A reference that is no text fails closed, as the plan's source message does (`plan-room-access.ts`).
 */
function planTasksReadableSql(userId: string | SQL): SQL {
  const noText = (key: string) => sql`COALESCE(jsonb_typeof(origin.context->${sql.raw(`'${key}'`)}), 'string') <> 'string'`;
  return sql`(CASE WHEN ${agentActions.plan_id} IS NULL THEN true ELSE NOT EXISTS (
    SELECT 1 FROM agent_plans origin LEFT JOIN tasks plan_task ON plan_task.org_id = origin.org_id
      AND plan_task.id IN (origin.context->>'task_id', origin.context->>'origin_task_id')
    WHERE origin.id = ${agentActions.plan_id} AND origin.org_id = ${agentActions.org_id}
      AND (${noText('task_id')} OR ${noText('origin_task_id')}
        OR (plan_task.id IS NOT NULL AND NOT ${visibleTaskSql(userId, taskAliasColumns('plan_task'))}))
  ) END)`;
}

// An employee can cite a message only in params. An assignment gives the
// reviewer a decision, but no additional access to the cited room. An id
// that doesn't resolve in this workspace adds no room to check.
export function citedMessageReadableSql(userId: string | SQL): SQL {
  return sql`(${agentActions.agent_employee_id} IS NULL OR ${agentActions.params}->>'source_message_id' IS NULL OR NOT EXISTS (
    SELECT 1 FROM messages cited WHERE cited.org_id = ${agentActions.org_id} AND cited.id = ${agentActions.params}->>'source_message_id'
      AND NOT COALESCE(${readableSpaceSql(userId, sql.raw('cited.space_id'), sql.raw('cited.org_id'))}, false)
  ))`;
}

/** Everyone but who asked needs the action's rooms, a plan's included. Only ordinary readers also need the plan's tasks. */
function actionContentParts(role: string | undefined, userId: string | SQL, orgId: string | SQL | undefined) {
  const specialApproval = role === 'owner' || role === 'admin'
    ? inArray(agentActions.action, [...SPECIAL_APPROVAL_ACTIONS]) : sql`false`;
  const isCapture = sql`COALESCE(${agentActions.source} = 'defty_capture', false)`;
  const isDefty = sql`(${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})`;
  const namesRoom = sql`(${agentActions.conversation_id} IS NOT NULL OR ${agentActions.message_id} IS NOT NULL
    OR (${agentActions.params}->>'source_message_id') IS NOT NULL OR ${agentActions.plan_id} IS NOT NULL)`;
  const done = agentRequestDoneSql(role, userId, sql`(NOT ${isCapture} AND NOT ${isDefty})`);
  const sinceReaders = actionSinceWikiReadersSql(orgId ?? sql`${agentActions.org_id}`);
  // An update made from a guest's message repeats the whole page, which the guest may not read.
  const pageOfGuest = isGuestRole(role) ? sql`(NOT (${isCapture} AND ${agentActions.action} = 'wiki_update') OR EXISTS (SELECT 1 FROM ${wikiPages}
    WHERE ${wikiPages.org_id} = ${agentActions.org_id} AND ${wikiPages.id} = ${agentActions.params}->>'page_id' AND ${visibleWikiPageCondition(userId)}))` : sql`true`;
  return {
    asked: (requester: BoundRequester) => sql`(${pageOfGuest} AND (${requester.id} = ${userId} OR ${specialApproval}))`,
    // Looks up the person's place in the workspace: a guest is never assigned.
    assigned: (requester: BoundRequester) => assignedReviewerSql(userId, orgId, requester.id),
    rooms: sql`(${citedMessageReadableSql(userId)} AND CASE
        WHEN ${isCapture} THEN ${visibleCaptureActionSql({ id: userId, org_id: sql`${agentActions.org_id}` })}
        ELSE ${sourceMessageRoomSql(userId, 'history')}
      END)`,
    readable: sql`((${isCapture} OR NOT ${isDefty} OR ${namesRoom}) AND ${actionTargetsReadableSql(userId)})`,
    told: sql`(${done} AND ${sinceReaders} AND ${planTasksReadableSql(userId)})`,
  };
}

/** The value of a key in each JSON field of an action. The key is a constant of this file, written as an SQL literal. */
function namedInAction(key: string): SQL[] {
  const k = sql.raw(`'${key}'`);
  return [agentActions.params, agentActions.result, agentActions.before_state, agentActions.after_state].map((field) => sql`${field}->>${k}`);
}

/** The Knowledge page a `wiki_write` was proposed for (wiki-proposal-target.ts). */
function frozenWikiTarget(key: 'page_id' | 'slug'): SQL {
  return sql`${agentActions.before_state}->'wiki_proposal_target'->>${sql.raw(`'${key}'`)}`;
}

/**
 * An action repeats titles and texts of the Knowledge pages it names, so its
 * content starts where the history of each of them starts
 * (wiki-visibility.ts). An action that names no page never reads the starts.
 * `writtenAt`: when its words were written; a step of a plan has the words of the plan.
 */
export function actionSinceWikiReadersSql(orgId: string | SQL, writtenAt: SQLWrapper = sql`LEAST(${agentActions.created_at},
  (SELECT worded.created_at FROM agent_plans worded WHERE worded.id = ${agentActions.plan_id} AND worded.org_id = ${agentActions.org_id}))`): SQL {
  const pageIds = [...['page_id', 'wiki_page_id', 'knowledge_id', 'decision_id'].flatMap(namedInAction), frozenWikiTarget('page_id'), sql`${agentActions.params}->'_approval_guard'->>'page_id'`];
  const slugs = [...namedInAction('slug'), frozenWikiTarget('slug')];
  return sql`(CASE WHEN COALESCE(${sql.join([...pageIds, ...slugs], sql`, `)}) IS NULL THEN true
    ELSE ${sinceWikiReadersChangedSql(orgId, writtenAt, pageIds, slugs)} END)`;
}

/**
 * Every object an action names in its params, result or before/after state is
 * readable to `userId`. Read fail-closed: any matching object the user cannot
 * read hides the content.
 *  - tasks: `task_id`;
 *  - notes: `note_id`, checked twice and both must pass. A legacy note row
 *    with that id is held to the rule notes had (legacy-note-rule.ts), as
 *    before the move; and the document it names (a document id as given, or
 *    the document a legacy note moved to, note_document_map) is held to the
 *    document's own access check (document-access-sql.ts visibleDocumentIdSql).
 *    An id that is neither hides the content too, so a card never tells a
 *    document the user cannot open apart from one that does not exist;
 *  - wiki pages: `page_id`, the frozen proposal target
 *    (`before_state.wiki_proposal_target.page_id` / `.slug`, wiki-proposal-target.ts)
 *    and `slug` (completed writes keep only the slug; unique per workspace);
 *  - rooms: `space_id` (of a message's `target` too), `resolved_space_id`, a
 *    note's `visibility_space_id`, and `space_name` matched as
 *    execution matches it (resolve-space-target.ts: trimmed, `#` dropped,
 *    lowercased, punctuation to `-`, exact or partial), archived rooms and
 *    DMs included;
 *  - the rooms of named messages: `message_id`, `parent_message_id` and
 *    `thread_id` in params, result or before/after state, and the `thread_id`
 *    of a message's `target`.
 * Any other reference that resolves to nothing in the workspace adds nothing.
 */
function actionTargetsReadableSql(userId: string | SQL): SQL {
  const ids = (key: 'task_id' | 'note_id' | 'page_id' | 'space_id' | 'resolved_space_id' | 'visibility_space_id' | 'slug' | 'message_id' | 'parent_message_id' | 'thread_id') =>
    sql.join(namedInAction(key), sql`, `);
  // Where a message is to go, as `send_message` keeps it: `target: { space_id }` or `target: { thread_id }`.
  const inTarget = (key: 'space_id' | 'thread_id') => sql`${agentActions.params}->'target'->>${sql.raw(`'${key}'`)}`;
  const readableRoom = (id: string, org: string) => readableSpaceSql(userId, sql.raw(id), sql.raw(org));
  // normalizeSpaceTargetName in SQL.
  const normalized = (value: SQL) => sql`btrim(regexp_replace(lower(regexp_replace(btrim(${value}), '^#', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
  const requestedRoom = normalized(sql`${agentActions.params}->>'space_name'`);
  return sql`(NOT EXISTS (SELECT 1 FROM tasks action_target_task
      WHERE action_target_task.org_id = ${agentActions.org_id} AND action_target_task.id IN (${ids('task_id')})
        AND NOT ${visibleTaskSql(userId, taskAliasColumns('action_target_task'))})
    AND NOT EXISTS (SELECT 1 FROM ${notes}
      WHERE ${notes.org_id} = ${agentActions.org_id} AND ${notes.id} IN (${ids('note_id')})
        AND NOT COALESCE(${legacyNoteVisibleSql(userId)}, false))
    AND NOT EXISTS (SELECT 1 FROM documents action_target_document
      WHERE action_target_document.org_id = ${agentActions.org_id}
        AND (action_target_document.id IN (${ids('note_id')})
          OR action_target_document.id IN (SELECT action_target_map.target_id FROM note_document_map action_target_map
            WHERE action_target_map.org_id = ${agentActions.org_id} AND action_target_map.source_type = 'note'
              AND action_target_map.source_id IN (${ids('note_id')})))
        AND NOT COALESCE(${visibleDocumentIdSql(userId, sql.raw('action_target_document.org_id'), sql.raw('action_target_document.id'))}, false))
    AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY[${ids('note_id')}]) action_target_note(id)
      WHERE action_target_note.id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${notes} WHERE ${notes.org_id} = ${agentActions.org_id} AND ${notes.id} = action_target_note.id)
        AND NOT EXISTS (SELECT 1 FROM documents action_named_document
          WHERE action_named_document.org_id = ${agentActions.org_id} AND action_named_document.id = action_target_note.id)
        AND NOT EXISTS (SELECT 1 FROM note_document_map action_named_map
          WHERE action_named_map.org_id = ${agentActions.org_id} AND action_named_map.source_type = 'note'
            AND action_named_map.source_id = action_target_note.id))
    AND NOT EXISTS (SELECT 1 FROM ${wikiPages}
      WHERE ${wikiPages.org_id} = ${agentActions.org_id}
        AND (${wikiPages.id} IN (${ids('page_id')}, ${frozenWikiTarget('page_id')})
          OR ${wikiPages.slug} IN (${ids('slug')}, ${frozenWikiTarget('slug')}))
        AND NOT COALESCE(${visibleWikiPageCondition(userId) ?? sql`false`}, false))
    AND NOT EXISTS (SELECT 1 FROM spaces action_target_space
      WHERE action_target_space.org_id = ${agentActions.org_id}
        AND (action_target_space.id IN (${ids('space_id')}, ${ids('resolved_space_id')}, ${ids('visibility_space_id')}, ${inTarget('space_id')})
          OR (COALESCE(${requestedRoom}, '') <> ''
            AND strpos(${normalized(sql.raw('action_target_space.name'))}, ${requestedRoom}) > 0))
        AND NOT ${readableRoom('action_target_space.id', 'action_target_space.org_id')})
    AND NOT EXISTS (SELECT 1 FROM messages action_target_message
      WHERE action_target_message.org_id = ${agentActions.org_id}
        AND action_target_message.id IN (${ids('message_id')}, ${ids('parent_message_id')}, ${ids('thread_id')}, ${inTarget('thread_id')})
        AND NOT ${readableRoom('action_target_message.space_id', 'action_target_message.org_id')}))`;
}

/** The placeholder for redacted params, result and before/after state. */
export const REDACTED_ACTION_CONTENT = Object.freeze({ redacted: true as const });
/** The placeholder for a redacted error text. */
export const REDACTED_ACTION_ERROR = 'Details hidden';
const ACTION_CONTENT_FIELDS = ['params', 'result', 'before_state', 'after_state', 'error'] as const;

/**
 * The serializer of `actionContentVisibleSql`: drops `content_visible` and,
 * when it is false, replaces each content field present (params, result,
 * before/after state, error) with the placeholder and marks the row
 * `content_redacted: true`. Ids, type, actor, status and times are kept.
 */
export function redactActionContent<T extends { content_visible?: unknown }>(
  row: T,
): Omit<T, 'content_visible'> & { content_redacted?: true } {
  const { content_visible: visible, ...rest } = row;
  if (visible !== false) return rest;
  const out = { ...rest } as Record<string, unknown>;
  for (const field of ACTION_CONTENT_FIELDS) {
    if (!(field in out) || out[field] == null) continue;
    out[field] = field === 'error' ? REDACTED_ACTION_ERROR : { ...REDACTED_ACTION_CONTENT };
  }
  out.content_redacted = true;
  return out as Omit<T, 'content_visible'> & { content_redacted?: true };
}

/**
 * A receipt's copies of the action's content follow `actionContentVisibleSql`:
 * its params and result, and its decision reason (which can carry the
 * execution error, direct-action-receipt.ts, agent-approval-resolver.ts).
 */
export function redactReceiptContent<T extends { action_params_json?: unknown; result_json?: unknown; decision_reason?: unknown }>(receipt: T, contentVisible: unknown): T & { content_redacted?: true } {
  if (contentVisible !== false) return receipt;
  return {
    ...receipt,
    action_params_json: { ...REDACTED_ACTION_CONTENT },
    result_json: receipt.result_json == null ? receipt.result_json : { ...REDACTED_ACTION_CONTENT },
    decision_reason: receipt.decision_reason == null ? receipt.decision_reason : REDACTED_ACTION_ERROR,
    content_redacted: true,
  };
}

export const MODULE_WRITE_ACTION_NAMES = [
  'module_record_create',
  'module_record_update',
  'module_record_archive',
] as const;

export type ModuleWriteActionName = (typeof MODULE_WRITE_ACTION_NAMES)[number];

export const MODULE_TASK_LINK_WRITE_ACTION_NAMES = [
  'module_record_task_link',
  'module_record_task_unlink',
] as const;

export const MODULE_BULK_WRITE_ACTION_NAMES = [
  'module_record_bulk_create',
] as const;

export const MODULE_GOVERNED_WRITE_ACTION_NAMES = [
  ...MODULE_WRITE_ACTION_NAMES,
  ...MODULE_BULK_WRITE_ACTION_NAMES,
  ...MODULE_TASK_LINK_WRITE_ACTION_NAMES,
] as const;

export type ModuleGovernedWriteActionName =
  (typeof MODULE_GOVERNED_WRITE_ACTION_NAMES)[number];

export function isModuleWriteActionName(action: string): action is ModuleWriteActionName {
  return (MODULE_WRITE_ACTION_NAMES as readonly string[]).includes(action);
}

export function isModuleGovernedWriteActionName(
  action: string,
): action is ModuleGovernedWriteActionName {
  return (MODULE_GOVERNED_WRITE_ACTION_NAMES as readonly string[]).includes(action);
}

/**
 * Current-role visibility guard for agent-action projections. Restricted task
 * visibility cannot be reconstructed from a terminal action envelope, so
 * broad member-facing activity/history surfaces hide module-task links. A
 * caller that separately proves requester/assigned-reviewer ownership may opt
 * them back in (approval inboxes do this after their own predicate).
 */
export function visibleModuleActionSql(
  role?: string,
  options?: {
    userId?: string | SQL;
    orgId?: string | SQL;
    agentEmployeeId?: string;
  },
): SQL {
  // Read at query time: a member or guest who lost a room a Defty action came
  // from (removed, or left) stops seeing it; owners/admins keep the history.
  // The review gate composes the first two parts with its own room rule.
  const room = role === 'owner' || role === 'admin' || !options?.userId
    ? sql`true`
    : sourceMessageRoomSql(options.userId, 'history');
  // Pausing an employee must not make its proposals public to other room
  // readers. Only the actual reviewer can use the less restrictive source
  // check, including on a completed decision. Agent reads always use work.
  const ordinary = visibleAgentActionSourceSql(options);
  const source = options?.userId && !options.agentEmployeeId
    ? sql`CASE WHEN EXISTS (
        SELECT 1 FROM agent_employees
        WHERE agent_employees.org_id = ${agentActions.org_id} AND agent_employees.id = ${agentActions.agent_employee_id}
          AND (NOT agent_employees.is_active OR agent_employees.is_deleted OR agent_employees.unhealthy
            OR ${postingOnlyColumnSql(sql`agent_employees.disabled_tools`)}
            OR (${agentActions.approval_status} = 'pending' AND ${currentEmployeeOwnerSql(agentActions.org_id)} IS NULL))
      ) AND NOT ${canonicalDeftyActionSql()}
      THEN ${currentRoleReviewableActionSql(options.userId)}
      ELSE ${ordinary} END`
    : ordinary;
  return sql`${source} and ${moduleRoleAudienceSql(role, options)} and ${room}`;
}

/**
 * A manager can audit a settled action without being its reviewer. Only a
 * reviewer can use review-time source access when the employee stops. Keep
 * the ordinary source and module checks for managers on both receipt routes.
 */
export function visibleReceiptActionSql(user: { id: string; org_id: string; role?: string }): SQL {
  const options = { userId: user.id, orgId: user.org_id };
  const audit = user.role === 'owner' || user.role === 'admin'
    ? and(
        sql`${agentActions.approval_status} <> 'pending'`,
        visibleAgentActionSourceSql(options),
        moduleRoleAudienceSql(user.role, options),
      )
    : undefined;
  return and(
    visibleCaptureActionSql(user),
    or(visibleModuleActionSql(user.role, options), audit),
  )!;
}

/** `requester`: the row's requester, when the statement already has it. */
type ModuleAudienceOptions = { userId?: string | SQL; orgId?: string | SQL; agentEmployeeId?: string; requester?: SQL };

/** The role-dependent part of `visibleModuleActionSql` (module writes and private Defty actions). */
export function moduleRoleAudienceSql(
  role?: string,
  options?: ModuleAudienceOptions,
): SQL {
  return sql`(${moduleRoleVisibilitySql(role, options)}) and (${privateDeftyActionAudienceSql(role, options)})`;
}

/**
 * A Defty action (no employee, or the canonical Defty envelope) is private to
 * the member who asked for it. Its params/result/before/after state can carry
 * content from private spaces, notes and wiki pages, so for every reader of
 * this predicate (action history, recent, pending, dashboard feeds, inbox,
 * MCP approval reads) the row is visible only to its requester, an assigned
 * approver who is a reviewer of it (lib/agent-action-requester.ts), and org
 * owners/admins; a guest only ever sees rows it requested. In action reads
 * (`visibleModuleActionSql`) a requester or approver who is not an
 * owner/admin also needs to read, now, every room the action came from
 * (`sourceMessageRoomSql`, history rule).
 * Every other member and guest does not receive the row. BYOA employee actions keep their source-audience rule.
 */
function privateDeftyActionAudienceSql(
  role?: string,
  options?: ModuleAudienceOptions,
): SQL {
  if (role === 'owner' || role === 'admin') return sql`true`;
  // A guest sees only actions it requested; an approver assignment (for
  // example one made before the user became a guest) opens nothing.
  // Read only for Defty's own actions: every other row passes the test below.
  const audience = role === 'guest'
    ? requesterSql(options)
    : requesterOrReviewerSql(options, 'defty');
  return sql`(
    NOT (${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})
    OR ${audience}
  )`;
}

/** The requester of one of Defty's own actions. */
function requesterSql(options?: ModuleAudienceOptions): SQL {
  return options?.userId
    ? sql`(${options.requester ?? actionRequesterIdSql(undefined, 'defty')} = ${options.userId})`
    : sql`false`;
}

/** A user whose approver assignment names a reviewer of the action. It asks nothing about the action's rooms. */
function assignedReviewerSql(userId: string | SQL, orgId: string | SQL | undefined, asker: SQL): SQL {
  return sql`(EXISTS (
    SELECT 1 FROM ${agentActionApprovers}
    WHERE ${agentActionApprovers.action_id} = ${agentActions.id}
      AND ${agentActionApprovers.org_id} = ${agentActions.org_id}
      ${orgId ? sql`AND ${agentActionApprovers.org_id} = ${orgId}` : sql``}
      AND ${agentActionApprovers.user_id} = ${userId}
  ) AND ${actionReviewerSql(sql`${userId}`, undefined, asker)})`;
}

/** The requester, or a user whose approver assignment names a reviewer of the action. */
function requesterOrReviewerSql(
  options?: ModuleAudienceOptions,
  rows: RequesterRows = 'any',
): SQL {
  // The requester is read once, in the row the two tests share.
  const asker = options?.requester ?? sql`action_asker.id`;
  return options?.userId
    ? sql`(
        SELECT ${asker} = ${options.userId}
        OR ${assignedReviewerSql(options.userId, options.orgId, asker)}
        ${options.requester ? sql`` : sql`FROM (SELECT ${actionRequesterIdSql(undefined, rows)} AS id OFFSET 0) action_asker`}
      )`
    : options?.agentEmployeeId
      ? sql`${agentActions.agent_employee_id} = ${options.agentEmployeeId}`
      : sql`false`;
}

function moduleRoleVisibilitySql(
  role?: string,
  options?: ModuleAudienceOptions,
): SQL {
  if (role === 'guest') {
    return notInArray(agentActions.action, [...MODULE_GOVERNED_WRITE_ACTION_NAMES]);
  }
  if (role === 'owner' || role === 'admin') return sql`true`;

  const requesterOrReviewer = requesterOrReviewerSql(options);
  return sql`(
    ${notInArray(agentActions.action, [...MODULE_GOVERNED_WRITE_ACTION_NAMES])}
    OR ${requesterOrReviewer}
  )`;
}

export function visibleModuleActionScopeSql(
  scopes: readonly string[],
  access: 'read' | 'write' = 'read',
): SQL {
  const canRead = scopes.includes('read:modules');
  const canWrite = scopes.includes('write:modules');
  if (!canRead || (access === 'write' && !canWrite)) {
    return notInArray(agentActions.action, [...MODULE_GOVERNED_WRITE_ACTION_NAMES]);
  }
  // Approval is a mutation entry point too: Module authority alone cannot
  // authorize changing a native task's record links.
  return access === 'write' && !scopes.includes('write:tasks')
    ? notInArray(agentActions.action, [...MODULE_TASK_LINK_WRITE_ACTION_NAMES])
    : sql`true`;
}

export function visibleModuleAttentionScopeSql(
  scopes: readonly string[],
  access: 'read' | 'write' = 'read',
): SQL {
  const canRead = scopes.includes('read:modules');
  const canWrite = scopes.includes('write:modules');
  if (canRead && (access === 'read' || canWrite)) return sql`true`;
  return sql`NOT (
    ${attentionItems.source_type} = 'agent_action'
    AND EXISTS (
      SELECT 1
      FROM ${agentActions}
      WHERE ${agentActions.id} = ${attentionItems.source_id}
        AND ${inArray(agentActions.action, [...MODULE_GOVERNED_WRITE_ACTION_NAMES])}
    )
  )`;
}
