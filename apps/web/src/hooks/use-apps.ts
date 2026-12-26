'use client';

import { useMemo } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import {
  normalizeAppConnectors,
  normalizeAppGrantManagement,
  normalizeAppsResponse,
  type AppConnector,
  type AppGrantManagement,
} from '@/lib/apps';
import { APPS_ENABLED } from '@/lib/feature-flags';
import { fetchAppsJson as fetchJson, isAppCacheKey, refreshApps, useAppNavigation, useAppRealtime } from '@/hooks/use-app-navigation';
import { normalizeAppAutomationManagement } from '@/lib/app-automations';

export { isAppCacheKey, refreshApps, useAppNavigation, useAppRealtime };

export function useApps(enabled = true) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, APPS_ENABLED && enabled ? '/api/apps' : null), fetchJson, {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
  });
  const normalized = useMemo(() => {
    try {
      return { apps: normalizeAppsResponse(swr.data ?? { apps: [] }), error: null };
    } catch (error) {
      return { apps: [], error: error instanceof Error ? error : new Error('Invalid Apps response.') };
    }
  }, [swr.data]);
  return { ...swr, apps: normalized.apps, error: swr.error ?? normalized.error };
}

export function useAppGrantManagement(installationId: string, enabled = true) {
  const { sessionCacheScope } = useAuth();
  const key = APPS_ENABLED && enabled && installationId
    ? `/api/apps/${encodeURIComponent(installationId)}/grants`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchJson, {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
    refreshInterval: 10_000,
  });
  const normalized = useMemo<{ grants: AppGrantManagement | null; error: Error | null }>(() => {
    if (!swr.data) return { grants: null, error: null };
    try {
      return { grants: normalizeAppGrantManagement(swr.data), error: null };
    } catch (error) {
      return { grants: null, error: error instanceof Error ? error : new Error('Invalid App grant response.') };
    }
  }, [swr.data]);
  return { ...swr, grants: normalized.grants, error: swr.error ?? normalized.error };
}

export function useAppConnectors(enabled = true) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, APPS_ENABLED && enabled ? '/api/mcp-connections' : null), fetchJson, {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
  });
  const normalized = useMemo<{ connectors: AppConnector[]; error: Error | null }>(() => {
    if (!swr.data) return { connectors: [], error: null };
    try {
      return { connectors: normalizeAppConnectors(swr.data), error: null };
    } catch (error) {
      return { connectors: [], error: error instanceof Error ? error : new Error('Invalid connector response.') };
    }
  }, [swr.data]);
  return { ...swr, connectors: normalized.connectors, error: swr.error ?? normalized.error };
}

export function useAppAutomations(installationId: string, enabled = true) {
  const { sessionCacheScope } = useAuth();
  const getKey = (pageIndex: number, previousPage: unknown) => {
    if (!APPS_ENABLED || !enabled || !installationId) return null;
    if (pageIndex === 0) return sessionSWRKey(sessionCacheScope, `/api/apps/${encodeURIComponent(installationId)}/automations?limit=50`);
    const prior = normalizeAppAutomationManagement(previousPage);
    return prior.nextCursor
      ? sessionSWRKey(sessionCacheScope, `/api/apps/${encodeURIComponent(installationId)}/automations?limit=50&cursor=${encodeURIComponent(prior.nextCursor)}`)
      : null;
  };
  const swr = useSWRInfinite<unknown>(getKey, fetchJson, {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
    refreshInterval: 10_000,
  });
  const normalized = useMemo(() => {
    if (!swr.data) return { automations: null, error: null };
    try {
      const pages = swr.data.map(normalizeAppAutomationManagement);
      const last = pages[pages.length - 1];
      return {
        automations: last ? {
          ...last,
          definitions: pages.flatMap((page) => page.definitions),
        } : null,
        error: null,
      };
    } catch (error) {
      return {
        automations: null,
        error: error instanceof Error ? error : new Error('Invalid App automation response.'),
      };
    }
  }, [swr.data]);
  const last = swr.data?.[swr.data.length - 1];
  let hasMore = false;
  if (last) {
    try { hasMore = Boolean(normalizeAppAutomationManagement(last).nextCursor); } catch { /* normalized error is returned above */ }
  }
  return {
    ...swr,
    automations: normalized.automations,
    error: swr.error ?? normalized.error,
    hasMore,
    loadMore: () => swr.setSize(swr.size + 1),
    isLoadingMore: swr.isValidating && Boolean(swr.data) && (swr.data?.length ?? 0) < swr.size,
  };
}
