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
            offset 0
          ) else true end)
        ) is not true
      )
  )`;
}

/** What `String.prototype.trim` removes, so the policy below trims exactly what lib/agent-access-policy.ts trims. */
const JS_WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * True when the agent's access policy lets `actorId` ask it to work: the
 * answer of `readAgentAccessPolicy` with `canUserInvokeAgent`
 * (lib/agent-access-policy.ts), in SQL. No policy means the whole workspace; a
 * malformed one means its owner only. Change both together:
 * test/agent-asker-authority-db.test.ts runs every case through both.
 */
export function agentAccessAllowsSql(agent: { orgId: SQLWrapper; ownerId: SQLWrapper; overrides: SQLWrapper }, actorId: SQLWrapper): SQL {
  const trimmed = (value: SQLWrapper) => sql`btrim(${value}, ${JS_WHITESPACE})`;
  const policy = sql`(${agent.overrides} -> 'access_policy')`;
  const lists = (key: 'allowed_user_ids' | 'allowed_team_ids', id: SQLWrapper) => {
    const list = sql`${policy} -> ${sql.raw(`'${key}'`)}`;
    return sql`exists (
      select 1 from jsonb_array_elements(case when jsonb_typeof(${list}) = 'array' then ${list} else '[]'::jsonb end) listed(entry)
      where jsonb_typeof(listed.entry) = 'string' and ${trimmed(sql`(listed.entry #>> '{}')`)} = ${id})`;
  };
  return sql`(case
    when coalesce(${trimmed(actorId)}, '') = '' then false
    when coalesce(jsonb_typeof(${agent.overrides}), 'null') = 'null' then true
    when jsonb_typeof(${agent.overrides}) = 'object' and ${policy} is null then true
    when ${trimmed(agent.ownerId)} = ${trimmed(actorId)} then true
    when jsonb_typeof(${agent.overrides}) <> 'object' or jsonb_typeof(${policy}) <> 'object'
      or jsonb_typeof(${policy} -> 'preset') is distinct from 'string' then false
    when ${policy} ->> 'preset' = 'workspace' then true
    when ${policy} ->> 'preset' not in ('private', 'team') then false
    when ${lists('allowed_user_ids', trimmed(actorId))} then true
    when ${policy} ->> 'preset' = 'team' then exists (
      select 1 from team_members asker_team
      join teams allowed_team on allowed_team.id = asker_team.team_id
        and allowed_team.org_id = ${agent.orgId} and allowed_team.is_archived = false
      where asker_team.org_id = ${agent.orgId} and asker_team.user_id = ${actorId}
        and ${lists('allowed_team_ids', sql`asker_team.team_id`)})
    else false end)`;
}

/**
 * Recorded (`error`) on an event and an action closed because the person who
 * asked lost access (lib/agent-stopped-work.ts). Names nobody.
 */
export const ASKER_LOST_ACCESS_REASON = 'Stopped: the person who asked no longer has access';

/** The events a person starts by asking. Every other kind is started by the system, or answers an approval. */
export const ASKING_EVENT_KINDS = ['message.created', 'task.assigned', 'task.commented', 'task.status_changed', 'document.commented'] as const;

/** An event, stored or about to be, as the asker rule reads it. */
type AskedEvent = { orgId: SQLWrapper; employeeId: SQLWrapper; kind: SQLWrapper; sourceId: SQLWrapper; spaceId: SQLWrapper; actorId: SQLWrapper };
/** Another `heartbeat_overrides` to read the policy from, before it is saved. */
type ProposedAccess = { overrides: SQLWrapper };

/**
 * The person can still read the room, task or document their request came
 * from. Only a loss of access makes it false: a source that was deleted, or a
 * room that was archived, is refused by `currentAgentChannelEventAuthoritySql`
 * and may come back.
 */
function askerKeepsSourceSql(event: AskedEvent): SQL {
  return sql`(case
      when ${event.kind} = 'message.created' then exists (select 1 from spaces asked_room
        where asked_room.id = ${event.spaceId} and asked_room.org_id = ${event.orgId}
          and ((asked_room.is_archived = false and ${publicSpaceVisibleSql(sql`asked_room.type`, sql`asked_room.org_id`, event.actorId)})
            or exists (select 1 from space_members asked_seat
              where asked_seat.space_id = asked_room.id and asked_seat.user_id = ${event.actorId})))
      when ${event.kind} = 'document.commented' then
        -- Unlike an archived room, a deleted comment cannot come back.
        not exists (select 1 from document_comments removed
          where removed.org_id = ${event.orgId} and removed.id = ${event.sourceId} and removed.is_deleted = true)
        and not exists (select 1 from document_comments asked_comment
        join documents asked_document on asked_document.id = asked_comment.document_id
          and asked_document.org_id = asked_comment.org_id and asked_document.is_deleted = false
        where asked_comment.id = ${event.sourceId} and asked_comment.org_id = ${event.orgId}
          and ${visibleDocumentIdSql(sql`${event.actorId}`, sql`${event.orgId}`, sql`asked_comment.document_id`, 'view')} is not true)
      else not exists (select 1 from tasks asked_task
        where asked_task.id = ${event.sourceId} and asked_task.org_id = ${event.orgId} and asked_task.is_deleted = false
          and ${visibleTaskSql(event.actorId, taskAliasColumns('asked_task'))} is not true)
      end)`;
}

/**
 * True when the person who started an asking event may still ask: an active
 * member of the workspace, allowed by the agent's access policy, who can still
 * read what they asked about.
 */
function askerKeepsAccessSql(event: AskedEvent, proposed?: ProposedAccess): SQL {
  return sql`(${event.actorId} is not null
    and exists (select 1 from org_members asker_membership
      where asker_membership.org_id = ${event.orgId} and asker_membership.user_id = ${event.actorId} and asker_membership.is_active = true)
    and exists (select 1 from agent_employees asked_agent
      where asked_agent.id = ${event.employeeId} and asked_agent.org_id = ${event.orgId}
        and ${agentAccessAllowsSql({
          orgId: sql`asked_agent.org_id`,
          ownerId: sql`asked_agent.created_by`,
          overrides: proposed?.overrides ?? sql`asked_agent.heartbeat_overrides`,
        }, event.actorId)})
    and ${askerKeepsSourceSql(event)})`;
}

const askingKindSql = (kind: SQLWrapper) => sql`${kind} in (${sql.join(ASKING_EVENT_KINDS.map((asking) => sql.raw(`'${asking}'`)), sql`, `)})`;

/** The asker rule for an event that is not stored yet (`publishAgentChannelEvent`). */
export function askerMayStartEventSql(event: AskedEvent): SQL {
  return sql`(${askingKindSql(event.kind)} is not true or ${askerKeepsAccessSql(event)})`;
}

/** The columns of a request the rule walks. `closed`: it was stopped for good when its asker lost access. */
const askedColumns = (alias: string) => sql.raw(['id', 'org_id', 'agent_employee_id', 'kind', 'source_id', 'space_id', 'actor_user_id', 'idempotency_key']
  .map((name) => `${alias}.${name}`).join(', ')
  + `, coalesce(${alias}.status = 'cancelled' and ${alias}.error = '${ASKER_LOST_ACCESS_REASON}', false) as closed`);

/**
 * The delivery an action answers: the event it was made for, or the recorded
 * delivery of the message it cites (written by the message worker; the ids an
 * agent sends are never read).
 */
export const actionDeliveryIdSql = (alias: string) => sql.raw(`coalesce(${alias}.channel_event_id, (
  select recorded_delivery.id from agent_channel_events recorded_delivery
  where recorded_delivery.org_id = ${alias}.org_id and recorded_delivery.agent_employee_id = ${alias}.agent_employee_id
    and recorded_delivery.idempotency_key = 'message:' || ${alias}.message_id || ':employee:' || ${alias}.agent_employee_id))`);

/**
 * `asked`: a request and, when it is an approval's result, the requests it
 * follows back to, so the person who asked is found, never the approver.
 */
function askedChainSql(started: SQL): SQL {
  return sql`with recursive asked as (
      select started.*, 0 as asked_depth, array[started.id] as asked_path from (${started}) started
      union all
      select ${askedColumns('origin')}, asked.asked_depth + 1, asked.asked_path || origin.id
      from asked
      join agent_actions decided on asked.kind = 'approval.resolved'
        and decided.id = split_part(asked.idempotency_key, ':', 2)
        and asked.idempotency_key = 'approval.resolved:' || decided.id || ':' || decided.approval_status
        and decided.org_id = asked.org_id and decided.agent_employee_id = asked.agent_employee_id
      join agent_channel_events origin on origin.id = ${actionDeliveryIdSql('decided')}
        and origin.org_id = asked.org_id and origin.agent_employee_id = asked.agent_employee_id
      where asked.asked_depth < 16 and not origin.id = any(asked.asked_path)
    )`;
}

/** Every person who asked along the chain may still ask. Giving access back does not reopen what was stopped. */
function askersKeepAccessSql(started: SQL, proposed?: ProposedAccess): SQL {
  return sql`not exists (${askedChainSql(started)}
    select 1 from asked where asked.closed or (${askingKindSql(sql`asked.kind`)} and ${askerKeepsAccessSql({
      orgId: sql`asked.org_id`, employeeId: sql`asked.agent_employee_id`, kind: sql`asked.kind`,
      sourceId: sql`asked.source_id`, spaceId: sql`asked.space_id`, actorId: sql`asked.actor_user_id`,
    }, proposed)} is not true))`;
}

/**
 * The request behind an event, as a subquery of one row: its `id`, who asked (`actor_user_id`),
 * where (`kind`, `source_id`, `space_id`), and whether they can still open it
 * (`source_open`). No row for work nobody asked for.
 */
export function askingRequestSql(eventId: SQLWrapper): SQL {
  return sql`(${askedChainSql(sql`select ${askedColumns('asking_event')} from agent_channel_events asking_event where asking_event.id = ${eventId}`)}
    select asked.id, asked.kind, asked.source_id, asked.space_id, asked.actor_user_id, ${askerKeepsSourceSql({
      orgId: sql`asked.org_id`, employeeId: sql`asked.agent_employee_id`, kind: sql`asked.kind`,
      sourceId: sql`asked.source_id`, spaceId: sql`asked.space_id`, actorId: sql`asked.actor_user_id`,
    })} as source_open
    from asked where ${askingKindSql(sql`asked.kind`)} order by asked.asked_depth limit 1)`;
}

/**
 * The person who asked may still ask. `currentAgentChannelEventAuthoritySql`
 * says whether the source still exists for a reader, and people read finished
 * work through it, so this one stays apart: use it where the agent acts
 * (`agentMayActOnEventSql`), never where a person reads.
 */
export function askerAuthoritySql(eventId: SQLWrapper, proposed?: ProposedAccess): SQL {
  return askersKeepAccessSql(sql`select ${askedColumns('asking_event')} from agent_channel_events asking_event where asking_event.id = ${eventId}`, proposed);
}

/** The agent may take, continue or answer this event now: its source is open to it, and the person who asked may still ask. */
export function agentMayActOnEventSql(eventId: SQLWrapper): SQL {
  return sql`(${currentAgentChannelEventAuthoritySql(eventId)} and ${askerAuthoritySql(eventId)})`;
}

/**
 * The same rule for an `agent_actions` row: queued work, or a proposal waiting
 * for a decision. A mention queued without a delivery is asked by its author.
 * An action that answers no recorded request has no asker to lose.
 */
export function actionAskerAuthoritySql(actionAlias = 'agent_actions', proposed?: ProposedAccess): SQL {
  const action = sql.raw(actionAlias);
  return askersKeepAccessSql(sql`select ${askedColumns('asking_event')} from agent_channel_events asking_event
      where asking_event.id = ${actionDeliveryIdSql(actionAlias)}
        and asking_event.org_id = ${action}.org_id and asking_event.agent_employee_id = ${action}.agent_employee_id
    union all
    select ${action}.id, ${action}.org_id, ${action}.agent_employee_id, 'message.created', ${action}.message_id,
      (select mentioned.space_id from messages mentioned where mentioned.id = ${action}.message_id and mentioned.org_id = ${action}.org_id),
      ${action}.user_id, '', false
    where ${action}.action = 'chat_mention' and ${actionDeliveryIdSql(actionAlias)} is null`, proposed);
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
export function currentAgentActionSourceAuthoritySql(actionAlias = 'agent_actions', readerUserId?: SQLWrapper, requester?: SQLWrapper, noChannelEvents = false): SQL {
  const field = (name: string) => sql`${sql.identifier(actionAlias)}.${sql.identifier(name)}`;
  // Older task-extraction dispatches stored source identity only in their
  // server-created payload. Apply source authority to those queued rows too.
  // Keep the event lookup and its approval ancestor lookup correlated.
  // Planning a hashed alternative for each duplicates their access checks.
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
    and (${field('channel_event_id')} is null${noChannelEvents ? sql`` : sql` or exists (
      select 1 from agent_channel_events source_event where source_event.id = ${field('channel_event_id')}
        and source_event.org_id = ${field('org_id')} and source_event.agent_employee_id = ${field('agent_employee_id')}
        and (${field('action')} <> 'task_assigned' or (source_event.kind = 'task.assigned' and source_event.source_kind = 'task'))
        and ${currentAgentChannelEventAuthoritySql(sql`source_event.id`, readerUserId)}
      offset 0
    )`})`;
}
