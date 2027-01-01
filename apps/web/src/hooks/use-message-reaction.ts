'use client';

import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { onActiveSessionCacheScopeChange } from '../lib/session-cache';

export const QUICK_REACTION_EMOJIS = ['👍', '❤️', '🎉'] as const;
export const QUICK_REACTION_MIN_VIEWPORT = 768;
export const QUICK_REACTION_MIN_WIDTH = 340;

const EMPTY_PENDING_EMOJIS: ReadonlySet<string> = new Set();
const EMPTY_PENDING_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map();
let pendingSnapshot: ReadonlyMap<string, ReadonlySet<string>> = EMPTY_PENDING_MAP;
let pendingEpoch = 0;
const pendingListeners = new Set<() => void>();

const notifyPendingListeners = () => {
  for (const listener of pendingListeners) listener();
};

onActiveSessionCacheScopeChange(() => {
  pendingEpoch += 1;
  if (pendingSnapshot !== EMPTY_PENDING_MAP) {
    pendingSnapshot = EMPTY_PENDING_MAP;
    notifyPendingListeners();
  }
});

export const subscribePendingReactions = (listener: () => void) => {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
};

export const getPendingReactionsSnapshot = () => pendingSnapshot;
const getPendingReactionsServerSnapshot = () => EMPTY_PENDING_MAP;

export function claimPendingReaction(msgId: string, emoji: string): (() => void) | null {
  const current = pendingSnapshot.get(msgId);
  if (current?.has(emoji)) return null;
  const claimedEpoch = pendingEpoch;
  const nextSet = new Set<string>(current);
  nextSet.add(emoji);
  const nextMap = new Map(pendingSnapshot);
  nextMap.set(msgId, nextSet);
  pendingSnapshot = nextMap;
  notifyPendingListeners();
  let released = false;
  return () => {
    if (released || claimedEpoch !== pendingEpoch) return;
    released = true;
    releasePendingReaction(msgId, emoji);
  };
}

function releasePendingReaction(msgId: string, emoji: string): void {
  const current = pendingSnapshot.get(msgId);
  if (!current?.has(emoji)) return;
  const nextMap = new Map(pendingSnapshot);
  if (current.size === 1) {
    nextMap.delete(msgId);
  } else {
    const nextSet = new Set<string>(current);
    nextSet.delete(emoji);
    nextMap.set(msgId, nextSet);
  }
  pendingSnapshot = nextMap.size === 0 ? EMPTY_PENDING_MAP : nextMap;
  notifyPendingListeners();
}

export function pendingEmojisForMessage(
  pending: ReadonlyMap<string, ReadonlySet<string>>,
  msgId: string,
): ReadonlySet<string> {
  return pending.get(msgId) ?? EMPTY_PENDING_EMOJIS;
}

export function usePendingMessageReactions(): ReadonlyMap<string, ReadonlySet<string>> {
  return useSyncExternalStore(
    subscribePendingReactions,
    getPendingReactionsSnapshot,
    getPendingReactionsServerSnapshot,
  );
}

export function watchQuickReactionsEnabled(containerRef: RefObject<HTMLElement | null>, onUpdate: (enabled: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    onUpdate(false);
    return () => {};
  }
  const viewportMq = window.matchMedia(`(min-width: ${QUICK_REACTION_MIN_VIEWPORT}px)`);
  const fineMq = window.matchMedia('(pointer: fine)');
  const coarseMq = window.matchMedia('(pointer: coarse)');
  const mqs = [viewportMq, fineMq, coarseMq] as const;
  let width = containerRef.current?.getBoundingClientRect().width ?? 0;
  const update = () => onUpdate(viewportMq.matches && window.innerWidth >= QUICK_REACTION_MIN_VIEWPORT && fineMq.matches && !coarseMq.matches && width >= QUICK_REACTION_MIN_WIDTH);
  const onChange = () => {
    width = containerRef.current?.getBoundingClientRect().width ?? 0;
    update();
  };
  update();
  for (const mq of mqs) mq.addEventListener?.('change', onChange);
  window.addEventListener('resize', onChange);
  const el = containerRef.current;
  const observer = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver((entries) => {
    width = entries[entries.length - 1]?.contentRect.width ?? el.getBoundingClientRect().width;
    update();
  }) : null;
  if (el && observer) observer.observe(el);
  return () => {
    observer?.disconnect();
    for (const mq of mqs) mq.removeEventListener?.('change', onChange);
    window.removeEventListener('resize', onChange);
  };
}

/** True only on desktop >=768px with a fine pointer and >=340px of usable row toolbar space. */
export function useQuickReactionsEnabled(containerRef: RefObject<HTMLElement | null>): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => watchQuickReactionsEnabled(containerRef, setEnabled), [containerRef]);
  return enabled;
}
