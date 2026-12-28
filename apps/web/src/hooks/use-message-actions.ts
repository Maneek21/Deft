import { useCallback, useEffect, useState } from 'react';
import { useToast, withdrawToast } from '@/components/toast';
import { api } from '@/lib/api';
import { tryChatWrite } from '@/lib/chat-write';
import { copyOrShow } from '@/lib/copy-text';
import { reminderTime, type ReminderChoice } from '@/lib/message-reminders';
import { messageTaskText } from '@/lib/message-task-text';
import { resolveNativeReference } from '@/lib/native-mentions';
import { onSavedReadAgain, readSavedMessages } from '@/lib/saved-messages';
import { getSocket } from '@/lib/socket';

/** The title and description a task made from this message starts with. */
export async function messageTaskDraft(content: string, { isDm, spaceName }: { isDm: boolean; spaceName: string }) {
  const { title, text } = await messageTaskText(content, async (ref) => {
    const { state, label } = await resolveNativeReference(ref);
    return state === 'available' ? label : null;
  });
  const from = isDm ? 'Created from a direct message' : `Created from chat in #${spaceName}`;
  return { title, description: text ? `${text}\n\n${from}` : from };
}

/** What the menu of a message does in a room and, given the message the thread is under, in that thread. */
export function useMessageActions(spaceId: string, threadId?: string) {
  const toast = useToast();
  const [savedMessageIds, setSavedMessageIds] = useState<Set<string>>(new Set());
  const showSaved = useCallback((saved: Array<{ message_id: string }>) => setSavedMessageIds(new Set(saved.map((one) => one.message_id))), []);
  useEffect(() => { void readSavedMessages().then((saved) => { if (saved) showSaved(saved); }); }, [showSaved]);
  // Saved, or taken out of Saved, anywhere else: the list of saved messages, the thread beside it, another window. After a lost
  // connection they are read again.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onChanged = ({ message_id: id, saved }: { message_id: string; saved: boolean }) => setSavedMessageIds((now) => {
      if (now.has(id) === saved) return now;
      const next = new Set(now);
      if (saved) next.add(id); else next.delete(id);
      return next;
    });
    socket.on('bookmark:changed', onChanged);
    const stop = onSavedReadAgain(socket, showSaved);
    return () => { socket.off('bookmark:changed', onChanged); stop(); };
  }, [showSaved]);

  const toggleBookmark = async (messageId: string) => {
    const isSaved = savedMessageIds.has(messageId);
    const { done } = isSaved
      ? await tryChatWrite(() => api.delete(`/api/bookmarks/${messageId}`), [404])
      : await tryChatWrite(() => api.post('/api/bookmarks', { message_id: messageId, space_id: spaceId }), [409]);
    if (!done) {
      toast({ message: isSaved ? "Couldn't remove the message from Saved. Try again." : "Couldn't save the message for later. Try again.", tone: 'error', once: `bookmark:${messageId}` });
      return;
    }
    withdrawToast(`bookmark:${messageId}`);
    setSavedMessageIds((prev) => {
      const next = new Set(prev);
      if (isSaved) next.delete(messageId); else next.add(messageId);
      return next;
    });
  };

  // Remind me: the same call and the same confirmation from every menu.
  const setMessageReminder = async (msg: { id: string }, choice: ReminderChoice) => {
    try {
      const response = await api.post('/api/reminders', {
        remind_at: reminderTime(choice).toISOString(),
        source_message_id: msg.id,
      });
      // A refusal (the workspace's reminder limit) says why; nothing was set.
      if (response.ok) { toast({ message: `Reminder set: ${choice.label.toLowerCase()}` }); return; }
      const body = await response.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
      const said = [body?.error, body?.message].find((one): one is string => typeof one === 'string' && one.trim() !== '');
      toast({ message: said ?? 'Failed to set reminder', tone: 'error' });
    } catch {
      // The request never arrived (offline, a dropped connection).
      toast({ message: "Couldn't set the reminder. Try again.", tone: 'error' });
    }
  };

  const copyMessageLink = async (msg: { id: string }) => {
    const thread = threadId ? `&thread=${threadId}` : '';
    const copied = await copyOrShow(`${window.location.origin}/chat?space=${spaceId}&message=${msg.id}${thread}`);
    if (copied) toast({ message: 'Message link copied' });
  };

  return { savedMessageIds, toggleBookmark, setMessageReminder, copyMessageLink };
}
