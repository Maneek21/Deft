'use client';

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import {
  getActiveSessionCacheScope,
  onActiveSessionCacheScopeChange,
  onActiveSessionRoleChange,
  sessionSWRKey,
  sessionSWRScope,
} from '@/lib/session-cache';
import {
  clearCustomEmojiImages,
  onCustomEmojiNotFound,
  pruneCustomEmojiImages,
  revokeCustomEmojiImage,
} from '@/components/custom-emoji';

export type CustomEmojiItem = {
  id: string;
  name: string;
  image_url: string;
  uploaded_by: string | null;
};

export type CustomEmojiMutationResult =
  | { ok: true }
  | { ok: false; error: string; field?: 'name' | 'file' | 'form' };

export const CUSTOM_EMOJI_MAX_BYTES = 256 * 1024;
export const ALLOWED_CUSTOM_EMOJI_TYPE_MAP: ReadonlyMap<string, string> = new Map([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
]);
export const ALLOWED_CUSTOM_EMOJI_TYPES = new Set<string>(ALLOWED_CUSTOM_EMOJI_TYPE_MAP.keys());

export function resolveAllowedCustomEmojiType(rawType: string | null | undefined): string | null {
  if (!rawType) {
    return null;
  }
  const normalized = rawType.split(';')[0]!.trim().toLowerCase();
  if (!ALLOWED_CUSTOM_EMOJI_TYPES.has(normalized)) {
    return null;
  }
  const mapped = ALLOWED_CUSTOM_EMOJI_TYPE_MAP.get(normalized);
  switch (mapped) {
    case 'image/png':
      return 'image/png';
    case 'image/jpeg':
      return 'image/jpeg';
    case 'image/gif':
      return 'image/gif';
    case 'image/webp':
      return 'image/webp';
    default:
      return null;
  }
}

const PATH = '/api/emoji';
const NAME_RE = /^[a-zA-Z0-9_]+$/;
const URL_RE = /^\/api\/files\/emoji\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|gif|webp)$/i;
const EMPTY_ITEMS: CustomEmojiItem[] = [];
const EMPTY_MAP: ReadonlyMap<string, CustomEmojiItem> = new Map();
const latestSeqByKey = new Map<string, number>();
const pendingNotFoundRevalidations = new Map<string, Promise<unknown>>();
let activeDelete: { scope: string; id: string } | null = null;
const deleteListeners = new Set<() => void>();

function clearPendingNotFoundRevalidations(scope?: string | null): void {
  if (!scope) {
    pendingNotFoundRevalidations.clear();
    return;
  }
  for (const entryKey of pendingNotFoundRevalidations.keys()) {
    if (sessionSWRScope(entryKey) === scope) {
      pendingNotFoundRevalidations.delete(entryKey);
    }
  }
}

onActiveSessionCacheScopeChange((nextScope, prevScope) => {
  if (prevScope && prevScope !== nextScope) {
    clearPendingNotFoundRevalidations(prevScope);
  }
  if (!nextScope) {
    pendingNotFoundRevalidations.clear();
  }
});

onActiveSessionRoleChange((nextRole, _prevRole, scope) => {
  if (!isActiveNonGuestRole(nextRole)) {
    clearPendingNotFoundRevalidations(scope);
  }
});

const subscribeDelete = (fn: () => void) => {
  deleteListeners.add(fn);
  return () => {
    deleteListeners.delete(fn);
  };
};

const notifyDelete = () => {
  for (const fn of deleteListeners) {
    fn();
  }
};

export const isActiveNonGuestRole = (role: unknown): role is 'owner' | 'admin' | 'member' =>
  role === 'owner' || role === 'admin' || role === 'member';

export const isValidCustomEmojiName = (name: string): boolean => NAME_RE.test(name);
export const isValidCustomEmojiImageUrl = (url: string): boolean => URL_RE.test(url);

export const parseCustomEmojiToken = (value: string): string | null =>
  value.startsWith('custom:') && value.slice(7).trim().length > 0 ? value.slice(7) : null;

export function validateCustomEmojiRows(raw: unknown): CustomEmojiItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const valid: CustomEmojiItem[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    const r = row as Record<string, unknown>;
    if (
      typeof r.id !== 'string' ||
      !r.id.trim() ||
      seen.has(r.id) ||
      typeof r.name !== 'string' ||
      !NAME_RE.test(r.name) ||
      typeof r.image_url !== 'string' ||
      !URL_RE.test(r.image_url)
    ) {
      continue;
    }
    seen.add(r.id);
    valid.push({
      id: r.id,
      name: r.name,
      image_url: r.image_url,
      uploaded_by: typeof r.uploaded_by === 'string' && r.uploaded_by ? r.uploaded_by : null,
    });
  }
  return valid;
}

export function searchCustomEmoji(
  query: string,
  items: readonly CustomEmojiItem[],
): CustomEmojiItem[] {
  const q = query.trim().replace(/^:+|:+$/g, '').trim().toLowerCase();
  if (!q || !items.length) {
    return [];
  }
  const spaced = q.replace(/[-_\s]+/g, ' ');
  return items
    .map((item, idx) => {
      const lo = item.name.toLowerCase();
      const sp = lo.replace(/_/g, ' ');
      return {
        item,
        idx,
        rank:
          lo === q || sp === spaced
            ? 0
            : lo.startsWith(q) || sp.startsWith(spaced)
              ? 1
              : lo.includes(q) || sp.includes(spaced)
                ? 2
                : 3,
      };
    })
    .filter((h) => h.rank < 3)
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((h) => h.item);
}

async function readApiError(
  res: Response,
  fallback: string,
): Promise<{ error: string; code?: string }> {
  const body = (await res.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
    code?: unknown;
  } | null;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const error =
    typeof body?.error === 'string' && body.error.trim()
      ? body.error
      : typeof body?.message === 'string' && body.message.trim()
        ? body.message
        : code === 'STORAGE_FULL' || res.status === 413
          ? 'Workspace storage is full'
          : code === 'PAUSED' || res.status === 503
            ? 'This workspace is paused'
            : fallback;
  return { error, code };
}

async function fetchCustomEmoji(key: string): Promise<CustomEmojiItem[]> {
  const capturedScope = sessionSWRScope(key);
  if (!capturedScope || capturedScope !== getActiveSessionCacheScope()) {
    if (capturedScope) {
      clearCustomEmojiImages(capturedScope);
    }
    throw new Error('Session changed');
  }
  const seq = (latestSeqByKey.get(key) ?? 0) + 1;
  latestSeqByKey.set(key, seq);
  const res = await api.fetch(PATH, { cache: 'no-store' });
  const stale = () =>
    capturedScope !== getActiveSessionCacheScope() || seq !== latestSeqByKey.get(key);
  if (stale()) {
    if (capturedScope !== getActiveSessionCacheScope()) {
      clearCustomEmojiImages(capturedScope);
    }
    await res.body?.cancel?.().catch(() => {});
    throw new Error('Stale response');
  }
  if (res.status === 401 || res.status === 403) {
    clearCustomEmojiImages(capturedScope);
    return [];
  }
  if (!res.ok) {
    throw new Error(`Failed to load workspace emoji (${res.status})`);
  }
  const payload: unknown = await res.json().catch(() => null);
  if (stale()) {
    if (capturedScope !== getActiveSessionCacheScope()) {
      clearCustomEmojiImages(capturedScope);
    }
    throw new Error('Stale response');
  }
  const rows = validateCustomEmojiRows(payload);
  pruneCustomEmojiImages(
    capturedScope,
    rows.map((row) => row.image_url),
  );
  return rows;
}

function validateUpload(name: string, file: File | null): CustomEmojiMutationResult | null {
  if (!name) {
    return { ok: false, error: 'Name is required', field: 'name' };
  }
  if (!NAME_RE.test(name)) {
    return { ok: false, error: 'Use letters, numbers, and underscores only', field: 'name' };
  }
  if (!file) {
    return { ok: false, error: 'Choose an image file', field: 'file' };
  }
  if (file.type && !resolveAllowedCustomEmojiType(file.type)) {
    return { ok: false, error: 'Use a PNG, JPEG, GIF, or WebP image', field: 'file' };
  }
  if (file.size <= 0) {
    return { ok: false, error: 'Image file is empty', field: 'file' };
  }
  if (file.size > CUSTOM_EMOJI_MAX_BYTES) {
    return { ok: false, error: 'Image must be 256 KB or smaller', field: 'file' };
  }
  return null;
}

export function useCustomEmoji(options?: { enabled?: boolean }) {
  const { user, sessionCacheScope } = useAuth();
  const isActiveNonGuest = Boolean(user && sessionCacheScope && isActiveNonGuestRole(user.role));
  const key =
    (options?.enabled ?? true) && isActiveNonGuest ? sessionSWRKey(sessionCacheScope, PATH) : null;
  const { data, isLoading, mutate } = useSWR<CustomEmojiItem[]>(key, fetchCustomEmoji, {
    revalidateOnMount: true,
    revalidateOnFocus: true,
    dedupingInterval: 0,
    focusThrottleInterval: 0,
    keepPreviousData: false,
    shouldRetryOnError: false,
  });
  const deletingId = useSyncExternalStore(
    subscribeDelete,
    () => (sessionCacheScope && activeDelete?.scope === sessionCacheScope ? activeDelete.id : null),
    () => null,
  );
  const prevScopeRef = useRef<string | null>(sessionCacheScope);

  useEffect(() => {
    const prevScope = prevScopeRef.current;
    prevScopeRef.current = sessionCacheScope;
    if (prevScope && prevScope !== sessionCacheScope) {
      clearCustomEmojiImages(prevScope);
      clearPendingNotFoundRevalidations(prevScope);
    }
    if (
      sessionCacheScope &&
      (!isActiveNonGuest || getActiveSessionCacheScope() !== sessionCacheScope)
    ) {
      clearCustomEmojiImages(sessionCacheScope);
      clearPendingNotFoundRevalidations(sessionCacheScope);
    }
  }, [sessionCacheScope, isActiveNonGuest]);

  useEffect(() => {
    if (!isActiveNonGuest || !key || !sessionCacheScope || !Array.isArray(data)) {
      return;
    }
    if (getActiveSessionCacheScope() !== sessionCacheScope) {
      clearCustomEmojiImages(sessionCacheScope);
      return;
    }
    pruneCustomEmojiImages(
      sessionCacheScope,
      data.map((item) => item.image_url),
    );
  }, [isActiveNonGuest, key, sessionCacheScope, data]);

  const items = isActiveNonGuest && key && Array.isArray(data) ? data : EMPTY_ITEMS;
  const itemsRef = useRef<CustomEmojiItem[]>(items);
  itemsRef.current = items;

  useEffect(() => {
    if (!sessionCacheScope) {
      return;
    }
    return onActiveSessionRoleChange((nextRole, _prevRole, scope) => {
      if (scope === sessionCacheScope && !isActiveNonGuestRole(nextRole)) {
        clearPendingNotFoundRevalidations(scope);
        void mutate(EMPTY_ITEMS, { revalidate: false }).catch(() => undefined);
      }
    });
  }, [sessionCacheScope, mutate]);

  useEffect(() => {
    if (!sessionCacheScope || !isActiveNonGuest || !key) {
      return;
    }
    return onCustomEmojiNotFound((scope, imageUrl) => {
      if (scope !== sessionCacheScope || !isActiveNonGuest || !key) {
        return;
      }
      if (!itemsRef.current.some((item) => item.image_url === imageUrl)) {
        return;
      }
      if (pendingNotFoundRevalidations.has(key)) {
        return;
      }
      const revalidation = mutate().catch(() => undefined);
      pendingNotFoundRevalidations.set(key, revalidation);
      void revalidation.finally(() => {
        if (pendingNotFoundRevalidations.get(key) === revalidation) {
          pendingNotFoundRevalidations.delete(key);
        }
      });
    });
  }, [sessionCacheScope, isActiveNonGuest, key, mutate]);
  const byId = useMemo<ReadonlyMap<string, CustomEmojiItem>>(
    () => (items.length === 0 ? EMPTY_MAP : new Map(items.map((item) => [item.id, item]))),
    [items],
  );
  const canDelete = useCallback(
    (item: CustomEmojiItem) =>
      Boolean(
        isActiveNonGuest &&
          user &&
          (item.uploaded_by === user.id || user.role === 'owner' || user.role === 'admin'),
      ),
    [isActiveNonGuest, user],
  );

  const uploadCustomEmoji = useCallback(
    async (name: string, file: File | null): Promise<CustomEmojiMutationResult> => {
      if (
        !isActiveNonGuest ||
        !sessionCacheScope ||
        sessionCacheScope !== getActiveSessionCacheScope()
      ) {
        return { ok: false, error: 'You cannot add workspace emoji.', field: 'form' };
      }
      const invalid = validateUpload(name, file);
      if (invalid || !file) {
        return invalid!;
      }
      const scope = sessionCacheScope;
      try {
        const res = await api.upload(PATH, file, { fields: { name } });
        if (scope !== getActiveSessionCacheScope()) {
          clearCustomEmojiImages(scope);
          return { ok: false, error: 'Session changed', field: 'form' };
        }
        if (!res.ok) {
          if ((res.status === 401 || res.status === 403) && scope === getActiveSessionCacheScope()) {
            clearCustomEmojiImages(scope);
            void mutate?.(EMPTY_ITEMS, { revalidate: false }).catch(() => undefined);
          }
          const { error, code } = await readApiError(res, 'Could not add emoji');
          const field =
            code === 'NAME_TAKEN' || (res.status === 400 && /name/i.test(error))
              ? 'name'
              : code === 'FILE_TOO_LARGE' ||
                  code === 'STORAGE_FULL' ||
                  (res.status === 400 && /image|file|256/i.test(error))
                ? 'file'
                : 'form';
          return { ok: false, error, field };
        }
        if (scope === getActiveSessionCacheScope()) {
          await mutate?.().catch(() => undefined);
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error && err.message ? err.message : 'Could not add emoji',
          field: 'form',
        };
      }
    },
    [isActiveNonGuest, sessionCacheScope, mutate],
  );

  const deleteCustomEmoji = useCallback(
    async (id: string): Promise<CustomEmojiMutationResult> => {
      if (
        !isActiveNonGuest ||
        !sessionCacheScope ||
        sessionCacheScope !== getActiveSessionCacheScope()
      ) {
        return { ok: false, error: 'You cannot delete workspace emoji.' };
      }
      const scope = sessionCacheScope;
      if (activeDelete?.scope === scope) {
        return { ok: false, error: 'A delete is already in progress.' };
      }
      const targetImageUrl = byId.get(id)?.image_url ?? null;
      activeDelete = { scope, id };
      notifyDelete();
      try {
        const res = await api.delete(`${PATH}/${encodeURIComponent(id)}`);
        if (scope !== getActiveSessionCacheScope()) {
          clearCustomEmojiImages(scope);
          return { ok: false, error: 'Session changed' };
        }
        if (!res.ok) {
          if (scope === getActiveSessionCacheScope()) {
            if (res.status === 401 || res.status === 403) {
              clearCustomEmojiImages(scope);
              void mutate?.(EMPTY_ITEMS, { revalidate: false }).catch(() => undefined);
            } else if (res.status === 404) {
              if (targetImageUrl) {
                revokeCustomEmojiImage(scope, targetImageUrl);
              }
              void mutate?.(
                (rows) => {
                  if (!Array.isArray(rows)) {
                    return EMPTY_ITEMS;
                  }
                  const removed = rows.find((r) => r.id === id);
                  if (removed && removed.image_url !== targetImageUrl) {
                    revokeCustomEmojiImage(scope, removed.image_url);
                  }
                  return rows.filter((r) => r.id !== id);
                },
                { revalidate: true },
              ).catch(() => undefined);
            }
          }
          const { error } = await readApiError(res, 'Could not delete emoji');
          return { ok: false, error };
        }
        if (targetImageUrl) {
          revokeCustomEmojiImage(scope, targetImageUrl);
        }
        if (scope === getActiveSessionCacheScope()) {
          await mutate?.(
            (rows) => {
              if (!Array.isArray(rows)) {
                return EMPTY_ITEMS;
              }
              const removed = rows.find((r) => r.id === id);
              if (removed && removed.image_url !== targetImageUrl) {
                revokeCustomEmojiImage(scope, removed.image_url);
              }
              return rows.filter((r) => r.id !== id);
            },
            { revalidate: true },
          ).catch(() => undefined);
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error && err.message ? err.message : 'Could not delete emoji',
        };
      } finally {
        if (activeDelete?.scope === scope && activeDelete.id === id) {
          activeDelete = null;
          notifyDelete();
        }
      }
    },
    [isActiveNonGuest, sessionCacheScope, mutate, byId],
  );

  return {
    items,
    byId,
    deletingId,
    isLoading: Boolean(key && isLoading),
    canUse: isActiveNonGuest,
    canUpload: isActiveNonGuest,
    canDelete,
    uploadCustomEmoji,
    deleteCustomEmoji,
    sessionCacheScope,
    role: user?.role,
  };
}
