import type { Socket } from 'socket.io-client';
import { api } from '@/lib/api';
import { onConnectionReturn } from './connection-return';

/** The person's saved messages; null when they could not be read. */
export async function readSavedMessages<T extends { message_id: string }>(): Promise<T[] | null> {
  const response = await api.get('/api/bookmarks').catch(() => null);
  const saved: unknown = response?.ok ? await response.json().catch(() => null) : null;
  return Array.isArray(saved) ? saved : null;
}

type Show = (saved: Array<{ message_id: string }>) => void;
const shown = new WeakMap<object, { parts: Set<Show>; stop: () => void }>();

/**
 * After a lost connection the saved messages are read again, once for every part that shows them: the room, the thread
 * beside it and the list of them. Returns the way to stop.
 */
export function onSavedReadAgain<T extends { message_id: string }>(socket: Pick<Socket, 'on' | 'off'>, show: (saved: T[]) => void): () => void {
  const part = show as unknown as Show;
  const parts = shown.get(socket)?.parts ?? new Set<Show>();
  if (parts.size === 0) {
    const stop = onConnectionReturn(socket, () => {
      void readSavedMessages().then((saved) => { if (saved) for (const one of [...parts]) one(saved); });
    });
    shown.set(socket, { parts, stop });
  }
  parts.add(part);
  return () => {
    if (parts.delete(part) && parts.size === 0) { shown.get(socket)?.stop(); shown.delete(socket); }
  };
}
