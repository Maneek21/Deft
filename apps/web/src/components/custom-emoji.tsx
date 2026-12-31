'use client';

import { useEffect, useRef, useState } from 'react';
import { OctagonMinus } from 'lucide-react';
import { api } from '@/lib/api';
import {
  getActiveSessionCacheScope,
  onActiveSessionCacheScopeChange,
  onActiveSessionRoleChange,
} from '@/lib/session-cache';
import { onSessionEnd } from '@/lib/session-local-data';
import {
  ALLOWED_CUSTOM_EMOJI_TYPES,
  CUSTOM_EMOJI_MAX_BYTES,
  isActiveNonGuestRole,
  isValidCustomEmojiImageUrl,
  parseCustomEmojiToken,
  resolveAllowedCustomEmojiType,
  type CustomEmojiItem,
} from '@/hooks/use-custom-emoji';

export const MAX_CONCURRENT_LOADS = 6;
export const CUSTOM_EMOJI_IDLE_REVOKE_MS = 45_000;

type CustomEmojiImageState =
  | { status: 'loading'; url: null }
  | { status: 'loaded'; url: string }
  | { status: 'failed'; url: null };

type SubscriberCallback = (state: CustomEmojiImageState) => void;
type NotFoundListener = (sessionScope: string, imageUrl: string) => void;

type LoaderEntry = {
  key: string;
  sessionScope: string;
  imageUrl: string;
  status: 'queued' | 'loading' | 'loaded';
  subscribers: Set<SubscriberCallback>;
  url: string | null;
  controller: AbortController | null;
  revokeTimer: ReturnType<typeof setTimeout> | null;
  generation: number;
};

type RetryBucket = {
  sessionScope: string;
  imageUrl: string;
  subscribers: Set<SubscriberCallback>;
};

const entries = new Map<string, LoaderEntry>();
const loadQueue: LoaderEntry[] = [];
const inFlightEntries = new Set<LoaderEntry>();
const retryBuckets = new Map<string, RetryBucket>();
const notFoundListeners = new Set<NotFoundListener>();
let nextGeneration = 1;
let focusListenerAttached = false;
let drainScheduled = false;

export function onCustomEmojiNotFound(listener: NotFoundListener): () => void {
  notFoundListeners.add(listener);
  return () => {
    notFoundListeners.delete(listener);
  };
}

function notifyCustomEmojiNotFound(sessionScope: string, imageUrl: string): void {
  if (!sessionScope || !imageUrl || getActiveSessionCacheScope() !== sessionScope) {
    return;
  }
  for (const listener of [...notFoundListeners]) {
    if (!notFoundListeners.has(listener)) {
      continue;
    }
    try {
      listener(sessionScope, imageUrl);
    } catch {
      // Isolate listener errors so remaining subscribers still run.
    }
  }
}

function makeEntryKey(sessionScope: string, imageUrl: string): string {
  return `${sessionScope}\0${imageUrl}`;
}

function createEntry(key: string, sessionScope: string, imageUrl: string): LoaderEntry {
  nextGeneration += 1;
  return {
    key,
    sessionScope,
    imageUrl,
    status: 'queued',
    subscribers: new Set(),
    url: null,
    controller: null,
    revokeTimer: null,
    generation: nextGeneration,
  };
}

function removeFromQueue(entry: LoaderEntry): void {
  const index = loadQueue.indexOf(entry);
  if (index >= 0) {
    loadQueue.splice(index, 1);
  }
}

function attachFocusListener(): void {
  if (focusListenerAttached || typeof window === 'undefined') {
    return;
  }
  focusListenerAttached = true;
  window.addEventListener('focus', handleWindowFocus);
}

function detachFocusListener(): void {
  if (!focusListenerAttached || typeof window === 'undefined') {
    return;
  }
  focusListenerAttached = false;
  window.removeEventListener('focus', handleWindowFocus);
}

function syncFocusListener(): void {
  if (retryBuckets.size > 0) {
    attachFocusListener();
  } else {
    detachFocusListener();
  }
}

function registerRetryWaiters(
  key: string,
  sessionScope: string,
  imageUrl: string,
  subscribers: readonly SubscriberCallback[],
): void {
  if (subscribers.length === 0) {
    return;
  }
  let bucket = retryBuckets.get(key);
  if (!bucket) {
    bucket = {
      sessionScope,
      imageUrl,
      subscribers: new Set(),
    };
    retryBuckets.set(key, bucket);
  }
  for (const subscriber of subscribers) {
    bucket.subscribers.add(subscriber);
  }
  syncFocusListener();
}

function removeRetryWaiter(key: string, subscriber: SubscriberCallback): void {
  const bucket = retryBuckets.get(key);
  if (!bucket) {
    return;
  }
  bucket.subscribers.delete(subscriber);
  if (bucket.subscribers.size === 0) {
    retryBuckets.delete(key);
    syncFocusListener();
  }
}

function disposeEntry(entry: LoaderEntry, notifyStatus?: CustomEmojiImageState): boolean {
  entry.generation += 1;
  if (entries.get(entry.key) === entry) {
    entries.delete(entry.key);
  }
  removeFromQueue(entry);
  if (entry.revokeTimer !== null) {
    clearTimeout(entry.revokeTimer);
    entry.revokeTimer = null;
  }
  if (entry.controller) {
    const controller = entry.controller;
    entry.controller = null;
    controller.abort();
  }
  const wasInFlight = inFlightEntries.delete(entry);
  const urlToRevoke = entry.url;
  entry.url = null;
  const subscribers = [...entry.subscribers];
  entry.subscribers.clear();
  if (notifyStatus) {
    for (const subscriber of subscribers) {
      subscriber(notifyStatus);
    }
  }
  if (urlToRevoke) {
    URL.revokeObjectURL(urlToRevoke);
  }
  return wasInFlight;
}

function scheduleIdleRevoke(entry: LoaderEntry): void {
  if (entry.revokeTimer !== null) {
    clearTimeout(entry.revokeTimer);
  }
  const expectedGeneration = entry.generation;
  entry.revokeTimer = setTimeout(() => {
    if (entries.get(entry.key) !== entry || entry.generation !== expectedGeneration) {
      return;
    }
    if (entry.subscribers.size > 0) {
      entry.revokeTimer = null;
      return;
    }
    if (disposeEntry(entry)) {
      drainQueue();
    }
  }, CUSTOM_EMOJI_IDLE_REVOKE_MS);
}

function scheduleDrainQueue(): void {
  if (drainScheduled) {
    return;
  }
  drainScheduled = true;
  queueMicrotask(() => {
    drainScheduled = false;
    drainQueue();
  });
}

function enqueueEntry(entry: LoaderEntry): void {
  if (!loadQueue.includes(entry)) {
    loadQueue.push(entry);
  }
  scheduleDrainQueue();
}

function drainQueue(): void {
  while (inFlightEntries.size < MAX_CONCURRENT_LOADS && loadQueue.length > 0) {
    const entry = loadQueue.shift()!;
    if (entries.get(entry.key) !== entry) {
      continue;
    }
    if (entry.subscribers.size === 0 || getActiveSessionCacheScope() !== entry.sessionScope) {
      disposeEntry(entry);
      continue;
    }
    void loadEntry(entry);
  }
}

async function loadEntry(entry: LoaderEntry): Promise<void> {
  const expectedGeneration = entry.generation;
  const controller = new AbortController();
  entry.controller = controller;
  entry.status = 'loading';
  inFlightEntries.add(entry);

  const isStale = (): boolean =>
    entries.get(entry.key) !== entry ||
    entry.generation !== expectedGeneration ||
    controller.signal.aborted ||
    entry.subscribers.size === 0 ||
    getActiveSessionCacheScope() !== entry.sessionScope;

  const failEntry = (transient: boolean): void => {
    if (entries.get(entry.key) !== entry || entry.generation !== expectedGeneration) {
      return;
    }
    const subscribers = [...entry.subscribers];
    const shouldRetry =
      transient &&
      subscribers.length > 0 &&
      getActiveSessionCacheScope() === entry.sessionScope;
    if (entry.controller === controller) {
      entry.controller = null;
    }
    const freedInFlight = disposeEntry(entry);
    if (shouldRetry) {
      registerRetryWaiters(entry.key, entry.sessionScope, entry.imageUrl, subscribers);
    }
    for (const subscriber of subscribers) {
      subscriber({ status: 'failed', url: null });
    }
    if (freedInFlight) {
      drainQueue();
    }
  };

  try {
    if (isStale()) {
      return;
    }
    const res = await api.fetch(entry.imageUrl, {
      signal: controller.signal,
      cache: 'no-store',
      once: true,
    });
    if (isStale()) {
      await res.body?.cancel?.().catch(() => {});
      return;
    }
    const rawHeaderType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const headerType = ALLOWED_CUSTOM_EMOJI_TYPES.has(rawHeaderType)
      ? resolveAllowedCustomEmojiType(rawHeaderType)
      : null;
    if (!res.ok || !headerType) {
      const denied = !res.ok && (res.status === 401 || res.status === 403);
      const notFound = !res.ok && res.status === 404;
      const transient = !res.ok && (res.status === 429 || res.status >= 500);
      if (entry.controller === controller) {
        entry.controller = null;
      }
      if (denied) {
        clearCustomEmojiImages(entry.sessionScope);
      } else {
        failEntry(transient);
        if (notFound) {
          notifyCustomEmojiNotFound(entry.sessionScope, entry.imageUrl);
        }
      }
      await res.body?.cancel?.().catch(() => {});
      return;
    }
    const blob = await res.blob();
    if (isStale()) {
      return;
    }
    const rawBlobType = blob.type.split(';')[0]!.trim().toLowerCase();
    const blobType = rawBlobType ? resolveAllowedCustomEmojiType(rawBlobType) : null;
    if (
      blob.size <= 0 ||
      blob.size > CUSTOM_EMOJI_MAX_BYTES ||
      (rawBlobType && (!ALLOWED_CUSTOM_EMOJI_TYPES.has(rawBlobType) || !blobType))
    ) {
      failEntry(false);
      return;
    }
    const fixedAllowedType = blobType ?? headerType;
    const bytes = await blob.arrayBuffer();
    if (isStale()) {
      return;
    }
    if (bytes.byteLength <= 0 || bytes.byteLength > CUSTOM_EMOJI_MAX_BYTES) {
      failEntry(false);
      return;
    }
    const safeBlob = new Blob([new Uint8Array(bytes)], { type: fixedAllowedType });
    const objectUrl = URL.createObjectURL(safeBlob);
    if (!objectUrl.startsWith('blob:')) {
      failEntry(false);
      return;
    }
    if (isStale()) {
      URL.revokeObjectURL(objectUrl);
      return;
    }
    entry.controller = null;
    entry.status = 'loaded';
    entry.url = objectUrl;
    for (const subscriber of [...entry.subscribers]) {
      subscriber({ status: 'loaded', url: objectUrl });
    }
  } catch {
    if (!isStale()) {
      failEntry(true);
    }
  } finally {
    if (entry.controller === controller) {
      entry.controller = null;
    }
    if (inFlightEntries.delete(entry)) {
      drainQueue();
    }
  }
}

function handleWindowFocus(): void {
  detachFocusListener();
  const pendingBuckets = [...retryBuckets.entries()];
  retryBuckets.clear();
  const activeScope = getActiveSessionCacheScope();
  for (const [key, bucket] of pendingBuckets) {
    if (
      bucket.subscribers.size === 0 ||
      bucket.sessionScope !== activeScope ||
      !isValidCustomEmojiImageUrl(bucket.imageUrl)
    ) {
      continue;
    }
    const existing = entries.get(key);
    if (existing) {
      if (existing.revokeTimer !== null) {
        clearTimeout(existing.revokeTimer);
        existing.revokeTimer = null;
      }
      for (const subscriber of bucket.subscribers) {
        existing.subscribers.add(subscriber);
      }
      if (existing.status === 'loaded' && existing.url && existing.url.startsWith('blob:')) {
        for (const subscriber of [...bucket.subscribers]) {
          subscriber({ status: 'loaded', url: existing.url });
        }
      } else {
        for (const subscriber of [...bucket.subscribers]) {
          subscriber({ status: 'loading', url: null });
        }
      }
      continue;
    }
    const entry = createEntry(key, bucket.sessionScope, bucket.imageUrl);
    for (const subscriber of bucket.subscribers) {
      entry.subscribers.add(subscriber);
    }
    entries.set(key, entry);
    for (const subscriber of [...entry.subscribers]) {
      subscriber({ status: 'loading', url: null });
    }
    enqueueEntry(entry);
  }
}

function purgeInactiveScopes(): void {
  const activeScope = getActiveSessionCacheScope();
  let freedInFlight = false;
  for (const [key, bucket] of [...retryBuckets.entries()]) {
    if (bucket.sessionScope !== activeScope) {
      retryBuckets.delete(key);
    }
  }
  syncFocusListener();
  for (const entry of [...entries.values()]) {
    if (entry.sessionScope !== activeScope) {
      if (disposeEntry(entry, { status: 'failed', url: null })) {
        freedInFlight = true;
      }
    }
  }
  if (freedInFlight) {
    drainQueue();
  }
}

export function revokeCustomEmojiImage(sessionScope: string, imageUrl: string): void {
  if (!sessionScope || !imageUrl) {
    return;
  }
  const key = makeEntryKey(sessionScope, imageUrl);
  retryBuckets.delete(key);
  syncFocusListener();
  const entry = entries.get(key);
  if (!entry) {
    return;
  }
  if (disposeEntry(entry, { status: 'failed', url: null })) {
    drainQueue();
  }
}

export function pruneCustomEmojiImages(
  sessionScope: string,
  validImageUrls: Iterable<string>,
): void {
  if (!sessionScope) {
    return;
  }
  const validSet = new Set(validImageUrls);
  let freedInFlight = false;
  for (const [key, bucket] of [...retryBuckets.entries()]) {
    if (bucket.sessionScope === sessionScope && !validSet.has(bucket.imageUrl)) {
      retryBuckets.delete(key);
    }
  }
  syncFocusListener();
  for (const entry of [...entries.values()]) {
    if (entry.sessionScope === sessionScope && !validSet.has(entry.imageUrl)) {
      if (disposeEntry(entry, { status: 'failed', url: null })) {
        freedInFlight = true;
      }
    }
  }
  if (freedInFlight) {
    drainQueue();
  }
}

export function clearCustomEmojiImages(sessionScope?: string): void {
  let freedInFlight = false;
  for (const [key, bucket] of [...retryBuckets.entries()]) {
    if (sessionScope === undefined || bucket.sessionScope === sessionScope) {
      retryBuckets.delete(key);
    }
  }
  syncFocusListener();
  for (const entry of [...entries.values()]) {
    if (sessionScope === undefined || entry.sessionScope === sessionScope) {
      if (disposeEntry(entry, { status: 'failed', url: null })) {
        freedInFlight = true;
      }
    }
  }
  if (freedInFlight) {
    drainQueue();
  }
}

function reportCustomEmojiImageError(
  sessionScope: string,
  imageUrl: string,
  failedUrl: string,
): void {
  const key = makeEntryKey(sessionScope, imageUrl);
  retryBuckets.delete(key);
  syncFocusListener();
  const entry = entries.get(key);
  if (!entry || entry.url !== failedUrl) {
    return;
  }
  if (disposeEntry(entry, { status: 'failed', url: null })) {
    drainQueue();
  }
}

function getLoadedCustomEmojiUrl(sessionScope: string, imageUrl: string): string | null {
  if (
    !sessionScope ||
    !isValidCustomEmojiImageUrl(imageUrl) ||
    getActiveSessionCacheScope() !== sessionScope
  ) {
    return null;
  }
  const entry = entries.get(makeEntryKey(sessionScope, imageUrl));
  if (!entry || entry.status !== 'loaded' || !entry.url || !entry.url.startsWith('blob:')) {
    return null;
  }
  return entry.url;
}

function subscribeCustomEmojiImage(
  sessionScope: string,
  imageUrl: string,
  subscriber: SubscriberCallback,
): { initial: CustomEmojiImageState; unsubscribe: () => void } {
  purgeInactiveScopes();
  if (
    !sessionScope ||
    !isValidCustomEmojiImageUrl(imageUrl) ||
    getActiveSessionCacheScope() !== sessionScope
  ) {
    return {
      initial: { status: 'failed', url: null },
      unsubscribe: () => {},
    };
  }
  const key = makeEntryKey(sessionScope, imageUrl);
  let entry = entries.get(key);
  let initial: CustomEmojiImageState;
  if (entry) {
    if (entry.revokeTimer !== null) {
      clearTimeout(entry.revokeTimer);
      entry.revokeTimer = null;
    }
    entry.subscribers.add(subscriber);
    initial =
      entry.status === 'loaded' && entry.url && entry.url.startsWith('blob:')
        ? { status: 'loaded', url: entry.url }
        : { status: 'loading', url: null };
  } else {
    entry = createEntry(key, sessionScope, imageUrl);
    entry.subscribers.add(subscriber);
    const pendingBucket = retryBuckets.get(key);
    let adoptedWaiters: SubscriberCallback[] = [];
    if (pendingBucket && pendingBucket.sessionScope === sessionScope) {
      retryBuckets.delete(key);
      syncFocusListener();
      adoptedWaiters = [...pendingBucket.subscribers];
      for (const waiter of adoptedWaiters) {
        entry.subscribers.add(waiter);
      }
    }
    entries.set(key, entry);
    for (const waiter of adoptedWaiters) {
      if (waiter !== subscriber) {
        waiter({ status: 'loading', url: null });
      }
    }
    initial = { status: 'loading', url: null };
    enqueueEntry(entry);
  }

  let unsubscribed = false;
  const unsubscribe = () => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;
    removeRetryWaiter(key, subscriber);
    const current = entries.get(key);
    if (!current || !current.subscribers.delete(subscriber)) {
      return;
    }
    if (current.subscribers.size > 0) {
      return;
    }
    if (getActiveSessionCacheScope() !== current.sessionScope) {
      if (disposeEntry(current)) {
        scheduleDrainQueue();
      }
      return;
    }
    if (current.status === 'loaded' && current.url) {
      scheduleIdleRevoke(current);
      return;
    }
    if (disposeEntry(current)) {
      scheduleDrainQueue();
    }
  };

  return { initial, unsubscribe };
}

onSessionEnd(() => {
  clearCustomEmojiImages();
});

onActiveSessionCacheScopeChange((nextScope, prevScope) => {
  if (prevScope && prevScope !== nextScope) {
    clearCustomEmojiImages(prevScope);
  }
  purgeInactiveScopes();
});

onActiveSessionRoleChange((nextRole, _prevRole, scope) => {
  if (!isActiveNonGuestRole(nextRole)) {
    clearCustomEmojiImages(scope ?? undefined);
  }
});

const UnavailableCustomEmoji = ({ size }: { size: number }) => (
  <span
    role="img"
    aria-label="Unavailable emoji"
    title="Unavailable emoji"
    className="inline-flex flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] align-middle"
    style={{
      width: size,
      height: size,
      color: 'var(--outline)',
      background: 'var(--surface-container)',
    }}
  >
    <OctagonMinus size={Math.max(12, size - 4)} strokeWidth={1.7} aria-hidden />
  </span>
);

export function CustomEmojiImage({
  emoji,
  size = 20,
  sessionScope,
  role,
  inline = false,
  isReaction = false,
}: {
  emoji: CustomEmojiItem;
  size?: 18 | 20;
  sessionScope: string | null;
  role: string | undefined;
  inline?: boolean;
  isReaction?: boolean;
}) {
  const roleAllowed = isActiveNonGuestRole(role);
  const isAllowed =
    Boolean(sessionScope) &&
    roleAllowed &&
    isValidCustomEmojiImageUrl(emoji.image_url) &&
    getActiveSessionCacheScope() === sessionScope;
  const activeKey = isAllowed && sessionScope ? makeEntryKey(sessionScope, emoji.image_url) : null;

  const [state, setState] = useState<{
    key: string | null;
    status: 'loading' | 'loaded' | 'failed';
    url: string | null;
  }>(() => {
    if (!activeKey || !sessionScope) {
      return { key: activeKey, status: 'failed', url: null };
    }
    const cachedUrl = getLoadedCustomEmojiUrl(sessionScope, emoji.image_url);
    if (cachedUrl) {
      return { key: activeKey, status: 'loaded', url: cachedUrl };
    }
    return { key: activeKey, status: 'loading', url: null };
  });

  const prevScopeRef = useRef<string | null>(sessionScope);

  useEffect(() => {
    const prevScope = prevScopeRef.current;
    prevScopeRef.current = sessionScope;
    if (prevScope && prevScope !== sessionScope) {
      clearCustomEmojiImages(prevScope);
    }
    if (sessionScope && (!roleAllowed || getActiveSessionCacheScope() !== sessionScope)) {
      clearCustomEmojiImages(sessionScope);
    }
  }, [sessionScope, roleAllowed]);

  useEffect(() => {
    if (!activeKey || !sessionScope || !roleAllowed) {
      setState({ key: activeKey, status: 'failed', url: null });
      return;
    }
    let active = true;
    const { initial, unsubscribe } = subscribeCustomEmojiImage(
      sessionScope,
      emoji.image_url,
      (next) => {
        if (!active) {
          return;
        }
        setState({ key: activeKey, status: next.status, url: next.url });
      },
    );
    setState((prev) =>
      prev.key === activeKey && prev.status === initial.status && prev.url === initial.url
        ? prev
        : { key: activeKey, status: initial.status, url: initial.url },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [activeKey, sessionScope, emoji.image_url, roleAllowed]);

  if (!isAllowed || (state.key === activeKey && state.status === 'failed')) {
    return inline ? <>{`:${emoji.name}:`}</> : <UnavailableCustomEmoji size={size} />;
  }

  const loadedUrl =
    state.key === activeKey && state.status === 'loaded' && state.url && state.url.startsWith('blob:')
      ? state.url
      : null;

  if (!loadedUrl) {
    if (inline) {
      return (
        <span
          aria-label={`:${emoji.name}:`}
          className="inline pointer-events-none rounded-[var(--radius-sm)] align-baseline"
          style={{
            paddingInline: '0.5em',
            background: 'var(--surface-container)',
          }}
        >
          {'\u2060'}
        </span>
      );
    }
    return (
      <span
        aria-hidden="true"
        className="inline-block flex-shrink-0 rounded-[var(--radius-sm)] align-middle"
        style={{ width: size, height: size, background: 'var(--surface-container)' }}
      />
    );
  }

  if (inline) {
    return (
      <img
        src={loadedUrl}
        alt={`:${emoji.name}:`}
        data-custom-emoji-reaction={isReaction ? '' : undefined}
        width={size}
        height={size}
        draggable={false}
        className="inline pointer-events-none object-contain align-baseline"
        style={{ width: '1em', height: '1em', verticalAlign: 'baseline' }}
        onError={() => {
          if (sessionScope) {
            reportCustomEmojiImageError(sessionScope, emoji.image_url, loadedUrl);
          }
          setState({ key: activeKey, status: 'failed', url: null });
        }}
      />
    );
  }

  return (
    <img
      src={loadedUrl}
      alt={`:${emoji.name}:`}
      data-custom-emoji-reaction={isReaction ? '' : undefined}
      width={size}
      height={size}
      draggable={false}
      className="inline-block flex-shrink-0 object-contain align-middle"
      style={{ width: size, height: size }}
      onError={() => {
        if (sessionScope) {
          reportCustomEmojiImageError(sessionScope, emoji.image_url, loadedUrl);
        }
        setState({ key: activeKey, status: 'failed', url: null });
      }}
    />
  );
}

export function CustomEmojiReaction({
  token,
  customById,
  size = 18,
  sessionScope,
  role,
}: {
  token: string;
  customById: ReadonlyMap<string, CustomEmojiItem> | undefined;
  size?: 18 | 20;
  sessionScope: string | null;
  role: string | undefined;
}) {
  const roleAllowed = isActiveNonGuestRole(role);
  const prevScopeRef = useRef<string | null>(sessionScope);

  useEffect(() => {
    const prevScope = prevScopeRef.current;
    prevScopeRef.current = sessionScope;
    if (prevScope && prevScope !== sessionScope) {
      clearCustomEmojiImages(prevScope);
    }
    if (sessionScope && (!roleAllowed || getActiveSessionCacheScope() !== sessionScope)) {
      clearCustomEmojiImages(sessionScope);
    }
  }, [sessionScope, roleAllowed]);

  const id = parseCustomEmojiToken(token);
  if (!id) {
    return null;
  }
  const item =
    sessionScope && roleAllowed && getActiveSessionCacheScope() === sessionScope
      ? customById?.get(id)
      : undefined;
  return item ? (
    <CustomEmojiImage
      emoji={item}
      size={size}
      sessionScope={sessionScope}
      role={role}
      isReaction
    />
  ) : (
    <UnavailableCustomEmoji size={size} />
  );
}
