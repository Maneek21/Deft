/**
 * Who sees an agent action and who reads its content. action-rules-db.test.ts compares the scoped and full rules
 * with these independently written answers, row by row.
 */
import { and, inArray, notInArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentActionApprovers, agentActions, notes, wikiPages } from '@deft/db/schema';
import { isPersonalAgentSql } from '../../src/lib/personal-agent-rule.js';
import { visibleCaptureActionSql } from '../../src/lib/agent-action-visibility.js';
import { visibleDocumentIdSql } from '../../src/lib/document-access-sql.js';
import { legacyNoteVisibleSql } from '../../src/lib/legacy-note-rule.js';
import { SPECIAL_APPROVAL_ACTIONS } from '../../src/lib/pending-approval-audience.js';
import { taskAliasColumns, visibleTaskSql } from '../../src/lib/task-visibility.js';
import { sinceWikiReadersChangedSql, visibleWikiPageCondition } from '../../src/lib/wiki-visibility.js';
import { currentAgentActionSourceAuthoritySql, currentUserSpaceAuthoritySql, type SourcePurpose } from '../../src/lib/agent-channel-authority.js';
import { currentRoleReviewableActionSql, reviewsActionSql } from '../../src/lib/agent-action-review-gate.js';
import { currentEmployeeOwnerSql } from '../../src/lib/agent-owner-rule.js';
import { postingOnlyColumnSql } from '../../src/lib/agent-posting-only.js';
import { actionRequesterIdSql, actionReviewerSql } from '../../src/lib/agent-action-requester.js';
import { APP_REMINDER_ACTION } from '../../src/lib/app-reminder-action.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../../src/lib/defty-identity.js';
import { readableSpaceSql } from '../../src/lib/space-visibility.js';
import { actionPlanRoomsReadableSql } from '../../src/lib/plan-room-access.js';
import type { BoundRequester, RequesterRows } from '../../src/lib/agent-action-requester.js';
import { MODULE_GOVERNED_WRITE_ACTION_NAMES } from '../../src/lib/module-action-visibility.js';

export function canonicalDeftyActionSql(
  employeeId: SQLWrapper = agentActions.agent_employee_id,
  orgId: SQLWrapper = agentActions.org_id,
): SQL {
  return sql`exists (select 1 from agent_employees internal_employee
    where internal_employee.id = ${employeeId} and internal_employee.org_id = ${orgId}
      and internal_employee.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} and internal_employee.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG}
      and internal_employee.is_byoa = false and internal_employee.is_active = true)`;
}

export function sourceMessageRoomSql(userId: string | SQL, rule: 'review' | 'history' | 'reviewer' = 'review'): SQL {
  return sql`((CASE
    WHEN ${agentActions.conversation_id} IS NULL AND ${agentActions.message_id} IS NULL
      AND (${agentActions.params}->>'source_message_id') IS NULL THEN true
    WHEN COALESCE(${agentActions.source} = 'defty_capture', false) THEN true
    WHEN ${agentActions.action} = ${sql.raw(`'${APP_REMINDER_ACTION}'`)} THEN true
    WHEN ${agentActions.agent_employee_id} IS NOT NULL AND NOT ${canonicalDeftyActionSql()} THEN true
    ELSE ${referencedRoomsReadableSql(userId, rule)}
    END) AND ${actionPlanRoomsReadableSql(sql`${userId}`)})`;
}

function referencedRoomsReadableSql(userId: string | SQL, rule: 'review' | 'history' | 'reviewer'): SQL {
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
 * A plan's rooms apply to every step, also for the owner or admin a step is assigned to. The person deciding a waiting step
 * can read it without opening the plan's task.
 */
export function actionContentVisibleSql(
  role: string | undefined,
  options?: { userId?: string | SQL; orgId?: string | SQL },
): SQL<boolean> {
  if (!options?.userId) return sql<boolean>`true`;
  const userId = options.userId;
  const specialApproval = role === 'owner' || role === 'admin'
    ? inArray(agentActions.action, [...SPECIAL_APPROVAL_ACTIONS]) : sql`false`;
  const isCapture = sql`COALESCE(${agentActions.source} = 'defty_capture', false)`;
  const isDefty = sql`(${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})`;
  const namesRoom = sql`(${agentActions.conversation_id} IS NOT NULL OR ${agentActions.message_id} IS NOT NULL
    OR (${agentActions.params}->>'source_message_id') IS NOT NULL OR ${agentActions.plan_id} IS NOT NULL)`;
  const readsPlanTasks = sql`NOT EXISTS (SELECT 1 FROM tasks t
    WHERE t.org_id = ${agentActions.org_id} AND NOT ${visibleTaskSql(userId, taskAliasColumns('t'))}
      AND EXISTS (SELECT 1 FROM agent_plans p WHERE p.id = ${agentActions.plan_id} AND p.org_id = t.org_id
        AND (t.id = p.context->>'task_id' OR t.id = p.context->>'origin_task_id')))
    AND NOT EXISTS (SELECT 1 FROM agent_plans odd, jsonb_each(CASE jsonb_typeof(odd.context) WHEN 'object' THEN odd.context ELSE '{}'::jsonb END) held
      WHERE odd.id = ${agentActions.plan_id} AND odd.org_id = ${agentActions.org_id}
        AND held.key IN ('task_id', 'origin_task_id') AND jsonb_typeof(held.value) <> 'string')`;
  // A matched employee citation needs a readable room even for a reviewer.
  // A scalar lookup returns NULL for an unknown message, which adds no room.
  const citationRoom = sql`COALESCE((SELECT COALESCE(${readableSpaceSql(userId, sql.raw('citation.space_id'), sql.raw('citation.org_id'))}, false)
    FROM messages citation
    WHERE citation.id = ${agentActions.params}#>>'{source_message_id}'
      AND citation.org_id = ${agentActions.org_id}
      AND ${agentActions.agent_employee_id} IS NOT NULL
      AND ${agentActions.action} IS DISTINCT FROM 'app_reminder_propose'), true)`;
  const inRooms = sql`(${citationRoom} AND CASE
    WHEN ${isCapture} THEN ${visibleCaptureActionSql({ id: userId, org_id: sql`${agentActions.org_id}` })}
    WHEN ${isDefty} THEN ${sourceMessageRoomSql(userId, 'history')}
    ELSE ${actionPlanRoomsReadableSql(sql`${userId}`)}
  END)`;
  // What an agent asks to do, and has not done, or did without saying what it touched: members and guests read that there is one.
  const isRequestOfAgent = role === 'owner' || role === 'admin' ? sql`false` : sql`(CASE
    WHEN ${isCapture} OR ${isDefty} OR ${agentActions.user_id} = ${userId} THEN false
    WHEN ${agentActions.action} = ANY(ARRAY['chat_mention', 'task_assigned', 'heartbeat_tick', 'trigger_dispatch']) THEN false
    WHEN ${agentActions.approval_status} <> 'approved' OR ${agentActions.error} IS NOT NULL THEN true
    WHEN ${agentActions.executed_at} IS NULL THEN true
    ELSE NOT EXISTS (
      SELECT 1 FROM tasks seen_task WHERE ${agentActions.action} IN ('task_create', 'task_update') AND seen_task.org_id = ${agentActions.org_id}
        AND (seen_task.id = ${agentActions.result}->>'task_id' OR (${agentActions.result}->>'task_id' IS NULL AND seen_task.id = ${agentActions.result}->>'id'))
        AND ${visibleTaskSql(userId, taskAliasColumns('seen_task'))}
      UNION ALL SELECT 1 FROM spaces room WHERE ${agentActions.action} IN ('message_post', 'send_message') AND room.org_id = ${agentActions.org_id} AND room.id = ${agentActions.result}->>'space_id'
      UNION ALL SELECT 1 FROM wiki_pages page WHERE ${agentActions.action} IN ('wiki_create', 'wiki_update', 'memory_update') AND page.org_id = ${agentActions.org_id}
        AND (page.id = ${agentActions.result}->>'page_id' OR page.slug = ${agentActions.result}->>'slug')) END)`;
  return sql<boolean>`COALESCE((
    (${requesterOrReviewerSql(options)} AND (${actionRequesterIdSql()} = ${userId} OR ${inRooms}))
    OR (${specialApproval} AND ${personalAgentActionSql(options)})
    OR (${inRooms} AND (${isCapture} OR NOT ${isDefty} OR ${namesRoom}) AND ${personalAgentActionSql(options)} AND ${actionTargetsReadableSql(userId)}
      AND ((${readsPlanTasks} AND ${actionSinceWikiReadersSql(options.orgId ?? sql`${agentActions.org_id}`)} AND NOT ${isRequestOfAgent})
        OR (${agentActions.approval_status} = 'pending' AND ${reviewsActionSql(userId)})))
  ), false)`;
}

function namedInAction(key: string): SQL[] {
  const k = sql.raw(`'${key}'`);
  return [agentActions.params, agentActions.result, agentActions.before_state, agentActions.after_state].map((field) => sql`${field}->>${k}`);
}

function frozenWikiTarget(key: 'page_id' | 'slug'): SQL {
  return sql`${agentActions.before_state}->'wiki_proposal_target'->>${sql.raw(`'${key}'`)}`;
}

function actionSinceWikiReadersSql(orgId: string | SQL, writtenAt: SQLWrapper = sql`LEAST(${agentActions.created_at},
  (SELECT worded.created_at FROM agent_plans worded WHERE worded.id = ${agentActions.plan_id} AND worded.org_id = ${agentActions.org_id}))`): SQL {
  const pageIds = [...['page_id', 'wiki_page_id', 'knowledge_id', 'decision_id'].flatMap(namedInAction), frozenWikiTarget('page_id'), sql`${agentActions.params}->'_approval_guard'->>'page_id'`];
  const slugs = [...namedInAction('slug'), frozenWikiTarget('slug')];
  return sql`(CASE WHEN COALESCE(${sql.join([...pageIds, ...slugs], sql`, `)}) IS NULL THEN true
    ELSE ${sinceWikiReadersChangedSql(orgId, writtenAt, pageIds, slugs)} END)`;
}

function actionTargetsReadableSql(userId: string | SQL): SQL {
  const ids = (key: 'task_id' | 'note_id' | 'page_id' | 'space_id' | 'resolved_space_id' | 'visibility_space_id' | 'slug' | 'message_id' | 'parent_message_id' | 'thread_id') => {
    const k = sql.raw(`'${key}'`);
    return sql`${agentActions.params}->>${k}, ${agentActions.result}->>${k},
    ${agentActions.before_state}->>${k}, ${agentActions.after_state}->>${k}`;
  };
  const frozenWiki = (key: 'page_id' | 'slug') => sql`${agentActions.before_state}->'wiki_proposal_target'->>${sql.raw(`'${key}'`)}`;
  const readableRoom = (id: string, org: string) => readableSpaceSql(userId, sql.raw(id), sql.raw(org));
  const normalized = (value: SQL) => sql`btrim(regexp_replace(lower(regexp_replace(btrim(${value}), '^#', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
  const requestedRoom = normalized(sql`${agentActions.params}->>'space_name'`);
  // What names a task under another key, or by its key under `task_id`: every name is a task the reader sees.
  const lists = ['task_identifiers', 'task_ids'];
  const names = ['resolved_task_id', 'task_identifier', 'source_task_identifier', 'target_task_identifier', 'source_task_id', 'target_task_id', ...lists];
  const inList = (keys: string[]) => sql`(${sql.join(keys.map((key) => sql`${key}`), sql`, `)})`;
  const namedTasksVisible = sql`NOT EXISTS (
    SELECT 1 FROM (VALUES (${agentActions.params}), (${agentActions.result}), (${agentActions.before_state}), (${agentActions.after_state})) held(content)
      CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(held.content) = 'object' THEN held.content ELSE '{}'::jsonb END) entry
      CROSS JOIN LATERAL (
        SELECT entry.value #>> '{}' AS name WHERE NOT (entry.key IN ${inList(lists)} AND jsonb_typeof(entry.value) = 'array')
        UNION ALL
        SELECT item.value #>> '{}' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(entry.value) = 'array' THEN entry.value ELSE '[]'::jsonb END) item WHERE entry.key IN ${inList(lists)}
      ) named
    WHERE (entry.key IN ${inList(names)} OR (entry.key = 'task_id' AND named.name ~ '^[^-]+-[0-9]+$'))
      AND trim(COALESCE(named.name, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM tasks seen_task JOIN projects seen_project ON seen_project.id = seen_task.project_id
        WHERE seen_task.org_id = ${agentActions.org_id} AND named.name IN (seen_task.id, seen_project.prefix || '-' || seen_task.number)
          AND ${visibleTaskSql(userId, taskAliasColumns('seen_task'))}))`;
  return sql`(NOT EXISTS (SELECT 1 FROM tasks action_target_task
      WHERE action_target_task.org_id = ${agentActions.org_id} AND action_target_task.id IN (${ids('task_id')})
        AND NOT ${visibleTaskSql(userId, taskAliasColumns('action_target_task'))})
    AND ${namedTasksVisible}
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
        AND (${wikiPages.id} IN (${ids('page_id')}, ${frozenWiki('page_id')})
          OR ${wikiPages.slug} IN (${ids('slug')}, ${frozenWiki('slug')}))
        AND NOT COALESCE(${visibleWikiPageCondition(userId) ?? sql`false`}, false))
    AND NOT EXISTS (SELECT 1 FROM spaces action_target_space
      WHERE action_target_space.org_id = ${agentActions.org_id}
        AND (action_target_space.id IN (${ids('space_id')}, ${ids('resolved_space_id')}, ${ids('visibility_space_id')}, ${agentActions.params}#>>'{target,space_id}')
          OR (COALESCE(${requestedRoom}, '') <> ''
            AND strpos(${normalized(sql.raw('action_target_space.name'))}, ${requestedRoom}) > 0))
        AND NOT ${readableRoom('action_target_space.id', 'action_target_space.org_id')})
    AND NOT EXISTS (SELECT 1 FROM messages action_target_message
      WHERE action_target_message.org_id = ${agentActions.org_id}
        AND action_target_message.id IN (${ids('message_id')}, ${ids('parent_message_id')}, ${ids('thread_id')}, ${agentActions.params}#>>'{target,thread_id}',
          (SELECT ${agentActions.params}->>'source_message_id' WHERE ${agentActions.agent_employee_id} IS NOT NULL AND ${agentActions.action} IS DISTINCT FROM 'app_reminder_propose'))
        AND NOT ${readableRoom('action_target_message.space_id', 'action_target_message.org_id')}))`;
}

export function visibleModuleActionSql(
  role?: string,
  options?: {
    userId?: string | SQL;
    orgId?: string | SQL;
    agentEmployeeId?: string;
  },
): SQL {
  const room = role === 'owner' || role === 'admin' || !options?.userId
    ? sql`true`
    : sourceMessageRoomSql(options.userId, 'history');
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

type ModuleAudienceOptions = { userId?: string | SQL; orgId?: string | SQL; agentEmployeeId?: string; requester?: SQL };

export function moduleRoleAudienceSql(
  role?: string,
  options?: ModuleAudienceOptions,
): SQL {
  return sql`(${moduleRoleVisibilitySql(role, options)}) and (${privateDeftyActionAudienceSql(role, options)}) and ${personalAgentActionSql(options)}`;
}

export function personalAgentActionSql(options?: { userId?: string | SQL; agentEmployeeId?: string }): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM agent_employees private_agent
    WHERE private_agent.org_id = ${agentActions.org_id} AND private_agent.id = ${agentActions.agent_employee_id}
      AND ${isPersonalAgentSql(sql`private_agent.heartbeat_overrides`)}
      AND private_agent.created_by IS DISTINCT FROM ${options?.userId ?? null}
      AND private_agent.id IS DISTINCT FROM ${options?.agentEmployeeId ?? null})`;
}

function privateDeftyActionAudienceSql(
  role?: string,
  options?: ModuleAudienceOptions,
): SQL {
  if (role === 'owner' || role === 'admin') return sql`true`;
  const audience = role === 'guest'
    ? requesterSql(options)
    : requesterOrReviewerSql(options, 'defty');
  return sql`(
    NOT (${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})
    OR ${audience}
  )`;
}

function requesterSql(options?: ModuleAudienceOptions): SQL {
  return options?.userId
    ? sql`(${options.requester ?? actionRequesterIdSql(undefined, 'defty')} = ${options.userId})`
    : sql`false`;
}

function requesterOrReviewerSql(
  options?: ModuleAudienceOptions,
  rows: RequesterRows = 'any',
): SQL {
  const asker = options?.requester ?? sql`action_asker.id`;
  return options?.userId
    ? sql`(
        SELECT ${asker} = ${options.userId}
        OR (
          EXISTS (
            SELECT 1
            FROM ${agentActionApprovers}
            WHERE ${agentActionApprovers.action_id} = ${agentActions.id}
              AND ${agentActionApprovers.org_id} = ${agentActions.org_id}
              ${options.orgId
                ? sql`AND ${agentActionApprovers.org_id} = ${options.orgId}`
                : sql``}
              AND ${agentActionApprovers.user_id} = ${options.userId}
          )
          AND ${actionReviewerSql(sql`${options.userId}`, undefined, asker)}
        )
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
