'use client';

import { useCallback, useRef } from 'react';
import { useAuth } from '@/lib/auth-context';
import { getActiveSessionCacheScope } from '@/lib/session-cache';

export type OwnStatus = { status_emoji: string | null; status_text: string | null };

export const NO_STATUS: OwnStatus = { status_emoji: null, status_text: null };
/** What turning Do Not Disturb on stores as the person's status (the API's /api/users/dnd). */
export const DO_NOT_DISTURB: OwnStatus = { status_emoji: '🌙', status_text: 'Do Not Disturb' };

const same = (a: OwnStatus, b: OwnStatus) => a.status_emoji === b.status_emoji && a.status_text === b.status_text;

/**
 * Counts what has been heard about the person's own status, in the whole page: each live event and each answered save.
 * An answer that comes after something newer was heard is dropped; a save's own live event still brings it.
 */
let heard = 0;

/**
 * The signed-in person's status on every part of the screen: the name in the side menu, the sign in the phone's bar, the
 * words in the menu, and whether pop-ups are held back. It changes only when the server has said so, by its answer or
 * by a live event (another tab, /dnd in a chat), and only in the session it was said to: signing out takes the page away
 * while an answer may still be on its way, and that answer must not bring the person back.
 */
export function useOwnStatus() {
  const { user, replaceUser, sessionCacheScope } = useAuth();
  const latest = useRef(user);
  latest.current = user;
  const session = useRef(sessionCacheScope);
  session.current = sessionCacheScope;

  /** A live event says this is the status now. */
  const confirmStatus = useCallback((status: OwnStatus) => {
    // After the page has gone, this still holds the last person it showed.
    if (getActiveSessionCacheScope() !== session.current) return;
    heard += 1;
    const current = latest.current;
    if (!current || same(current, status)) return;
    const next = { ...current, status_emoji: status.status_emoji, status_text: status.status_text, status_expires_at: null };
    latest.current = next;
    replaceUser(next);
  }, [replaceUser]);

  /**
   * Saves a status with `write`, which answers what is now saved, or throws when the server refuses or cannot be
   * reached: then this throws too, and nothing has changed here.
   */
  const saveStatus = useCallback(async (write: () => Promise<OwnStatus>) => {
    const [before, scope] = [heard, getActiveSessionCacheScope()];
    const status = await write();
    if (heard === before && getActiveSessionCacheScope() === scope) confirmStatus(status);
  }, [confirmStatus]);

  return { confirmStatus, saveStatus };
}

/** For `saveStatus`: `status`, once the server has accepted it. */
export async function accepted(status: OwnStatus, answer: Promise<Response>): Promise<OwnStatus> {
  if (!(await answer).ok) throw new Error('The status was not saved');
  return status;
}
