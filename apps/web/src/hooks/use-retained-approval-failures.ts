'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { AgentAction } from '@/components/agent-action-card';
import { settledApprovalSnapshot } from '@/lib/agent-action-presentation';
import { getActiveSessionCacheScope } from '@/lib/session-cache';

type Retained = { group: string; action: AgentAction };

/** Enough for a day of approvals in one tab. */
const KEPT = 50;
const NONE: readonly Retained[] = [];
// Beside the components, so opening a task and coming back finds them, and
// tied to who is signed in where, so nobody else reads them in this tab.
let kept: { scope: string | null; entries: readonly Retained[] } = { scope: null, entries: NONE };
const watchers = new Set<() => void>();
const watch = (changed: () => void) => { watchers.add(changed); return () => { watchers.delete(changed); }; };
const read = () => (kept.scope === getActiveSessionCacheScope() ? kept.entries : NONE);

/**
 * Keeps an approval on screen after the list it came from drops the settled
 * action, until the person leaves the app: a failed one with its reason, a
 * finished one as its receipt. `group` is where the card was shown (an Inbox
 * lane, a message id).
 */
export function useRetainedApprovalFailures() {
  const retained = useSyncExternalStore(watch, read, () => NONE);

  const retain = useCallback((group: string, action: AgentAction, result: unknown) => {
    const settled = settledApprovalSnapshot(action, result);
    if (!settled) return;
    const entries = [...read().filter((entry) => entry.action.id !== action.id), { group, action: settled }];
    kept = { scope: getActiveSessionCacheScope(), entries: entries.slice(-KEPT) };
    for (const changed of watchers) changed();
  }, []);

  /** What is kept for `group` that `live` no longer lists. */
  const retainedFor = useCallback((group: string, live: readonly { id: string }[] = []) => retained
    .filter((entry) => entry.group === group && !live.some((action) => action.id === entry.action.id))
    .map((entry) => entry.action), [retained]);

  return { retain, retainedFor };
}
