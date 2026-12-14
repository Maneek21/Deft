'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';

export type PinnedMessage = {
  id: string;
  message_id: string;
  content: string;
  author_name: string;
  created_at: string;
  pinned_at: string;
};

/** A channel's pinned messages, kept up to date: the count in the header and the list under it are the same read. */
export function usePins(spaceId: string) {
  const [pins, setPins] = useState<PinnedMessage[]>([]);
  // Only the newest read counts.
  const newest = useRef(0);

  const reloadPins = useCallback(async () => {
    const mine = ++newest.current;
    const response = await api.get(`/api/spaces/${spaceId}/pins`).catch(() => null);
    const next = response?.ok ? await response.json().catch(() => null) : null;
    if (mine === newest.current && Array.isArray(next)) setPins(next);
  }, [spaceId]);

  useEffect(() => {
    setPins([]);
    void reloadPins();
    const token = localStorage.getItem('deft-access-token');
    const socket = token ? getSocket(token) : null;
    const onUpdated = () => { void reloadPins(); };
    socket?.on('pins:updated', onUpdated);
    return () => {
      newest.current += 1;
      socket?.off('pins:updated', onUpdated);
    };
  }, [reloadPins]);

  /** Takes a message off the list once the server has unpinned it. */
  const dropPin = useCallback((messageId: string) => {
    setPins((current) => current.filter((pin) => pin.message_id !== messageId));
  }, []);

  return { pins, reloadPins, dropPin };
}
