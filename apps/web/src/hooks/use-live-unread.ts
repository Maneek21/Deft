import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { spreadDelay } from '@/lib/connection-return';
import { rememberRecent } from '@/lib/notification-toast';

/**
 * Unread numbers that follow new messages in every room this person is in.
 *
 * The server tells each member of a room about a new top-level message with
 * `message:unread` (ids only, apps/api/src/lib/unread-signal.ts). The room on
 * screen sends its own `message:new` as well; a message counts once, whichever
 * comes first. What is counted here is a guess on top of the server's last
 * answer, so the spaces and their numbers are read again when the guess can be
 * wrong: after every connection, for a room this page does not know yet, and
 * when a message came while an answer was on its way.
 */

export type ArrivedMessage = {
  id?: string;
  space_id?: string;
  user_id?: string;
  parent_id?: string | null;
  has_mention?: boolean;
  metadata?: unknown;
};
type UnreadSignal = Omit<ArrivedMessage, 'id' | 'metadata'> & { message_id?: string };
type Counts = Map<string, number>;
type Listener = (data: any) => void;
type SocketLike = { on(event: string, listener: Listener): unknown; off(event: string, listener: Listener): unknown };

type Target = {
  knows: (spaceId: string) => boolean;
  /** The number shown at a room. */
  shown: (spaceId: string) => number;
  /** Whether its room is the one being looked at. */
  onScreen: (spaceId: string) => boolean;
  /** Counts made here are newer than a server answer asked for before them. */
  bump: (spaceId: string) => void;
  setUnread: Dispatch<SetStateAction<Counts>>;
  setMentions: Dispatch<SetStateAction<Counts>>;
};

const REMEMBERED_MESSAGES = 1_000;
/** A message told of this soon after an answer may be in that answer already. */
const ANSWER_OVERLAP_MS = 500;
const RECOUNT_FIRST_MS = 1_000;
/** Rooms read elsewhere, made or renamed: those that come together are read once. */
const ROOMS_CHANGED_MS = 200;
const RECOUNT_MAX_MS = 60_000;

const plusOne = (spaceId: string) => (counts: Counts) => new Map(counts).set(spaceId, (counts.get(spaceId) ?? 0) + 1);

export function createLiveUnread(target: Target) {
  const seen = new Set<string>();
  // Counted from an event that does not say whether it names this person.
  const mentionUnknown = new Set<string>();
  let read: (() => Promise<unknown>) | null = null;
  let reading = 0;
  let answeredAt = -Infinity;
  let overlapped = false;
  let recounts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = Infinity;

  function readAgain(delay: number) {
    const due = Date.now() + delay;
    if (due >= dueAt) return;
    clearTimeout(timer);
    dueAt = due;
    timer = setTimeout(run, delay);
  }

  function run() {
    // Never supersedes a read under way: whoever asked for that one waits for it.
    if (reading > 0) return;
    clearTimeout(timer);
    dueAt = Infinity;
    if (read) void track(read).catch(() => undefined);
  }

  /** Every read of the spaces and their numbers goes through here. */
  async function track<T>(newRead: () => Promise<T>): Promise<T> {
    read = newRead;
    reading += 1;
    overlapped = false;
    try {
      return await newRead();
    } finally {
      reading -= 1;
      answeredAt = Date.now();
      if (reading === 0 && dueAt <= answeredAt) run();
    }
  }

  function noteOverlap() {
    if (reading > 0 || Date.now() - answeredAt < ANSWER_OVERLAP_MS) {
      overlapped = true;
      // Slower each time in a row, so a busy workspace is not read over and over.
      if (dueAt === Infinity) readAgain(Math.min(RECOUNT_MAX_MS, RECOUNT_FIRST_MS * 2 ** recounts++));
    } else if (!overlapped) recounts = 0;
  }

  return {
    track,
    /** Someone else's top-level message. `onScreen`: its room is the one being looked at. */
    arrived(message: ArrivedMessage, onScreen: boolean) {
      const { id, space_id: spaceId } = message;
      // A system note is not counted by the server either.
      if (!spaceId || (message.metadata as { kind?: unknown } | null | undefined)?.kind === 'system_note') return;
      if (id && seen.has(id)) {
        if (message.has_mention && mentionUnknown.delete(id)) target.setMentions(plusOne(spaceId));
        return;
      }
      rememberRecent(seen, id, REMEMBERED_MESSAGES);
      if (onScreen) return;
      if (!target.knows(spaceId)) {
        // A first direct message: the room and its number come from the server.
        readAgain(0);
        return;
      }
      noteOverlap();
      target.bump(spaceId);
      target.setUnread(plusOne(spaceId));
      if (message.has_mention) target.setMentions(plusOne(spaceId));
      else if (message.has_mention === undefined) rememberRecent(mentionUnknown, id, REMEMBERED_MESSAGES);
    },
    /** Hands each signal to `onMessage` in the shape of a room's own event. */
    listen(socket: SocketLike, onMessage: (message: ArrivedMessage) => void) {
      const onSignal = ({ message_id, ...rest }: UnreadSignal) => onMessage({ ...rest, id: message_id });
      // Sent once the server has put this connection on its channels: from here on nothing is missed.
      // After a loss every window comes back at about the same time.
      let again = false;
      const onLost = () => { again = true; };
      const onReady = () => readAgain(again ? spreadDelay() : 0);
      // Read in another window or on another device. Where it was read the number is gone already.
      const onRead = ({ space_id: spaceId }: { space_id?: string }) => { if (spaceId && target.shown(spaceId) > 0) readAgain(ROOMS_CHANGED_MS); };
      const onCreated = ({ id }: { id?: string }) => { if (id && !target.knows(id)) readAgain(ROOMS_CHANGED_MS); };
      // Everybody in the room hears it. Where it is on screen the new name shows soon.
      const onUpdated = ({ id }: { id?: string }) => { if (id && target.knows(id)) readAgain(ROOMS_CHANGED_MS + (target.onScreen(id) ? 0 : spreadDelay())); };
      const listeners: Array<[string, Listener]> = [['message:unread', onSignal], ['presence:init', onReady], ['disconnect', onLost], ['connect_error', onLost], ['space:read', onRead], ['space:created', onCreated], ['space:updated', onUpdated]];
      for (const [event, listener] of listeners) socket.on(event, listener);
      return () => {
        for (const [event, listener] of listeners) socket.off(event, listener);
      };
    },
    dispose() {
      clearTimeout(timer);
      dueAt = Infinity;
    },
  };
}

/** No more mentions than unread messages: a room read elsewhere has neither. */
export function withinUnread(mentions: Counts, unread: Counts): Counts {
  if ([...mentions].every(([spaceId, count]) => count <= (unread.get(spaceId) ?? 0))) return mentions;
  return new Map([...mentions].flatMap(([spaceId, count]): Array<[string, number]> => {
    const most = Math.min(count, unread.get(spaceId) ?? 0);
    return most > 0 ? [[spaceId, most]] : [];
  }));
}

export function useLiveUnread({ spaces, versions, unread, mentions, onScreen, setUnread, setMentions }: {
  spaces: RefObject<ReadonlyArray<{ id: string }>>;
  versions: RefObject<Counts>;
  unread: Counts;
  mentions: Counts;
  /** Asks refs only: the first one given stays. */
  onScreen: Target['onScreen'];
  setUnread: Target['setUnread'];
  setMentions: Target['setMentions'];
}) {
  const shown = useRef(unread);
  useEffect(() => { shown.current = unread; }, [unread]);
  const [live] = useState(() => createLiveUnread({
    knows: (spaceId) => spaces.current.some((space) => space.id === spaceId),
    shown: (spaceId) => shown.current.get(spaceId) ?? 0,
    onScreen,
    bump: (spaceId) => { versions.current.set(spaceId, (versions.current.get(spaceId) ?? 0) + 1); },
    setUnread,
    setMentions,
  }));
  useEffect(() => live.dispose, [live]);
  useEffect(() => {
    const within = withinUnread(mentions, unread);
    // Counts made since this render are left for the next one, which has both numbers.
    if (within !== mentions) setMentions((latest) => (latest === mentions ? within : latest));
  }, [unread, mentions, setMentions]);
  return live;
}
