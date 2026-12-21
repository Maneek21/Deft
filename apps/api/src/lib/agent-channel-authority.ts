import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { actionRequesterIdSql } from './agent-action-requester.js';
import { publicSpaceVisibleSql } from './space-visibility.js';
import { postingOnlyColumnSql, postingOnlySpaceRuleSql } from './agent-posting-only.js';
import { visibleDocumentIdSql } from './document-access-sql.js';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';

/** Current room authority, resolved from canonical rows rather than event payloads. */
export function currentEmployeeSpaceAuthoritySql(orgId: SQLWrapper, employeeId: SQLWrapper, spaceId: SQLWrapper): SQL {
  return sql`exists (
    select 1 from spaces authority_space
    join agent_employees authority_employee
      on authority_employee.id = ${employeeId}
      and authority_employee.org_id = ${orgId}
      and authority_employee.is_active = true and authority_employee.is_deleted = false
    where authority_space.id = ${spaceId} and authority_space.org_id = ${orgId}
      and authority_space.is_archived = false
      and ${postingOnlySpaceRuleSql('authority_employee', 'authority_space')}
      and (authority_space.type = 'public' or exists (
        select 1 from space_members authority_member
        where authority_member.space_id = authority_space.id
          and authority_member.user_id = authority_employee.user_id
      ))
  )`;
}

export function currentEmployeeMessageAuthoritySql(orgId: SQLWrapper, employeeId: SQLWrapper, messageId: SQLWrapper): SQL {
  return sql`exists (
    select 1 from messages authority_message
    where authority_message.id = ${messageId} and authority_message.org_id = ${orgId}
      and authority_message.is_deleted = false
      and ${currentEmployeeSpaceAuthoritySql(orgId, employeeId, sql`authority_message.space_id`)}
  )`;
}

/**
 * Approval continuations retain their canonical ancestry. A bounded recursive walk
 * keeps multi-step approvals working, while missing origins, cycles and excessive
 * depth fail closed. The generated durable key locates the action; JSON is never
 * an authorization source.
 */
export function currentUserSpaceAuthoritySql(orgId: SQLWrapper, userId: SQLWrapper, spaceId: SQLWrapper): SQL {
  return sql`exists (select 1 from spaces reader_space
    where reader_space.id = ${spaceId} and reader_space.org_id = ${orgId} and reader_space.is_archived = false
      and (${publicSpaceVisibleSql(sql`reader_space.type`, sql`reader_space.org_id`, userId)} or exists (select 1 from space_members reader_member
        where reader_member.space_id = reader_space.id and reader_member.user_id = ${userId})))`;
}

function readerMessageAuthoritySql(orgId: SQLWrapper, userId: SQLWrapper | undefined, messageId: SQLWrapper): SQL {
  return userId ? sql`exists (select 1 from messages reader_message where reader_message.id = ${messageId}
    and reader_message.org_id = ${orgId} and reader_message.is_deleted = false
    and ${currentUserSpaceAuthoritySql(orgId, userId, sql`reader_message.space_id`)})` : sql`true`;
}

function taskVisibleToSql(userId: SQLWrapper): SQL {
  // The shared rule (lib/task-visibility.ts); the project lead is read by a subquery.
  return visibleTaskSql(userId, taskAliasColumns('task'));
}

export function currentAgentChannelEventAuthoritySql(eventId: SQLWrapper, readerUserId?: SQLWrapper): SQL {
  return sql`exists (
    with recursive authority_chain as (
      select root.org_id, root.agent_employee_id, root.kind, root.source_kind, root.source_id,
        root.space_id, root.idempotency_key, 0 as authority_depth, array[root.id] as authority_path
      from agent_channel_events root where root.id = ${eventId}
      union all
      select origin.org_id, origin.agent_employee_id, origin.kind, origin.source_kind, origin.source_id,
        origin.space_id, origin.idempotency_key, chain.authority_depth + 1, chain.authority_path || origin.id
      from authority_chain chain
      join agent_actions action on chain.kind = 'approval.resolved'
        and chain.idempotency_key = 'approval.resolved:' || action.id::text || ':' || action.approval_status
        and action.org_id = chain.org_id and action.agent_employee_id = chain.agent_employee_id
      join agent_channel_events origin on origin.id = action.channel_event_id
        and origin.org_id = chain.org_id and origin.agent_employee_id = chain.agent_employee_id
      where chain.authority_depth < 16 and not origin.id = any(chain.authority_path)
    )
    select 1 where exists (select 1 from authority_chain)
      -- Only comment origins need the document grants. Check every required
      -- viewer through one copy of the rule, including approval ancestors.
      and not exists (
        select 1 from authority_chain chain
        where (chain.kind = 'document.commented' or chain.source_kind = 'document_comment')
          and (chain.source_kind = 'document_comment' and exists (
            select 1 from document_comments comment_source
            join agent_employees doc_employee on doc_employee.id = chain.agent_employee_id and doc_employee.org_id = chain.org_id
            where comment_source.id = chain.source_id and comment_source.org_id = chain.org_id
              and comment_source.is_deleted = false
              and not exists (
                select 1 from (values (doc_employee.user_id)${readerUserId ? sql`, (${readerUserId}::text)` : sql``}) viewer(user_id)
                where ${visibleDocumentIdSql(sql`viewer.user_id`, sql`chain.org_id`, sql`comment_source.document_id`, 'view')} is not true
              )
          )) is not true
      )
      and not exists (
        select 1 from authority_chain chain where (
          exists (select 1 from agent_employees employee
            where employee.id = chain.agent_employee_id and employee.org_id = chain.org_id
              and employee.is_active = true and employee.is_deleted = false
              -- A "Post messages only" employee gets no events, including
              -- ones queued or claimed before the switch (lib/agent-posting-only.ts).
              and not ${postingOnlyColumnSql(sql`employee.disabled_tools`)})
          and (chain.space_id is null or ${currentEmployeeSpaceAuthoritySql(sql`chain.org_id`, sql`chain.agent_employee_id`, sql`chain.space_id`)})
          and (chain.space_id is null or ${readerUserId ? currentUserSpaceAuthoritySql(sql`chain.org_id`, readerUserId, sql`chain.space_id`) : sql`true`})
          and (case when chain.kind = 'message.created' or chain.source_kind = 'message' then
            chain.source_kind = 'message' and chain.source_id is not null and chain.space_id is not null
            and exists (select 1 from messages source_message
              where source_message.id = chain.source_id and source_message.org_id = chain.org_id
                -- The exact same room was authorized above.
                and source_message.space_id = chain.space_id and source_message.is_deleted = false)
            else true end)
          and (chain.kind not in ('task.assigned', 'task.commented', 'task.status_changed')
            or (chain.source_kind = 'task' and chain.source_id is not null))
          and (case when chain.source_kind = 'task' then exists (
            select 1 from tasks task join projects project on project.id = task.project_id and project.org_id = task.org_id
            join agent_employees employee on employee.id = chain.agent_employee_id and employee.org_id = chain.org_id
            where task.id = chain.source_id and task.org_id = chain.org_id and task.is_deleted = false and project.is_deleted = false
              and (cardinality(coalesce(employee.project_ids, ARRAY[]::text[])) = 0 or task.project_id = any(employee.project_ids))
              and not exists (
                select 1 from (values (employee.user_id)${readerUserId ? sql`, (${readerUserId}::text)` : sql``}) viewer(user_id)
                where ${taskVisibleToSql(sql`viewer.user_id`)} is not true
              )
          ) else true end)
          and (case when chain.kind = 'approval.resolved' then exists (
            select 1 from agent_actions action
            where chain.idempotency_key = 'approval.resolved:' || action.id::text || ':' || action.approval_status
              and action.org_id = chain.org_id and action.agent_employee_id = chain.agent_employee_id
              and action.approval_status in ('approved', 'rejected')
              and (action.action <> 'chat_mention' or action.message_id is not null)
              and (action.action not in ('document_send', 'workspace_plan_import') or action.message_id is not null)
              and (action.action <> 'task_assigned' or action.channel_event_id is not null)
              and (action.message_id is null or ${currentEmployeeMessageAuthoritySql(sql`chain.org_id`, sql`chain.agent_employee_id`, sql`action.message_id`)})
              and (action.message_id is null or ${readerMessageAuthoritySql(sql`chain.org_id`, readerUserId, sql`action.message_id`)})
              and (action.message_id is not null or action.channel_event_id is not null
                or ${sourcelessActionAudienceSql('action', readerUserId)})
              and (action.channel_event_id is null or (chain.authority_depth < 16 and not action.channel_event_id = any(chain.authority_path)
                and exists (select 1 from agent_channel_events origin where origin.id = action.channel_event_id
                  and origin.org_id = chain.org_id and origin.agent_employee_id = chain.agent_employee_id)))
          ) else true end)
        ) is not true
      )
  )`;
}

/**
 * The human audience of an action with no source: its requester (lib/agent-action-requester.ts) and
 * current org owners/admins. Agent and system readers pass; their source authority is checked separately.
 */
function sourcelessActionAudienceSql(actionAlias: string, readerUserId?: SQLWrapper, requester: SQLWrapper = actionRequesterIdSql(actionAlias, 'sourceless')): SQL {
  if (!readerUserId) return sql`true`;
  const field = (name: string) => sql`${sql.identifier(actionAlias)}.${sql.identifier(name)}`;
  return sql`exists (
      select 1 from users action_reader where action_reader.id = ${readerUserId}
        and (
          (action_reader.kind <> 'human' or action_reader.is_agent = true)
          or (action_reader.kind = 'human' and action_reader.is_agent = false and (
            ${requester} = action_reader.id
            or exists (select 1 from org_members action_reader_membership
              where action_reader_membership.org_id = ${field('org_id')}
                and action_reader_membership.user_id = action_reader.id
                and action_reader_membership.is_active = true
                and action_reader_membership.role in ('owner', 'admin'))
          ))
        )
    )`;
}

/**
 * Source-less work is private to its human requester and current org owners/admins; employee reads retain their source authority.
 * `requester` is the row's requester when the statement already has it.
 */
export function currentAgentActionSourceAuthoritySql(actionAlias = 'agent_actions', readerUserId?: SQLWrapper, requester?: SQLWrapper): SQL {
  const field = (name: string) => sql`${sql.identifier(actionAlias)}.${sql.identifier(name)}`;
  // Older task-extraction dispatches stored source identity only in their
  // server-created payload. Apply source authority to those queued rows too.
  const sourceMessage = sql`coalesce(${field('message_id')}, ${field('params')}->'trigger_payload'->>'message_id')`;
  return sql`(${field('action')} <> 'chat_mention' or ${field('message_id')} is not null)
    and (case when ${field('message_id')} is not null
      or (${field('action')} = 'trigger_dispatch' and ${field('params')}->>'trigger_kind' = 'event:task-extract') then
      ${currentEmployeeMessageAuthoritySql(field('org_id'), field('agent_employee_id'), sourceMessage)}
      and ${readerMessageAuthoritySql(field('org_id'), readerUserId, sourceMessage)}
      else true end)
    and (${field('action')} not in ('document_send', 'workspace_plan_import') or ${field('message_id')} is not null)
    and (${field('action')} <> 'task_assigned' or ${field('channel_event_id')} is not null)
    and (${field('message_id')} is not null or ${field('channel_event_id')} is not null or ${sourcelessActionAudienceSql(actionAlias, readerUserId, requester)})
    and (${field('channel_event_id')} is null or exists (
      select 1 from agent_channel_events source_event where source_event.id = ${field('channel_event_id')}
        and source_event.org_id = ${field('org_id')} and source_event.agent_employee_id = ${field('agent_employee_id')}
        and (${field('action')} <> 'task_assigned' or (source_event.kind = 'task.assigned' and source_event.source_kind = 'task'))
        and ${currentAgentChannelEventAuthoritySql(sql`source_event.id`, readerUserId)}
    ))`;
}
