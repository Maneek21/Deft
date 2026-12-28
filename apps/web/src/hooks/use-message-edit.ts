import { useCallback, useEffect, useRef, useState } from 'react';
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
/**
 * `before`: the words the server has. `known`: what the message said when the edit began and what was sent for it from here.
 * `saving`: the answer to a save that is on its way, and `sent` its words. `gone`: it can't be saved any more.
 */
type NowEdit = Readonly<{ id: string | null; content: string; before: string; known: readonly string[]; error: string | null; saving: Promise<Answer> | null; sent: string | null; gone: boolean }>;
const NO_EDIT: NowEdit = { id: null, content: '', before: '', known: [], error: null, saving: null, sent: null, gone: false };

const NOT_SAVED = 'Your edit was not saved. Try again.';
const EARLIER_NOT_SAVED = 'Your edit to the earlier message was not saved.';
const EARLIER_WAITS = 'Your edit to the earlier message is not saved. Edit that message again to go on with it.';
/** The edit once its save was answered: over, or not saved and it says why. It goes on with what was typed after the save began. */
const answered = (edit: NowEdit, { done, said, gone }: Answer): NowEdit => {
  if (!done) return { ...edit, error: said ?? NOT_SAVED, saving: null, sent: null, gone };
  return edit.sent === null || edit.content === edit.sent ? NO_EDIT : { ...edit, before: edit.sent, error: null, saving: null, sent: null };
};
/** Edits with words that are not saved, whose thread or chat page was closed: they go on when it is open again. In memory, for one session. */
const kept = new Map<string, NowEdit & { openedIn: Place }>();
/** Words that are not saved, of messages whose box was taken by the edit of another one, with what the message said when their edit began. */
type LeftOver = Pick<NowEdit, 'content' | 'before'> & { failed: boolean; openedIn: Place };
const leftOver = new Map<string, LeftOver>();
/** The page shows one edit for all its rooms, and a thread its own. */
const boxOf = ({ threadId }: Place) => (threadId ? `thread:${threadId}` : 'room');
/** The save of a message that is on its way, also when its box was closed or began anew. The next one waits for it. `cancelled`: with Escape. */
const underway = new Map<string, { saving: Promise<Answer>; sent: string; cancelled?: boolean }>();
/** Saves that wait for an earlier one: the browser can't finish them once the page is gone. */
const waiting = new Set<object>();
/** The last words sent for a message. The live word of them can come after its next edit began. */
const sentLast = new Map<string, string>();
/** Sends the words after the save of that message that is on its way (`earlier`), or the older ones could arrive last. */
function send(id: string, content: string, earlier?: Promise<Answer>): Promise<Answer> {
  const session = draftSession();
  // Also when the room is left before the answer.
  const over = onUnsavedAsked(() => (session === draftSession() ? [{ kind: 'edit' }] : []));
  const turn = {};
  let gone = false;
  if (earlier) waiting.add(turn);
  const saving = tryChatWrite(async () => {
    if (earlier) await earlier.finally(() => waiting.delete(turn));
    if (session !== draftSession()) throw new Error('The session has ended');
    const response = await api.patch(`/api/messages/${id}`, { content });
    gone = response.status === 404;
    return response;
  }).finally(over).then((answer) => ({ ...answer, gone }));
  underway.set(id, { saving, sent: content });
  sentLast.set(id, content);
  void saving.then(() => { if (underway.get(id)?.saving === saving) underway.delete(id); });
  return saving;
}
/** The edits on the screen that failed. */
const failedHere = new Set<() => boolean>();
// For as long as the words are kept and the person can get back to them.
const anyFailed = () => [...failedHere].some((failed) => failed())
  || [...kept.values()].some(({ id, error, openedIn }) => error && canOpen(openedIn.spaceId, openedIn.threadId, id))
  || [...leftOver].some(([id, { failed, openedIn }]) => failed && canOpen(openedIn.spaceId, openedIn.threadId, id));
onSessionEnd(() => { for (const held of [kept, leftOver, underway, waiting, sentLast]) held.clear(); });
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
  const box = boxOf(here.current);
  const [editingId, setId] = useState<string | null>(null);
  const [editContent, setContent] = useState('');
  const [editError, setError] = useState<string | null>(null);
  // The edit as it is now, also before the page has drawn it: a save sends these words.
  const now = useRef<NowEdit>(NO_EDIT);
  const openedIn = useRef(here.current);
  const say = useRef(sayFailed);
  say.current = sayFailed;
  // Which save the open edit box is waiting for. Saving again, cancelling or
  // opening another edit moves it on, so a late answer says nothing there.
  const editAttempt = useRef(0);
  // The saves left waiting when another message's edit took the box's place:
  // their text is gone from the screen, so if one fails the person is told.
  const replaced = useRef(new Set<number>());
  const setEditError = useCallback((error: string | null) => {
    now.current = { ...now.current, error };
    setError(error);
  }, []);
  /**
   * Begins with the message's words, or with those that were left over when another edit took this one's box, or are on
   * their way. The edit of that message that is open already goes on with its own.
   */
  const startEdit = useCallback((id: string, words: string) => {
    const was = now.current;
    if (id === was.id) return;
    if (was.id && !was.gone && was.content !== was.before && was.content !== was.sent) {
      leftOver.set(was.id, { content: was.content, before: was.known[0] ?? was.before, failed: was.error !== null, openedIn: openedIn.current });
      say.current(EARLIER_WAITS);
    }
    if (was.id) replaced.current.add(editAttempt.current);
    editAttempt.current += 1;
    openedIn.current = here.current;
    const onTheirWay = underway.get(id);
    const { content, before, failed } = leftOver.get(id) ?? { content: onTheirWay && !onTheirWay.cancelled ? onTheirWay.sent : words, before: words, failed: false };
    leftOver.delete(id);
    const sent = sentLast.get(id);
    now.current = { ...NO_EDIT, id, content, before: words, known: sent === undefined ? [before] : [before, sent], error: failed ? NOT_SAVED : null };
    setId(id);
    setContent(content);
    setError(now.current.error);
  }, []);
  /** A save failed whose box another edit has taken: its words are there again when that message is edited again. */
  const earlierFailed = useCallback((id: string, words: Omit<LeftOver, 'failed'>, gone: boolean, session: ReturnType<typeof draftSession>) => {
    if (session !== draftSession()) return;
    if (gone) { say.current(EARLIER_NOT_SAVED); return; }
    if (now.current.id === id) {
      // Its box is open again. A later save of it says for itself how it went.
      if (!now.current.saving) setEditError(NOT_SAVED);
      return;
    }
    leftOver.set(id, { ...(leftOver.get(id) ?? words), failed: true });
    say.current(EARLIER_WAITS);
  }, [setEditError]);
  const closeEdit = useCallback(() => {
    const onItsWay = now.current.id && underway.get(now.current.id);
    if (onItsWay) onItsWay.cancelled = true;
    editAttempt.current += 1;
    now.current = NO_EDIT;
    setId(null);
    setError(null);
  }, []);
  /** The message was deleted. Its box is gone with it, and so are the edits that wait in its thread. */
  const endEditOf = useCallback((id: string) => {
    if (id === now.current.id) closeEdit();
    for (const [message, { openedIn: { threadId: thread } }] of leftOver) if (message === id || thread === id) leftOver.delete(message);
    for (const [place, edit] of kept) if (edit.id === id || edit.openedIn.threadId === id) kept.delete(place);
  }, [closeEdit]);
  const setEditContent = useCallback((content: string) => {
    now.current = { ...now.current, content };
    setContent(content);
  }, []);

  // A thread that is open stays open when its first message is deleted, and the edit can still be saved there.
  useEffect(() => {
    if (!editingId || !editError) return;
    const session = draftSession();
    const failed = () => {
      if (session !== draftSession() || now.current.gone) return false;
      const { spaceId: space, threadId: thread } = openedIn.current;
      return canOpen(space, thread === here.current.threadId ? null : thread, editingId);
    };
    failedHere.add(failed);
    return () => { failedHere.delete(failed); };
  }, [editingId, editError]);

  /** What the answer to a save means for the open box. True once it is closed. */
  const settle = useCallback((answer: Answer): boolean => {
    now.current = answered(now.current, answer);
    if (now.current.id === null) editAttempt.current += 1;
    setId(now.current.id);
    setError(now.current.error);
    return now.current.id === null;
  }, []);

  useEffect(() => {
    // The edit that waited for this box is on the screen again, maybe with a save still on its way.
    const waited = kept.get(box);
    kept.delete(box);
    const { openedIn: place, ...edit } = waited ?? { ...NO_EDIT, openedIn: here.current };
    now.current = edit;
    openedIn.current = place;
    setId(edit.id);
    setContent(edit.content);
    setError(edit.error);
    const attempt = ++editAttempt.current;
    const session = draftSession();
    void edit.saving?.then((answer) => {
      if (attempt === editAttempt.current) settle(answer);
      else if (!answer.done && replaced.current.has(attempt)) earlierFailed(edit.id!, { content: edit.sent!, before: edit.known[0] ?? edit.before, openedIn: place }, answer.gone, session);
    });
    return () => {
      editAttempt.current += 1;
      const left = { ...now.current, openedIn: openedIn.current };
      // The page can still be there when the session ends: nothing waits for the next person.
      if (!left.id || left.gone || session !== draftSession() || (left.content === left.before && !left.error && !left.saving)) return;
      kept.set(box, left);
      void left.saving?.then((answer) => {
        if (kept.get(box) !== left) return;
        const next = answered(left, answer);
        if (next.id && !answer.gone) kept.set(box, { ...next, openedIn: left.openedIn });
        else kept.delete(box);
        if (next.error) say.current(answer.gone ? 'Your edit was not saved. The message is no longer there.' : 'Your edit was not saved. It is still open where you left it.');
      });
    };
  }, [box, settle, earlierFailed]);

  /** True once it is saved and the box is closed. */
  const saveEdit = async (id: string, hasFiles: boolean): Promise<boolean> => {
    const { content, before, known: [first = before] } = now.current;
    const session = draftSession(), place = openedIn.current;
    if (!hasFiles && isBlankHtml(content)) { offerDelete(id); return false; }
    if (!content.trim()) return false;
    // Pressed twice.
    if (now.current.saving && content === now.current.sent) return false;
    const earlier = underway.get(id);
    const attempt = ++editAttempt.current;
    setEditError(null);
    // The same words are on their way already, sent from a box that was closed since.
    const saving = earlier?.sent === content ? earlier.saving : send(id, content, earlier?.saving);
    now.current = { ...now.current, saving, sent: content, known: [...now.current.known, content], gone: false };
    const answer = await saving;
    if (attempt !== editAttempt.current) {
      if (answer.done && now.current.id === id) now.current = { ...now.current, before: content };
      if (!answer.done && replaced.current.has(attempt)) earlierFailed(id, { content, before: first, openedIn: place }, answer.gone, session);
      return false;
    }
    return settle(answer);
  };

  /** Whether the message has words now that this page doesn't know, for instance from the person's phone. */
  const changedMeanwhile = (words: string) => {
    const { id, content, known } = now.current;
    return id !== null && words !== content && !known.includes(words);
  };

  return { editingId, changedMeanwhile, startEdit, closeEdit, endEditOf, editContent, setEditContent, editError, saveEdit };
}
