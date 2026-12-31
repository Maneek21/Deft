'use client';

import { useEffect, useMemo, useState } from 'react';
import useSWR, { mutate as mutateSWR } from 'swr';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { useAuth } from '@/lib/auth-context';
import {
  getActiveSessionCacheScope,
  isActiveSessionCacheKey,
  sessionSWRKey,
  sessionSWRPath,
} from '@/lib/session-cache';
import { moduleSessionRequestPath } from '@/lib/module-session-cache';
import type { normalizeAppsResponse } from '@/lib/apps';
import { APPS_ENABLED } from '@/lib/feature-flags';
import { getInstalledExperienceNavigation, type AppNavigationResponseItem } from '@/lib/app-navigation';
import { loadPartOnce } from '@/lib/load-part';

// What the side menu needs of Apps on every page. The rest is in use-apps.ts,
// with the code that checks a full Apps answer (lib/apps.ts). The menu fetches
// that check only when the workspace has an app installed.

/** What the two lists hold on a server with Apps off (DEFT_APPS_ENABLED): it does not know their addresses and answers 404. */
const NO_APPS: Record<string, unknown> = { '/api/apps': { apps: [] }, '/api/apps/navigation': { navigation: [] } };

export async function fetchAppsJson(path: string): Promise<unknown> {
  path = sessionSWRPath(path);
  const response = await api.get(path);
  if (response.status === 404 && Object.hasOwn(NO_APPS, path)) return NO_APPS[path];
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: unknown };
    throw new Error(typeof body.error === 'string' ? body.error : 'Unable to load Apps.');
  }
  return response.json();
}

let normalize: typeof normalizeAppsResponse | null = null;
const loadCheck = loadPartOnce(async () => { normalize = (await import('@/lib/apps')).normalizeAppsResponse; });

/** True for an answer that lists no app: there is nothing in it to check. */
function listsNoApps(data: unknown): boolean {
  const apps = (data as { apps?: unknown } | null | undefined)?.apps;
  return data === undefined || data === null || (Array.isArray(apps) && apps.length === 0);
}

function useInstalledApps(enabled: boolean) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, APPS_ENABLED && enabled ? '/api/apps' : null), fetchAppsJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const [check, setCheck] = useState<'none' | 'ready' | 'failed'>(normalize ? 'ready' : 'none');
  const needsCheck = !listsNoApps(swr.data);
  useEffect(() => {
    if (!needsCheck || check === 'ready') return;
    // After it failed it is asked for again once the next read has succeeded. That answer is often the same as the last
    // one, which SWR keeps as the same object: only the end of the read tells.
    if (check === 'failed' && (swr.isValidating || swr.error)) return;
    loadCheck().then(() => setCheck('ready'), () => setCheck('failed'));
    // Not when `check` turns to failed: that would ask again at once, without end.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsCheck, swr.data, swr.isValidating]);
  const normalized = useMemo(() => {
    if (!needsCheck) return { apps: [], error: null };
    if (check !== 'ready' || !normalize) return { apps: [], error: check === 'failed' ? new Error('Unable to load Apps.') : null };
    try {
      return { apps: normalize(swr.data), error: null };
    } catch (error) {
      return { apps: [], error: error instanceof Error ? error : new Error('Invalid Apps response.') };
    }
  }, [swr.data, needsCheck, check]);
  return { apps: normalized.apps, error: swr.error ?? normalized.error, isLoading: swr.isLoading || (needsCheck && check === 'none') };
}

export function useAppNavigation(enabled = true) {
  const { sessionCacheScope } = useAuth();
  const installed = useInstalledApps(enabled);
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, APPS_ENABLED && enabled ? '/api/apps/navigation' : null), fetchAppsJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const navigation = useMemo(() => {
    const value = swr.data as { navigation?: unknown } | undefined;
    const modules = Array.isArray(value?.navigation) ? value.navigation as AppNavigationResponseItem[] : [];
    return [...modules, ...getInstalledExperienceNavigation(installed.apps)];
  }, [swr.data, installed.apps]);
  return { ...swr, navigation, error: swr.error ?? installed.error,
    isLoading: swr.isLoading || installed.isLoading };
}

export function isAppCacheKey(key: unknown): boolean {
  if (!isActiveSessionCacheKey(key) || typeof key !== 'string') return false;
  const path = moduleSessionRequestPath(key);
  return path.startsWith('/api/apps')
    || path.startsWith('/api/app-runs')
    || path.startsWith('app-actions:')
    || path.startsWith('module-app-run-outcomes:');
}

export async function refreshApps(): Promise<void> {
  await mutateSWR((key) => isAppCacheKey(key));
}

export function useAppRealtime() {
  const { sessionCacheScope } = useAuth();
  useEffect(() => {
    if (!APPS_ENABLED || !sessionCacheScope || getActiveSessionCacheScope() !== sessionCacheScope) return;
    const token = window.localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const refresh = () => {
      if (getActiveSessionCacheScope() === sessionCacheScope) void refreshApps();
    };
    socket.on('app:changed', refresh);
    return () => { socket.off('app:changed', refresh); };
  }, [sessionCacheScope]);
}
