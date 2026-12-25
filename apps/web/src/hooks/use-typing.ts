import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { getSocket } from '@/lib/socket';
import { createTypingSignal, TYPING_GONE_MS } from '@/lib/typing-signal';

const roomSocket = () => {
  const token = localStorage.getItem('deft-access-token');
  return token ? getSocket(token) : null;
};

/**
 * Says in the room that this person types. `onInput` goes on an element around the message box: only text written by
 * hand counts, not a draft that is put back. `stop` when the message is sent, now or later, or a command is run.
 */
export function useTypingSignal(spaceId: string) {
  const signal = useMemo(() => createTypingSignal((event) => {
    const socket = roomSocket();
    // Without a connection it would be kept, and said when it is no longer true.
    if (socket?.connected) socket.emit(event, { space_id: spaceId });
  }), [spaceId]);
  useEffect(() => signal.stop, [signal]);
  const onInput = useCallback((event: FormEvent) => {
    const box = (event.target as HTMLElement).closest?.('.deft-composer-editor');
    if (!box) return;
    if (box.textContent?.trim()) signal.typed();
    else signal.stop();
  }, [signal]);
  return { onInput, stop: signal.stop };
}

const NOBODY: ReadonlyMap<string, string> = new Map();

/** The names of the others who type in the room now. */
export function useTypingNames(spaceId: string, userId: string | undefined): string[] {
  // With the room they type in: the next one never shows them, not even before this listens there.
  const [typing, setTyping] = useState<{ room: string; names: ReadonlyMap<string, string> }>({ room: spaceId, names: NOBODY });
  useEffect(() => {
    const socket = roomSocket();
    if (!socket) return;
    const setNames = (change: (now: ReadonlyMap<string, string>) => ReadonlyMap<string, string>) => setTyping((last) => {
      const now = last.room === spaceId ? last.names : NOBODY;
      const names = change(now);
      return names === now ? last : { room: spaceId, names };
    });
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const gone = (id: string) => {
      clearTimeout(timers.get(id));
      if (timers.delete(id)) setNames((now) => new Map([...now].filter(([one]) => one !== id)));
    };
    const onStart = (data: { user_id: string; user_name: string; space_id: string }) => {
      if (data.space_id !== spaceId || data.user_id === userId || !data.user_name) return;
      clearTimeout(timers.get(data.user_id));
      timers.set(data.user_id, setTimeout(() => gone(data.user_id), TYPING_GONE_MS));
      setNames((now) => (now.get(data.user_id) === data.user_name ? now : new Map(now).set(data.user_id, data.user_name)));
    };
    const onStop = (data: { user_id: string; space_id: string }) => { if (data.space_id === spaceId) gone(data.user_id); };
    const onMessage = (message: { user_id?: string; space_id?: string; parent_id?: string | null }) => {
      if (message.user_id && message.space_id === spaceId && !message.parent_id) gone(message.user_id);
    };
    const onLost = () => { for (const id of [...timers.keys()]) gone(id); };
    socket.on('typing:start', onStart);
    socket.on('typing:stop', onStop);
    socket.on('message:new', onMessage);
    socket.on('disconnect', onLost);
    return () => {
      socket.off('typing:start', onStart);
      socket.off('typing:stop', onStop);
      socket.off('message:new', onMessage);
      socket.off('disconnect', onLost);
      onLost();
    };
  }, [spaceId, userId]);
  return typing.room === spaceId ? [...typing.names.values()] : [];
}
