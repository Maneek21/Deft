/**
 * A chat the person is reading is marked read as messages arrive, not only
 * when it is opened. The API checks the read marker just before a delayed
 * phone alert leaves, so a message read here is not pushed to the phone too.
 *
 * "Reading" means all three: the page is visible, it has focus, and the
 * person touched it (pointer, key, wheel or touch) within the last minute.
 * A tab in the background, a window behind another app, or a laptop left open
 * on a channel while its owner is in a meeting reads nothing: those messages
 * stay unread, the phone alert still goes, and the chat is marked read when
 * the person is back (their first interaction, or the page regaining focus
 * right after one).
 *
 * Only the person counts, not the page moving by itself: the chat scrolling
 * a new message into view fires `scroll`, which is not listened to (a person
 * scrolls with the wheel, keys, touch or the scrollbar, which are), and a
 * pointer event counts only when the pointer really moved.
 *
 * Each mark says how far the person read: the newest message that arrived on
 * their screen. The API reads up to that message and no further, so a message
 * that reached the server but not yet the screen stays unread.
 */

export const ACTIVE_WINDOW_MS = 60_000;

export type ReadablePage = { visibilityState: string; hasFocus(): boolean };

export function pageIsBeingRead(page: ReadablePage, lastActivityAt: number, now: number): boolean {
  return page.visibilityState === 'visible' && page.hasFocus() && now - lastActivityAt <= ACTIVE_WINDOW_MS;
}

type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

/** The interactions that show a person is at the page. `scroll` is left out on purpose: the page scrolls itself. */
export const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove'] as const;

export type ActivityEvent = { type: string; isTrusted: boolean; screenX?: number; screenY?: number };

/**
 * Whether an event is the person doing something. Events made by script never
 * count; a pointermove counts only when the pointer is somewhere new (content
 * moving under a still mouse can report a move at the same place).
 */
export function createActivityFilter() {
  let last: { x: number | undefined; y: number | undefined } | null = null;
  return (event: ActivityEvent): boolean => {
    if (!event.isTrusted) return false;
    if (event.type !== 'pointermove') return true;
    const moved = last !== null && (event.screenX !== last.x || event.screenY !== last.y);
    last = { x: event.screenX, y: event.screenY };
    return moved;
  };
}

/**
 * Marks chats read as messages arrive, at most once a second per chat: the
 * first arrival marks at once and a burst ends with one more mark. An arrival
 * while the person is not reading, or for a chat no longer open, is kept until
 * they are back on that chat.
 *
 * `open()` is the chat on screen now; `mark(key, through)` reads `key` up to
 * the message `through`.
 */
export function createLiveReader(
  mark: (key: string, through: string) => void,
  page: () => ReadablePage,
  open: () => string | null,
  {
    waitMs = 1000,
    now = () => Date.now(),
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as never) },
  }: { waitMs?: number; now?: () => number; timers?: Timers } = {},
) {
  const waiting = new Map<string, { handle: unknown; again: boolean }>();
  const missed = new Set<string>();
  // The newest message per chat by time. Times reach the browser to the
  // millisecond, so messages in the same millisecond are all kept and all
  // read up to (the server keeps whichever is really last).
  const newest = new Map<string, { ids: string[]; at: number }>();
  // Opening the page is an interaction.
  let lastActivityAt = now();
  const readingNow = (key: string) => open() === key && pageIsBeingRead(page(), lastActivityAt, now());

  function markNow(key: string) {
    const throughs = newest.get(key)?.ids;
    if (!throughs || throughs.length === 0) return;
    for (const through of throughs) mark(key, through);
    const entry = {
      again: false,
      handle: timers.setTimeout(() => {
        waiting.delete(key);
        if (!entry.again) return;
        // Never on behalf of a person who has gone, gone idle or moved to another chat.
        if (readingNow(key)) markNow(key);
        else missed.add(key);
      }, waitMs),
    };
    waiting.set(key, entry);
  }

  function request(key: string) {
    const entry = waiting.get(key);
    if (entry) entry.again = true;
    else markNow(key);
  }

  function returned() {
    const key = open();
    if (!key || !missed.has(key) || !readingNow(key)) return;
    missed.delete(key);
    request(key);
  }

  return {
    /**
     * A message arrived in the chat `key`, which was open on screen. An older
     * one announced late (a catch-up read that started before a live message
     * came) never replaces a newer one already known.
     */
    arrived(key: string, messageId: string, createdAt?: string | null) {
      const at = Date.parse(createdAt ?? '');
      const known = newest.get(key);
      if (known && Number.isFinite(at) && Number.isFinite(known.at)) {
        if (at === known.at) { if (!known.ids.includes(messageId)) known.ids.push(messageId); }
        else if (at > known.at) newest.set(key, { ids: [messageId], at });
      } else newest.set(key, { ids: [messageId], at });
      if (readingNow(key)) request(key);
      else missed.add(key);
    },
    /** The person touched the page: they are reading, and what arrived while they were away is read now. */
    interacted() {
      lastActivityAt = now();
      returned();
    },
    /** The page became visible or regained focus. */
    returned,
    dispose() {
      for (const entry of waiting.values()) timers.clearTimeout(entry.handle);
      waiting.clear();
      missed.clear();
      newest.clear();
    },
  };
}

/**
 * Messages put on screen without a `message:new` event (the history read
 * again after a reconnect) are announced with this window event, so the live
 * reader knows how far the screen goes; the same activity and open-chat checks
 * apply to them.
 */
export const CHAT_SHOWN_EVENT = 'deft:chat-shown';
export type ChatShown = { kind: 'room' | 'thread'; key: string; messageId: string; createdAt?: string };

/** The newest message in a list just put on screen (top-level only for a room), or null. */
export function newestShown(list: ReadonlyArray<{ id: string; created_at?: string | null; parent_id?: string | null }>, { replies = false } = {}): { id: string; createdAt: string } | null {
  let newest: { id: string; at: number; createdAt: string } | null = null;
  for (const message of list) {
    if (!replies && message.parent_id) continue;
    const at = Date.parse(message.created_at ?? '');
    if (!Number.isFinite(at)) continue;
    if (newest === null || at >= newest.at) newest = { id: message.id, at, createdAt: message.created_at as string };
  }
  return newest ? { id: newest.id, createdAt: newest.createdAt } : null;
}

export function announceShown(target: Pick<EventTarget, 'dispatchEvent'>, shown: ChatShown) {
  target.dispatchEvent(new CustomEvent(CHAT_SHOWN_EVENT, { detail: shown }));
}

/** The shown message for this reader, if the announcement is about a chat of its kind. */
export function shownFor(event: Event, kind: ChatShown['kind']): ChatShown | null {
  const detail = (event as CustomEvent<ChatShown | undefined>).detail;
  return detail && detail.kind === kind && typeof detail.key === 'string' && typeof detail.messageId === 'string' ? detail : null;
}

/**
 * A room's messages are on screen only while its message list is: the room
 * view is mounted and on its Chat tab. The Docs tab hides the list without
 * leaving /chat, and some /chat views show no room at all (a public preview,
 * a lost-access notice) while a room is still the active one. The live reader
 * reads only a room whose list is shown; what arrives while it is not waits,
 * and is read when the list is back (this event) and the person is at it.
 */
export const CHAT_LIST_SHOWN_EVENT = 'deft:chat-list-shown';
const roomsWithListShown = new Set<string>();

export function setRoomListShown(target: Pick<EventTarget, 'dispatchEvent'>, spaceId: string, shown: boolean) {
  if (!shown) { roomsWithListShown.delete(spaceId); return; }
  if (roomsWithListShown.has(spaceId)) return;
  roomsWithListShown.add(spaceId);
  target.dispatchEvent(new CustomEvent(CHAT_LIST_SHOWN_EVENT, { detail: { spaceId } }));
}

export function roomListShown(spaceId: string): boolean {
  return roomsWithListShown.has(spaceId);
}
