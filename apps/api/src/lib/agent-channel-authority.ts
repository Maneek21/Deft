import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { isPersonalAgentSql } from './personal-agent-rule.js';
import { personalWorkAllowedSql } from './agent-personal-work.js';
import { currentAgentOwnerSql } from './agent-owner-rule.js';
import { actionRequesterIdSql, earlierRequesterSql, type BoundRequester } from './agent-action-requester.js';
import { answersOnlyItsOwnerSql } from './agent-personal-program.js';
import { PLAN_ONCE } from './plan-once.js';
import { publicSpaceVisibleSql } from './space-visibility.js';
import { postingOnlyColumnSql, postingOnlySpaceRuleSql } from './agent-posting-only.js';
import { visibleDocumentIdSql, visibleDocumentProposalSourceSql } from './document-access-sql.js';
import { taskAliasColumns, visibleTaskOnceSql, visibleTaskSql } from './task-visibility.js';

/**
 * Leaving a public room keeps read access. Other rooms require a seat even for
 * an agent. A member's personal agent works only in rooms it sits in with its owner.
 */
function employeeHasRoomSeatSql(spaceAlias: string, userId: SQLWrapper): SQL {
  const space = sql.identifier(spaceAlias);
  return sql`((${space}.type = 'public' or exists (
    select 1 from space_members authority_member
    where authority_member.space_id = ${space}.id and authority_member.user_id = ${userId}
  )) and ${personalAgentSeatedSql(sql`${space}.id`, sql`${space}.org_id`, userId)})`;
}

function personalAgentSeatedSql(spaceId: SQLWrapper, orgId: SQLWrapper, userId: SQLWrapper): SQL {
  return sql`not exists (select 1 from agent_employees seated_agent
    where seated_agent.org_id = ${orgId} and seated_agent.user_id = ${userId}
      and ${isPersonalAgentSql(sql`seated_agent.heartbeat_overrides`)}
      and (select count(*) from space_members both_seats where both_seats.space_id = ${spaceId}
        and both_seats.user_id in (seated_agent.user_id, seated_agent.created_by)) < 2)`;
}

// A human can review an existing proposal while its employee cannot work.
// Both paths still check the source, seats, grants and approval ancestry.
export type SourcePurpose = 'work' | 'review';

/** Current room authority, resolved from canonical rows rather than event payloads. */
export function currentEmployeeSpaceAuthoritySql(orgId: SQLWrapper, employeeId: SQLWrapper, spaceId: SQLWrapper, purpose: SourcePurpose = 'work'): SQL {
  return sql`exists (
    select 1 from spaces authority_space
    join agent_employees authority_employee
      on authority_employee.id = ${employeeId}
      and authority_employee.org_id = ${orgId}
    where authority_space.id = ${spaceId} and authority_space.org_id = ${orgId}
      and authority_space.is_archived = false
      ${purpose === 'work' ? sql`and authority_employee.is_active = true and authority_employee.is_deleted = false
        and ${postingOnlySpaceRuleSql('authority_employee', 'authority_space')}` : sql``}
      and ${employeeHasRoomSeatSql('authority_space', sql`authority_employee.user_id`)}
  )`;
}

export function currentEmployeeMessageAuthoritySql(orgId: SQLWrapper, employeeId: SQLWrapper, messageId: SQLWrapper, purpose: SourcePurpose = 'work'): SQL {
  return sql`exists (
    select 1 from messages authority_message
    where authority_message.id = ${messageId} and authority_message.org_id = ${orgId}
      and authority_message.is_deleted = false
      and ${currentEmployeeSpaceAuthoritySql(orgId, employeeId, sql`authority_message.space_id`, purpose)}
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

/**
 * `currentEmployeeSpaceAuthoritySql` and, for a reader, `currentUserSpaceAuthoritySql`
 * on the same room, through one copy of the rule for both people. A person reads
 * a public room they have not joined only as an active member of its workspace.
 *
 * `reviewer`, here and below: the statement asks beside this check, in an AND,
 * that the reader reviews the action (`actionReviewerSql`). They are then an
 * active owner, admin or member of the workspace, and the requester or an
 * owner or admin, so what follows from that is not looked up again.
 */
function sourceRoomOpenSql(orgId: SQLWrapper, employeeId: SQLWrapper, spaceId: SQLWrapper, readerUserId: SQLWrapper | undefined, purpose: SourcePurpose, reviewer = false): SQL {
  if (!readerUserId) return currentEmployeeSpaceAuthoritySql(orgId, employeeId, spaceId, purpose);
  return sql`exists (
    select 1 from spaces source_room
    join agent_employees source_employee on source_employee.id = ${employeeId} and source_employee.org_id = ${orgId}
    where source_room.id = ${spaceId} and source_room.org_id = ${orgId} and source_room.is_archived = false
      ${purpose === 'work' ? sql`and source_employee.is_active = true and source_employee.is_deleted = false
        and ${postingOnlySpaceRuleSql('source_employee', 'source_room')}
        and ${personalAgentSeatedSql(sql`source_room.id`, sql`source_room.org_id`, sql`source_employee.user_id`)}` : sql``}
      and not exists (
        select 1 from (values (source_employee.user_id, true), (${readerUserId}::text, false)) viewer(user_id, is_employee)
        where not exists (select 1 from space_members seat where seat.space_id = source_room.id and seat.user_id = viewer.user_id${PLAN_ONCE})
          -- An agent reads every public room, whatever its account says. A guest does not.
          and (case when viewer.is_employee then source_room.type = 'public'
            else source_room.type = 'public'${reviewer ? sql`` : sql` and (
              select not (coalesce(reader_membership.role = 'guest', false) and reader_user.kind = 'human')
                and (coalesce(reader_membership.is_active, false) or reader_user.kind <> 'human' or reader_user.is_agent)
              from users reader_user
              left join org_members reader_membership on reader_membership.org_id = source_room.org_id and reader_membership.user_id = reader_user.id
              where reader_user.id = viewer.user_id)`} end) is not true${PLAN_ONCE}
      )${PLAN_ONCE}
  )`;
}

function taskVisibleToSql(userId: SQLWrapper): SQL {
  // The shared rule (lib/task-visibility.ts); the project lead is read by a subquery.
  return visibleTaskSql(userId, taskAliasColumns('task'));
}

export function currentAgentChannelEventAuthoritySql(
  eventId: SQLWrapper, readerUserId?: SQLWrapper, purpose: SourcePurpose = 'work', completedDecision?: SQL, request?: BoundRequester,
  reviewer = false,
): SQL {
  // Deletion revokes the employee's drive membership. For a decision that
  // cannot execute again, still require the reader's own current grant.
  const skipFormerEmployee = purpose === 'review' && readerUserId && completedDecision
    ? sql`viewer.is_employee AND doc_employee.is_deleted AND (${completedDecision})`
    : sql`false`;
  const documentVisible = purpose === 'review' && readerUserId
    ? visibleDocumentProposalSourceSql(sql`viewer.user_id`, sql`chain.org_id`, sql`comment_source.document_id`, sql`doc_employee.id`)
    : visibleDocumentIdSql(sql`viewer.user_id`, sql`chain.org_id`, sql`comment_source.document_id`, 'view', { planOnce: true });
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
                select 1 from (values (doc_employee.user_id, true)${readerUserId ? sql`, (${readerUserId}::text, false)` : sql``}) viewer(user_id, is_employee)
                where (${skipFormerEmployee}) is not true and ${documentVisible} is not true${PLAN_ONCE}
              )${PLAN_ONCE}
          )) is not true${PLAN_ONCE}
      )
      and not exists (
        select 1 from authority_chain chain where (
          exists (select 1 from agent_employees employee
            where employee.id = chain.agent_employee_id and employee.org_id = chain.org_id
              ${purpose === 'work' ? sql`and employee.is_active = true and employee.is_deleted = false
                and not ${postingOnlyColumnSql(sql`employee.disabled_tools`)}` : sql``}${PLAN_ONCE})
          -- The delivery's room, and the room of the message its decided action cites.
          and not exists (
            select 1 from (
              select chain.space_id
              union all
              select coalesce(cited.space_id, '') from agent_actions citing
              left join messages cited on cited.id = citing.message_id and cited.org_id = chain.org_id and cited.is_deleted = false
              where chain.kind = 'approval.resolved' and citing.id = split_part(chain.idempotency_key, ':', 2)
                and citing.org_id = chain.org_id and citing.message_id is not null
            ) named
            where named.space_id is not null
              and ${sourceRoomOpenSql(sql`chain.org_id`, sql`chain.agent_employee_id`, sql`named.space_id`, readerUserId, purpose, reviewer)} is not true${PLAN_ONCE}
          )
          and (case when chain.kind = 'message.created' or chain.source_kind = 'message' then
            chain.source_kind = 'message' and chain.source_id is not null and chain.space_id is not null
            and exists (select 1 from messages source_message
              where source_message.id = chain.source_id and source_message.org_id = chain.org_id
                -- The exact same room was authorized above.
                and source_message.space_id = chain.space_id and source_message.is_deleted = false${PLAN_ONCE})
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
                where ${visibleTaskOnceSql(sql`viewer.user_id`, taskAliasColumns('task'))} is not true${PLAN_ONCE}
              )${PLAN_ONCE}
          ) else true end)
          and (case when chain.kind = 'approval.resolved' then exists (
            select 1 from agent_actions action
            where chain.idempotency_key = 'approval.resolved:' || action.id::text || ':' || action.approval_status
              and action.org_id = chain.org_id and action.agent_employee_id = chain.agent_employee_id
              and action.approval_status in ('approved', 'rejected')
              and (action.action <> 'chat_mention' or action.message_id is not null)
              and (action.action not in ('document_send', 'workspace_plan_import') or action.message_id is not null)
              and (action.action <> 'task_assigned' or action.channel_event_id is not null)
              and (action.message_id is not null or action.channel_event_id is not null
                or ${sourcelessActionAudienceSql('action', readerUserId, request && earlierRequesterSql('action', request,
                  // Both walks stop after as many steps, so past them it is not known who asked.
                  sql`chain.authority_depth < 16`))})
              and (action.channel_event_id is null or (chain.authority_depth < 16 and not action.channel_event_id = any(chain.authority_path)
                and exists (select 1 from agent_channel_events origin where origin.id = action.channel_event_id
                  and origin.org_id = chain.org_id and origin.agent_employee_id = chain.agent_employee_id${PLAN_ONCE})))
            offset 0
          ) else true end)
        ) is not true
      )
  )`;
}

/** What `String.prototype.trim` removes, so the policy below trims exactly what lib/agent-access-policy.ts trims. */
export const JS_WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * True when the agent's access policy lets `actorId` ask it to work: the
 * answer of `readAgentAccessPolicy` with `canUserInvokeAgent`
 * (lib/agent-access-policy.ts), in SQL. Except on personal agents, a missing
 * policy means the whole workspace. A malformed one means its owner only.
 * Change both together:
 * test/agent-asker-authority-db.test.ts runs every case through both.
 */
export function agentAccessAllowsSql(agent: {
  orgId: SQLWrapper; ownerId: SQLWrapper; overrides: SQLWrapper; employeeId: SQLWrapper; runtimeKind: SQLWrapper;
}, actorId: SQLWrapper): SQL {
  return knownAgentAccessAllowsSql({ ...agent, liveOwner: currentAgentOwnerSql(agent), personal: answersOnlyItsOwnerSql(agent) }, actorId);
}

/** The same rule for an agent whose current owner, and whether it answers only them, the statement already has. */
export function knownAgentAccessAllowsSql(agent: {
  orgId: SQLWrapper; overrides: SQLWrapper; liveOwner: SQLWrapper; personal: SQLWrapper;
}, actorId: SQLWrapper): SQL {
  const trimmed = (value: SQLWrapper) => sql`btrim(${value}, ${JS_WHITESPACE})`;
  const policy = sql`(${agent.overrides} -> 'access_policy')`;
  const trimmedListArray = (key: 'allowed_user_ids' | 'allowed_team_ids') => {
    const list = sql`${policy} -> ${sql.raw(`'${key}'`)}`;
    return sql`array(
      select ${trimmed(sql`(listed.entry #>> '{}')`)}
      from jsonb_array_elements(case when jsonb_typeof(${list}) = 'array' then ${list} else '[]'::jsonb end) listed(entry)
      where jsonb_typeof(listed.entry) = 'string')`;
  };
  const hasListEntries = (key: 'allowed_user_ids' | 'allowed_team_ids') => {
    const list = sql`${policy} -> ${sql.raw(`'${key}'`)}`;
    return sql`(jsonb_typeof(${list}) = 'array' and jsonb_array_length(${list}) > 0)`;
  };
  return sql`(case
    when coalesce(${trimmed(actorId)}, '') = '' then false
    when ${trimmed(agent.liveOwner)} = ${trimmed(actorId)} then true
    when ${agent.personal} then false
    when coalesce(jsonb_typeof(${agent.overrides}), 'null') = 'null' then true
    when jsonb_typeof(${agent.overrides}) = 'object' and ${policy} is null then true
    when jsonb_typeof(${agent.overrides}) <> 'object' or jsonb_typeof(${policy}) <> 'object'
      or jsonb_typeof(${policy} -> 'preset') is distinct from 'string' then false
    when ${policy} ->> 'preset' = 'workspace' then true
    when ${policy} ->> 'preset' not in ('private', 'team') then false
    when ${hasListEntries('allowed_user_ids')} and ${trimmed(actorId)} = any(${trimmedListArray('allowed_user_ids')}) then true
    when ${policy} ->> 'preset' = 'team' and ${hasListEntries('allowed_team_ids')} then exists (
      select 1 from team_members asker_team
      join teams allowed_team on allowed_team.id = asker_team.team_id
        and allowed_team.org_id = ${agent.orgId} and allowed_team.is_archived = false
      where asker_team.org_id = ${agent.orgId} and asker_team.user_id = ${actorId}
        and asker_team.team_id = any(${trimmedListArray('allowed_team_ids')})${PLAN_ONCE})
    else false end)`;
}

/**
 * Single-row CTE that precomputes one agent's parsed access policy (including
 * allowed user ids and active team members) once per statement, so scanning
 * thousands of events never reparses JSONB or joins teams per row.
 */
export function agentPolicyCteSql(
  orgId: SQLWrapper,
  employeeId: SQLWrapper,
  options?: { overrides?: SQL; requireActiveNotPostingOnly?: boolean },
): SQL {
  const ov = options?.overrides ?? sql`ae.heartbeat_overrides`;
  const policy = sql`(${ov} -> 'access_policy')`;
  const trimmed = (value: SQL) => sql`btrim(${value}, ${JS_WHITESPACE})`;
  const activeFilter = options?.requireActiveNotPostingOnly
    ? sql`and ae.is_active = true and ae.is_deleted = false and not ${postingOnlyColumnSql(sql`ae.disabled_tools`)}`
    : sql``;
  return sql`select
    ae.id,
    ae.org_id,
    ae.user_id,
    ae.project_ids,
    ae.disabled_tools,
    ae.space_ids,
    ae.unhealthy,
    ae.daily_action_count,
    ae.daily_action_reset_at,
    ae.created_at,
    ae.max_daily_actions,
    ${answersOnlyItsOwnerSql({ orgId: sql`ae.org_id`, employeeId: sql`ae.id`, runtimeKind: sql`ae.runtime_kind` })} as personal_program,
    ${trimmed(currentAgentOwnerSql({ orgId: sql`ae.org_id`, ownerId: sql`ae.created_by`, overrides: ov }))} as owner_trimmed,
    case
      when coalesce(jsonb_typeof(${ov}), 'null') = 'null' then 'all'
      when jsonb_typeof(${ov}) = 'object' and ${policy} is null then 'all'
      when jsonb_typeof(${ov}) <> 'object' or jsonb_typeof(${policy}) <> 'object'
        or jsonb_typeof(${policy} -> 'preset') is distinct from 'string' then 'owner_only'
      when ${policy} ->> 'preset' = 'workspace' then 'all'
      when ${policy} ->> 'preset' in ('private', 'team') then 'restricted'
      else 'owner_only'
    end as policy_mode,
    case
      when jsonb_typeof(${ov}) = 'object' and jsonb_typeof(${policy}) = 'object'
        and ${policy} ->> 'preset' in ('private', 'team')
        and jsonb_typeof(${policy} -> 'allowed_user_ids') = 'array'
        and jsonb_array_length(${policy} -> 'allowed_user_ids') > 0
      then array(
        select ${trimmed(sql`(listed.entry #>> '{}')`)}
        from jsonb_array_elements(${policy} -> 'allowed_user_ids') listed(entry)
        where jsonb_typeof(listed.entry) = 'string')
      else array[]::text[]
    end as allowed_users,
    case
      when jsonb_typeof(${ov}) = 'object' and jsonb_typeof(${policy}) = 'object'
        and ${policy} ->> 'preset' = 'team'
        and jsonb_typeof(${policy} -> 'allowed_team_ids') = 'array'
        and jsonb_array_length(${policy} -> 'allowed_team_ids') > 0
      then array(
        select distinct tm.user_id
        from team_members tm
        join teams t on t.id = tm.team_id and t.org_id = tm.org_id and t.is_archived = false
        where tm.org_id = ae.org_id
          and tm.team_id = any(array(
            select ${trimmed(sql`(listed.entry #>> '{}')`)}
            from jsonb_array_elements(${policy} -> 'allowed_team_ids') listed(entry)
            where jsonb_typeof(listed.entry) = 'string')))
      else array[]::text[]
    end as allowed_team_users
  from agent_employees ae
  where ae.id = ${employeeId} and ae.org_id = ${orgId} ${activeFilter}`;
}

/** Evaluates `agentAccessAllowsSql` against a row produced by `agentPolicyCteSql`. */
export function agentPolicyCteAllowsSql(cteAlias: string, actorId: SQLWrapper): SQL {
  const cte = sql.identifier(cteAlias);
  const trimmed = sql`btrim(${actorId}, ${JS_WHITESPACE})`;
  return sql`(case
    when coalesce(${trimmed}, '') = '' then false
    when ${cte}.owner_trimmed = ${trimmed} then true
    when ${cte}.personal_program then false
    when ${cte}.policy_mode = 'all' then true
    when ${cte}.policy_mode <> 'restricted' then false
    when ${trimmed} = any(${cte}.allowed_users) then true
    when ${actorId} = any(${cte}.allowed_team_users) then true
    else false end)`;
}

/**
 * Recorded (`error`) on an event and an action closed because the person who
 * asked lost access (lib/agent-stopped-work.ts). Names nobody.
 */
export const ASKER_LOST_ACCESS_REASON = 'Stopped: the person who asked no longer has access';

/** The events a person starts by asking. Every other kind is started by the system, or answers an approval. */
export const ASKING_EVENT_KINDS = ['message.created', 'task.assigned', 'task.commented', 'task.status_changed', 'document.commented', 'certification.challenge'] as const;

/** An event, stored or about to be, as the asker rule reads it. */
type AskedEvent = { orgId: SQLWrapper; employeeId: SQLWrapper; kind: SQLWrapper; sourceId: SQLWrapper; spaceId: SQLWrapper; actorId: SQLWrapper };
/** Another `heartbeat_overrides` to read the policy from, before it is saved. */
type ProposedAccess = { overrides: SQLWrapper };

/**
 * The person can still read the room, task or document their request came
 * from. Only a loss of access makes it false: a source that was deleted, or a
 * room that was archived, is refused by `currentAgentChannelEventAuthoritySql`
 * and may come back. An open request needs both people in the room. A link
 * back to the original message only needs the human reader.
 */
export function askerKeepsSourceSql(event: AskedEvent, employeeUserId?: SQLWrapper): SQL {
  return sql`(case
      when ${event.kind} = 'certification.challenge' then true
      when ${event.kind} = 'message.created' then exists (select 1 from spaces asked_room
        where asked_room.id = ${event.spaceId} and asked_room.org_id = ${event.orgId}
          ${employeeUserId ? sql`and ${employeeHasRoomSeatSql('asked_room', employeeUserId)}` : sql``}
          and (${publicSpaceVisibleSql(sql`asked_room.type`, sql`asked_room.org_id`, event.actorId)}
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

function askedAgentAllowsSql(event: AskedEvent, proposed?: ProposedAccess): SQL {
  return sql`exists (select 1 from agent_employees asked_agent
    where asked_agent.id = ${event.employeeId} and asked_agent.org_id = ${event.orgId}
      and ${agentAccessAllowsSql({
        orgId: sql`asked_agent.org_id`, employeeId: sql`asked_agent.id`, ownerId: sql`asked_agent.created_by`,
        runtimeKind: sql`asked_agent.runtime_kind`, overrides: proposed?.overrides ?? sql`asked_agent.heartbeat_overrides`,
      }, event.actorId)})`;
}

/**
 * True when the person who started an asking event may still ask: an active
 * member of the workspace, allowed by the agent's access policy, who can still
 * read what they asked about.
 */
function askerKeepsAccessSql(event: AskedEvent, proposed?: ProposedAccess, precomputedCteAlias?: string): SQL {
  const policyCheck = precomputedCteAlias
    ? agentPolicyCteAllowsSql(precomputedCteAlias, event.actorId)
    : askedAgentAllowsSql(event, proposed);
  const employeeUserId = precomputedCteAlias
    ? sql`${sql.identifier(precomputedCteAlias)}.user_id`
    : sql`(select participant.user_id from agent_employees participant
        where participant.org_id = ${event.orgId} and participant.id = ${event.employeeId})`;
  // Managers can still test a workspace agent they do not normally ask.
  // That permission never extends to a personal program, even on an old event.
  const workspaceAgent = precomputedCteAlias
    ? sql`not ${sql.identifier(precomputedCteAlias)}.personal_program`
    : sql`exists (select 1 from agent_employees tested
        where tested.org_id = ${event.orgId} and tested.id = ${event.employeeId}
          and not ${answersOnlyItsOwnerSql({
            orgId: sql`tested.org_id`, employeeId: sql`tested.id`, runtimeKind: sql`tested.runtime_kind`,
          })})`;
  return sql`(${event.actorId} is not null
    and exists (select 1 from org_members asker_membership
      where asker_membership.org_id = ${event.orgId} and asker_membership.user_id = ${event.actorId} and asker_membership.is_active = true
        and (${policyCheck} or (${event.kind} = 'certification.challenge'
          and asker_membership.role in ('owner', 'admin') and ${workspaceAgent})))
    and ${askerKeepsSourceSql(event, employeeUserId)})`;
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
  const askers = askersKeepAccessSql(sql`select ${askedColumns('asking_event')} from agent_channel_events asking_event where asking_event.id = ${eventId}`, proposed);
  return sql`(${askers} and ${personalWorkAllowedSql({ kind: 'event', id: eventId })})`;
}

/** The agent may take, continue or answer this event now: its source is open to it, and the person who asked may still ask. */
export function agentMayActOnEventSql(eventId: SQLWrapper): SQL {
  return sql`(${currentAgentChannelEventAuthoritySql(eventId)} and ${askerAuthoritySql(eventId)})`;
}

/**
 * Row-level `askerAuthoritySql` that avoids the recursive CTE and primary-key
 * re-lookup whenever the event is not an `approval.resolved` continuation.
 */
export function askerAuthorityRowSql(eventAlias = 'agent_channel_events', proposed?: ProposedAccess, precomputedCteAlias?: string): SQL {
  const ev = sql.identifier(eventAlias);
  const event: AskedEvent = {
    orgId: sql`${ev}.org_id`,
    employeeId: sql`${ev}.agent_employee_id`,
    kind: sql`${ev}.kind`,
    sourceId: sql`${ev}.source_id`,
    spaceId: sql`${ev}.space_id`,
    actorId: sql`${ev}.actor_user_id`,
  };
  const single = personalWorkAllowedSql({ kind: 'event', id: sql`${ev}.id` });
  const permitted = precomputedCteAlias
    ? personalWorkAllowedSql({ kind: 'eventRow', eventAlias, policyAlias: precomputedCteAlias })
    : single;
  return sql`(case
    when ${ev}.kind = 'approval.resolved' then ${askerAuthoritySql(sql`${ev}.id`, proposed)}
    when coalesce(${ev}.status = 'cancelled' and ${ev}.error = ${ASKER_LOST_ACCESS_REASON}, false) then false
    when ${askingKindSql(sql`${ev}.kind`)} then ${permitted} and ${askerKeepsAccessSql(event, proposed, precomputedCteAlias)}
    else ${permitted} end)`;
}

/**
 * Row-level `agentMayActOnEventSql` joined against a precomputed `agentPolicyCteSql`
 * CTE (`cteAlias`, filtered to active non-posting-only employees): avoids recursive
 * CTEs and repeated `agent_employees`/`teams`/`team_members` lookups on hot claim queries.
 */
export function agentMayActOnEventRowWithCteSql(eventAlias: string, cteAlias: string): SQL {
  const ev = sql.identifier(eventAlias);
  const cte = sql.identifier(cteAlias);
  const nonApprovalSource = sql`(
    (${ev}.kind <> 'document.commented' and ${ev}.source_kind is distinct from 'document_comment'
      or (${ev}.source_kind = 'document_comment' and exists (
        select 1 from document_comments comment_source
        where comment_source.id = ${ev}.source_id and comment_source.org_id = ${ev}.org_id
          and comment_source.is_deleted = false
          and ${visibleDocumentIdSql(sql`${cte}.user_id`, sql`${ev}.org_id`, sql`comment_source.document_id`, 'view')} is true
      )))
    and (${ev}.space_id is null or exists (
      select 1 from spaces authority_space
      where authority_space.id = ${ev}.space_id and authority_space.org_id = ${ev}.org_id
        and authority_space.is_archived = false
        and ${postingOnlySpaceRuleSql(cteAlias, 'authority_space')}
        and ${employeeHasRoomSeatSql('authority_space', sql`${cte}.user_id`)}
    ))
    and (case when ${ev}.kind = 'message.created' or ${ev}.source_kind = 'message' then
      ${ev}.source_kind = 'message' and ${ev}.source_id is not null and ${ev}.space_id is not null
      and exists (select 1 from messages source_message
        where source_message.id = ${ev}.source_id and source_message.org_id = ${ev}.org_id
          and source_message.space_id = ${ev}.space_id and source_message.is_deleted = false)
      else true end)
    and (${ev}.kind not in ('task.assigned', 'task.commented', 'task.status_changed')
      or (${ev}.source_kind = 'task' and ${ev}.source_id is not null))
    and (case when ${ev}.source_kind = 'task' then exists (
      select 1 from tasks task join projects project on project.id = task.project_id and project.org_id = task.org_id
      where task.id = ${ev}.source_id and task.org_id = ${ev}.org_id and task.is_deleted = false and project.is_deleted = false
        and (cardinality(coalesce(${cte}.project_ids, ARRAY[]::text[])) = 0 or task.project_id = any(${cte}.project_ids))
        and ${taskVisibleToSql(sql`${cte}.user_id`)} is true
    ) else true end)
  )`;
  return sql`(${askerAuthorityRowSql(eventAlias, undefined, cteAlias)} and case
    when ${ev}.kind = 'approval.resolved' then ${currentAgentChannelEventAuthoritySql(sql`${ev}.id`)}
    else ${nonApprovalSource}
  end)`;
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
                and action_reader_membership.role in ('owner', 'admin')${PLAN_ONCE})
          ))
        )${PLAN_ONCE}
    )`;
}

/**
 * Source-less work is private to its human requester and current org owners/admins; employee reads retain their source authority.
 * `requester` is the row's requester, and who asked for it, when the statement already has them.
 */
export function currentAgentActionSourceAuthoritySql(
  actionAlias = 'agent_actions', readerUserId?: SQLWrapper, requester?: BoundRequester, noChannelEvents = false,
  purpose: SourcePurpose = 'work', reviewer = false,
): SQL {
  if (purpose === 'review' && !readerUserId) return sql`false`;
  const field = (name: string) => sql`${sql.identifier(actionAlias)}.${sql.identifier(name)}`;
  // Older task-extraction dispatches stored source identity only in their
  // server-created payload. Apply source authority to those queued rows too.
  // Keep the event lookup and its approval ancestor lookup correlated.
  // Planning a hashed alternative for each duplicates their access checks.
  const sourceMessage = sql`coalesce(${field('message_id')}, ${field('params')}->'trigger_payload'->>'message_id')`;
  return sql`(${field('action')} <> 'chat_mention' or ${field('message_id')} is not null)
    and (case when ${field('message_id')} is not null
      or (${field('action')} = 'trigger_dispatch' and ${field('params')}->>'trigger_kind' = 'event:task-extract') then
      exists (select 1 from messages source_message
        where source_message.id = ${sourceMessage} and source_message.org_id = ${field('org_id')} and source_message.is_deleted = false
          and ${sourceRoomOpenSql(field('org_id'), field('agent_employee_id'), sql`source_message.space_id`, readerUserId, purpose, reviewer)}${PLAN_ONCE})
      else true end)
    and (${field('action')} not in ('document_send', 'workspace_plan_import') or ${field('message_id')} is not null)
    and (${field('action')} <> 'task_assigned' or ${field('channel_event_id')} is not null)
    and (${field('message_id')} is not null or ${field('channel_event_id')} is not null or ${reviewer ? sql`true` /* a reviewer is its audience */ : sourcelessActionAudienceSql(actionAlias, readerUserId, requester?.id)})
    and (${field('channel_event_id')} is null${noChannelEvents ? sql`` : sql` or (exists (
      select 1 from agent_channel_events source_event where source_event.id = ${field('channel_event_id')}
        and source_event.org_id = ${field('org_id')} and source_event.agent_employee_id = ${field('agent_employee_id')}
        and (${field('action')} <> 'task_assigned' or (source_event.kind = 'task.assigned' and source_event.source_kind = 'task'))
      offset 0
    ) and ${currentAgentChannelEventAuthoritySql(field('channel_event_id'), readerUserId, purpose,
      sql`${field('approval_status')} = 'rejected' OR (${field('approval_status')} = 'approved' AND ${field('executed_at')} IS NOT NULL)`, requester, reviewer)})`})`;
}
