'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';

export type PinnedMessage = {
  id: string;
  message_id: string;
  content: string;
  /** The message it replies to: a reply is read in its thread. */
  parent_id?: string | null;
  author_name: string;
  created_at: string;
  pinned_at: string;
};

const NONE: PinnedMessage[] = [];

/**
 * A channel's pinned messages, kept up to date: the count in the header and the list under it are the same read.
 * A list belongs to its channel: the one of the channel before is never shown, and a late answer never fills this one.
 */
export function usePins(spaceId: string) {
  const [held, setHeld] = useState({ spaceId, list: NONE });
  // Only the newest read counts, and only for the channel on the screen.
  const open = useRef<string | null>(null);
  const newest = useRef(0);
  const ended = useRef(0);

  const reloadPins = useCallback(async () => {
    if (open.current !== spaceId) return;
    const mine = ++newest.current;
    const response = await api.get(`/api/spaces/${spaceId}/pins`).catch(() => null);
    const next = response?.ok ? await response.json().catch(() => null) : null;
    if (mine !== newest.current) return;
    ended.current = mine;
    // No longer allowed to see the channel: nor its pins.
    if (response?.status === 403) setHeld({ spaceId, list: NONE });
    else if (Array.isArray(next)) setHeld({ spaceId, list: next });
  }, [spaceId]);

  /** A change to one pinned message; the same list says there was none. A read that is on its way may have missed it, so that one is done again. */
  const change = useCallback((apply: (list: PinnedMessage[]) => PinnedMessage[]) => {
    setHeld((current) => {
      const list = current.spaceId === spaceId ? apply(current.list) : current.list;
      return list === current.list ? current : { spaceId, list };
    });
    if (ended.current !== newest.current) void reloadPins();
  }, [reloadPins, spaceId]);

  /** Takes a message off the list once the server has unpinned or deleted it. */
  const dropPin = useCallback((messageId: string) => {
    change((list) => (list.some((pin) => pin.message_id === messageId) ? list.filter((pin) => pin.message_id !== messageId) : list));
  }, [change]);

  useEffect(() => {
    open.current = spaceId;
    void reloadPins();
    const token = localStorage.getItem('deft-access-token');
    const socket = token ? getSocket(token) : null;
    const onUpdated = () => { void reloadPins(); };
    const onDeleted = (message: { id: string }) => dropPin(message.id);
    const onEdited = (message: { id: string; content: string }) => {
      change((list) => (list.some((pin) => pin.message_id === message.id)
        ? list.map((pin) => (pin.message_id === message.id ? { ...pin, content: message.content } : pin)) : list));
    };
    socket?.on('pins:updated', onUpdated);
    socket?.on('message:deleted', onDeleted);
    socket?.on('message:edited', onEdited);
    return () => {
      open.current = null;
      newest.current += 1;
      socket?.off('pins:updated', onUpdated);
      socket?.off('message:deleted', onDeleted);
      socket?.off('message:edited', onEdited);
    };
  }, [change, dropPin, reloadPins, spaceId]);

  return { pins: held.spaceId === spaceId ? held.list : NONE, reloadPins, dropPin };
}
