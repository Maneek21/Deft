'use client';

import { useEffect, type RefObject } from 'react';

const STOPS = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]';

/** What Tab stops at inside `list`, in order. */
export function focusStops(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>(STOPS)).filter((element) => element.getClientRects().length > 0);
}

/** Whether a window is open on the screen. One that is on the page but hidden does not count: an open call keeps its phone sheet there on a laptop. */
export function windowOpen(): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some((element) => element.getClientRects().length > 0);
}

/**
 * Keeps the keyboard in an open list when the control it was on goes away or is switched off (a row that was cleared,
 * "Mark seen" once all is seen): it moves to the next control, or else to the list itself. It never lands on a button
 * of another approval, where one more Enter would approve it. A window open above the list keeps its own focus.
 */
export function useKeepFocusIn(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const list = ref.current;
    if (!list) return;
    let last: HTMLElement | null = null;
    let order: HTMLElement[] = [];
    let approval: Element | null = null;
    const approvalOf = (element: Element) => element.closest('[data-approval]');
    const remember = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || active === list || !list.contains(active)) return;
      last = active;
      order = focusStops(list);
      approval = approvalOf(active);
    };
    const check = () => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== last) { remember(); return; }
      if (!last) return;
      if (last.isConnected && !last.matches(':disabled')) {
        if (active === last) remember();
        return;
      }
      if (windowOpen()) return;
      const stops = new Set(focusStops(list));
      const at = order.indexOf(last);
      const next = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0)).reverse()].find((element) => stops.has(element));
      const other = next && approvalOf(next);
      last = null;
      (next && (!other || other === approval) ? next : list).focus();
    };
    remember();
    list.addEventListener('focusin', remember);
    const changes = new MutationObserver(check);
    changes.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'] });
    return () => {
      list.removeEventListener('focusin', remember);
      changes.disconnect();
    };
  }, [ref]);
}
