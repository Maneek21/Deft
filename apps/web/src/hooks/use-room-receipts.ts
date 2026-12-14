'use client';

/**
 * The finished agent actions of a room, by the message they belong to, so a
 * receipt stays under its message after the approval and after a reload. For
 * everyone in the room who may see the action. Re-read like the room's pending
 * approvals (use-room-pending-approvals-refresh.ts): on the viewer's approval
 * events, and every 30 seconds for what somebody else approved.
 */
import { useCallback } from 'react';
import useSWR from 'swr';
import type { AgentAction } from '@/components/agent-action-card';
import { ROOM_PENDING_APPROVALS_REFRESH_MS, roomPendingApprovalsRequest, useRoomPendingApprovalsRefresh } from '@/hooks/use-room-pending-approvals-refresh';
import { actionFromApproval } from '@/lib/approval-action';

export const roomReceiptsKey = (spaceId: string | null | undefined) =>
  spaceId ? `/api/agent/actions/settled-by-space?space_id=${encodeURIComponent(spaceId)}` : null;

/** By message, in the order they ran (the server lists the newest first). */
export function receiptsByMessage(list: readonly (Parameters<typeof actionFromApproval>[0] & { message_id?: string | null })[]): Record<string, AgentAction[]> {
  const map: Record<string, AgentAction[]> = {};
  for (const row of list) if (row.message_id) (map[row.message_id] ??= []).unshift(actionFromApproval(row));
  return map;
}

export function useRoomReceipts(spaceId: string | null | undefined) {
  const key = roomReceiptsKey(spaceId);
  const { data } = useSWR(key, async (url: string) => {
    const response = await roomPendingApprovalsRequest(url);
    if (!response.ok) throw new Error(`Unable to load receipts (${response.status})`);
    return receiptsByMessage(await response.json());
  }, { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, shouldRetryOnError: false });
  useRoomPendingApprovalsRefresh(key);

  /** The finished actions of a message that `live` does not list. */
  const receiptsFor = useCallback((messageId: string, live: readonly { id: string }[] = []) =>
    (data?.[messageId] ?? []).filter((action) => !live.some((other) => other.id === action.id)), [data]);
  return { receiptsKey: key, receiptsFor };
}
