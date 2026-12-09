/**
 * A chat the person is reading is marked read as messages arrive, not only
 * when it is opened. The API checks the read marker just before a delayed
 * phone alert leaves, so a message read here is not pushed to the phone too.
 *
 * "Reading" means all three: the page is visible, it has focus, and the
 * person touched it (pointer, key, scroll or touch) within the last minute.
 * A tab in the background, a window behind another app, or a laptop left open
 * on a channel while its owner is in a meeting reads nothing: those messages
 * stay unread, the phone alert still goes, and the chat is marked read when
 * the person is back (their first interaction, or the page regaining focus
 * right after one).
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

/** The interactions that show a person is at the page. */
export const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'] as const;

/**
 * Marks chats read as messages arrive, at most once a second per chat: the
 * first arrival marks at once and a burst ends with one more mark. An arrival
 * while the person is not reading is kept until they are back.
 */
export function createLiveReader(
  mark: (key: string) => void,
  page: () => ReadablePage,
  {
    waitMs = 1000,
    now = () => Date.now(),
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as never) },
  }: { waitMs?: number; now?: () => number; timers?: Timers } = {},
) {
  const waiting = new Map<string, { handle: unknown; again: boolean }>();
  const missed = new Set<string>();
  // Opening the page is an interaction.
  let lastActivityAt = now();
  const reading = () => pageIsBeingRead(page(), lastActivityAt, now());

  function markNow(key: string) {
    mark(key);
    const entry = {
      again: false,
      handle: timers.setTimeout(() => {
        waiting.delete(key);
        if (!entry.again) return;
        // The server marks up to the moment it is asked: never on behalf of a person who has gone.
        if (reading()) markNow(key);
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

  function returned(openKey: string | null) {
    if (!openKey || !missed.has(openKey) || !reading()) return;
    missed.delete(openKey);
    request(openKey);
  }

  return {
    /** A message arrived in the chat that is open on screen. */
    arrived(key: string) {
      if (reading()) request(key);
      else missed.add(key);
    },
    /** The person touched the page: they are reading, and what arrived while they were away is read now. */
    interacted(openKey: string | null) {
      lastActivityAt = now();
      returned(openKey);
    },
    /** The page became visible or regained focus. */
    returned,
    dispose() {
      for (const entry of waiting.values()) timers.clearTimeout(entry.handle);
      waiting.clear();
      missed.clear();
    },
  };
}
