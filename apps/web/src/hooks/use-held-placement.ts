'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
import type { PlacedAction } from '@/lib/approval-place';

/** How long a card stays put after the person stops using it, before it may move (as piece 30's notices wait). */
export const RELEASE_MS = 200;

type Placed<A> = ReadonlyMap<string, readonly PlacedAction<A>[]>;

const NONE: ReadonlySet<string> = new Set();

/** Which message each action is drawn under. */
function anchorsOf<A extends { id: string }>(placed: Placed<A>): Map<string, string> {
  const where = new Map<string, string>();
  for (const [anchor, list] of placed) for (const { action } of list) where.set(action.id, anchor);
  return where;
}

/**
 * `next`, except that an action in `held` stays under the message it was drawn under before (`before`), while that
 * message is still on screen (`alive`). Everything else goes where `next` puts it.
 */
export function holdPlacement<A extends { id: string }>(next: Placed<A>, before: ReadonlyMap<string, string>,
  held: ReadonlySet<string>, alive: (messageId: string) => boolean): Map<string, PlacedAction<A>[]> {
  const out = new Map<string, PlacedAction<A>[]>();
  for (const [anchor, list] of next) {
    for (const entry of list) {
      const was = before.get(entry.action.id);
      const at = held.has(entry.action.id) && was !== undefined && was !== anchor && alive(was) ? was : anchor;
      const shown = out.get(at);
      if (shown) shown.push(entry);
      else out.set(at, [entry]);
    }
  }
  return out;
}

/** The action whose card holds `node`: the card is the element right after its hidden `[data-approval-place]` marker. */
export function actionAt(node: Node | null, root: Element | null): string | null {
  for (let element = node instanceof Element ? node : node?.parentElement ?? null; element && element !== root; element = element.parentElement) {
    const marker = element.previousElementSibling;
    if (marker?.hasAttribute('data-approval-place')) return marker.getAttribute('data-approval-place');
  }
  return null;
}

/** What a person works with: a focused element like these is in use wherever it is in a card. */
const CONTROL = 'a[href], button, input, select, textarea, summary, [contenteditable]:not([contenteditable="false"]), '
  + '[role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="tab"], [tabindex]:not([tabindex="-1"])';

/**
 * Whether focus on `element` holds its card: a control (Approve, Undo, Open post, View receipt, Check again), or
 * anything inside a waiting card. A receipt's own status line takes focus after a decision so it is not lost; that
 * alone is not use, so the receipt can still move under the agent's file (round 3, item 1).
 */
export function focusHolds(element: Element): boolean {
  return element.matches(CONTROL) || element.closest('[data-approval-card]') !== null;
}

/**
 * Cards placed under the agent's own message (lib/approval-place.ts) move when that message arrives. A card the person
 * is using does not: focus on a control in it or anywhere in a waiting card (focusHolds), a decision out or not yet in the server's list, a review, confirm step or details
 * open (AgentActionCard's onInUse). It moves once it has been idle for RELEASE_MS, so its own state, focus and controls
 * are never lost to the move (170, piece 32, round 2).
 *
 * Returns what to draw, and `reportInUse(actionId, inUse)` for each card's onInUse.
 */
export function useHeldPlacement<A extends { id: string }>(placed: Placed<A>, list: RefObject<HTMLElement | null>,
  shownIds: ReadonlySet<string>) {
  const alive = useCallback((messageId: string) => shownIds.has(messageId), [shownIds]);
  const [held, setHeld] = useState<ReadonlySet<string>>(NONE);
  const heldNow = useRef<ReadonlySet<string>>(NONE);
  const busy = useRef(new Set<string>());
  const release = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** In use now: the cards that said so, and the card that holds focus. */
  const inUseNow = useCallback(() => {
    const root = list.current;
    const now = new Set(busy.current);
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const focused = root && active && root.contains(active) && focusHolds(active) ? actionAt(active, root) : null;
    if (focused) now.add(focused);
    return now;
  }, [list]);
  const apply = useCallback((next: ReadonlySet<string>) => {
    const before = heldNow.current;
    if (next.size === before.size && [...next].every((id) => before.has(id))) return;
    heldNow.current = next;
    setHeld(next);
  }, []);
  /** A card taken up is held at once; one put down is let go RELEASE_MS later, if it is still idle then. */
  const sync = useCallback(() => {
    const now = inUseNow();
    const letGo = [...heldNow.current].some((id) => !now.has(id));
    apply(letGo ? new Set([...heldNow.current, ...now]) : now);
    if (!letGo) return;
    if (release.current) clearTimeout(release.current);
    release.current = setTimeout(() => { release.current = null; apply(inUseNow()); }, RELEASE_MS);
  }, [apply, inUseNow]);

  const reportInUse = useCallback((actionId: string, inUse: boolean) => {
    if (inUse) busy.current.add(actionId);
    else busy.current.delete(actionId);
    sync();
  }, [sync]);

  useEffect(() => {
    // On the document: the list may be drawn after this runs. A card taken up is held at once, before anything else
    // can draw; focusout comes before the next focusin, so where focus went is read once both are done.
    const onFocusIn = () => sync();
    const onFocusOut = () => queueMicrotask(sync);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => { document.removeEventListener('focusin', onFocusIn); document.removeEventListener('focusout', onFocusOut); };
  }, [sync]);
  useEffect(() => () => { if (release.current) clearTimeout(release.current); }, []);

  // Where each card was drawn last, so a held card stays there. Kept by content: a new list object with the same
  // places (a fallback list read again on every render) changes nothing, so no render can follow another.
  const [where, setWhere] = useState<{ key: string; map: ReadonlyMap<string, string> }>(() => ({ key: '', map: new Map() }));
  const result = useMemo(() => holdPlacement(placed, where.map, held, alive), [placed, where, held, alive]);
  useBrowserLayoutEffect(() => {
    const map = anchorsOf(result);
    const key = [...map].map(([id, anchor]) => `${id}>${anchor}`).sort().join('|');
    setWhere((before) => (before.key === key ? before : { key, map }));
  }, [result]);
  return { placed: result as ReadonlyMap<string, readonly PlacedAction<A>[]>, reportInUse };
}
