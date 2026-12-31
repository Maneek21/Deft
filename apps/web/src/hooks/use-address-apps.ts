'use client';

import { useCallback, useEffect } from 'react';
import useSWR from 'swr';
import { ADDRESS_APPS, isFrameOrigin, isThisComputer, type AddressApp } from '@deft/shared/address-apps';
import { api, SIGN_IN_CHECK_TIMEOUT_MS } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { onConnectionReturn } from '@/lib/connection-return';
import { sessionSWRKey, sessionSWRPath } from '@/lib/session-cache';
import { getSocket } from '@/lib/socket';

export type DeftAddress = { url: string; api: string | null; local: boolean; taken: string[] };
/** `deft`: only for an owner or admin. */
export type AddressApps = { apps: Array<{ app: string; origin: string }>; deft?: DeftAddress };

/** An address as the API saves one. */
const isAppOrigin = (origin: unknown) => typeof origin === 'string' && (isFrameOrigin(origin) || (isThisComputer(origin) && new URL(origin).origin === origin));

/** Null: there are none for this person (a guest, somebody removed) or on this install (hosted). */
async function readApps(key: string): Promise<AddressApps | null> {
  const response = await api.fetch(sessionSWRPath(key), { requestTimeoutMs: SIGN_IN_CHECK_TIMEOUT_MS });
  if (response.status === 403 || response.status === 404) return null;
  const body: unknown = response.ok ? await response.json() : null;
  if (!isAddressApps(body)) throw new Error('Apps did not load.');
  return body;
}

/** The side menu is made of this, so an answer that is something else is none. */
function isAddressApps(body: unknown): body is AddressApps {
  const apps = (body as { apps?: unknown } | null)?.apps;
  return Array.isArray(apps) && apps.every((one) => typeof one?.app === 'string' && isAppOrigin(one.origin));
}

/**
 * The apps at their own address that the workspace added (api routes/address-apps.ts). `data` stays what it was while a
 * newer answer is on its way or could not be had. Not tied to NEXT_PUBLIC_FEATURE_APPS, as hooks/use-apps.ts is.
 */
export function useAddressApps() {
  const { user, sessionCacheScope } = useAuth();
  return useSWR(sessionSWRKey(sessionCacheScope, user && user.role !== 'guest' ? '/api/address-apps' : null), readApps, {
    revalidateOnFocus: false,
  });
}

/** The ones there are, each with what Deft knows of the app. */
export const addedApps = (data: AddressApps | null | undefined): Array<{ app: AddressApp; origin: string }> => ADDRESS_APPS.flatMap((app) => {
  const row = data?.apps.find((one) => one.app === app.id);
  return row ? [{ app, origin: row.origin }] : [];
});

/**
 * Reads the list again when it changed, after a lost connection, and when the server cuts it: somebody who was removed, or
 * became a guest, is not let in again, so for them there is no return. Once on a page: in the shell.
 */
export function useAddressAppRealtime(again: () => Promise<unknown>) {
  const { user } = useAuth();
  const refresh = useCallback(() => { void again().catch(() => undefined); }, [again]);
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !user?.id) return;
    const socket = getSocket(token);
    const onCut = (why: unknown) => { if (why === 'io server disconnect') refresh(); };
    socket.on('address-app:changed', refresh);
    socket.on('disconnect', onCut);
    const stop = onConnectionReturn(socket, refresh);
    return () => {
      socket.off('address-app:changed', refresh);
      socket.off('disconnect', onCut);
      stop();
    };
  }, [user?.id, refresh]);
}
