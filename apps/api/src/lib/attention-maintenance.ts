import { and, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { agentActions, attentionItems } from '@deft/db/schema';
import { db } from './db.js';
import { markWorkIntentsExpiredForActions } from './work-intents.js';
import { resolveApprovalItemsWithoutReviewer, resolveAttentionBySource, transitionAttentionItem } from './attention.js';
import {
  MODULE_WRITE_ACTION_NAMES,
} from './module-action-visibility.js';
import { terminalizePendingModuleActions } from './module-action-terminalization.js';
import { cancelLostRoomActions } from './lost-room-action-cancellation.js';
import { clearPendingCommentInTx, COMMENT_ON_DOCUMENT_ACTION } from './document-comments.js';
import { DOCUMENT_EDIT_ACTION } from './document-suggestions.js';
import { isDraftTextAction, scrubDocumentDraftItems, settledDocumentDraftParamsSql } from './document-draft-params.js';

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export async function maintainAttentionSystem(
  now = new Date(),
): Promise<{ expired: number; unsnoozed: number; redacted: number; cleaned: number }> {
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
  const expired = await db.transaction(async (tx) => {
    const rows = await tx
      .update(agentActions)
      // A document draft keeps no title or Markdown once it expires (M7 fix round 1, I3).
      .set({ approval_status: 'expired', params: settledDocumentDraftParamsSql() })
      .where(and(
        eq(agentActions.approval_status, 'pending'),
        lt(agentActions.created_at, cutoff),
        notInArray(agentActions.action, [...MODULE_WRITE_ACTION_NAMES, DOCUMENT_EDIT_ACTION]),
      ))
      .returning({
        id: agentActions.id,
        org_id: agentActions.org_id,
        action: agentActions.action,
        params: agentActions.params,
      });
    // M7 fix round 3 (I3): and its approval items name nothing, in this same commit.
    await scrubDocumentDraftItems(tx, rows.filter((row) => isDraftTextAction(row.action)).map((row) => row.id));
    // As on rejection, clear the hidden comment only when this transaction claimed the action.
    for (const row of rows) {
      if (row.action === COMMENT_ON_DOCUMENT_ACTION) await clearPendingCommentInTx(tx, row.org_id, row.id);
    }
    return rows;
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

  for (const action of expired) {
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
    });
  }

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

  const eventRetentionCutoff = new Date(now.getTime() - 365 * 24 * 60 * 60_000);
  const cleaned = await db
    .delete(attentionItems)
    .where(and(
      inArray(attentionItems.state, ['resolved', 'expired', 'superseded']),
      lt(attentionItems.resolved_at, eventRetentionCutoff),
    ))
    .returning({ id: attentionItems.id });

  return {
    expired: expired.length + expiredModuleActionCount,
    unsnoozed: dueSnoozes.length,
    redacted: redacted.length,
    cleaned: cleaned.length,
  };
}

export const expireStaleApprovalActions = maintainAttentionSystem;
