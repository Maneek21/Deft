/**
 * Unified Work Lease Coordination (Phase C).
 *
 * Coordinates lease claims across Agent Channel v2 (`agent_channel_events`)
 * and manual MCP pull surfaces (`poll_pending_work` / `fetch_unread`) against
 * the same canonical `agent_channel_events` lease row so a Channel v2 listener
 * and a manual MCP poller can never double-claim or double-execute the same
 * unit of work.
 *
 * All lease claims and renewals fail closed when the employee is paused,
 * deleted, switched to posting-only, or loses source authority.
 */
import { answeredRequestSql, canTakeWorkSql, payloadHandedOutSql } from './agent-daily-limit.js';
import { parsePgTimestampUtc } from './pg-timestamp-utc.js';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentChannelEvents, agentEmployees } from '@deft/db/schema';
import { db } from './db.js';
import { agentMayActOnEventSql } from './agent-channel-authority.js';
import { projectOfAgentSql } from './mcp-tools/employee-project-access.js';
import { currentTaskAssignmentEventSql } from './task-assignment-revision.js';
import { isPostMessagesOnly, postingOnlyColumnSql } from './agent-posting-only.js';

export const UNIFIED_WORK_LEASE_DEFAULT_MS = 120_000;
export const UNIFIED_WORK_LEASE_MIN_MS = 30_000;
export const UNIFIED_WORK_LEASE_MAX_MS = 600_000;

export const ACTIVE_LEASE_EVENT_STATUSES = [
  'delivered',
  'acknowledged',
  'running',
  'approval_pending',
] as const;

/** @deprecated Use `ACTIVE_LEASE_EVENT_STATUSES`. */
export const ACTIVE_CHANNEL_LEASE_STATUSES = ACTIVE_LEASE_EVENT_STATUSES;

const ACTIVE_LEASE_EVENT_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_LEASE_EVENT_STATUSES);

const CLAIMABLE_LEASE_EVENT_STATUSES = ['pending', ...ACTIVE_LEASE_EVENT_STATUSES] as const;

const activeLeaseStatusSqlList = sql.join(
  ACTIVE_LEASE_EVENT_STATUSES.map((status) => sql.raw(`'${status}'`)),
  sql`, `,
);

const claimableLeaseStatusSqlList = sql.join(
  CLAIMABLE_LEASE_EVENT_STATUSES.map((status) => sql.raw(`'${status}'`)),
  sql`, `,
);

// /accept releases the delivery token while the autonomous runtime owns the reply.
export function acceptedAutonomousEventSql(alias = 'agent_channel_events') {
  const event = sql.identifier(alias);
  return sql<boolean>`(${event}.status = 'acknowledged' AND ${event}.acked_at IS NOT NULL AND ${event}.claim_token IS NULL)`;
}

export function acceptedUntil(alias: string) {
  return sql`${sql.identifier(alias)}.acked_at + interval '6 hours'`;
}

export function expiredAcceptedEventSql(alias = 'agent_channel_events') {
  return sql<boolean>`(${acceptedAutonomousEventSql(alias)} AND ${acceptedUntil(alias)} <= now())`;
}

/** An accepted delivery has no lease. Close it and its fallback work together
 * on the first lookup or reply after its deadline. Never undo a final reply. */
export async function closeExpiredRequests(orgId: string, employeeId: string, eventId?: string): Promise<boolean> {
  const deadline = acceptedUntil('agent_channel_events');
  const closed = await db.execute(sql`
    WITH expired AS (
      UPDATE agent_channel_events
      SET status = 'cancelled', work_outcome = 'cancelled', completed_at = ${deadline},
          outcome_at = ${deadline}, updated_at = now()
      WHERE org_id = ${orgId} AND agent_employee_id = ${employeeId}
        AND ${eventId ? sql`id = ${eventId}` : sql`true`}
        AND completed_at IS NULL AND ${expiredAcceptedEventSql()}
      RETURNING id, source_kind, source_id, payload
    ), rejected AS (
      UPDATE agent_actions a SET approval_status = 'rejected', updated_at = now()
      FROM expired e
      WHERE a.org_id = ${orgId} AND a.agent_employee_id = ${employeeId} AND a.approval_status = 'pending'
        AND a.action IN ('chat_mention', 'task_assigned')
        AND (a.channel_event_id = e.id OR (a.channel_event_id IS NULL AND (
          a.id = e.payload->>'pending_action_id' OR (e.source_kind = 'message' AND a.message_id = e.source_id))))
    ) SELECT id FROM expired`);
  return closed.rows.length > 0;
}

/**
 * Work a trigger started has no delivery that could hold a lease, so its own
 * row says since when the agent has it. The mark stands in the column that
 * `agent_action_runtime_request_idx` finds it by.
 */
export const TRIGGER_IN_HAND = 'trigger-in-hand';
const handedOutAt = sql`(${agentActions.before_state}->>'handed_out_at')::timestamptz`;
/** On agent_actions: the task a trigger is about, and the room it came from. Its answer is read there. A check-in, a webhook's call or a newcomer names neither. */
export const triggerTaskSql = sql<string | null>`(CASE WHEN ${agentActions.action} = 'trigger_dispatch' AND ${agentActions.params}->>'trigger_kind' IN ('event:task-stalled', 'event:task-overdue')
  THEN ${agentActions.params}->'trigger_payload'->>'task_id' END)`;
export const triggerSpaceSql = sql<string | null>`(CASE WHEN ${agentActions.action} = 'trigger_dispatch' THEN nullif(${agentActions.params}->>'target_space_id', '') END)`;
const triggerHasPlaceSql = sql<boolean>`(${triggerTaskSql} IS NOT NULL OR ${triggerSpaceSql} IS NOT NULL)`;

/** On agent_actions: a trigger whose answer is read in no one place. */
export const triggerWithoutPlaceSql = sql<boolean>`(${agentActions.action} = 'trigger_dispatch' AND NOT ${triggerHasPlaceSql})`;

/** On agent_actions: handed out within the last hour and not closed since. The clean-up of old work ends the row, not the work: who has it may still read. */
export const triggerInHandSql = sql<boolean>`(${agentActions.runtime_request_key} = ${TRIGGER_IN_HAND} AND ${agentActions.action} = 'trigger_dispatch'
  AND ${agentActions.approval_status} <> 'approved' AND ${handedOutAt} > now() - interval '1 hour')`;

/**
 * On agent_actions: anything but a trigger's work that is over. It is offered
 * for an hour from when it was first handed out, and not at all once its task
 * is gone or in a project the agent does not work in: a task that still waits is named again. What nobody took up ends
 * after a day (attention-maintenance.ts), at the latest here after a week.
 */
export function triggerOfferedSql(): SQL {
  return sql`(${agentActions.action} <> 'trigger_dispatch' OR NOT ${triggerHasPlaceSql}
    OR (${agentActions.created_at} > now() - interval '7 days'
      AND (${agentActions.runtime_request_key} IS NULL OR ${triggerInHandSql})
      AND (${triggerTaskSql} IS NULL OR EXISTS (SELECT 1 FROM tasks about WHERE about.id = ${triggerTaskSql} AND about.org_id = ${agentActions.org_id} AND NOT about.is_deleted
        AND ${projectOfAgentSql(agentActions.agent_employee_id, sql`about.project_id`)}))))`;
}

/** On agent_actions: a trigger that was handed out, also when it is closed. */
export const triggerHandedOutSql = sql<boolean>`(${agentActions.action} = 'trigger_dispatch' AND ${agentActions.runtime_request_key} IS NOT DISTINCT FROM ${TRIGGER_IN_HAND})`;

/**
 * What people asked comes first, then the one trigger whose turn it is: the one in hand, or the oldest. Check-ins stay
 * until they are a day old, so they come after it, or they would fill every page. The newest is on top, except of triggers.
 */
export const waitingWorkOrder: SQL[] = [
  sql`CASE WHEN ${agentActions.action} IN ('chat_mention', 'task_assigned') THEN 0 WHEN NOT ${triggerHasPlaceSql} THEN 2
    WHEN row_number() OVER (PARTITION BY ${triggerHasPlaceSql} ORDER BY coalesce(${triggerInHandSql}, false) DESC, ${agentActions.created_at}, ${agentActions.id}) = 1 THEN 1 ELSE 3 END`,
  sql`CASE WHEN ${triggerHasPlaceSql} THEN ${agentActions.created_at} END`, desc(agentActions.created_at), asc(agentActions.id),
];

/**
 * From now on what the agent reads is held to who reads the answer (mcp-tools/room-reads.ts). What it has had for an
 * hour is over. Two places would hold each other, so one trigger is handed out at a time and only while the agent has
 * nothing else in hand (`busy`). Those of a call that names its request are all from the place of that request
 * (`samePlace`). Returns the triggers that wait.
 */
async function handOutTriggers(orgId: string, employeeId: string, ids: string[], { samePlace, busy }: { samePlace: boolean; busy: boolean }): Promise<Set<string>> {
  const own = and(eq(agentActions.org_id, orgId), eq(agentActions.agent_employee_id, employeeId), eq(agentActions.approval_status, 'pending'));
  await db.update(agentActions).set({
    approval_status: 'approved', approved_at: sql`now()`, executed_at: sql`now()`, updated_at: new Date(), result: { work_outcome: 'timed_out' },
  }).where(and(own, eq(agentActions.runtime_request_key, TRIGGER_IN_HAND), sql`${handedOutAt} <= now() - interval '1 hour'`));
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: agentActions.id, placed: triggerHasPlaceSql, inHand: triggerInHandSql }).from(agentActions).where(and(own, inArray(agentActions.id, ids)));
  const waiting = ids.filter(id => rows.some(row => row.id === id && row.placed && !row.inHand));
  const taken = samePlace ? waiting : busy || rows.some(row => row.inHand) ? [] : waiting.slice(0, 1);
  // Only what this call marked is handed out: one closed or taken in between waits, and one in hand comes with the next call.
  const marked = taken.length === 0 ? [] : await db.update(agentActions).set({
    runtime_request_key: TRIGGER_IN_HAND, before_state: sql`jsonb_build_object('handed_out_at', now())`, updated_at: new Date(),
  }).where(and(own, inArray(agentActions.id, taken), isNull(agentActions.runtime_request_key))).returning({ id: agentActions.id });
  const given = new Set([...rows.flatMap(row => row.placed && !row.inHand ? [] : [row.id]), ...marked.map(row => row.id)]);
  return new Set(ids.filter(id => !given.has(id)));
}

/** Told with every trigger that is handed out. */
const TRIGGER_CLOSE_HINT = 'Call work_item_close with this id after your last message or comment about it. Until then, more work and what people ask you may wait.';

export type ChannelLeaseLike = {
  status?: string | null;
  claim_token?: string | null;
  lease_expires_at?: Date | string | null;
};

export type ChannelWorkItemLike = {
  id?: string | null;
  channel_event_id?: string | null;
  event_id?: string | null;
  action_id?: string | null;
  message_id?: string | null;
};

export type ActiveLeasedWorkRefs = {
  eventIds: Set<string>;
  actionIds: Set<string>;
  messageIds: Set<string>;
};

export type ClaimUnifiedWorkLeaseInput = {
  orgId: string;
  employeeId: string;
  eventId: string;
  workerId: string;
  leaseMs?: number;
  now?: Date;
};

export type ClaimUnifiedWorkLeaseResult =
  | {
      ok: true;
      eventId: string;
      claimToken: string;
      leaseExpiresAt: Date;
    }
  | {
      ok: false;
      reason: 'already_claimed' | 'not_found_or_unauthorized' | 'employee_inactive';
    };

export type RenewUnifiedWorkLeaseInput = {
  orgId: string;
  employeeId: string;
  eventId: string;
  claimToken: string;
  leaseMs?: number;
  now?: Date;
};

export type RenewUnifiedWorkLeaseResult =
  | {
      ok: true;
      eventId: string;
      claimToken: string;
      leaseExpiresAt: Date;
    }
  | {
      ok: false;
      reason: 'employee_inactive' | 'claim_mismatch' | 'lease_expired' | 'not_found_or_unauthorized';
    };

export type CancelUnifiedWorkLeaseInput = {
  orgId: string;
  employeeId: string;
  eventId: string;
  claimToken: string;
  reason?: string | null;
  now?: Date;
};

export type CancelUnifiedWorkLeaseResult =
  | {
      ok: true;
      eventId: string;
      status: 'cancelled';
      reason: string | null;
    }
  | {
      ok: false;
      reason: 'claim_mismatch' | 'lease_expired_or_mismatch' | 'already_terminal' | 'not_found';
    };

function boundedLeaseMs(value?: number): number {
  if (!Number.isFinite(value)) return UNIFIED_WORK_LEASE_DEFAULT_MS;
  return Math.min(Math.max(Math.trunc(value!), UNIFIED_WORK_LEASE_MIN_MS), UNIFIED_WORK_LEASE_MAX_MS);
}

function resultRows(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  }
  return [];
}

/**
 * Pure predicate: true iff the channel event currently holds an active,
 * non-expired lease in one of `ACTIVE_LEASE_EVENT_STATUSES`
 * (`'delivered'`, `'acknowledged'`, `'running'`, `'approval_pending'`).
 */
export function isChannelLeaseActive(
  event: ChannelLeaseLike | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!event) return false;
  if (typeof event.status !== 'string' || !ACTIVE_LEASE_EVENT_STATUS_SET.has(event.status)) {
    return false;
  }
  if (typeof event.claim_token !== 'string' || event.claim_token.trim().length === 0) {
    return false;
  }
  const expiresAt = parsePgTimestampUtc(event.lease_expires_at);
  if (!expiresAt) return false;
  return expiresAt.getTime() > nowMs;
}

/**
 * Pure filter: removes any pending action, message, or event work item whose
 * backing channel event, action, or message is currently leased by an active
 * worker.
 */
export function filterUnclaimedChannelWork<T>(
  items: T[],
  activeLeasedEventIds: ReadonlySet<string>,
  activeLeasedActionIds: ReadonlySet<string>,
  activeLeasedMessageIds?: ReadonlySet<string>,
): T[] {
  if (
    activeLeasedEventIds.size === 0
    && activeLeasedActionIds.size === 0
    && (!activeLeasedMessageIds || activeLeasedMessageIds.size === 0)
  ) {
    return items.slice();
  }

  return items.filter((item) => {
    if (!item || typeof item !== 'object') return true;
    const candidate = item as ChannelWorkItemLike;

    if (typeof candidate.channel_event_id === 'string' && activeLeasedEventIds.has(candidate.channel_event_id)) {
      return false;
    }
    if (typeof candidate.event_id === 'string' && activeLeasedEventIds.has(candidate.event_id)) {
      return false;
    }
    if (typeof candidate.action_id === 'string' && activeLeasedActionIds.has(candidate.action_id)) {
      return false;
    }
    if (activeLeasedMessageIds && typeof candidate.message_id === 'string' && activeLeasedMessageIds.has(candidate.message_id)) {
      return false;
    }
    if (typeof candidate.id === 'string') {
      if (activeLeasedEventIds.has(candidate.id)) return false;
      if (activeLeasedActionIds.has(candidate.id)) return false;
      if (activeLeasedMessageIds && activeLeasedMessageIds.has(candidate.id)) return false;
    }
    return true;
  });
}

async function isEmployeeEligibleForWorkLease(orgId: string, employeeId: string): Promise<boolean> {
  const [employee] = await db
    .select({
      id: agentEmployees.id,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      disabled_tools: agentEmployees.disabled_tools,
    })
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.id, employeeId),
        eq(agentEmployees.org_id, orgId),
      ),
    )
    .limit(1);

  if (!employee) return false;
  if (!employee.is_active || employee.is_deleted) return false;
  if (isPostMessagesOnly(employee.disabled_tools)) return false;
  return true;
}

/**
 * Atomically claims an unclaimed or lease-expired `agent_channel_events` row.
 * Fails closed when the employee is paused, deleted, posting-only, or lacks
 * current authority on the underlying event source.
 */
export async function claimUnifiedWorkLease(
  params: ClaimUnifiedWorkLeaseInput,
): Promise<ClaimUnifiedWorkLeaseResult> {
  const workerId = params.workerId.trim().slice(0, 200);
  if (!workerId) {
    throw new Error('Unified work lease workerId is required');
  }

  const eligible = await isEmployeeEligibleForWorkLease(params.orgId, params.employeeId);
  if (!eligible) {
    return { ok: false, reason: 'employee_inactive' };
  }

  const leaseMs = boundedLeaseMs(params.leaseMs);
  const claimToken = randomUUID();
  const nowMs = params.now ? params.now.getTime() : Date.now();

  const result = await db.execute(sql`
    UPDATE agent_channel_events AS event
    SET status = CASE WHEN event.status = 'pending' THEN 'delivered' ELSE event.status END,
        delivered_at = COALESCE(event.delivered_at, now()),
        delivery_count = event.delivery_count + 1,
        claim_owner = ${workerId},
        claim_token = ${claimToken},
        claimed_at = now(),
        lease_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
        payload = ${payloadHandedOutSql(sql`event`)},
        updated_at = now()
    WHERE event.id = ${params.eventId}
      AND event.org_id = ${params.orgId}
      AND event.agent_employee_id = ${params.employeeId}
      AND event.status IN (${claimableLeaseStatusSqlList})
      AND NOT ${acceptedAutonomousEventSql('event')}
      AND (event.claim_token IS NULL OR event.lease_expires_at IS NULL OR event.lease_expires_at <= now())
      AND EXISTS (
        SELECT 1
        FROM agent_employees AS emp
        WHERE emp.id = event.agent_employee_id
          AND emp.org_id = event.org_id
          AND emp.is_active = true
          AND emp.is_deleted = false
          AND ${canTakeWorkSql(sql`event`, sql`emp`, sql`NOT ${answeredRequestSql(sql`event`)}`)}
          AND NOT ${postingOnlyColumnSql(sql`emp.disabled_tools`)}
      )
      AND ${agentMayActOnEventSql(sql`event.id`)}
      AND ${currentTaskAssignmentEventSql('event')}
    RETURNING event.id, event.claim_token, event.lease_expires_at
  `);

  const claimed = resultRows(result)[0];
  if (claimed) {
    const leaseExpiresAt = parsePgTimestampUtc(claimed.lease_expires_at) ?? new Date(nowMs + leaseMs);
    return {
      ok: true,
      eventId: String(claimed.id),
      claimToken: String(claimed.claim_token),
      leaseExpiresAt,
    };
  }

  // Re-check employee eligibility in case it changed concurrently.
  if (!(await isEmployeeEligibleForWorkLease(params.orgId, params.employeeId))) {
    return { ok: false, reason: 'employee_inactive' };
  }

  const [existing] = await db
    .select({
      id: agentChannelEvents.id,
      status: agentChannelEvents.status,
      claim_owner: agentChannelEvents.claim_owner,
      claim_token: agentChannelEvents.claim_token,
      lease_expires_at: agentChannelEvents.lease_expires_at,
      autonomous_accepted: acceptedAutonomousEventSql(),
      authorized: agentMayActOnEventSql(sql`agent_channel_events.id`),
      assignment_current: currentTaskAssignmentEventSql('agent_channel_events'),
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.id, params.eventId),
        eq(agentChannelEvents.org_id, params.orgId),
        eq(agentChannelEvents.agent_employee_id, params.employeeId),
        // A repeat manual fetch can reuse its current claim without the UPDATE.
        sql`EXISTS (SELECT 1 FROM agent_employees emp
          WHERE emp.id = agent_channel_events.agent_employee_id AND emp.org_id = agent_channel_events.org_id
            AND ${canTakeWorkSql(sql`agent_channel_events`, sql`emp`, sql`NOT ${answeredRequestSql(sql`agent_channel_events`)}`)})`,
      ),
    )
    .limit(1);

  if (!existing || !existing.authorized || existing.assignment_current === false) {
    return { ok: false, reason: 'not_found_or_unauthorized' };
  }

  if (existing.autonomous_accepted) return { ok: false, reason: 'already_claimed' };
  if (isChannelLeaseActive(existing, nowMs)) {
    // A manual repeat observes the same fence without extending or rotating it.
    if (workerId === `mcp-manual:${params.employeeId}` && existing.claim_owner === workerId
      && existing.claim_token && existing.lease_expires_at) {
      return { ok: true, eventId: existing.id, claimToken: existing.claim_token, leaseExpiresAt: existing.lease_expires_at };
    }
    return { ok: false, reason: 'already_claimed' };
  }

  return { ok: false, reason: 'not_found_or_unauthorized' };
}

/**
 * Extends an active work lease ONLY while the employee remains active,
 * non-deleted, non-posting-only, source-authorized, and the fencing
 * `claimToken` matches. Fails closed immediately on pause/delete/revocation.
 */
export async function renewUnifiedWorkLease(
  params: RenewUnifiedWorkLeaseInput,
): Promise<RenewUnifiedWorkLeaseResult> {
  const claimToken = typeof params.claimToken === 'string' ? params.claimToken.trim() : '';
  if (!claimToken) {
    return { ok: false, reason: 'claim_mismatch' };
  }

  const eligible = await isEmployeeEligibleForWorkLease(params.orgId, params.employeeId);
  if (!eligible) {
    return { ok: false, reason: 'employee_inactive' };
  }

  const leaseMs = boundedLeaseMs(params.leaseMs);
  const nowMs = params.now ? params.now.getTime() : Date.now();

  const result = await db.execute(sql`
    UPDATE agent_channel_events AS event
    SET lease_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
        updated_at = now()
    WHERE event.id = ${params.eventId}
      AND event.org_id = ${params.orgId}
      AND event.agent_employee_id = ${params.employeeId}
      AND event.status IN (${activeLeaseStatusSqlList})
      AND event.claim_token = ${claimToken}
      AND event.lease_expires_at > now()
      AND EXISTS (
        SELECT 1
        FROM agent_employees AS emp
        WHERE emp.id = event.agent_employee_id
          AND emp.org_id = event.org_id
          AND emp.is_active = true
          AND emp.is_deleted = false
          AND NOT ${postingOnlyColumnSql(sql`emp.disabled_tools`)}
      )
      AND ${agentMayActOnEventSql(sql`event.id`)}
      AND ${currentTaskAssignmentEventSql('event')}
    RETURNING event.id, event.claim_token, event.lease_expires_at
  `);

  const renewed = resultRows(result)[0];
  if (renewed) {
    const leaseExpiresAt = parsePgTimestampUtc(renewed.lease_expires_at) ?? new Date(nowMs + leaseMs);
    return {
      ok: true,
      eventId: String(renewed.id),
      claimToken: String(renewed.claim_token),
      leaseExpiresAt,
    };
  }

  if (!(await isEmployeeEligibleForWorkLease(params.orgId, params.employeeId))) {
    return { ok: false, reason: 'employee_inactive' };
  }

  const [existing] = await db
    .select({
      id: agentChannelEvents.id,
      status: agentChannelEvents.status,
      claim_token: agentChannelEvents.claim_token,
      lease_expires_at: agentChannelEvents.lease_expires_at,
      authorized: agentMayActOnEventSql(sql`agent_channel_events.id`),
      assignment_current: currentTaskAssignmentEventSql('agent_channel_events'),
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.id, params.eventId),
        eq(agentChannelEvents.org_id, params.orgId),
        eq(agentChannelEvents.agent_employee_id, params.employeeId),
      ),
    )
    .limit(1);

  if (!existing || !existing.authorized || existing.assignment_current === false) {
    return { ok: false, reason: 'not_found_or_unauthorized' };
  }
  if (!ACTIVE_LEASE_EVENT_STATUS_SET.has(existing.status)) {
    return { ok: false, reason: 'not_found_or_unauthorized' };
  }
  if (existing.claim_token !== claimToken) {
    return { ok: false, reason: 'claim_mismatch' };
  }
  const expiresAt = parsePgTimestampUtc(existing.lease_expires_at);
  if (!expiresAt || expiresAt.getTime() <= nowMs) {
    return { ok: false, reason: 'lease_expired' };
  }
  return { ok: false, reason: 'not_found_or_unauthorized' };
}

/**
 * Explicitly cancels a claimed job (`status = 'cancelled'`) and clears the
 * lease columns (`claim_token`, `claim_owner`, `claimed_at`, `lease_expires_at`)
 * in compliance with `agent_channel_event_claim_shape_check`.
 */
export async function cancelUnifiedWorkLease(
  params: CancelUnifiedWorkLeaseInput,
): Promise<CancelUnifiedWorkLeaseResult> {
  const claimToken = typeof params.claimToken === 'string' ? params.claimToken.trim() : '';
  if (!claimToken) {
    return { ok: false, reason: 'lease_expired_or_mismatch' };
  }
  const reason = typeof params.reason === 'string' && params.reason.trim().length > 0
    ? params.reason.trim().slice(0, 1000)
    : null;
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  const cancelled = await db.transaction(async tx => {
    const result = await tx.execute(sql`
      UPDATE agent_channel_events
      SET status = 'cancelled',
          work_outcome = 'cancelled',
          outcome_detail = COALESCE(${reason}, agent_channel_events.outcome_detail),
          outcome_at = now(),
          completed_at = COALESCE(agent_channel_events.completed_at, now()),
          claim_token = NULL,
          claim_owner = NULL,
          claimed_at = NULL,
          lease_expires_at = NULL,
          updated_at = now()
      WHERE agent_channel_events.id = ${params.eventId}
        AND agent_channel_events.org_id = ${params.orgId}
        AND agent_channel_events.agent_employee_id = ${params.employeeId}
        AND ${inArray(agentChannelEvents.status, [...ACTIVE_LEASE_EVENT_STATUSES])}
        AND agent_channel_events.claim_token = ${claimToken}
        AND ${gt(agentChannelEvents.lease_expires_at, now)}
        AND EXISTS (
          SELECT 1 FROM agent_employees emp
          WHERE emp.id = agent_channel_events.agent_employee_id
            AND emp.org_id = agent_channel_events.org_id
            AND emp.is_active AND NOT emp.is_deleted
            AND NOT ${postingOnlyColumnSql(sql`emp.disabled_tools`)}
        )
        AND ${agentMayActOnEventSql(agentChannelEvents.id)}
        AND ${currentTaskAssignmentEventSql()}
      RETURNING id
    `);
    const event = resultRows(result)[0];
    if (!event) return null;
    // Older message deliveries recorded the link only on the event.
    await tx.execute(sql`
      UPDATE agent_actions AS action
      SET approval_status = 'rejected', updated_at = now(),
          result = jsonb_build_object('channel_event_id', event.id, 'work_outcome', 'cancelled')
      FROM agent_channel_events AS event
      WHERE event.id = ${params.eventId} AND event.org_id = ${params.orgId}
        AND event.agent_employee_id = ${params.employeeId}
        AND action.org_id = event.org_id AND action.agent_employee_id = event.agent_employee_id
        AND action.approval_status = 'pending'
        AND action.action IN ('chat_mention', 'task_assigned')
        AND (action.channel_event_id = event.id OR (action.channel_event_id IS NULL AND (
          action.id = event.payload->>'pending_action_id'
          OR (action.action = 'chat_mention' AND event.source_kind = 'message' AND action.message_id = event.source_id)
        )))
    `);
    return event;
  });
  if (cancelled) {
    return {
      ok: true,
      eventId: String(cancelled.id),
      status: 'cancelled',
      reason,
    };
  }

  const [existing] = await db
    .select({
      id: agentChannelEvents.id,
      status: agentChannelEvents.status,
      claim_token: agentChannelEvents.claim_token,
      lease_expires_at: agentChannelEvents.lease_expires_at,
      assignment_current: currentTaskAssignmentEventSql(),
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.id, params.eventId),
        eq(agentChannelEvents.org_id, params.orgId),
        eq(agentChannelEvents.agent_employee_id, params.employeeId),
      ),
    )
    .limit(1);

  if (!existing || existing.assignment_current === false) {
    return { ok: false, reason: 'not_found' };
  }
  if (['completed', 'failed', 'cancelled'].includes(existing.status)) {
    return { ok: false, reason: 'already_terminal' };
  }
  if (!isChannelLeaseActive(existing, nowMs)) {
    return { ok: false, reason: 'lease_expired_or_mismatch' };
  }
  if (existing.claim_token !== claimToken) {
    return { ok: false, reason: 'claim_mismatch' };
  }
  return { ok: false, reason: 'lease_expired_or_mismatch' };
}

function addNonEmptyString(target: Set<string>, value: unknown): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) target.add(trimmed);
  }
}

/**
 * Hide both live leases and accepted autonomous deliveries from manual readers
 * by event, fallback action and source message before pagination.
 */
export type OwnNamedChannelEvent = {
  id: string;
  kind: string;
  source_kind: string | null;
  source_id: string | null;
  space_id: string | null;
  actor_user_id: string | null;
  payload: Record<string, unknown> | null;
  created_at: Date;
};

/**
 * Resolves the single open, authorized Agent Channel event explicitly named by
 * `X-Deft-Channel-Event` for this employee, or null when no header is present
 * or the event does not belong to an open authorized request of this employee.
 */
export async function resolveOwnNamedChannelEvent(ctx: {
  org_id: string;
  employee_id: string;
  named_event_id?: string;
}): Promise<OwnNamedChannelEvent | null> {
  const namedEventId = typeof ctx.named_event_id === 'string' ? ctx.named_event_id.trim() : '';
  if (!namedEventId) return null;
  const [row] = await db
    .select({
      id: agentChannelEvents.id,
      kind: agentChannelEvents.kind,
      source_kind: agentChannelEvents.source_kind,
      source_id: agentChannelEvents.source_id,
      space_id: agentChannelEvents.space_id,
      actor_user_id: agentChannelEvents.actor_user_id,
      payload: agentChannelEvents.payload,
      created_at: agentChannelEvents.created_at,
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.id, namedEventId),
        eq(agentChannelEvents.org_id, ctx.org_id),
        eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
        isNull(agentChannelEvents.completed_at),
        inArray(agentChannelEvents.status, [...CLAIMABLE_LEASE_EVENT_STATUSES]),
        sql`NOT ${expiredAcceptedEventSql('agent_channel_events')}`,
        agentMayActOnEventSql(agentChannelEvents.id),
      ),
    )
    .limit(1);
  if (!row) return null;
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? (row.payload as Record<string, unknown>)
    : null;
  return { ...row, payload };
}

/** Matches the pending agent_actions work item belonging to `ownEvent` and no other request. */
export function ownNamedEventActionMatchSql(
  ownEvent: Pick<OwnNamedChannelEvent, 'id' | 'source_kind' | 'source_id' | 'payload'>,
): SQL {
  const pendingActionId = typeof ownEvent.payload?.pending_action_id === 'string'
    && ownEvent.payload.pending_action_id.trim()
    ? ownEvent.payload.pending_action_id.trim()
    : null;
  const clauses: SQL[] = [eq(agentActions.channel_event_id, ownEvent.id)];
  if (pendingActionId) clauses.push(eq(agentActions.id, pendingActionId));
  if (ownEvent.source_kind === 'message' && ownEvent.source_id) {
    clauses.push(and(eq(agentActions.action, 'chat_mention'), eq(agentActions.message_id, ownEvent.source_id))!);
  }
  return clauses.length === 1 ? clauses[0]! : or(...clauses)!;
}

/**
 * Matches the pending `agent_actions` work item belonging to `ownEvent`, plus
 * check-ins and pull-only actions with no backing channel event (still scoped
 * by `workForRoomSql`), without matching any other request's channel event so
 * a headered run can never see or claim another delivery's lease.
 */
export function ownNamedEventActionOrUnboundWorkSql(
  ownEvent: Pick<OwnNamedChannelEvent, 'id' | 'source_kind' | 'source_id' | 'payload'>,
): SQL {
  return or(
    ownNamedEventActionMatchSql(ownEvent),
    and(
      isNull(agentActions.channel_event_id),
      sql`NOT EXISTS (
        SELECT 1 FROM agent_channel_events other_ev
        WHERE other_ev.org_id = ${agentActions.org_id}
          AND other_ev.agent_employee_id = ${agentActions.agent_employee_id}
          AND (
            other_ev.payload->>'pending_action_id' = ${agentActions.id}
            OR (other_ev.source_kind = 'message' AND other_ev.kind = 'message.created' AND ${agentActions.action} = 'chat_mention' AND other_ev.source_id = ${agentActions.message_id})
          )
      )`,
    ),
  )!;
}

export async function loadActiveLeasedWorkRefs(
  orgId: string,
  employeeId: string,
  now: Date = new Date(),
  includeOwnManualWork = false,
  ownEventId?: string,
): Promise<ActiveLeasedWorkRefs> {
  const eventIds = new Set<string>();
  const actionIds = new Set<string>();
  const messageIds = new Set<string>();

  const rows = await db
    .select({
      id: agentChannelEvents.id,
      kind: agentChannelEvents.kind,
      source_kind: agentChannelEvents.source_kind,
      source_id: agentChannelEvents.source_id,
      status: agentChannelEvents.status,
      claim_owner: agentChannelEvents.claim_owner,
      claim_token: agentChannelEvents.claim_token,
      lease_expires_at: agentChannelEvents.lease_expires_at,
      idempotency_key: agentChannelEvents.idempotency_key,
      payload: agentChannelEvents.payload,
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.org_id, orgId),
        eq(agentChannelEvents.agent_employee_id, employeeId),
        inArray(agentChannelEvents.status, [...ACTIVE_LEASE_EVENT_STATUSES]),
        or(
          acceptedAutonomousEventSql(),
          and(isNotNull(agentChannelEvents.claim_token), gt(agentChannelEvents.lease_expires_at, now)),
        ),
      ),
    );

  const nowMs = now.getTime();
  for (const row of rows) {
    if (row.claim_token !== null && !isChannelLeaseActive(row, nowMs)) continue;
    if (includeOwnManualWork && row.claim_owner === `mcp-manual:${employeeId}`) continue;
    if (ownEventId && row.id === ownEventId) continue;

    addNonEmptyString(eventIds, row.id);

    if (row.source_kind === 'message' || row.kind === 'message.created') {
      addNonEmptyString(messageIds, row.source_id);
    }
    if (
      row.source_kind === 'action'
      || row.source_kind === 'agent_action'
      || row.kind === 'approval.resolved'
    ) {
      addNonEmptyString(actionIds, row.source_id);
    }

    if (
      row.kind === 'approval.resolved'
      && typeof row.idempotency_key === 'string'
      && row.idempotency_key.startsWith('approval.resolved:')
    ) {
      const rest = row.idempotency_key.slice('approval.resolved:'.length);
      const lastColon = rest.lastIndexOf(':');
      if (lastColon > 0) {
        addNonEmptyString(actionIds, rest.slice(0, lastColon));
      }
    }

    if (row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)) {
      const payload = row.payload as Record<string, unknown>;
      addNonEmptyString(messageIds, payload.message_id);
      addNonEmptyString(actionIds, payload.action_id);
      addNonEmptyString(actionIds, payload.agent_action_id);
      addNonEmptyString(actionIds, payload.pending_action_id);
    }
  }

  return { eventIds, actionIds, messageIds };
}

/** Both manual readers share the same fence. Resolve older unlinked actions
 * in a batch, including terminal events so their fallbacks cannot resurface. */
export async function claimManualPendingActions<T extends {
  id: string; channel_event_id: string | null; message_id: string | null; action: string;
}>(rows: T[], ctx: { org_id: string; employee_id: string }, limit: number, ownEventId?: string) {
  const unlinked = rows.filter(row => !row.channel_event_id);
  const byAction = new Map<string, string>();
  const byMessage = new Map<string, string>();
  if (unlinked.length) {
    const events = agentChannelEvents;
    const messageIds = unlinked.flatMap(row => row.action === 'chat_mention' && row.message_id ? [row.message_id] : []);
    const links = await db.select({
      id: events.id,
      action_id: sql<string | null>`${events.payload}->>'pending_action_id'`,
      source_id: events.source_id,
      source_kind: events.source_kind,
    }).from(events).where(and(
      eq(events.org_id, ctx.org_id), eq(events.agent_employee_id, ctx.employee_id),
      or(
        inArray(sql`${events.payload}->>'pending_action_id'`, unlinked.map(row => row.id)),
        and(eq(events.source_kind, 'message'), eq(events.kind, 'message.created'), inArray(events.source_id, messageIds)),
      ),
    ));
    for (const link of links) {
      if (link.action_id) byAction.set(link.action_id, link.id);
      if (link.source_kind === 'message' && link.source_id) byMessage.set(link.source_id, link.id);
    }
  }
  let page: Array<T & { claim_token?: string; lease_expires_at?: string; when_done?: string }> = [];
  const skippedMessages = new Set<string>();
  const claims = new Map<string, ClaimUnifiedWorkLeaseResult>();
  let skipped = 0;
  for (const row of rows) {
    if (page.length >= limit) break;
    const eventId = row.channel_event_id ?? byAction.get(row.id)
      ?? (row.action === 'chat_mention' && row.message_id ? byMessage.get(row.message_id) : undefined);
    if (!eventId) {
      page.push(row.action === 'trigger_dispatch' ? { ...row, when_done: TRIGGER_CLOSE_HINT } : row);
      continue;
    }
    if (ownEventId) {
      if (eventId === ownEventId) {
        page.push({
          ...row,
          channel_event_id: eventId,
        });
      } else {
        skipped++;
        if (row.message_id) skippedMessages.add(row.message_id);
      }
      continue;
    }
    const claim = claims.get(eventId) ?? await claimUnifiedWorkLease({
      orgId: ctx.org_id, employeeId: ctx.employee_id, eventId, workerId: `mcp-manual:${ctx.employee_id}`,
    });
    claims.set(eventId, claim);
    if (!claim.ok) {
      skipped++;
      if (row.message_id) skippedMessages.add(row.message_id);
      continue;
    }
    page.push({
      ...row,
      channel_event_id: eventId,
      claim_token: claim.claimToken,
      lease_expires_at: claim.leaseExpiresAt.toISOString(),
    });
  }
  const waiting = await handOutTriggers(ctx.org_id, ctx.employee_id, page.flatMap(row => row.action === 'trigger_dispatch' ? [row.id] : []),
    { samePlace: Boolean(ownEventId), busy: page.some(row => row.claim_token || row.action === 'chat_mention' || row.action === 'task_assigned') });
  page = page.filter(row => !waiting.has(row.id));
  return { page, skipped, skippedMessages };
}
