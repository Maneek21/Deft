/**
 * A person can lose a space while it is on their screen: a room admin removes
 * them, they leave it from another tab, or the room is archived. The server
 * then says so over the person's own realtime channel (`space:access_lost`,
 * or `space:deleted` for an archive), with the space id only. The screen
 * drops the space from its lists and caches and, when the space is open,
 * leaves it with {@link NO_ROOM_ACCESS_MESSAGE} instead of showing old content.
 */

import { sessionSWRPath, sessionSWRScope } from './session-cache';
import { onSessionEnd } from './session-local-data';

export const SPACE_ACCESS_LOST_EVENT = 'space:access_lost';
export const SPACE_ARCHIVED_EVENT = 'space:deleted';
export const NO_ROOM_ACCESS_MESSAGE = 'You no longer have access to this room';

export type SpaceAccessLossReason = 'removed' | 'archived';

type Listener = (data: unknown) => void;
type SocketLike = {
  on(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
};

/**
 * Calls `onLost` with the space id for each access-lost or archive event;
 * returns the unsubscribe. Malformed events are ignored.
 */
export function onSpaceAccessLost(
  socket: SocketLike,
  onLost: (spaceId: string, reason: SpaceAccessLossReason) => void,
): () => void {
  const removed: Listener = (data) => {
    const id = (data as { space_id?: unknown } | null)?.space_id;
    if (typeof id === 'string' && id) onLost(id, 'removed');
  };
  const archived: Listener = (data) => {
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id) onLost(id, 'archived');
  };
  socket.on(SPACE_ACCESS_LOST_EVENT, removed);
  socket.on(SPACE_ARCHIVED_EVENT, archived);
  return () => {
    socket.off(SPACE_ACCESS_LOST_EVENT, removed);
    socket.off(SPACE_ARCHIVED_EVENT, archived);
  };
}

export type ChatSpacesState<S extends { id: string }, T extends { space_id?: string } | null> = {
  spaces: S[];
  activeSpaceId: string | null;
  unreadCounts: Map<string, number>;
  mentionCounts: Map<string, number>;
  threadMessage: T;
};

export function dropSpaceFromList<S extends { id: string }>(spaces: S[], spaceId: string): S[] {
  return spaces.some((space) => space.id === spaceId) ? spaces.filter((space) => space.id !== spaceId) : spaces;
}

export function dropSpaceCount(counts: Map<string, number>, spaceId: string): Map<string, number> {
  if (!counts.has(spaceId)) return counts;
  const next = new Map(counts);
  next.delete(spaceId);
  return next;
}

export function dropActiveSpace(activeSpaceId: string | null, spaceId: string): string | null {
  return activeSpaceId === spaceId ? null : activeSpaceId;
}

/**
 * The open thread, unless it belongs to the lost space. A thread with no
 * recorded space is assumed to belong to the space that was open, so it is
 * dropped when that space is the lost one.
 */
export function dropSpaceThread<T extends { space_id?: string } | null>(threadMessage: T, spaceId: string, lostSpaceWasOpen = false): T | null {
  if (!threadMessage) return threadMessage;
  if (threadMessage.space_id === spaceId) return null;
  return !threadMessage.space_id && lostSpaceWasOpen ? null : threadMessage;
}

/** The chat state with every trace of `spaceId` removed. */
export function withoutSpace<S extends { id: string }, T extends { space_id?: string } | null>(
  state: ChatSpacesState<S, T>,
  spaceId: string,
): ChatSpacesState<S, T | null> {
  return {
    spaces: dropSpaceFromList(state.spaces, spaceId),
    activeSpaceId: dropActiveSpace(state.activeSpaceId, spaceId),
    unreadCounts: dropSpaceCount(state.unreadCounts, spaceId),
    mentionCounts: dropSpaceCount(state.mentionCounts, spaceId),
    threadMessage: dropSpaceThread(state.threadMessage, spaceId, state.activeSpaceId === spaceId),
  };
}

/**
 * Remembers which spaces this screen lost and when, so a space-list read that
 * started before a loss cannot bring the space back. A re-add (or a list read
 * that started after the loss and still lists the space) forgets the loss.
 */
export class LostSpaceLedger {
  private clock = 0;
  private readonly lostAt = new Map<string, number>();

  /** Taken when a list read starts; pass it to {@link filterRead}. */
  mark(): number {
    return this.clock;
  }

  lose(spaceId: string): void {
    this.clock += 1;
    this.lostAt.set(spaceId, this.clock);
  }

  regain(spaceId: string): void {
    this.lostAt.delete(spaceId);
  }

  isLost(spaceId: string): boolean {
    return this.lostAt.has(spaceId);
  }

  /** The spaces of a list read started at `mark`, without those lost after it started. */
  filterRead<S extends { id: string }>(spaces: S[], mark: number): S[] {
    return spaces.filter((space) => {
      const lostAt = this.lostAt.get(space.id);
      if (lostAt === undefined) return true;
      if (lostAt > mark) return false;
      // The read started after the loss and the server still lists it: re-added.
      this.lostAt.delete(space.id);
      return true;
    });
  }
}

/**
 * A chat list read through the layout's loss record (B4 fix round 2): marked
 * before `read` starts and filtered when it answers, so a space lost while it
 * was in flight stays gone, as in the layout's own list read. Without a
 * record (no layout above), the answer is kept as it is.
 */
export async function readSpaceListThroughLedger<S extends { id: string }>(
  ledger: Pick<LostSpaceLedger, 'mark' | 'filterRead'> | undefined,
  read: () => Promise<S[]>,
): Promise<S[]> {
  const mark = ledger?.mark() ?? 0;
  const spaces = await read();
  return ledger && Array.isArray(spaces) ? ledger.filterRead(spaces, mark) : spaces;
}

/**
 * After a re-add of the room this screen left, what to do once a space list
 * is in: wait for a list that includes the room, then reopen it only if the
 * screen still shows that room's no-access notice.
 */
export function readdReopen(
  pendingSpaceId: string | null,
  listedSpaceIds: readonly string[],
  noticeSpaceId: string | null,
): 'none' | 'wait' | 'reopen' | 'drop' {
  if (!pendingSpaceId) return 'none';
  if (!listedSpaceIds.includes(pendingSpaceId)) return 'wait';
  return noticeSpaceId === pendingSpaceId ? 'reopen' : 'drop';
}

/** Whether the chat screen currently shows `spaceId` (named in the URL, or the active space when none is). */
export function isSpaceOpen(pathname: string, search: string, activeSpaceId: string | null, spaceId: string): boolean {
  if (!pathname.startsWith('/chat')) return false;
  const urlSpaceId = new URLSearchParams(search).get('space');
  return urlSpaceId ? urlSpaceId === spaceId : activeSpaceId === spaceId;
}

/**
 * Whether the screen must leave the lost space. A workspace member who leaves
 * a public room may still read it read-only, so that room turns into the
 * preview (fetched afresh, with its own access check) instead.
 */
export function mustLeaveLostSpace(
  reason: SpaceAccessLossReason,
  lostSpace: { type?: string | null } | undefined,
  canBrowsePublic: boolean,
): boolean {
  if (reason === 'archived') return true;
  return !(lostSpace?.type === 'public' && canBrowsePublic);
}

/**
 * Whether a cached SWR key is a session-scoped list of the person's chats
 * (`spacesKey`, `/api/spaces`), such as the Inbox's chat names (B4). A lost
 * space is dropped from it at once, as from the layout's own list.
 */
export function isScopedSpaceListKey(key: unknown): boolean {
  return sessionSWRScope(key) !== null && sessionSWRPath(key as string) === '/api/spaces';
}

/** Whether a cached SWR key holds content of `spaceId`. */
export function isSpaceCacheKey(key: unknown, spaceId: string): boolean {
  if (typeof key !== 'string' || !spaceId) return false;
  const encoded = encodeURIComponent(spaceId);
  return [spaceId, encoded].some((id) =>
    key.includes(`space_id=${id}&`)
    || key.endsWith(`space_id=${id}`)
    || key.includes(`/api/spaces/${id}/`)
    || key.endsWith(`/api/spaces/${id}`)
    || key.includes(`/api/messages/${id}?`)
    || key.endsWith(`/api/messages/${id}`));
}

/**
 * Whether the chat page shows the no-access notice: the URL names the lost
 * space, or names none after the screen left it.
 */
export function showsNoAccessNotice(urlSpaceId: string | null, lostSpaceId: string | null): boolean {
  return !!lostSpaceId && (!urlSpaceId || urlSpaceId === lostSpaceId);
}

/** The rooms this tab asked to leave, until a refusal, until the chat page shows the room no more, or until the person is in it again: losing one is no surprise, so another room opens and no notice is shown. */
const leaving = new Set<string>();
onSessionEnd(() => leaving.clear());
export const leavingRoom = {
  begin: (spaceId: string) => { leaving.add(spaceId); },
  end: (spaceId: string) => { leaving.delete(spaceId); },
  has: (spaceId: string) => leaving.has(spaceId),
};

/** The address of the room that opens after one was left: the general one, or else the first in the list. */
export function addressAfterLeaving(spaces: ReadonlyArray<{ id: string; is_default?: boolean }>, spaceId: string): string {
  const others = spaces.filter((space) => space.id !== spaceId);
  const next = others.find((space) => space.is_default) ?? others[0];
  return next ? `/chat?space=${encodeURIComponent(next.id)}` : '/chat';
}
