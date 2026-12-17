/**
 * Keeps a conversation at its newest message (170).
 *
 * The list used to go to its end once, when the messages arrived. A card, picture or preview that came a moment later
 * pushed the newest message out of view. Now the list stays at its end while things load, until the person scrolls
 * away or presses something in it. It stays there again once they are back at the end, or are sent there.
 */
export type ScrollingList = { scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number };

/** Less than this from the end is the end: browsers round. */
const AT_END = 2;

export function createEndKeeper(list: () => ScrollingList | null) {
  let staying = false;
  let lastTop = 0;
  const away = (shown: ScrollingList) => shown.scrollHeight - shown.scrollTop - shown.clientHeight;

  /** The list, or what it holds, changed size. Says how far the end is now; null while the list is not shown. */
  const resized = (): number | null => {
    const shown = list();
    if (!shown || shown.clientHeight === 0) return null;
    if (staying && away(shown) > 0) shown.scrollTop = shown.scrollHeight;
    lastTop = shown.scrollTop;
    return away(shown);
  };

  return {
    /** A conversation opens: at its end, or at the one message a link names. */
    open(atEnd: boolean) { staying = atEnd; resized(); },
    /** Sent to the end: "Jump to latest", a new message, the person's own message. */
    toEnd() { staying = true; },
    /** The person pressed something in the list. What opens there opens in place. */
    pressed() { staying = false; },
    /** The list scrolled. Only going up is leaving: a smooth scroll to the end is still on its way there. */
    scrolled(): number | null {
      const shown = list();
      if (!shown || shown.clientHeight === 0) return null;
      const left = away(shown);
      if (left <= AT_END) staying = true;
      else if (shown.scrollTop < lastTop - 1) staying = false;
      lastTop = shown.scrollTop;
      return left;
    },
    resized,
    get staying() { return staying; },
  };
}
