/**
 * The last shown messages of the rooms opened most recently, so a room opened again shows them at once while its
 * history is read. In memory only, for one session at a time: gone with the tab, when the session ends or another one
 * takes over, and per room when the person leaves it or their access to it ends (lib/space-access.ts, a refused read, or a
 * list of their rooms without it).
 */
import { HISTORY_PAGE_SIZE } from './chat-history-merge';
import { onSessionEnd } from './session-local-data';

export const KEPT_ROOMS = 8;

type Row = { id: string; space_id?: string };

let owner: string | null = null;
/** Oldest first; a room opened or kept again moves to the end. */
const rooms = new Map<string, readonly Row[]>();
// Each room visited. Moved on when it is forgotten or the session ends, so a visit that began before keeps nothing after it.
const forgotten = new Map<string, number>();
let sessions = 0;

export function forgetAllRoomHistory(): void {
  sessions += 1;
  owner = null;
  rooms.clear();
  forgotten.clear();
}

/** The person can no longer read this room. */
export function forgetRoomHistory(spaceId: string): void {
  rooms.delete(spaceId);
  forgotten.set(spaceId, (forgotten.get(spaceId) ?? 0) + 1);
}

/** A list of the person's rooms came: any other room is not theirs (any more), also if nothing said so. */
export function forgetUnlistedRooms(listed: ReadonlySet<string>): void {
  for (const spaceId of [...forgotten.keys()]) if (!listed.has(spaceId)) forgetRoomHistory(spaceId);
}

onSessionEnd(forgetAllRoomHistory);

/** One visit to a room: what was kept of it, and a way to keep its messages when the visit ends. */
export function visitRoomHistory<T extends Row>(scope: string | null, spaceId: string): { kept: T[]; keep: (messages: readonly T[]) => void } {
  if (!scope) return { kept: [], keep: () => {} };
  if (owner !== scope) {
    forgetAllRoomHistory();
    owner = scope;
  }
  const session = sessions;
  const times = forgotten.get(spaceId) ?? 0;
  forgotten.set(spaceId, times);
  const kept = rooms.get(spaceId);
  if (kept) {
    rooms.delete(spaceId);
    rooms.set(spaceId, kept);
  }
  return {
    kept: [...(kept ?? [])] as T[],
    keep(messages) {
      if (session !== sessions || forgotten.get(spaceId) !== times) return;
      rooms.delete(spaceId);
      const own = messages.filter((message) => message.space_id === spaceId).slice(-HISTORY_PAGE_SIZE);
      if (own.length > 0) rooms.set(spaceId, own);
      while (rooms.size > KEPT_ROOMS) rooms.delete(rooms.keys().next().value!);
    },
  };
}
