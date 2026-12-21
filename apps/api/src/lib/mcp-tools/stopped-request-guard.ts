import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentEmployees,
  messages,
  spaceMembers,
  spaces,
} from '@deft/db/schema';
import { db } from '../db.js';
import { McpAuthError } from '../mcp-token.js';
import {
  ASKER_LOST_ACCESS_REASON,
  agentMayActOnEventRowWithCteSql,
  agentMayActOnEventSql,
  agentPolicyCteSql,
  askerAuthorityRowSql,
  askingRequestSql,
} from '../agent-channel-authority.js';
import { postingOnlyColumnSql } from '../agent-posting-only.js';
import { ACTIVE_LEASE_EVENT_STATUSES } from '../agent-work-lease.js';
import { normalizeMcpApprovalAction } from '../mcp-approval-actions.js';

type PlaceRow = {
  id: string;
  event_source_id: string | null;
  actor_user_id: string | null;
  created_at: string | Date;
  space_id: string | null;
  is_dm: boolean;
  thread_id: string | null;
  task_id: string | null;
  document_id: string | null;
};

type ChatTarget = {
  spaceId: string;
  threadId: string | null;
};

type WriteTargets = {
  chats: ChatTarget[];
  taskIds: Set<string>;
  documentIds: Set<string>;
};

const OPEN_EVENT_STATUSES = ['pending', ...ACTIVE_LEASE_EVENT_STATUSES] as const;
const STOPPED_WINDOW_SQL = sql`now() - interval '1 hour'`;

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function activeOutboundAttemptSql(alias: string): SQL {
  const event = sql.identifier(alias);
  return sql`EXISTS (
    SELECT 1 FROM agent_channel_delivery_attempts attempt
    WHERE attempt.event_id = ${event}.id
      AND attempt.org_id = ${event}.org_id
      AND attempt.agent_employee_id = ${event}.agent_employee_id
      AND attempt.direction = 'outbound_runtime'
      AND attempt.status = 'started'
      AND attempt.created_at > ${STOPPED_WINDOW_SQL}
  )`;
}

function stoppedTakenEventCandidateSql(alias: string): SQL {
  const event = sql.identifier(alias);
  return sql`(
    (
      ${event}.status = 'cancelled'
      AND ${event}.error = ${ASKER_LOST_ACCESS_REASON}
      AND ${event}.outcome_at > ${STOPPED_WINDOW_SQL}
      AND (${event}.delivered_at IS NOT NULL OR ${event}.acked_at IS NOT NULL OR ${event}.claimed_at IS NOT NULL)
    )
    OR (
      ${event}.completed_at IS NULL
      AND ${event}.status IN (${sql.join(ACTIVE_LEASE_EVENT_STATUSES.map((s) => sql`${s}`), sql`, `)})
      AND (${event}.delivered_at IS NOT NULL OR ${event}.acked_at IS NOT NULL OR ${event}.claimed_at IS NOT NULL OR ${activeOutboundAttemptSql(alias)})
    )
  )`;
}

function openEventCandidateSql(alias: string): SQL {
  const event = sql.identifier(alias);
  return sql`(${event}.completed_at IS NULL
    AND ${event}.status IN (${sql.join(OPEN_EVENT_STATUSES.map((s) => sql`${s}`), sql`, `)}))`;
}

function targetPrefilterSql(targets: WriteTargets, citedMessageId: string | null): SQL | null {
  const clauses: SQL[] = [sql`e.kind = 'approval.resolved'`];
  const spaceIds = [...new Set(targets.chats.map((chat) => chat.spaceId))];
  const taskIds = [...targets.taskIds];
  const documentIds = [...targets.documentIds];
  if (spaceIds.length > 0) {
    clauses.push(sql`e.space_id = ANY(${sql.param(spaceIds)}::text[])`);
    clauses.push(sql`e.payload->>'space_id' = ANY(${sql.param(spaceIds)}::text[])`);
  }
  if (taskIds.length > 0) {
    clauses.push(sql`e.source_id = ANY(${sql.param(taskIds)}::text[])`);
    clauses.push(sql`e.payload->>'task_id' = ANY(${sql.param(taskIds)}::text[])`);
  }
  if (documentIds.length > 0) {
    clauses.push(sql`doc_comment.document_id = ANY(${sql.param(documentIds)}::text[])`);
    clauses.push(sql`e.payload->>'document_id' = ANY(${sql.param(documentIds)}::text[])`);
  }
  if (citedMessageId) {
    clauses.push(sql`e.source_id = ${citedMessageId}`);
  }
  if (clauses.length === 1) return null;
  return sql`(${sql.join(clauses, sql` OR `)})`;
}

type CombinedPlaceRow = PlaceRow & {
  is_stopped: boolean;
  is_open: boolean;
};

async function loadStoppedAndOpenPlaces(
  orgId: string,
  employeeId: string,
  targets: WriteTargets,
  citedMessageId: string | null,
  hasCorrelatedEvent: boolean,
): Promise<{ stopped: PlaceRow[]; open: PlaceRow[] }> {
  const prefilter = targetPrefilterSql(targets, citedMessageId);
  if (!prefilter) return { stopped: [], open: [] };

  const hasDocTargets = targets.documentIds.size > 0;
  const docJoin = hasDocTargets
    ? sql`LEFT JOIN document_comments doc_comment
        ON doc_comment.org_id = e.org_id
       AND doc_comment.id = e.source_id
       AND (e.kind = 'document.commented' OR e.source_kind = 'document_comment')`
    : sql``;
  const docIdSelect = hasDocTargets ? sql`doc_comment.document_id` : sql`NULL::text`;

  // Fast pre-check avoids planning the full authority/policy CTEs when the
  // employee has no stopped or open candidate events touching the write target.
  const probeResult = await db.execute(sql`
    SELECT
      EXISTS (
        SELECT 1
        FROM agent_channel_events e
        ${docJoin}
        WHERE e.org_id = ${orgId}
          AND e.agent_employee_id = ${employeeId}
          AND ${stoppedTakenEventCandidateSql('e')}
          AND ${prefilter}
      ) AS has_stopped,
      EXISTS (
        SELECT 1
        FROM agent_channel_events e
        ${docJoin}
        WHERE e.org_id = ${orgId}
          AND e.agent_employee_id = ${employeeId}
          AND ${openEventCandidateSql('e')}
          AND ${prefilter}
      ) AS has_open
  `);
  const probe = ((probeResult as { rows?: Array<{ has_stopped?: boolean; has_open?: boolean }> }).rows ?? [])[0];
  const wantStopped = Boolean(probe?.has_stopped);
  const wantOpen = Boolean(probe?.has_open) && (wantStopped || !hasCorrelatedEvent);
  if (!wantStopped && !wantOpen) return { stopped: [], open: [] };

  const candidateUnion = wantStopped && wantOpen
    ? sql`(${stoppedTakenEventCandidateSql('e')} OR ${openEventCandidateSql('e')})`
    : wantStopped
      ? stoppedTakenEventCandidateSql('e')
      : openEventCandidateSql('e');
  const cte = agentPolicyCteSql(sql`${orgId}`, sql`${employeeId}`);

  const result = await db.execute(sql`
    WITH agent_ctx AS MATERIALIZED (${cte}),
    agent_open_ok AS MATERIALIZED (
      SELECT EXISTS (
        SELECT 1 FROM agent_employees ae
        WHERE ae.id = ${employeeId}
          AND ae.org_id = ${orgId}
          AND ae.is_active = true
          AND ae.is_deleted = false
          AND NOT ${postingOnlyColumnSql(sql`ae.disabled_tools`)}
      ) AS ok
    ),
    candidates AS MATERIALIZED (
      SELECT
        e.id,
        e.org_id,
        e.agent_employee_id,
        e.kind,
        e.source_kind,
        e.source_id,
        e.space_id,
        e.actor_user_id,
        e.created_at,
        e.status,
        e.error,
        e.payload,
        ${wantStopped ? stoppedTakenEventCandidateSql('e') : sql`false`} AS is_stopped_candidate,
        ${wantOpen ? openEventCandidateSql('e') : sql`false`} AS is_open_candidate,
        ${docIdSelect} AS direct_doc_id
      FROM agent_channel_events e
      JOIN agent_ctx
        ON agent_ctx.id = e.agent_employee_id
       AND agent_ctx.org_id = e.org_id
      ${docJoin}
      WHERE e.org_id = ${orgId}
        AND e.agent_employee_id = ${employeeId}
        AND ${candidateUnion}
        AND ${prefilter}
    ),
    matched AS (
      SELECT
        e.*,
        (${wantStopped
          ? sql`e.is_stopped_candidate AND ((e.status = 'cancelled' AND e.error = ${ASKER_LOST_ACCESS_REASON}) OR NOT ${askerAuthorityRowSql('e', undefined, 'agent_ctx')})`
          : sql`false`}) AS is_stopped,
        (${wantOpen
          ? sql`e.is_open_candidate AND (SELECT ok FROM agent_open_ok) AND ${agentMayActOnEventRowWithCteSql('e', 'agent_ctx')}`
          : sql`false`}) AS is_open
      FROM candidates e
      JOIN agent_ctx
        ON agent_ctx.id = e.agent_employee_id
       AND agent_ctx.org_id = e.org_id
    )
    SELECT
      e.id,
      e.source_id AS event_source_id,
      CASE WHEN e.kind = 'approval.resolved' THEN root.actor_user_id ELSE e.actor_user_id END AS actor_user_id,
      e.created_at,
      resolved_space.space_id,
      COALESCE(sp.type IN ('dm', 'agent_conversation'), false) AS is_dm,
      CASE
        WHEN (CASE WHEN e.kind = 'approval.resolved' THEN root.kind ELSE e.kind END) = 'message.created'
          OR (e.kind <> 'approval.resolved' AND e.source_kind = 'message')
        THEN COALESCE(msg.parent_id, msg.id, CASE WHEN e.kind = 'approval.resolved' THEN root.source_id ELSE e.source_id END)
        ELSE NULL
      END AS thread_id,
      COALESCE(
        CASE
          WHEN (CASE WHEN e.kind = 'approval.resolved' THEN root.kind ELSE e.kind END) IN ('task.assigned', 'task.commented', 'task.status_changed')
            OR (e.kind <> 'approval.resolved' AND e.source_kind = 'task')
          THEN CASE WHEN e.kind = 'approval.resolved' THEN root.source_id ELSE e.source_id END
        END,
        NULLIF(btrim(e.payload->>'task_id'), '')
      ) AS task_id,
      COALESCE(
        root_doc_comment.document_id,
        e.direct_doc_id,
        NULLIF(btrim(e.payload->>'document_id'), '')
      ) AS document_id,
      e.is_stopped,
      e.is_open
    FROM matched e
    LEFT JOIN LATERAL (
      SELECT r.kind, r.source_id, r.space_id, r.actor_user_id
      FROM (SELECT 1 WHERE e.kind = 'approval.resolved') gate
      CROSS JOIN LATERAL ${askingRequestSql(sql`e.id`)} r
    ) root ON true
    LEFT JOIN messages msg
      ON msg.org_id = e.org_id
      AND msg.id = CASE WHEN e.kind = 'approval.resolved' THEN root.source_id ELSE e.source_id END
      AND (
        (CASE WHEN e.kind = 'approval.resolved' THEN root.kind ELSE e.kind END) = 'message.created'
        OR (e.kind <> 'approval.resolved' AND e.source_kind = 'message')
      )
    LEFT JOIN document_comments root_doc_comment
      ON e.kind = 'approval.resolved'
      AND root_doc_comment.org_id = e.org_id
      AND root_doc_comment.id = root.source_id
      AND root.kind = 'document.commented'
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        NULLIF(btrim(CASE WHEN e.kind = 'approval.resolved' THEN root.space_id ELSE e.space_id END), ''),
        NULLIF(btrim(e.payload->>'space_id'), ''),
        msg.space_id
      ) AS space_id
    ) resolved_space
    LEFT JOIN spaces sp
      ON sp.id = resolved_space.space_id
     AND sp.org_id = e.org_id
    WHERE e.is_stopped OR e.is_open
    ORDER BY e.created_at DESC, e.id DESC
  `);
  const rows = ((result as { rows?: CombinedPlaceRow[] }).rows ?? []) as CombinedPlaceRow[];
  return {
    stopped: rows.filter((row) => row.is_stopped),
    open: rows.filter((row) => row.is_open),
  };
}

async function findExistingDmSpaceId(orgId: string, employeeId: string, otherUserId: string): Promise<string | null> {
  const [emp] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);
  if (!emp?.user_id) return null;
  const rows = await db.execute(sql`
    SELECT s.id
    FROM ${spaces} s
    JOIN ${spaceMembers} sm1 ON sm1.space_id = s.id AND sm1.user_id = ${emp.user_id}
    JOIN ${spaceMembers} sm2 ON sm2.space_id = s.id AND sm2.user_id = ${otherUserId}
    WHERE s.org_id = ${orgId}
      AND s.type = 'dm'
      AND (SELECT count(*) FROM ${spaceMembers} sm WHERE sm.space_id = s.id) = ${emp.user_id === otherUserId ? 1 : 2}
    LIMIT 1
  `);
  const found = ((rows as { rows?: Array<{ id?: string }> }).rows ?? [])[0];
  return found?.id ?? null;
}

function collectRawTargets(
  toolName: string,
  args: Record<string, unknown>,
  out: {
    spaceIds: Set<string>;
    threadMessageIds: Set<string>;
    threadSpaceFallbacks: Map<string, string>;
    dmUserIds: Set<string>;
    taskIds: Set<string>;
    documentIds: Set<string>;
  },
  depth = 0,
): void {
  if (depth > 2) return;
  const target = isRecord(args.target) ? args.target : null;

  const sourceMessageId = nonEmptyString(args.source_message_id);
  if (sourceMessageId) out.threadMessageIds.add(sourceMessageId);
  const directMessageId = nonEmptyString(args.message_id);
  if (directMessageId) out.threadMessageIds.add(directMessageId);

  if (toolName === 'send_message' || toolName === 'document_send') {
    // Collect every named place so multi-target payloads cannot slip past a
    // blocked room, thread, or DM (send_message also refuses >1 place).
    for (const source of target ? [target, args] : [args]) {
      const spaceId = nonEmptyString(source.space_id);
      const threadId = nonEmptyString(source.thread_id);
      const userId = nonEmptyString(source.user_id);
      if (spaceId) out.spaceIds.add(spaceId);
      if (threadId) out.threadMessageIds.add(threadId);
      if (userId) out.dmUserIds.add(userId);
    }
  } else if (toolName === 'message_post') {
    const spaceId = nonEmptyString(args.space_id);
    const parentId = nonEmptyString(args.parent_id);
    if (parentId) {
      out.threadMessageIds.add(parentId);
      if (spaceId) out.threadSpaceFallbacks.set(parentId, spaceId);
    } else if (spaceId) {
      out.spaceIds.add(spaceId);
    }
  } else if (toolName === 'space_memory_set') {
    const spaceId = nonEmptyString(args.space_id);
    if (spaceId) out.spaceIds.add(spaceId);
  } else if (toolName === 'task_create' || toolName === 'wiki_create' || toolName === 'wiki_update') {
    const spaceId = nonEmptyString(args.space_id);
    const sourceSpaceId = nonEmptyString(args.source_space_id);
    if (spaceId) out.spaceIds.add(spaceId);
    if (sourceSpaceId) out.spaceIds.add(sourceSpaceId);
  } else if (toolName === 'task_update' || toolName === 'record_progress') {
    const taskId = nonEmptyString(args.task_id);
    if (taskId) out.taskIds.add(taskId);
  } else if (toolName === 'document_comment' || toolName === 'document_edit' || toolName === 'sheet_write_cells') {
    const documentId = nonEmptyString(args.document_id);
    if (documentId) out.documentIds.add(documentId);
  } else if (toolName === 'document_create') {
    const parentDocId = nonEmptyString(args.parent_document_id);
    if (parentDocId) out.documentIds.add(parentDocId);
  } else if (toolName === 'request_human_approval') {
    const innerAction = nonEmptyString(args.action);
    const innerParams = isRecord(args.params) ? args.params : {};
    if (innerAction) {
      const normalized = normalizeMcpApprovalAction(innerAction, innerParams, '');
      const resolvedAction = normalized.ok ? normalized.action : innerAction;
      const resolvedParams = normalized.ok ? normalized.params : innerParams;
      collectRawTargets(resolvedAction, resolvedParams, out, depth + 1);
    }
  } else {
    const spaceId = nonEmptyString(args.space_id);
    const threadId = nonEmptyString(args.thread_id);
    const taskId = nonEmptyString(args.task_id);
    const documentId = nonEmptyString(args.document_id);
    if (threadId) {
      out.threadMessageIds.add(threadId);
      if (spaceId) out.threadSpaceFallbacks.set(threadId, spaceId);
    } else if (spaceId) {
      out.spaceIds.add(spaceId);
    }
    if (taskId) out.taskIds.add(taskId);
    if (documentId) out.documentIds.add(documentId);
  }
}

async function extractWriteTargets(
  orgId: string,
  employeeId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<WriteTargets> {
  const raw = {
    spaceIds: new Set<string>(),
    threadMessageIds: new Set<string>(),
    threadSpaceFallbacks: new Map<string, string>(),
    dmUserIds: new Set<string>(),
    taskIds: new Set<string>(),
    documentIds: new Set<string>(),
  };
  collectRawTargets(toolName, args, raw);

  const chats: ChatTarget[] = [];
  for (const spaceId of raw.spaceIds) {
    chats.push({ spaceId, threadId: null });
  }

  if (raw.threadMessageIds.size > 0) {
    const msgIds = [...raw.threadMessageIds];
    const msgRows = await db
      .select({ id: messages.id, space_id: messages.space_id, parent_id: messages.parent_id })
      .from(messages)
      .where(and(eq(messages.org_id, orgId), inArray(messages.id, msgIds)));
    const byId = new Map(msgRows.map((row) => [row.id, row]));
    for (const msgId of msgIds) {
      const row = byId.get(msgId);
      if (row) {
        chats.push({ spaceId: row.space_id, threadId: row.parent_id ?? row.id });
      } else {
        const fallbackSpaceId = raw.threadSpaceFallbacks.get(msgId);
        if (fallbackSpaceId) {
          chats.push({ spaceId: fallbackSpaceId, threadId: msgId });
        }
      }
    }
  }

  for (const dmUserId of raw.dmUserIds) {
    const dmSpaceId = await findExistingDmSpaceId(orgId, employeeId, dmUserId);
    if (dmSpaceId) {
      chats.push({ spaceId: dmSpaceId, threadId: null });
    }
  }

  return { chats, taskIds: raw.taskIds, documentIds: raw.documentIds };
}

function hasAnyTarget(targets: WriteTargets): boolean {
  return targets.chats.length > 0 || targets.taskIds.size > 0 || targets.documentIds.size > 0;
}

function isWriteBlockedByStoppedRequests(
  targets: WriteTargets,
  stopped: readonly PlaceRow[],
  open: readonly PlaceRow[],
): boolean {
  if (stopped.length === 0) return false;

  for (const chat of targets.chats) {
    const stoppedInRoom = stopped.filter((row) => row.space_id === chat.spaceId);
    if (stoppedInRoom.length === 0) continue;
    const isDm = stoppedInRoom.some((row) => row.is_dm);
    if (isDm) {
      const unblocked = open.some((row) => row.space_id === chat.spaceId);
      if (!unblocked) return true;
    } else if (chat.threadId !== null) {
      // Only the stopped request's own thread is blocked; other threads in the
      // same room remain free.
      const threadWasStopped = stoppedInRoom.some((row) => row.thread_id === chat.threadId);
      if (threadWasStopped) {
        const unblocked = open.some((row) => row.space_id === chat.spaceId && row.thread_id === chat.threadId);
        if (!unblocked) return true;
      }
    } else {
      // A new top-level message in the same room is blocked only when the agent
      // has no other open request in that room.
      const unblocked = open.some((row) => row.space_id === chat.spaceId);
      if (!unblocked) return true;
    }
  }

  for (const taskId of targets.taskIds) {
    if (stopped.some((row) => row.task_id === taskId) && !open.some((row) => row.task_id === taskId)) {
      return true;
    }
  }

  for (const documentId of targets.documentIds) {
    if (stopped.some((row) => row.document_id === documentId) && !open.some((row) => row.document_id === documentId)) {
      return true;
    }
  }

  return false;
}

function pickUniqueOrSameAskerNewest(rows: readonly PlaceRow[]): string | undefined {
  if (rows.length === 0) return undefined;
  if (rows.length === 1) return rows[0]!.id;
  const asker = nonEmptyString(rows[0]!.actor_user_id);
  if (!asker) return undefined;
  if (!rows.every((row) => nonEmptyString(row.actor_user_id) === asker)) return undefined;
  const newest = [...rows].sort((a, b) => {
    const ta = new Date(a.created_at).getTime();
    const tb = new Date(b.created_at).getTime();
    if (tb !== ta) return tb - ta;
    return b.id.localeCompare(a.id);
  })[0];
  return newest?.id;
}

function resolveImplicitChannelEventId(
  open: readonly PlaceRow[],
  citedMessageId: string | null,
  targets: WriteTargets,
): string | undefined {
  if (open.length === 0) return undefined;
  if (citedMessageId) {
    const matches = open.filter((row) => row.event_source_id === citedMessageId);
    if (matches.length > 0) return pickUniqueOrSameAskerNewest(matches);
  }
  const matched = open.filter((row) =>
    targets.chats.some((chat) =>
      row.space_id === chat.spaceId
      && (chat.threadId !== null
        ? row.thread_id === chat.threadId
        : (row.is_dm || row.thread_id === null)),
    )
    || (row.task_id !== null && targets.taskIds.has(row.task_id))
    || (row.document_id !== null && targets.documentIds.has(row.document_id)),
  );
  return pickUniqueOrSameAskerNewest(matched);
}

/**
 * Enforces the stopped-request rule for an agent MCP tool call:
 * - A call naming a request via X-Deft-Channel-Event is judged by that request.
 *   A stopped or unauthorized open named request is refused (403); an open
 *   authorized named request proceeds and binds channel_event_id (and only a
 *   runtime_request_key belonging to that same request).
 * - Unnamed write calls are refused (403) only when writing into the place
 *   (stopped thread, direct message, task, document, or top-level room with no
 *   other open request) of a request stopped within the last hour or whose
 *   asker has lost access, unless the agent holds another open authorized
 *   request there (independent of lease expiry).
 * - Unnamed calls link to an open request only when citing its message or
 *   writing to the place of exactly one open request.
 * - Read calls, other threads of the same room, and writes to other places
 *   keep working.
 */
export async function guardStoppedRequestMcpCall(params: {
  orgId: string;
  employeeId: string;
  canonicalToolName: string;
  isWriteTool: boolean;
  args: Record<string, unknown>;
  namedEventId?: string;
  correlatedEventId?: string;
  correlatedRuntimeRequestKey?: string;
}): Promise<{ channelEventId?: string; runtimeRequestKey?: string; explicitlyNamed?: boolean; inferred?: boolean }> {
  const namedId = nonEmptyString(params.namedEventId);
  if (namedId) {
    const [named] = await db
      .select({
        id: agentChannelEvents.id,
        status: agentChannelEvents.status,
        error: agentChannelEvents.error,
        completed_at: agentChannelEvents.completed_at,
        may_act: agentMayActOnEventSql(agentChannelEvents.id),
      })
      .from(agentChannelEvents)
      .where(and(
        eq(agentChannelEvents.id, namedId),
        eq(agentChannelEvents.org_id, params.orgId),
        eq(agentChannelEvents.agent_employee_id, params.employeeId),
      ))
      .limit(1);

    if (named) {
      if (named.status === 'cancelled' && named.error === ASKER_LOST_ACCESS_REASON) {
        throw new McpAuthError(403, 'forbidden', 'The named request was stopped because access changed');
      }
      const isOpen = named.completed_at === null && (OPEN_EVENT_STATUSES as readonly string[]).includes(named.status);
      if (!named.may_act && isOpen) {
        throw new McpAuthError(403, 'forbidden', 'The named request is no longer accessible');
      }
      if (isOpen && named.may_act) {
        let runtimeRequestKey: string | undefined;
        if (params.correlatedEventId === named.id) {
          runtimeRequestKey = params.correlatedRuntimeRequestKey;
        } else {
          const [attempt] = await db
            .select({ key: agentChannelDeliveryAttempts.idempotency_key })
            .from(agentChannelDeliveryAttempts)
            .where(and(
              eq(agentChannelDeliveryAttempts.org_id, params.orgId),
              eq(agentChannelDeliveryAttempts.agent_employee_id, params.employeeId),
              eq(agentChannelDeliveryAttempts.event_id, named.id),
              eq(agentChannelDeliveryAttempts.direction, 'outbound_runtime'),
              eq(agentChannelDeliveryAttempts.status, 'started'),
              sql`${agentChannelDeliveryAttempts.created_at} > ${STOPPED_WINDOW_SQL}`,
            ))
            .orderBy(desc(agentChannelDeliveryAttempts.created_at))
            .limit(1);
          runtimeRequestKey = attempt?.key ?? undefined;
        }
        return { channelEventId: named.id, runtimeRequestKey, explicitlyNamed: true };
      }
    }
  }

  if (!params.isWriteTool) {
    return params.correlatedEventId
      ? { channelEventId: params.correlatedEventId, runtimeRequestKey: params.correlatedRuntimeRequestKey }
      : {};
  }

  const citedMessageId = nonEmptyString(params.args.source_message_id) ?? nonEmptyString(params.args.message_id);
  const targets = await extractWriteTargets(params.orgId, params.employeeId, params.canonicalToolName, params.args);
  if (!hasAnyTarget(targets) && !citedMessageId) {
    return params.correlatedEventId
      ? { channelEventId: params.correlatedEventId, runtimeRequestKey: params.correlatedRuntimeRequestKey }
      : {};
  }

  const { stopped, open } = await loadStoppedAndOpenPlaces(
    params.orgId,
    params.employeeId,
    targets,
    citedMessageId,
    Boolean(params.correlatedEventId),
  );

  if (stopped.length > 0 && hasAnyTarget(targets) && isWriteBlockedByStoppedRequests(targets, stopped, open)) {
    throw new McpAuthError(403, 'forbidden', 'A recent request in this place was stopped because access changed');
  }

  if (params.correlatedEventId) {
    return {
      channelEventId: params.correlatedEventId,
      runtimeRequestKey: params.correlatedRuntimeRequestKey,
    };
  }

  const implicitEventId = resolveImplicitChannelEventId(open, citedMessageId, targets);
  return implicitEventId ? { channelEventId: implicitEventId, inferred: true } : {};
}
