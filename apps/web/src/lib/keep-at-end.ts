/**
 * Keeps a conversation at its newest message (170).
 *
 * The list used to go to its end once, when the messages arrived. A card, picture or preview that came a moment later
 * pushed the newest message out of view. Now the list stays at its end while things load, until the person scrolls
 * away or presses something in it. It stays there again once they are back at the end, or are sent there.
 *
 * A message can be held in its place the same way: the one a link names, or the one being read while older ones come in
 * above it. It stands still while things load around it, until the person scrolls, presses something or goes to the end.
 */
export type ScrollingList = { scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number };

/** Less than this from the end is the end: browsers round. */
const AT_END = 2;

export function createEndKeeper(list: () => ScrollingList | null) {
  let staying = false;
  let lastTop = 0;
  let lastHeight = 0;
  /** What is held: where it stands now, measured from the list's top (null once it is gone), and where it stood. */
  let held: { place: () => number | null; at: number } | null = null;
  const away = (shown: ScrollingList) => shown.scrollHeight - shown.scrollTop - shown.clientHeight;

  /** The list, or what it holds, changed size. Says how far the end is now; null while the list is not shown. */
  const resized = (): number | null => {
    const shown = list();
    if (!shown || shown.clientHeight === 0) return null;
    if (held) {
      const now = held.place();
      if (now === null) held = null;
      else if (Math.abs(now - held.at) >= 1) shown.scrollTop += now - held.at;
    } else if (staying && away(shown) > 0) shown.scrollTop = shown.scrollHeight;
    lastTop = shown.scrollTop;
    lastHeight = shown.scrollHeight;
    return away(shown);
  };

  return {
    /** A conversation opens: at its end, or at the one message a link names. */
    open(atEnd: boolean) { held = null; staying = atEnd; resized(); },
    /** Sent to the end: "Jump to latest", a new message, the person's own message. */
    toEnd() { held = null; staying = true; },
    /** The person pressed something in the list. What opens there opens in place. */
    pressed() { held = null; staying = false; },
    /** Keeps something where it stands now, however much loads around it. */
    hold(place: () => number | null) {
      const at = place();
      held = at === null ? null : { place, at };
      if (held) staying = false;
      lastHeight = list()?.scrollHeight ?? 0;
    },
    /** The person's own scrolling: nothing is held against it. */
    wheeled() { held = null; },
    /** Whether the person is at the end, also when they pressed something there. */
    atEnd(): boolean {
      const shown = list();
      return staying || (!!shown && shown.clientHeight > 0 && away(shown) <= AT_END);
    },
    /** The list scrolled. Only going up is leaving: a smooth scroll to the end is still on its way there. */
    scrolled(): number | null {
      const shown = list();
      if (!shown || shown.clientHeight === 0) return null;
      const left = away(shown);
      // Nothing changed size and it stands elsewhere: the person scrolled, by the bar or the keyboard.
      if (held && shown.scrollHeight === lastHeight) {
        const now = held.place();
        if (now === null || Math.abs(now - held.at) > AT_END) held = null;
      }
      if (left <= AT_END) staying = true;
      else if (shown.scrollTop < lastTop - 1) staying = false;
      lastTop = shown.scrollTop;
      return left;
    },
    resized,
    get staying() { return staying; },
  };
}
