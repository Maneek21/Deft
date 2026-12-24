'use client';

/**
 * The finished agent actions of a room, by the message they belong to, so a
 * receipt stays under its message after the approval and after a reload. For
 * everyone in the room who may see the action. Re-read like the room's pending
 * approvals (use-room-pending-approvals-refresh.ts): on the viewer's approval
 * events, and every 30 seconds for what somebody else approved.
 *
 * The channel and its thread panel share one answer per room. A read names the
 * messages both show at that moment (lib/room-receipt-messages.ts), so the
 * server looks only at those; a new message alone never starts a read.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import useSWR from 'swr';
import type { AgentAction } from '@/components/agent-action-card';
import { ROOM_PENDING_APPROVALS_REFRESH_MS, roomPendingApprovalsRequest, useRoomPendingApprovalsRefresh } from '@/hooks/use-room-pending-approvals-refresh';
import { actionFromApproval } from '@/lib/approval-action';
import { ROOM_APPROVALS_READ_OPTIONS, isRateLimitedRead, markRoomApprovalsStale, readRoomApprovals, roomApprovalsReadError, shownRoomApprovalsError, watchRoomApprovals } from '@/lib/room-approvals-read';
import { askedAboutReceipts, holdReceiptMessages, messagesLoadedSince, noteReceiptsAsked, receiptMessageIds, receiptReadUrls, type ReceiptMessage } from '@/lib/room-receipt-messages';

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

/**
 * `messages`: what this list shows, oldest first; left out, the read asks for
 * the room's newest receipts. `historyRead`: 0 until the history of this list
 * has been read, then a number that changes when it is read again, after a
 * lost connection for example.
 */
export function useRoomReceipts(spaceId: string | null | undefined, messages?: readonly ReceiptMessage[], historyRead = 1) {
  const loaded = historyRead > 0;
  const key = roomReceiptsKey(spaceId);
  const ids = useMemo(() => messages && receiptMessageIds(messages), [messages]);
  // Before the read below goes out, which asks about what is held then.
  useLayoutEffect(() => (key ? holdReceiptMessages(key, ids) : undefined), [key, ids]);
  // Nothing to ask about until a first message is there.
  const waits = !loaded && ids?.length === 0;
  // Q06: of the failures only a 429 is read again on its own (SWR polls no key whose last read failed, so it stayed failed).
  const { data, mutate } = useSWR(waits ? null : key, (room: string) => readRoomApprovals(room, async (signal) => {
    const urls = receiptReadUrls(room);
    const nothingCame = noteReceiptsAsked(room);
    const lists = await Promise.all(urls.map(async (url) => {
      const response = await roomPendingApprovalsRequest(url, undefined, signal);
      if (!response.ok) throw roomApprovalsReadError(response, 'receipts');
      return await response.json() as Array<Parameters<typeof actionFromApproval>[0] & { id: string; message_id?: string | null }>;
    })).catch((error: unknown) => {
      nothingCame();
      throw error;
    });
    // A server that does not know the ids answers each part with the same list.
    return receiptsByMessage([...new Map(lists.flat().map((row) => [row.id, row])).values()]);
  }), { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, ...ROOM_APPROVALS_READ_OPTIONS, shouldRetryOnError: isRateLimitedRead });
  useRoomPendingApprovalsRefresh(key);
  useRoomApprovalsView(key);

  // Older messages, a thread just opened or a history read again: their receipts are asked for at once.
  const known = useRef<{ key: string; ids: ReadonlySet<string>; historyRead: number } | null>(null);
  useEffect(() => {
    if (!key || !ids || !loaded) { known.current = null; return; }
    const before = known.current?.key === key && known.current.historyRead === historyRead ? known.current.ids : null;
    known.current = { key, ids: new Set(ids), historyRead };
    if (!messagesLoadedSince(ids, before, askedAboutReceipts(key))) return;
    markRoomApprovalsStale(key);
    void mutate();
  }, [key, ids, loaded, historyRead, mutate]);

  const receiptsFor = useCallback((messageId: string): readonly AgentAction[] => data?.[messageId] ?? [], [data]);
  return { receiptsKey: key, receiptsFor };
}

/** The key of a room's pending approvals (unencoded, as the room has always mutated it). */
export const roomPendingKey = (spaceId: string | null | undefined) =>
  spaceId ? `/api/agent/actions/pending-by-space?space_id=${spaceId}` : null;

/**
 * While a room list is shown its read runs; a switch to another conversation
 * cancels it, and a cancelled read is never shown as an error (Q06, 170 retest).
 */
function useRoomApprovalsView(key: string | null) {
  useEffect(() => (key ? watchRoomApprovals(key) : undefined), [key]);
}

/** A room's pending approvals by the message they belong to. */
async function readPendingByMessage(url: string, signal?: AbortSignal): Promise<Record<string, AgentAction[]>> {
  const res = await roomPendingApprovalsRequest(url, undefined, signal);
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
 * fallback, deduped, and after a 429 not before its Retry-After, retried
 * once quietly, and cancelled on a switch to another conversation (Q06,
 * lib/room-approvals-read.ts).
 */
export function useRoomPendingApprovals(spaceId: string | null | undefined, options: { fallbackData?: Record<string, AgentAction[]> } = {}) {
  const key = roomPendingKey(spaceId);
  const { data, error, isLoading } = useSWR(key, (url: string) => readRoomApprovals(url, (signal) => readPendingByMessage(url, signal)),
    { refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS, ...ROOM_APPROVALS_READ_OPTIONS, ...options });
  useRoomPendingApprovalsRefresh(key);
  useRoomApprovalsView(key);
  // A read a switch cancelled says nothing about the list: no "Could not load approvals." for it.
  return { key, data, error: shownRoomApprovalsError(error), isLoading };
}
