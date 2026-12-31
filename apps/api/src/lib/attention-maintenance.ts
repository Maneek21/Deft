import { and, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { agentActions, attentionItems } from '@deft/db/schema';
import { db } from './db.js';
import { keepEndedModuleProposalDigests } from './agent-actions.js';
import { againAfterDeadlock } from './deadlock.js';
import { markWorkIntentsExpiredForActions } from './work-intents.js';
import { resolveApprovalItemsWithoutReviewer, resolveAttentionBySource, transitionAttentionItem } from './attention.js';
import {
  MODULE_WRITE_ACTION_NAMES,
} from './module-action-visibility.js';
import { terminalizePendingModuleActions } from './module-action-terminalization.js';
import { cancelLostRoomActions } from './lost-room-action-cancellation.js';
import { sweepStoppedAgentWork } from './agent-stopped-work.js';
import { clearPendingCommentInTx, COMMENT_ON_DOCUMENT_ACTION } from './document-comments.js';
import { DOCUMENT_EDIT_ACTION } from './document-suggestions.js';
import { EXTERNAL_DECISION_ACTION } from './external-decisions.js';
import { isDraftTextAction, scrubDocumentDraftItems, settledDocumentDraftParamsSql } from './document-draft-params.js';

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export async function maintainAttentionSystem(
  now = new Date(),
  options?: { runRetention?: boolean },
): Promise<{ expired: number; unsnoozed: number; redacted: number; cleaned: number }> {
  const runRetention = options?.runRetention ?? true;
  const cutoff = new Date(now.getTime() - APPROVAL_TTL_MS);

  // DFX2 sweep: pending assistant actions whose requester lost a room they
  // came from close with that reason, whatever way the room was lost. Runs
  // before the TTL pass so such a row records the specific reason. A failure
  // must not stop the rest of maintenance; the approval claims still refuse
  // these actions meanwhile.
  try {
    await cancelLostRoomActions();
  } catch {
    console.error('[attention-maintenance] lost-room sweep failed; retrying next pass');
  }
  // The same for what people asked an outside agent, and for proposals whose
  // message was deleted.
  try {
    await sweepStoppedAgentWork();
  } catch {
    console.error('[attention-maintenance] stopped-work sweep failed; retrying next pass');
  }

  // Module proposals carry record values until a reviewer decides. Their TTL
  // path therefore needs the same terminal sanitation, receipt, and lifecycle
  // closure as an explicit approval decision. Keep each pass org-scoped.
  const staleModuleOrgs = await db
    .selectDistinct({ org_id: agentActions.org_id })
    .from(agentActions)
    .where(and(
      eq(agentActions.approval_status, 'pending'),
      lt(agentActions.created_at, cutoff),
      inArray(agentActions.action, [...MODULE_WRITE_ACTION_NAMES]),
    ));
  let expiredModuleActionCount = 0;
  for (const { org_id: orgId } of staleModuleOrgs) {
    expiredModuleActionCount += (await terminalizePendingModuleActions({
      orgId,
      createdBefore: cutoff,
      reason: 'Approval expired',
      attentionResolution: 'expired',
    })).length;
  }

  // A document edit suggestion keeps its action for 14 days and expires with
  // it in its own daily job (lib/document-suggestions.ts), never here.
  // Voluntary external decisions use their own `params.expires_at` window
  // (up to 7 days) and synchronize `result.state` in the dedicated pass below.
  const expired = await db.transaction(async (tx) => {
    const rows = await tx
      .update(agentActions)
      // A document draft keeps no title or Markdown once it expires (M7 fix round 1, I3).
      .set({ approval_status: 'expired', params: settledDocumentDraftParamsSql() })
      .where(and(
        eq(agentActions.approval_status, 'pending'),
        lt(agentActions.created_at, cutoff),
        notInArray(agentActions.action, [
          ...MODULE_WRITE_ACTION_NAMES,
          DOCUMENT_EDIT_ACTION,
          EXTERNAL_DECISION_ACTION,
        ]),
      ))
      .returning({
        id: agentActions.id,
        org_id: agentActions.org_id,
        action: agentActions.action,
        params: agentActions.params,
        user_id: agentActions.user_id,
        agent_employee_id: agentActions.agent_employee_id,
        source: agentActions.source,
      });
    // A bulk create and a task link keep digests only, as on rejection.
    await keepEndedModuleProposalDigests(tx, rows);
    // M7 fix round 3 (I3): and its approval items name nothing, in this same commit.
    await scrubDocumentDraftItems(tx, rows.filter((row) => isDraftTextAction(row.action)).map((row) => row.id));
    // As on rejection, clear the hidden comment only when this transaction claimed the action.
    for (const row of rows) {
      if (row.action === COMMENT_ON_DOCUMENT_ACTION) await clearPendingCommentInTx(tx, row.org_id, row.id);
    }
    return rows;
  });

  // Voluntary external decisions expire at their own pinned `params->>'expires_at'`
  // timestamp (falling back to the generic 24h cutoff only when missing/invalid)
  // and synchronize `result.state` + `result.expired_at` in the same UPDATE.
  const nowIso = now.toISOString();
  const expiredExternalHistoryEntry = JSON.stringify([
    {
      state: 'expired',
      at: nowIso,
      actor: { kind: 'system', id: 'attention_maintenance' },
      code: 'DECISION_EXPIRED',
      detail: 'External decision expired.',
    },
  ]);
  const expiredExternalDecisions = await db
    .update(agentActions)
    .set({
      approval_status: 'expired',
      error: 'External decision expired.',
      updated_at: now,
      result: sql`
        COALESCE(${agentActions.result}, '{}'::jsonb)
        || jsonb_build_object(
          'state', 'expired',
          'expired_at', ${nowIso}::text,
          'invalidation_code', 'DECISION_EXPIRED',
          'invalidation_reason', 'External decision expired.',
          'verified', false,
          'history',
            CASE
              WHEN jsonb_typeof(COALESCE(${agentActions.result}->'history', '[]'::jsonb)) = 'array'
                THEN COALESCE(${agentActions.result}->'history', '[]'::jsonb) || ${expiredExternalHistoryEntry}::jsonb
              ELSE ${expiredExternalHistoryEntry}::jsonb
            END
        )
      `,
    })
    .where(and(
      eq(agentActions.approval_status, 'pending'),
      eq(agentActions.action, EXTERNAL_DECISION_ACTION),
      sql`(
        (
          ${agentActions.params}->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}'
          AND (${agentActions.params}->>'expires_at')::timestamptz <= ${nowIso}::timestamptz
        )
        OR (
          (
            ${agentActions.params}->>'expires_at' IS NULL
            OR NOT (${agentActions.params}->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}')
          )
          AND ${agentActions.created_at} < ${cutoff}
        )
      )`,
    ))
    .returning({
      id: agentActions.id,
      org_id: agentActions.org_id,
      action: agentActions.action,
      params: agentActions.params,
    });

  const byOrg = new Map<string, Array<{ id: string; params: unknown }>>();
  for (const action of expired) {
    const actions = byOrg.get(action.org_id) ?? [];
    actions.push({ id: action.id, params: action.params });
    byOrg.set(action.org_id, actions);
  }
  for (const [orgId, actions] of byOrg) {
    await markWorkIntentsExpiredForActions({ orgId, actions });
  }

  for (const action of [...expired, ...expiredExternalDecisions]) {
    await resolveAttentionBySource({
      orgId: action.org_id,
      sourceType: 'agent_action',
      sourceId: action.id,
      resolution: 'expired',
    });
  }

  // Approval items whose owner can no longer review the action stop counting.
  await resolveApprovalItemsWithoutReviewer();

  const dueSnoozes = await db
    .select()
    .from(attentionItems)
    .where(and(
      eq(attentionItems.state, 'snoozed'),
      lt(attentionItems.snoozed_until, now),
    ));
  for (const item of dueSnoozes) {
    await transitionAttentionItem({
      orgId: item.org_id,
      userId: item.user_id,
      itemId: item.id,
      state: 'open_unseen',
      resolution: 'snooze_elapsed',
      dueBy: now,
    });
  }

  let redactedCount = 0;
  let cleanedCount = 0;
  if (runRetention) {
    const summaryRetentionCutoff = new Date(now.getTime() - 180 * 24 * 60 * 60_000);
    const redacted = await db
      .update(attentionItems)
      .set({
        title: 'Resolved attention item',
        body: null,
        link: null,
        metadata: { retention_redacted_at: now.toISOString() },
        updated_at: now,
      })
      .where(and(
        inArray(attentionItems.state, ['resolved', 'expired', 'superseded']),
        lt(attentionItems.resolved_at, summaryRetentionCutoff),
        sql`NOT (${attentionItems.metadata} ? 'retention_redacted_at')`,
      ))
      .returning({ id: attentionItems.id });

    // The notices of an item that goes count as read, in the same statement: the item's events, the record that they
    // were shown, go with it, and an unread notice without one is raised as new (ensureAttentionBackfillForUser).
    // A published tag's event names its delivery, and the notice has the delivery's id (native-mentions.ts).
    // `updated_at` stays, so that old-records-retention.ts sees how old the notice is. Run again when somebody marks
    // the same notices read at that moment, in another order.
    const eventRetentionCutoff = new Date(now.getTime() - 365 * 24 * 60 * 60_000);
    const cleaned = await againAfterDeadlock(() => db.execute(sql`WITH gone AS (
        DELETE FROM attention_items WHERE state IN ('resolved', 'expired', 'superseded')
          AND resolved_at < ${eventRetentionCutoff.toISOString()}::timestamp RETURNING id, org_id, user_id
      ), settled AS (
        UPDATE notifications n SET is_read = true FROM gone JOIN attention_events ae ON ae.attention_item_id = gone.id AND ae.event_type = 'source_event'
        WHERE (ae.source_event_id LIKE 'notification:%' OR ae.source_event_id LIKE 'native-mention:%')
          AND n.id = substring(ae.source_event_id from position(':' in ae.source_event_id) + 1)
          AND n.org_id = gone.org_id AND n.user_id = gone.user_id AND NOT n.is_read
      )
      SELECT id FROM gone`));
    redactedCount = redacted.length;
    cleanedCount = cleaned.rows.length;
  }

  return {
    expired: expired.length + expiredModuleActionCount + expiredExternalDecisions.length,
    unsnoozed: dueSnoozes.length,
    redacted: redactedCount,
    cleaned: cleanedCount,
  };
}

const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
let lastAttentionRetentionAt = 0;

/**
 * Scheduled 15m maintenance entrypoint: runs the 180d/365d attention_items
 * retention sweeps at most once per 24 hours instead of every 15 minutes.
 */
export async function expireStaleApprovalActions(now = new Date()) {
  const runRetention = lastAttentionRetentionAt === 0
    || now.getTime() < lastAttentionRetentionAt
    || now.getTime() - lastAttentionRetentionAt >= RETENTION_INTERVAL_MS;
  const result = await maintainAttentionSystem(now, { runRetention });
  if (runRetention) lastAttentionRetentionAt = now.getTime();
  return result;
}

export function _resetAttentionRetentionScheduleForTest(): void {
  lastAttentionRetentionAt = 0;
}
