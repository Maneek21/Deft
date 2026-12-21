import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import {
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
  agentMayActOnEventSql,
  askerAuthoritySql,
  askingRequestSql,
} from '../agent-channel-authority.js';
import {
  ACTIVE_LEASE_EVENT_STATUSES,
  acceptedAutonomousEventSql,
} from '../agent-work-lease.js';
import { normalizeMcpApprovalAction } from '../mcp-approval-actions.js';

type PlaceRow = {
  id: string;
  event_source_id: string | null;
  space_id: string | null;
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

const STOPPED_WINDOW_SQL = sql`now() - interval '1 hour'`;

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requestInHandSql(alias: string): SQL {
  const event = sql.identifier(alias);
  return sql`(${event}.completed_at IS NULL
    AND ${event}.status IN (${sql.join(ACTIVE_LEASE_EVENT_STATUSES.map((s) => sql`${s}`), sql`, `)})
    AND ((${event}.claim_token IS NOT NULL AND ${event}.lease_expires_at > now())
      OR (${acceptedAutonomousEventSql(alias)} AND ${event}.acked_at > now() - interval '6 hours')))`;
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

function stoppedTakenRequestSql(alias: string): SQL {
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
      AND (${requestInHandSql(alias)} OR ${activeOutboundAttemptSql(alias)})
      AND NOT ${askerAuthoritySql(sql`${event}.id`)}
    )
  )`;
}

async function loadRequestPlaces(
  orgId: string,
  employeeId: string,
  predicate: SQL,
): Promise<PlaceRow[]> {
  const result = await db.execute(sql`
    SELECT
      e.id,
      e.source_id AS event_source_id,
      COALESCE(
        NULLIF(btrim(CASE WHEN e.kind = 'approval.resolved' THEN root.space_id ELSE e.space_id END), ''),
        NULLIF(btrim(e.payload->>'space_id'), ''),
        msg.space_id
      ) AS space_id,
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
        doc_comment.document_id,
        NULLIF(btrim(e.payload->>'document_id'), '')
      ) AS document_id
    FROM agent_channel_events e
    LEFT JOIN LATERAL (
      SELECT r.kind, r.source_id, r.space_id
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
    LEFT JOIN document_comments doc_comment
      ON doc_comment.org_id = e.org_id
      AND doc_comment.id = CASE WHEN e.kind = 'approval.resolved' THEN root.source_id ELSE e.source_id END
      AND (
        (CASE WHEN e.kind = 'approval.resolved' THEN root.kind ELSE e.kind END) = 'document.commented'
        OR (e.kind <> 'approval.resolved' AND e.source_kind = 'document_comment')
      )
    WHERE e.org_id = ${orgId}
      AND e.agent_employee_id = ${employeeId}
      AND ${predicate}
  `);
  return ((result as { rows?: PlaceRow[] }).rows ?? []) as PlaceRow[];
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
    messagePostPair: { spaceId: string; parentId: string } | null;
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
    const spaceId = nonEmptyString(target?.space_id) ?? (target ? null : nonEmptyString(args.space_id));
    const threadId = nonEmptyString(target?.thread_id) ?? (target ? null : nonEmptyString(args.thread_id));
    const userId = nonEmptyString(target?.user_id) ?? (target ? null : nonEmptyString(args.user_id));
    if (spaceId) out.spaceIds.add(spaceId);
    if (threadId) out.threadMessageIds.add(threadId);
    if (userId) out.dmUserIds.add(userId);
  } else if (toolName === 'message_post') {
    const spaceId = nonEmptyString(args.space_id);
    const parentId = nonEmptyString(args.parent_id);
    if (spaceId && parentId) {
      out.messagePostPair = { spaceId, parentId };
      out.threadMessageIds.add(parentId);
    } else if (spaceId) {
      out.spaceIds.add(spaceId);
    } else if (parentId) {
      out.threadMessageIds.add(parentId);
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
    if (spaceId) out.spaceIds.add(spaceId);
    if (threadId) out.threadMessageIds.add(threadId);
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
    messagePostPair: null as { spaceId: string; parentId: string } | null,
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
      } else if (raw.messagePostPair && raw.messagePostPair.parentId === msgId) {
        chats.push({ spaceId: raw.messagePostPair.spaceId, threadId: msgId });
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
    if (chat.threadId !== null) {
      const threadWasStopped = stoppedInRoom.some((row) => row.thread_id === chat.threadId);
      const unblocked = threadWasStopped
        ? open.some((row) => row.space_id === chat.spaceId && row.thread_id === chat.threadId)
        : open.some((row) => row.space_id === chat.spaceId && (row.thread_id === chat.threadId || row.thread_id === null));
      if (!unblocked) return true;
    } else {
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

function resolveImplicitChannelEventId(
  open: readonly PlaceRow[],
  args: Record<string, unknown>,
  targets: WriteTargets,
): string | undefined {
  if (open.length === 0) return undefined;
  const citedMessageId = nonEmptyString(args.source_message_id) ?? nonEmptyString(args.message_id);
  if (citedMessageId) {
    const matches = open.filter((row) => row.event_source_id === citedMessageId);
    return matches.length === 1 ? matches[0]!.id : undefined;
  }
  if (open.length === 1) return open[0]!.id;
  const matched = open.filter((row) =>
    targets.chats.some((chat) =>
      row.space_id === chat.spaceId && (chat.threadId === null || row.thread_id === chat.threadId),
    )
    || (row.task_id !== null && targets.taskIds.has(row.task_id))
    || (row.document_id !== null && targets.documentIds.has(row.document_id)),
  );
  return matched.length === 1 ? matched[0]!.id : undefined;
}

/**
 * Enforces the stopped-request rule for an agent MCP tool call:
 * - A call naming a request via X-Deft-Channel-Event is judged by that request.
 *   A stopped or unauthorized open named request is refused (403); an open
 *   authorized in-hand named request proceeds and binds channel_event_id.
 * - Unnamed write calls are refused (403) only when writing into the place
 *   (room/thread, task, document) of a request stopped within the last hour
 *   (across supervised runs, autonomous /accept, and manual pull), unless the
 *   agent holds another open authorized request from that place.
 * - Read calls and writes to other places keep working.
 */
export async function guardStoppedRequestMcpCall(params: {
  orgId: string;
  employeeId: string;
  canonicalToolName: string;
  isWriteTool: boolean;
  args: Record<string, unknown>;
  namedEventId?: string;
  correlatedEventId?: string;
}): Promise<{ channelEventId?: string }> {
  const namedId = nonEmptyString(params.namedEventId);
  if (namedId) {
    const [named] = await db
      .select({
        id: agentChannelEvents.id,
        status: agentChannelEvents.status,
        error: agentChannelEvents.error,
        in_hand: sql<boolean>`${requestInHandSql('agent_channel_events')}`,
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
      if (!named.may_act && (named.in_hand || (ACTIVE_LEASE_EVENT_STATUSES as readonly string[]).includes(named.status) || named.status === 'pending')) {
        throw new McpAuthError(403, 'forbidden', 'The named request is no longer accessible');
      }
      if (named.in_hand && named.may_act) {
        return { channelEventId: named.id };
      }
    }
  }

  if (!params.isWriteTool) {
    return params.correlatedEventId ? { channelEventId: params.correlatedEventId } : {};
  }

  const [stopped, open] = await Promise.all([
    loadRequestPlaces(params.orgId, params.employeeId, stoppedTakenRequestSql('e')),
    loadRequestPlaces(
      params.orgId,
      params.employeeId,
      sql`${requestInHandSql('e')} AND ${agentMayActOnEventSql(sql`e.id`)}`,
    ),
  ]);

  const targets = (stopped.length > 0 || (!params.correlatedEventId && open.length > 1))
    ? await extractWriteTargets(params.orgId, params.employeeId, params.canonicalToolName, params.args)
    : { chats: [], taskIds: new Set<string>(), documentIds: new Set<string>() };

  if (stopped.length > 0 && hasAnyTarget(targets) && isWriteBlockedByStoppedRequests(targets, stopped, open)) {
    throw new McpAuthError(403, 'forbidden', 'A recent request in this place was stopped because access changed');
  }

  const channelEventId = params.correlatedEventId ?? resolveImplicitChannelEventId(open, params.args, targets);
  return channelEventId ? { channelEventId } : {};
}
