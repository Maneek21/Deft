import { useCallback, useEffect, useState } from 'react';
import { useToast } from '@/components/toast';
import { api } from '@/lib/api';
import { onConnectionReturn } from '@/lib/connection-return';
import { reminderTime, type ReminderChoice } from '@/lib/message-reminders';
import { messageTaskText } from '@/lib/message-task-text';
import { resolveNativeReference } from '@/lib/native-mentions';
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
  const readSaved = useCallback(() => {
    api.get('/api/bookmarks').then(async (res) => {
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data)) setSavedMessageIds(new Set(data.map((b: { message_id: string }) => b.message_id)));
    }).catch(() => undefined);
  }, []);
  useEffect(readSaved, [readSaved]);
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
    const stop = onConnectionReturn(socket, readSaved);
    return () => { socket.off('bookmark:changed', onChanged); stop(); };
  }, [readSaved]);

  const toggleBookmark = async (messageId: string) => {
    const isSaved = savedMessageIds.has(messageId);
    if (isSaved) {
      const res = await api.delete(`/api/bookmarks/${messageId}`);
      if (res.ok) {
        setSavedMessageIds(prev => { const next = new Set(prev); next.delete(messageId); return next; });
      }
    } else {
      const res = await api.post('/api/bookmarks', { message_id: messageId, space_id: spaceId });
      if (res.ok || res.status === 409) {
        setSavedMessageIds(prev => new Set(prev).add(messageId));
      }
    }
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
    try {
      const thread = threadId ? `&thread=${threadId}` : '';
      await navigator.clipboard.writeText(`${window.location.origin}/chat?space=${spaceId}&message=${msg.id}${thread}`);
      toast({ message: 'Message link copied' });
    } catch {
      toast({ message: "Couldn't copy the link. Try again.", tone: 'error' });
    }
  };

  return { savedMessageIds, toggleBookmark, setMessageReminder, copyMessageLink };
}
