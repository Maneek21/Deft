import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { isBlankHtml } from '@deft/shared/rich-text';
import { tryChatWrite } from '@/lib/chat-write';
import { draftSession } from '@/lib/composer-text';
import { canOpen } from '@/lib/room-outbox';
import { onUnsavedAsked } from '@/lib/unsaved-changes';

/**
 * The one message being edited in a room or a thread, its text, and saving it. `offerDelete` is asked instead of saving a
 * message with nothing left in it. `spaceId` and `threadId`: where the person is now. An edit waits in the place it was
 * opened in while they are in another one.
 */
export function useMessageEdit(sayFailed: (message: string) => void, offerDelete: (id: string) => void, spaceId: string, threadId?: string) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setContent] = useState('');
  // The words as they are now, also before the page has drawn them: a save sends these.
  const contentNow = useRef('');
  const setEditContent = useCallback((content: string) => {
    contentNow.current = content;
    setContent(content);
  }, []);
  const [editError, setEditError] = useState<string | null>(null);
  // Which save the open edit box is waiting for. Saving again, cancelling or
  // opening another edit moves it on, so a late answer says nothing there.
  const editAttempt = useRef(0);
  // The save left waiting when another message's edit took the box's place:
  // its text is gone from the screen, so if it fails the person is told.
  const replacedAttempt = useRef<number | null>(null);
  const editedBefore = useRef<string | null>(null);
  useEffect(() => {
    if (editingId && editedBefore.current) replacedAttempt.current = editAttempt.current;
    editedBefore.current = editingId;
    editAttempt.current += 1;
    setEditError(null);
  }, [editingId]);

  const here = useRef({ spaceId, threadId });
  here.current = { spaceId, threadId };
  const openedIn = useRef(here.current);
  useEffect(() => { openedIn.current = here.current; }, [editingId]);
  // Not saved, for as long as the words are kept and the person can get back to them. A thread that is open stays open
  // when its first message is deleted, and the edit can still be saved there.
  useEffect(() => (editingId && editError ? onUnsavedAsked(() => {
    const { spaceId: space, threadId: thread } = openedIn.current;
    return canOpen(space, thread === here.current.threadId ? null : thread, editingId) ? [{ kind: 'edit' }] : [];
  }) : undefined), [editingId, editError]);

  /** True once it is saved and the box is closed. */
  const saveEdit = async (id: string, hasFiles: boolean): Promise<boolean> => {
    const content = contentNow.current;
    if (!hasFiles && isBlankHtml(content)) { offerDelete(id); return false; }
    if (!content.trim()) return false;
    const attempt = ++editAttempt.current;
    setEditError(null);
    const session = draftSession();
    // Also when the room is left before the answer.
    const over = onUnsavedAsked(() => (session === draftSession() ? [{ kind: 'edit' }] : []));
    const { done, said } = await tryChatWrite(() => api.patch(`/api/messages/${id}`, { content })).finally(over);
    if (attempt !== editAttempt.current) {
      if (!done && attempt === replacedAttempt.current) sayFailed('Your edit to the earlier message was not saved.');
      return false;
    }
    // Not saved: the box stays open with the text, and says why.
    if (!done) { setEditError(said ?? 'Your edit was not saved. Try again.'); return false; }
    setEditingId(null);
    return true;
  };

  return { editingId, setEditingId, editContent, setEditContent, editError, saveEdit };
}
