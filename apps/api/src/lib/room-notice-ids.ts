import { createHash } from 'node:crypto';

/**
 * The names of a person's one entry for a room's plain messages
 * (lib/room-notices.ts). The entry (attention_items) and the notice behind it
 * (notifications) are one row each per person and room; what is about a single
 * message (its live notice, its browser alert) is named by the notice and the
 * message together.
 */
const ROOM_KEY = 'room:';

export const roomEntryKey = (spaceId: string): string => `${ROOM_KEY}${spaceId}`;

export function isRoomEntry(item: { dedupe_key?: string | null }): boolean {
  return Boolean(item.dedupe_key?.startsWith(ROOM_KEY));
}

/** The id of a person's notice for a room: always the same, so it is found without a search. */
export function roomNoticeId(spaceId: string, userId: string): string {
  const hex = createHash('sha256').update(`room-notice\u0000${spaceId}\u0000${userId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The id of one message's alert to one person. */
export const roomAlertId = (noticeId: string, messageId: string): string => `${noticeId}.${messageId}`;

/** The notice and the message an alert's id names; null for any other id. */
export function parseRoomAlertId(id: string): { noticeId: string; messageId: string } | null {
  const at = id.indexOf('.');
  return at > 0 && at < id.length - 1 ? { noticeId: id.slice(0, at), messageId: id.slice(at + 1) } : null;
}

/** Whether nothing on the entry was seen, taken or closed since the version a message gave it; later messages do not count. */
export function stillUnseen(item: { state: string; seen_at: Date | null; metadata: unknown }, version: number): boolean {
  const from = (item.metadata as { unseen_from?: unknown } | null)?.unseen_from;
  return item.state === 'open_unseen' && item.seen_at === null && typeof from === 'number' && version >= from;
}
