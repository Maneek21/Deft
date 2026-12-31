'use client';

/**
 * useInboxCount — lightweight SWR hook for the inbox unread count.
 * Polls the durable attention feed for unseen Needs-you items. The same
 * answer carries how many Needs-you items are open, so Home's Needs you says
 * what the Notifications lane of that name holds (Q17) without a second request.
 *
 * Notifications reads the same counts with its own list, on its transitions
 * and the viewer's attention events, so each of its reads is published here
 * (publishInboxCount) and the count re-reads on those events itself: Home and
 * the bell never trail Notifications by a poll.
 *
 * The clock is only a fallback: every 90 seconds while the server has this
 * connection in its rooms, every 15 seconds otherwise. This hook is what
 * notices which (it is mounted on every screen, in the side menu), and it also
 * reads the approvals queue (use-pending-approvals.ts) again after a
 * reconnect, so an event sent while the connection was down is not missed.
 */
import { useEffect } from 'react';
import type { Socket } from 'socket.io-client';
import useSWR, { mutate as globalMutate } from 'swr';
import { api } from '@/lib/api';
import { isPausedLoadError, PausedLoadError } from '@/lib/load-error';
import { getSocket } from '@/lib/socket';

/** `count_only` leaves the list out; a server that does not know it answers with one row and the same counts. */
export const INBOX_COUNT_KEY = '/api/attention?lane=needs_you&limit=1&count_only=1';

export type InboxCounts = { unseen: number; open: number | null };

/** The Needs-you counts an attention answer carries; null without an unseen count. */
export function inboxCountsFrom(counts: { needs_you?: { unseen?: unknown; count?: unknown } } | null | undefined): InboxCounts | null {
  const unseen = counts?.needs_you?.unseen;
  const open = counts?.needs_you?.count;
  return typeof unseen === 'number' ? { unseen, open: typeof open === 'number' ? open : null } : null;
}

/** The count's own reads still running in this tab. */
let countReads = 0;

// A read that fails throws, so SWR keeps the last count that loaded (one failed poll changes nothing on screen).
// Null is an answer without the counts: the bell shows none for it, and Home does not call that a day with nothing.
async function fetchCount(): Promise<InboxCounts | null> {
  countReads += 1;
  try {
    const res = await api.get(INBOX_COUNT_KEY);
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { code?: unknown } | null;
      if (res.status === 503 && body?.code === 'PAUSED') throw new PausedLoadError();
      throw new Error(`Unable to load the count (${res.status})`);
    }
    const body = await res.json() as { counts?: { needs_you?: { unseen?: number; count?: number } } };
    return inboxCountsFrom(body.counts);
  } finally {
    countReads -= 1;
  }
}

type Mutate = (key: string, data?: InboxCounts, options?: { revalidate: boolean }) => unknown;

/**
 * Puts the counts of a newer attention read in the shared count, without
 * reading it again. Not while the count's own read is running: writing then
 * would make SWR drop that read, which may have started after this answer
 * left the server, and keep the older counts. That read lands on its own.
 */
export function publishInboxCount(
  counts: Parameters<typeof inboxCountsFrom>[0],
  mutate: Mutate = globalMutate as unknown as Mutate,
  reading: () => boolean = () => countReads > 0,
): void {
  const next = inboxCountsFrom(counts);
  if (next && !reading()) void mutate(INBOX_COUNT_KEY, next, { revalidate: false });
}

/** Attention events that come together (seen, then resolved) make one re-read of the count. */
const EVENT_DELAY_MS = 400;
let pending: ReturnType<typeof setTimeout> | null = null;
/** Whether the count is still to be read for the last join: an event's read since then answers it too. */
let countDue = false;
function refreshSoon() {
  if (pending) return;
  pending = setTimeout(() => { pending = null; countDue = false; void globalMutate(INBOX_COUNT_KEY); }, EVENT_DELAY_MS);
}

/**
 * Whether a server event can change the Needs-you count. An ordinary room message reaches every member of the room as a
 * notice and then as a new item in Updates, and neither can (apps/api/src/lib/attention.ts, notificationToAttentionDraft).
 * Only those two are left out: anything else, or with a part missing, may change it.
 */
export function canChangeNeedsYou(event: string, payload?: unknown): boolean {
  const sent = payload as { type?: unknown; lane?: unknown; metadata?: Record<string, unknown> | null } | null | undefined;
  if (event === 'attention:new') return sent?.lane !== 'updates';
  if (event !== 'notification:new' || sent?.type !== 'message') return true;
  return sent.metadata?.is_direct_message !== false
    || (sent.metadata?.action_required !== undefined && sent.metadata?.action_required !== false)
    || Boolean(sent.metadata?.native_mention_delivery_id);
}

/** Whether events reach this tab now; use-pending-approvals.ts reads the same key. */
const SOCKET_LIVE_KEY = 'deft:inbox-socket-live';
const PENDING_KEY = '/api/agent/actions/pending';
/** The fallback read while events reach this tab, and while they may not. */
const LIVE_FALLBACK_MS = 90_000;
const DOWN_FALLBACK_MS = 15_000;

const setLive = (live: boolean) => { void globalMutate(SOCKET_LIVE_KEY, live, { revalidate: false }); };

/** After a restart every tab rejoins at about the same time: the badge's and the approvals' reads are spread over this long. */
const REJOIN_SPREAD_MS = 3_000;
let joinRead: ReturnType<typeof setTimeout> | null = null;
/** The server has joined this connection's rooms: read both once for what was sent before that. */
function joined(socket: Socket, again: boolean) {
  setLive(true);
  countDue = true;
  if (joinRead) clearTimeout(joinRead);
  joinRead = setTimeout(() => {
    joinRead = null;
    // Signed out, or in another workspace, since then: that connection's reads are no longer wanted.
    if (socket !== current) return;
    if (countDue && !pending) void globalMutate(INBOX_COUNT_KEY);
    void globalMutate(PENDING_KEY);
  }, EVENT_DELAY_MS + (again ? Math.random() * REJOIN_SPREAD_MS : 0));
}

/** The connection is gone, signing out included: the next join reads both. */
function dropped() {
  setLive(false);
  if (joinRead) clearTimeout(joinRead);
  joinRead = null;
}

/** Each socket's listeners, registered once however many consumers are mounted. */
const watched = new Map<Socket, { consumers: number; stop: () => void }>();
/** The socket the latest consumer was given: only its connection says whether events reach this tab. */
let current: Socket | null = null;

/** One more consumer of `socket`'s events. The answer takes it away; the last one takes the listeners off. */
function watch(socket: Socket): () => void {
  let entry = watched.get(socket);
  if (!entry) {
    let again = false;
    const onJoined = () => { if (socket === current) joined(socket, again); };
    const onDropped = () => { again = true; if (socket === current) dropped(); };
    const readFor = (event: string) => (payload?: unknown) => { if (canChangeNeedsYou(event, payload)) refreshSoon(); };
    const listeners: Array<[string, (payload?: unknown) => void]> = [
      ['presence:init', onJoined],
      ['disconnect', onDropped],
      ['attention:new', readFor('attention:new')],
      // An item can move between the lanes, so every change is read.
      ['attention:updated', refreshSoon],
      // Some notices are sent with no Needs-you event; the count read raises their item.
      ['notification:new', readFor('notification:new')],
      // The requests of an app that is deleted, turned off or brought back go and come with it.
      ['module:changed', () => { refreshSoon(); void globalMutate(PENDING_KEY); }],
    ];
    for (const [event, listener] of listeners) socket.on(event, listener);
    entry = { consumers: 0, stop: () => { for (const [event, listener] of listeners) socket.off(event, listener); } };
    watched.set(socket, entry);
  }
  const held = entry;
  held.consumers += 1;
  // Mounted after the rooms were joined: no presence:init is coming for this connection. A socket that took
  // another's place and is not connected yet does not carry the old one's answer.
  if (socket.connected) setLive(true);
  else if (current && current !== socket) setLive(false);
  current = socket;
  return () => {
    held.consumers -= 1;
    if (held.consumers > 0) return;
    held.stop();
    watched.delete(socket);
    // With no one listening, nothing would notice the connection dropping.
    if (current === socket) { current = null; dropped(); }
  };
}

export function useInboxCount() {
  const { data: live } = useSWR<boolean>(SOCKET_LIVE_KEY, null);
  const { data, error, mutate } = useSWR<InboxCounts | null>(
    INBOX_COUNT_KEY,
    fetchCount,
    { refreshInterval: live === true ? LIVE_FALLBACK_MS : DOWN_FALLBACK_MS, revalidateOnFocus: true },
  );
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    return watch(getSocket(token));
  }, []);
  const count = data?.unseen ?? 0;
  // The last counts that loaded stand through a failed poll: only with none held is the count unknown (round 3, point 5).
  const known = Boolean(data);
  const settledRead = data !== undefined || Boolean(error);
  const open = data ? data.open : null;
  return {
    count,
    hasUnread: count > 0,
    known,
    /** Open items in the Needs you lane (what Notifications lists there); null while not known. */
    open,
    /** No count is held and none could be read (not merely still loading). */
    failed: settledRead && !data,
    /** The open count is not known and will not be until a read works: failed, or the answer left it out. */
    openFailed: settledRead && open === null,
    /** Refused because the workspace is paused, with no earlier count held. */
    paused: settledRead && open === null && isPausedLoadError(error),
    /** Reads the count again. */
    retry: () => { void mutate(); },
  };
}
