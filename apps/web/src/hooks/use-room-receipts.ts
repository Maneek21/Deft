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
import { ROOM_APPROVALS_READ_OPTIONS, isRateLimitedRead, readRoomApprovals, roomApprovalsReadError } from '@/lib/room-approvals-read';

export const roomReceiptsKey = (spaceId: string | null | undefined) =>
  spaceId ? `/api/agent/actions/settled-by-space?space_id=${encodeURIComponent(spaceId)}` : null;

/** By message, in the order they ran (the server lists the newest first). */
export function receiptsByMessage(list: readonly (Parameters<typeof actionFromApproval>[0] & { message_id?: string | null })[]): Record<string, AgentAction[]> {
  const map: Record<string, AgentAction[]> = {};
  for (const row of list) if (row.message_id) (map[row.message_id] ??= []).unshift(actionFromApproval(row));
  return map;
}

/**
 * The actions under a message: what waits, then what is finished. A finished
 * one wins over a waiting copy of itself, which is only an older read.
 */
export function roomActions(waiting: readonly AgentAction[] = [], receipts: readonly AgentAction[], kept: readonly AgentAction[]): AgentAction[] {
  const said = new Map(kept.map((action) => [action.id, action.decision_note]));
  const done = new Set(receipts.map((action) => action.id));
  const finished = [
    ...receipts.map((action) => said.get(action.id) ? { ...action, decision_note: said.get(action.id) } : action),
    ...kept.filter((action) => !done.has(action.id)),
  ];
  return [...waiting.filter((action) => !finished.some((other) => other.id === action.id)), ...finished];
}

export function useRoomReceipts(spaceId: string | null | undefined) {
  const key = roomReceiptsKey(spaceId);
  // Q06: of the failures only a 429 is read again on its own (SWR polls no key whose last read failed, so it stayed failed).
  const { data } = useSWR(key, (url: string) => readRoomApprovals(url, async () => {
    const response = await roomPendingApprovalsRequest(url);
    if (!response.ok) throw roomApprovalsReadError(response, 'receipts');
    return receiptsByMessage(await response.json());
  }), { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, ...ROOM_APPROVALS_READ_OPTIONS, shouldRetryOnError: isRateLimitedRead });
  useRoomPendingApprovalsRefresh(key);

  const receiptsFor = useCallback((messageId: string): readonly AgentAction[] => data?.[messageId] ?? [], [data]);
  return { receiptsKey: key, receiptsFor };
}

/** The key of a room's pending approvals (unencoded, as the room has always mutated it). */
export const roomPendingKey = (spaceId: string | null | undefined) =>
  spaceId ? `/api/agent/actions/pending-by-space?space_id=${spaceId}` : null;

/** A room's pending approvals by the message they belong to. */
async function readPendingByMessage(url: string): Promise<Record<string, AgentAction[]>> {
  const res = await roomPendingApprovalsRequest(url);
  if (!res.ok) throw roomApprovalsReadError(res, 'pending actions');
  const list: Array<Parameters<typeof actionFromApproval>[0] & { message_id?: string | null }> = await res.json();
  const map: Record<string, AgentAction[]> = {};
  for (const action of list) {
    if (!action.message_id) continue;
    (map[action.message_id] ??= []).push(actionFromApproval(action));
  }
  return map;
}

/**
 * The pending approvals under a room's messages, as the channel and its thread
 * panel both read them: on the viewer's approval events, every 30 seconds as a
 * fallback, deduped, and after a 429 not before its Retry-After (Q06,
 * lib/room-approvals-read.ts).
 */
export function useRoomPendingApprovals(spaceId: string | null | undefined, options: { fallbackData?: Record<string, AgentAction[]> } = {}) {
  const key = roomPendingKey(spaceId);
  const { data, error, isLoading } = useSWR(key, (url: string) => readRoomApprovals(url, () => readPendingByMessage(url)),
    { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, ...ROOM_APPROVALS_READ_OPTIONS, ...options });
  useRoomPendingApprovalsRefresh(key);
  return { key, data, error, isLoading };
}
