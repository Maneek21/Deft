'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { useSWRConfig } from 'swr';
import type { AgentAction } from '@/components/agent-action-card';
import { invalidateRoomApprovals } from '@/hooks/use-room-pending-approvals-refresh';
import { decideApproval, keptActions, watchApprovals, type ApprovalAnswer, type ApprovalDecision, type KeptAction } from '@/lib/approval-decision';

const NONE: readonly KeptAction[] = [];
const waits = (action: { status?: string; approval_status?: string }) => (action.status ?? action.approval_status ?? 'pending') === 'pending';

/**
 * Approve and dismiss for one place that shows approvals, and what was decided
 * there: an approval stays on screen after the list it came from drops it,
 * until the person leaves the app (lib/approval-decision.ts). A failed one
 * with its reason, a finished one as its receipt, a running one until it ends.
 * `group` is where the card was shown (an Inbox lane, a message id).
 */
export function useRetainedApprovalFailures() {
  const retained = useSyncExternalStore(watchApprovals, keptActions, () => NONE);
  const { cache, mutate } = useSWRConfig();

  /** Sends the decision, then reads the list again with `refresh`. */
  const decide = useCallback(async (group: string, action: AgentAction, decision: ApprovalDecision, refresh?: () => unknown, taskChangeMark?: string): Promise<ApprovalAnswer> => {
    try {
      return await decideApproval(group, action, decision, taskChangeMark);
    } finally {
      // The decision stands when the list cannot be read again.
      await Promise.resolve(refresh?.()).catch(() => undefined);
      // Every room this tab has read drops what it showed of it too (Q06), joined with the decision's own event.
      invalidateRoomApprovals(cache, (key) => mutate(key));
    }
  }, [cache, mutate]);

  /** What is kept for `group`, unless `live` has it as something that no longer waits: a list read before the decision is older than it. */
  const retainedFor = useCallback((group: string, live: readonly { id: string; status?: string; approval_status?: string }[] = []) => retained
    .filter((entry) => entry.group === group && !live.some((action) => action.id === entry.action.id && !waits(action)))
    .map((entry) => entry.action), [retained]);

  return { decide, retainedFor };
}
