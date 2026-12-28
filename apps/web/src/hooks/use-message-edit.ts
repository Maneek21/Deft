import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import { isBlankHtml } from '@deft/shared/rich-text';
import { tryChatWrite } from '@/lib/chat-write';
import { draftSession } from '@/lib/composer-text';
import { canOpen } from '@/lib/room-outbox';
import { onSessionEnd } from '@/lib/session-local-data';
import { onUnsavedAsked } from '@/lib/unsaved-changes';

type Place = { spaceId: string; threadId?: string };
/** `gone`: the message is not there any more, for this person. */
type Answer = { done: boolean; said: string | null; gone: boolean };
/** `known`: what the message said when the edit began, or what was saved for it since, and then all else it is known to have said. */
type Edit = Readonly<{ id: string; content: string; known: readonly string[]; error: string | null; gone: boolean; openedIn: Place }>;
/** `cancelled`: with Escape, so its answer is of no interest any more. */
type Save = { words: string; answer: Promise<Answer>; cancelled: boolean };

const NOT_SAVED = 'Your edit was not saved. Try again.';
const STILL_OPEN = 'Your edit was not saved. It is still open where you left it.';
const MESSAGE_GONE = 'Your edit was not saved. The message is no longer there.';
const EARLIER_NOT_SAVED = 'Your edit to the earlier message was not saved.';
const EARLIER_WAITS = 'Your edit to the earlier message is not saved. Edit that message again to go on with it.';

// All in memory, for one session. A message has one edit, wherever its box is, was or will be again.
const edits = new Map<string, Edit>();
/** The message each box shows, also while its thread or the chat page is closed. */
const boxes = new Map<string, string>();
/** The page shows one edit for all its rooms, and a thread its own. */
const boxOf = ({ threadId }: Place) => (threadId ? `thread:${threadId}` : 'room');
/** The last save of a message, for as long as it is on its way. The next one waits for it. */
const saves = new Map<string, Save>();
/** Saves that wait for an earlier one: the browser can't finish them once the page is gone. */
const waiting = new Set<object>();
/** The last words sent for a message. The live word of them can come after its next edit began. */
const sentLast = new Map<string, string>();
/** The places on the screen. */
const screens = new Set<{ box: string; here: { current: Place } }>();

const watchers = new Set<() => void>();
const watch = (changed: () => void) => { watchers.add(changed); return () => { watchers.delete(changed); }; };
const redraw = () => { for (const changed of watchers) changed(); };
const change = (id: string, to: Partial<Edit>) => {
  const edit = edits.get(id);
  if (edit) edits.set(id, { ...edit, ...to });
  redraw();
};
const forget = (id: string) => {
  edits.delete(id);
  for (const [box, shown] of boxes) if (shown === id) boxes.delete(box);
  redraw();
};
const shownIn = (box: string) => edits.get(boxes.get(box) ?? '');
/** The save the person waits for. */
const coming = (id: string) => { const save = saves.get(id); return save?.cancelled ? undefined : save; };
/** Whether it has words that are neither saved nor on their way. What failed is not, also when it is what the message said before. */
const typed = ({ id, content, known, error }: Edit) => content !== (coming(id)?.words ?? known[0]) || (error !== null && content === sentLast.get(id));
/** Whether an edit goes on once its box shows another one, or its place is closed. If not, it is over. */
const keeps = (edit: Edit) => {
  const wanted = !edit.gone && (typed(edit) || coming(edit.id) !== undefined);
  if (!wanted) edits.delete(edit.id);
  return wanted;
};
const onScreen = (box: string | undefined, spaceId?: string) => [...screens].some((screen) => screen.box === box && (!spaceId || screen.here.current.spaceId === spaceId));

/** Sends the words after the save of that message that is on its way (`earlier`), or the older ones could arrive last. */
function send(id: string, content: string, earlier?: Promise<Answer>): Promise<Answer> {
  const session = draftSession();
  // Also when the room is left before the answer.
  const over = onUnsavedAsked(() => (session === draftSession() ? [{ kind: 'edit' }] : []));
  const turn = {};
  let gone = false;
  if (earlier) waiting.add(turn);
  return tryChatWrite(async () => {
    if (earlier) await earlier.finally(() => waiting.delete(turn));
    if (session !== draftSession()) throw new Error('The session has ended');
    const response = await api.patch(`/api/messages/${id}`, { content });
    gone = response.status === 404;
    return response;
  }).finally(over).then((answer) => ({ ...answer, gone }));
}

/** What the answer to a save means for the edit of that message, wherever it is now. True once the edit is over. */
function settle(id: string, save: Save, answer: Answer, say: (message: string) => void): boolean {
  // A later save says for itself how it went, and after the end of the session there is nobody to tell.
  const edit = edits.get(id);
  if (saves.get(id) !== save) {
    // But the message has these words now, also when the later save fails. An edit begun anew since does not know them.
    if (edit?.known.includes(save.words) && answer.done && !save.cancelled) change(id, { known: [save.words, ...edit.known] });
    return false;
  }
  saves.delete(id);
  if (!edit || (save.cancelled && !answer.done)) return false;
  if (answer.done) {
    if (!save.cancelled && edit.content === save.words) { forget(id); return true; }
    // It goes on with what was typed after the save began, or with the words it began anew with.
    if (!save.cancelled) change(id, { known: [save.words, ...edit.known], error: null });
    return false;
  }
  const box = [...boxes].find(([, shown]) => shown === id)?.[0];
  const seen = onScreen(box, edit.openedIn.spaceId);
  if (answer.gone && !seen) {
    forget(id);
    say(box ? MESSAGE_GONE : EARLIER_NOT_SAVED);
    return false;
  }
  change(id, { error: answer.said ?? NOT_SAVED, gone: answer.gone });
  if (!seen) say(box ? STILL_OPEN : EARLIER_WAITS);
  return false;
}

/**
 * For as long as the words are kept and the person can get back to them. A thread that is open stays open when its first
 * message is deleted, and an edit in it can still be saved.
 */
const anyFailed = () => [...edits.values()].some(({ id, error, gone, openedIn }) => error && !gone
  && canOpen(openedIn.spaceId, onScreen(boxOf(openedIn)) ? null : openedIn.threadId, id));
onSessionEnd(() => { for (const held of [edits, boxes, saves, waiting, sentLast]) held.clear(); redraw(); });
onUnsavedAsked(() => (anyFailed() ? [{ kind: 'edit' }] : []));
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    if (!anyFailed() && waiting.size === 0) return;
    event.preventDefault();
    event.returnValue = '';
  });
}

/**
 * The one message being edited in a room or a thread, its text, and saving it. `offerDelete` is asked instead of saving a
 * message with nothing left in it. `spaceId` and `threadId`: where the person is now. An edit waits in the place it was
 * opened in while they are in another one, also when the thread or the page is closed meanwhile.
 */
export function useMessageEdit(sayFailed: (message: string) => void, offerDelete: (id: string) => void, spaceId: string, threadId?: string) {
  const here = useRef<Place>({ spaceId, threadId });
  here.current = { spaceId, threadId };
  const say = useRef(sayFailed);
  say.current = sayFailed;
  const box = boxOf(here.current);
  const edit = useSyncExternalStore(watch, () => shownIn(box), () => undefined);

  useEffect(() => {
    const screen = { box, here };
    screens.add(screen);
    return () => {
      screens.delete(screen);
      const left = shownIn(box);
      if (left && !onScreen(box, left.openedIn.spaceId) && !keeps(left)) forget(left.id);
    };
  }, [box, spaceId]);

  /** Begins with the message's words, or goes on with the edit of that message that waits, or is open already. */
  const startEdit = useCallback((id: string, words: string) => {
    const place = here.current, was = shownIn(boxOf(place));
    if (id === was?.id) return;
    if (was && keeps(was) && typed(was)) say.current(EARLIER_WAITS);
    boxes.set(boxOf(place), id);
    const sent = sentLast.get(id);
    if (!edits.has(id)) edits.set(id, { id, content: words, known: sent === undefined ? [words] : [words, sent], error: null, gone: false, openedIn: place });
    change(id, { openedIn: place });
  }, []);
  const closeEdit = useCallback(() => {
    const open = shownIn(boxOf(here.current));
    if (!open) return;
    const save = saves.get(open.id);
    if (save) save.cancelled = true;
    forget(open.id);
  }, []);
  /** The message was deleted. Its edit is gone with it, and so are those that wait in its thread. */
  const endEditOf = useCallback((id: string) => {
    forget(id);
    if (!onScreen(boxOf({ spaceId: '', threadId: id }))) for (const waits of [...edits.values()]) if (waits.openedIn.threadId === id) forget(waits.id);
  }, []);
  const setEditContent = useCallback((content: string) => {
    const open = shownIn(boxOf(here.current));
    if (open) change(open.id, { content });
  }, []);

  /** True once it is saved, and its box, still before the person, is closed. */
  const saveEdit = async (id: string, hasFiles: boolean): Promise<boolean> => {
    const open = edits.get(id);
    if (!open) return false;
    const { content, known } = open;
    if (!hasFiles && isBlankHtml(content)) { offerDelete(id); return false; }
    if (!content.trim()) return false;
    // Pressed twice, or these words were sent before its box showed another message for a while.
    if (coming(id)?.words === content) return false;
    const earlier = saves.get(id);
    // The same words are on their way already, sent from a box that was closed since.
    const save = { words: content, answer: earlier?.words === content ? earlier.answer : send(id, content, earlier?.answer), cancelled: false };
    saves.set(id, save);
    sentLast.set(id, content);
    change(id, { error: null, gone: false, known: [...known, content] });
    const answer = await save.answer;
    // The person can be in another room or thread by now, where another edit waits.
    const shown = shownIn(boxOf(here.current))?.id === id && here.current.spaceId === open.openedIn.spaceId;
    return settle(id, save, answer, (message) => say.current(message)) && shown;
  };

  /** Whether the message has words now that this page doesn't know, for instance from the person's phone. */
  const changedMeanwhile = (words: string) => edit !== undefined && words !== edit.content && !edit.known.includes(words);

  return { editingId: edit?.id ?? null, changedMeanwhile, startEdit, closeEdit, endEditOf, editContent: edit?.content ?? '', setEditContent, editError: edit?.error ?? null, saveEdit };
}
