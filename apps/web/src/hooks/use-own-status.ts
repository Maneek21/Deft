'use client';

import { useCallback, useRef } from 'react';
import { useAuth } from '@/lib/auth-context';

export type OwnStatus = { status_emoji: string | null; status_text: string | null };

export const NO_STATUS: OwnStatus = { status_emoji: null, status_text: null };
/** What turning Do Not Disturb on stores as the person's status (the API's /api/users/dnd). */
export const DO_NOT_DISTURB: OwnStatus = { status_emoji: '🌙', status_text: 'Do Not Disturb' };

const same = (a: OwnStatus, b: OwnStatus) => a.status_emoji === b.status_emoji && a.status_text === b.status_text;

/**
 * The signed-in person's status on every part of the screen: the name in the side menu, the sign in the phone's bar, the
 * words in the menu, and whether pop-ups are held back. It changes only when the server has said so, by its answer or
 * by a live event (another tab, /dnd in a chat).
 */
export function useOwnStatus() {
  const { user, replaceUser } = useAuth();
  const latest = useRef(user);
  latest.current = user;

  /** The server says this is the status now. */
  const confirmStatus = useCallback((status: OwnStatus) => {
    const current = latest.current;
    if (!current || same(current, status)) return;
    const next = { ...current, status_emoji: status.status_emoji, status_text: status.status_text, status_expires_at: null };
    latest.current = next;
    replaceUser(next);
  }, [replaceUser]);

  /** Saves a status. It throws when the server refuses or cannot be reached, and then nothing has changed here. */
  const saveStatus = useCallback(async (status: OwnStatus, write: () => Promise<Response>) => {
    const before = latest.current;
    const response = await write();
    if (!response.ok) throw new Error('The status was not saved');
    const now = latest.current;
    // A live event that came first is as new as this answer, or newer.
    if (before && now && now.id === before.id && same(now, before)) confirmStatus(status);
  }, [confirmStatus]);

  return { confirmStatus, saveStatus };
}
