'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FocusEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import {
  NOTIFICATION_TOAST_MS,
  NOTIFICATION_TOAST_PHONE_BELOW,
  NOTIFICATION_TOAST_SHORT_BELOW,
  NOTIFICATION_TOAST_SUMMARY_ID,
  phoneNotificationToast,
  type NotificationToast,
  type NotificationToastStack,
} from '@/lib/notification-toast';
import { prefersReducedMotion } from '@/lib/motion';

/** How long a card takes to fade out once its time is up. */
const FADE_MS = 200;

/**
 * The in-app pop-ups for arriving notifications (169). Each card opens its item, can be dismissed, and fades on its
 * own after NOTIFICATION_TOAST_MS, but not while the pointer is over it or keyboard focus is in it. Which
 * notifications pop up, and the stack of three with "+N more", are lib/notification-toast.ts. Each place a card can
 * stand is on the page all the time, empty until something arrives, so a screen reader announces each new card
 * (politely).
 *
 * Where they stand (usePlacement): in the shell's bottom notice column (components/bottom-notices.tsx), stacked with
 * its other notices, unless there they would lie over what an open conversation shows: its messages, an approval
 * card's buttons, the message box. Then they take their own room right under that conversation's header (NoticeSlot),
 * and the conversation gives way to them. That is decided by measuring the screen when they arrive, and kept until
 * they have all gone, so the cards never jump from one place to the other.
 *
 * Below 640 px wide, or under 500 px high (a phone, also on its side), there is one card at a time, and two or more
 * arrivals show as one "N new messages" card (or "N new notifications" when they are not all messages) that opens the
 * Inbox (phoneNotificationToast). So too under a conversation's header where three would not leave the conversation
 * room. Nothing shows, and no card's time runs, while a phone's open call sheet is up or while the room under the
 * header is out of sight (the keyboard has pushed it off the screen); the cards show, with their full time, after.
 */
export function NotificationToasts({
  stack, onOpen, onDismiss, onMore, onDismissAll,
}: {
  stack: NotificationToastStack;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
  onMore: () => void;
  /** Closes every card: the phone's "N new messages" card stands for all of them. */
  onDismissAll?: () => void;
}) {
  const phone = useSyncExternalStore(subscribePhone, isPhone, () => false);
  const active = stack.cards.length > 0 || stack.more > 0;
  const place = usePlacement(active, phone);
  const into = place?.at === 'slot' ? place.slot.querySelector<HTMLElement>(':scope > [data-notification-toasts-top]') : null;
  const one = phone || (place?.at === 'slot' && place.one);
  const card = place && one ? phoneNotificationToast(stack) : null;
  const summary = card?.id === NOTIFICATION_TOAST_SUMMARY_ID;
  const dismissAll = useCallback(() => {
    if (onDismissAll) onDismissAll();
    else for (const each of stack.cards) onDismiss(each.id);
  }, [onDismissAll, onDismiss, stack.cards]);
  const open = useCallback((chosen: NotificationToast) => { if (chosen.id === NOTIFICATION_TOAST_SUMMARY_ID) onMore(); else onOpen(chosen); }, [onMore, onOpen]);
  const dismiss = useCallback((id: string) => { if (id === NOTIFICATION_TOAST_SUMMARY_ID) dismissAll(); else onDismiss(id); }, [dismissAll, onDismiss]);

  // Under a header the room names itself while it holds cards (an empty one in every conversation would only be noise).
  useLayoutEffect(() => {
    if (!into) return;
    into.setAttribute('role', 'region');
    into.setAttribute('aria-label', 'Notifications');
    return () => { into.removeAttribute('role'); into.removeAttribute('aria-label'); };
  }, [into]);

  // How far down the cards under a header reach, for the bottom notice column to stop under them
  // (components/bottom-notices.tsx). Written again whenever they, or the screen they are seen on, change.
  useEffect(() => {
    const root = document.documentElement;
    if (!into) { root.style.removeProperty('--notice-top'); return; }
    const write = () => {
      const rect = into.getBoundingClientRect();
      if (rect.height > 0) root.style.setProperty('--notice-top', `${Math.ceil(rect.bottom)}px`);
      else root.style.removeProperty('--notice-top');
    };
    write();
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(write) : null;
    sizes?.observe(into);
    const view = window.visualViewport;
    window.addEventListener('resize', write);
    view?.addEventListener('resize', write);
    view?.addEventListener('scroll', write);
    return () => {
      sizes?.disconnect();
      window.removeEventListener('resize', write);
      view?.removeEventListener('resize', write);
      view?.removeEventListener('scroll', write);
      root.style.removeProperty('--notice-top');
    };
  }, [into]);

  const cards = !place ? null : one
    // The summary stays the same card as more arrive: its count changes in place (one polite update per arrival),
    // focus on it stays, and each arrival gives it its full time again, unless the pointer or focus holds it.
    ? card && <ToastCard key={card.id} card={card} life={summary ? card.title : undefined} onOpen={open} onDismiss={dismiss} />
    : (
      <>
        {stack.cards.map((each) => (
          <ToastCard key={each.id} card={each} onOpen={onOpen} onDismiss={onDismiss} />
        ))}
        {stack.more > 0 && (
          <button
            type="button"
            onClick={onMore}
            className="deft-control pointer-events-auto min-h-[32px] self-end rounded-lg px-3 py-1.5 text-[12px] font-medium"
            style={{ background: 'var(--surface-container)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)', color: 'var(--foreground)' }}
          >
            +{stack.more} more
          </button>
        )}
      </>
    );

  return (
    <>
      <div ref={useCornerMark()} role="region" aria-label="Notifications" aria-live="polite" className="flex flex-shrink-0 flex-col gap-2 empty:absolute">
        {place?.at === 'corner' ? cards : null}
      </div>
      {into && createPortal(cards, into)}
    </>
  );
}

/** The corner's own place in the bottom column, where the size of a stack there is measured from (cornerZone). */
let cornerRegion: HTMLElement | null = null;
function useCornerMark() {
  return useCallback((element: HTMLDivElement | null) => { cornerRegion = element; }, []);
}

/** A phone: narrow, or short (a phone on its side). */
const PHONE_QUERY = `(max-width: ${NOTIFICATION_TOAST_PHONE_BELOW - 0.02}px), (max-height: ${NOTIFICATION_TOAST_SHORT_BELOW - 0.02}px)`;
const isPhone = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
function subscribePhone(listener: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/**
 * The most a card takes: its title and two lines (the most of its text it shows), its padding, and the 44 px a finger
 * needs. Measured off the screen before the cards are there, so the most is what counts.
 */
const CARD_MOST = 84;
/** Room under a header for one card: the card and the room's own padding (8 px above and below). */
const ONE_NEEDS = 16 + CARD_MOST;
/** For the stack: three cards, "+N more" (32 px) and the gaps between them. */
const STACK_NEEDS = 16 + 3 * CARD_MOST + 3 * 8 + 32;
/** What a conversation keeps of its list at least while cards stand under its header: a row of buttons, whole. */
const LIST_LEAST = 64;

type Decision =
  | { at: 'corner' }
  | { at: 'slot'; slot: HTMLElement; one: boolean }
  /** Somewhere for them, but not yet: under the header there is not room for even one (`need`, once measured). */
  | { at: 'wait'; slot: HTMLElement | null; need?: number };
type Place = { at: 'corner' } | { at: 'slot'; slot: HTMLElement; one: boolean };

/**
 * Where the cards that are up now stand, or null while they wait: nothing to show, a phone's open call sheet is up
 * (it covers most of the screen, with its own header and Minimize at the top; components/huddle-overlay.tsx), there
 * is no room for one, or the room for them under a header is out of sight. Decided when they arrive (decide) and kept
 * until they have all gone: looked at again only when the screen changes size, when that conversation goes or is
 * covered by another (on a phone a thread opens over its channel), or when what it holds grows so the cards would
 * leave it too little room (then fewer: one card, or none until there is room). A dialog, the search or the phone's
 * menu opened over the header changes nothing: the cards stay where they are, the same cards, their time going on.
 */
function usePlacement(active: boolean, phone: boolean): Place | null {
  const [place, setPlace] = useState<Place | null>(null);
  const live = useRef({ active, phone });
  live.current = { active, phone };
  const look = useRef<(resized?: boolean) => void>(() => {});
  useLayoutEffect(() => {
    let decision: Decision | null = null;
    const run = (resized = false) => {
      const { active: up, phone: small } = live.current;
      const held = [...document.querySelectorAll('[data-huddle-view="sheet-phone"]')].some((sheet) => sheet.getBoundingClientRect().height > 0);
      if (!up) decision = null;
      else if (!held) {
        // A card measured too tall for the room waits until the room grows (or the screen changes): deciding again
        // at once would show it, find it too tall, and hide it, over and over.
        const waiting = decision?.at === 'wait' && decision.need !== undefined && decision.slot && usable(decision.slot) && roomFor(decision.slot) < decision.need;
        if (!decision || resized || (decision.at === 'wait' && !waiting) || (decision.at === 'slot' && !usable(decision.slot))) decision = decide(small);
        else if (decision.at === 'slot') {
          // What the cards there take now, measured (long previews make a card taller than CARD_MOST), or what they
          // would take; fewer when the room has less: the stack becomes one card, and one card waits.
          const room = roomFor(decision.slot);
          const one = decision.one || small;
          const need = Math.max(one ? ONE_NEEDS : STACK_NEEDS, taken(decision.slot));
          if (room < need) decision = !one && room >= ONE_NEEDS ? { ...decision, one: true } : { at: 'wait', slot: decision.slot, need: one ? need : ONE_NEEDS };
        }
      }
      const next: Place | null = !up || held || !decision || decision.at === 'wait' ? null
        : decision.at === 'corner' ? decision
          : inView(decision.slot) ? decision : null;
      setPlace((now) => (same(now, next) ? now : next));
    };
    look.current = run;
    run();
    let frame = 0;
    let grew = false;
    const soon = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; const r = grew; grew = false; run(r); }); };
    const resized = () => { grew = true; soon(); };
    const changes = typeof MutationObserver === 'function' ? new MutationObserver(soon) : null;
    changes?.observe(document.body, { childList: true, subtree: true });
    const view = window.visualViewport;
    window.addEventListener('resize', resized);
    view?.addEventListener('resize', soon);
    view?.addEventListener('scroll', soon);
    return () => {
      changes?.disconnect();
      window.removeEventListener('resize', resized);
      view?.removeEventListener('resize', soon);
      view?.removeEventListener('scroll', soon);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  // Arrivals, and the last one going, are decided at once: before the screen is drawn.
  useLayoutEffect(() => { look.current(); }, [active, phone]);
  return place;
}

const same = (one: Place | null, other: Place | null) => one === other || (one !== null && other !== null && one.at === other.at
  && (one.at === 'corner' || (other.at === 'slot' && one.slot === other.slot && one.one === other.one)));

/** A conversation still there, shown, and not covered by another (space-chat.tsx makes a covered one inert). */
function usable(slot: HTMLElement) {
  const column = slot.parentElement;
  if (!slot.isConnected || !column || column.inert) return false;
  const rect = column.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** What floats over a conversation and is not part of the page under it: the notices and the call. */
const FLOATING = '#deft-bottom-notices, [data-notification-toasts-top], [data-huddle-view]';

/**
 * The conversations on screen that can take the cards (NoticeSlot): those not covered by another (on a phone an open
 * thread lies over its channel). The notices and the call floating over one do not count.
 */
function roomSlots(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-notice-slot]')].filter((slot) => {
    const column = slot.parentElement;
    if (!column || !usable(slot)) return false;
    const rect = column.getBoundingClientRect();
    let hit: Element | null | undefined = document.elementsFromPoint(rect.left + rect.width / 2, Math.max(rect.top, 0) + 4).find((element) => !element.closest(FLOATING));
    // The conversation it is in: a thread can be drawn inside its channel's column, over it.
    while (hit && !hit.querySelector(':scope > [data-notice-slot]')) hit = hit.parentElement;
    return hit === column;
  });
}

/**
 * Where the cards go now. The bottom column, unless the stack there would lie over what a conversation on screen
 * shows (crossesContent); then under that conversation's header, as many as leave it room (roomFor).
 */
function decide(phone: boolean): Decision {
  const zone = cornerZone(phone ? CARD_MOST : STACK_NEEDS - 16);
  const over = zone ? roomSlots().filter((slot) => crossesContent(slot, zone)) : [];
  const slot = over[over.length - 1];
  if (!slot) return { at: 'corner' };
  const room = roomFor(slot);
  if (!phone && room >= STACK_NEEDS) return { at: 'slot', slot, one: false };
  if (room >= ONE_NEEDS) return { at: 'slot', slot, one: true };
  return { at: 'wait', slot };
}

type Box = { left: number; right: number; top: number; bottom: number };
const crosses = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

/** Where a stack of `tall` px would stand in the bottom column: above the notices already in it. */
function cornerZone(tall: number): Box | null {
  const column = document.getElementById('deft-bottom-notices');
  if (!column) return null;
  const rect = column.getBoundingClientRect();
  const style = getComputedStyle(column);
  const left = rect.left + parseFloat(style.paddingLeft);
  const right = rect.right - parseFloat(style.paddingRight);
  const bottom = rect.bottom - parseFloat(style.paddingBottom);
  // The column's content, without the cards' own place in it: the notices they would stand above.
  const others = [...column.children].filter((child) => child !== cornerRegion && child.getBoundingClientRect().height > 0)
    .reduce((most, child) => Math.min(most, child.getBoundingClientRect().top), bottom);
  const top = Math.max(0, Math.min(others, bottom) - (others < bottom ? 8 : 0) - tall);
  return right > left ? { left, right, top, bottom } : null;
}

/**
 * Whether anything the conversation shows lies in `zone`: a line of a message's text, a control (an approval card's
 * buttons, a reaction, the message box), a picture. What its list has scrolled out of sight does not count, nor what
 * is not drawn (a message's buttons that show only under the pointer).
 */
function crossesContent(slot: HTMLElement, zone: Box): boolean {
  const column = slot.parentElement!;
  if (!crosses(column.getBoundingClientRect(), zone)) return false;
  const list = lists.get(slot)?.current ?? null;
  const shown = list?.getBoundingClientRect();
  const seen = (element: Element, box: Box): Box | null => {
    if (!list || !shown || !list.contains(element)) return box;
    const top = Math.max(box.top, shown.top);
    const bottom = Math.min(box.bottom, shown.bottom);
    return bottom > top ? { left: box.left, right: box.right, top, bottom } : null;
  };
  const drawn = (element: Element) => typeof element.checkVisibility !== 'function' || element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  // An approval card is read and pressed as one thing: a card over any of it covers it, its empty right too.
  for (const element of column.querySelectorAll('section[data-approval-card], button, a[href], input, textarea, select, [role="button"], [contenteditable="true"], img, video')) {
    if (element.closest(FLOATING)) continue;
    const box = seen(element, element.getBoundingClientRect());
    if (box && crosses(box, zone) && drawn(element)) return true;
  }
  const words = document.createTreeWalker(column, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
  const range = document.createRange();
  for (let node = words.nextNode(); node; node = words.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest(FLOATING) || !crosses(parent.getBoundingClientRect(), zone) || !drawn(parent)) continue;
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      const box = seen(parent, line);
      if (box && crosses(box, zone)) return true;
    }
  }
  return false;
}

/**
 * How much room the cards could take under the slot's header: the conversation's height, less everything in it that
 * keeps its size (the header, the message box, the call and typing lines; not the list, which gives way), less what
 * the list keeps at least.
 */
function roomFor(slot: HTMLElement): number {
  const column = slot.parentElement;
  if (!column) return 0;
  // The part of it on screen: a column whose list keeps a least height grows past the bottom of the screen as the
  // cards take room, and its own height would then always seem to have room for them.
  const rect = column.getBoundingClientRect();
  const height = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
  const kept = [...column.children].filter((child) => {
    if (child === slot) return false;
    const style = getComputedStyle(child);
    return style.flexGrow === '0' && style.position !== 'absolute' && style.position !== 'fixed';
  })
    .reduce((sum, child) => sum + child.getBoundingClientRect().height, 0);
  return height - kept - LIST_LEAST;
}

/** The height the cards under this header take now, their room's padding included; 0 when none stand there. */
function taken(slot: HTMLElement): number {
  const into = slot.querySelector(':scope > [data-notification-toasts-top]');
  return into && into.childElementCount > 0 ? into.getBoundingClientRect().height : 0;
}

/** The room under a header can be seen: the phone's keyboard has not pushed it above the top of what shows. */
function inView(slot: HTMLElement) {
  const view = window.visualViewport;
  const top = view ? view.offsetTop : 0;
  const bottom = top + (view ? view.height : window.innerHeight);
  const rect = slot.getBoundingClientRect();
  return rect.top >= top - 1 && rect.top + ONE_NEEDS <= bottom + 1;
}

/** Each conversation's list, for the room under its header to measure what it shows. */
const lists = new WeakMap<HTMLElement, RefObject<HTMLElement | null>>();

/** What NoticeSlot keeps in view when the cards take their room: an approval card's buttons, and the last message. */
const ACTIONS = 'section[data-approval-card] button';

/**
 * A conversation's room for its notification cards, right under its header (space-chat.tsx, thread-panel.tsx). The
 * cards take their own room there instead of lying over anything: the messages give way to them. The list scrolls by
 * as much as they move, so nothing on screen moves, except where that would hide what was in view at the top: an
 * approval card's buttons the person was looking at, or a conversation's only messages. Then the list scrolls less,
 * as much as keeps the most of those in view (keepInView). A conversation too short to scroll that far is given the
 * difference at its end for as long as it needs it.
 */
export function NoticeSlot({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = slot.current;
    if (!element) return;
    lists.set(element, listRef);
    if (typeof ResizeObserver !== 'function') return () => { lists.delete(element); };
    let height = element.getBoundingClientRect().height;
    // The list is read when it is needed: a conversation shows it only once its messages have loaded.
    let list: HTMLElement | null = null;
    let extra = 0;
    let base = 0;
    // Where the messages and the list's box stood on screen when last settled. Measured, not counted: when the cards
    // get smaller the browser may already have moved the list, and said so, before this hears of it.
    let contentAt = 0;
    let boxAt = 0;
    const content = (into: HTMLElement) => (into.firstElementChild ?? into).getBoundingClientRect().top;
    const record = () => { if (list) { boxAt = list.getBoundingClientRect().top; contentAt = content(list); } };
    // Room at the end, only as much as scrolling to `at` needs: none once the list is long enough by itself.
    const room = (into: HTMLElement, at: number) => {
      const top = into.getBoundingClientRect().top;
      const end = Math.max(0, ...[...into.children].map((child) => child.getBoundingClientRect().bottom - top)) + into.scrollTop;
      const need = Math.max(0, Math.ceil(at + into.clientHeight - end - base));
      if (need === extra) return;
      extra = need;
      into.style.paddingBottom = extra ? `${base + extra}px` : '';
    };
    /**
     * The cards grew by `grown` px and the list's box went down by as much. Scrolled by all of it, nothing moves; by
     * less, what it shows moves down by the difference. How much less (0 to `grown`): as little as keeps in view the
     * most of what was in view, whole, before (an approval card's buttons count twice, the last message once).
     * `moved`: how far the messages stand below where they were.
     */
    const keepInView = (into: HTMLElement, moved: number, grown: number) => {
      const box = into.getBoundingClientRect();
      const marks: { top: number; bottom: number; weight: number }[] = [];
      const mark = (element: Element | undefined, weight: number) => {
        const r = element?.getBoundingClientRect();
        if (!r || r.height === 0) return;
        // Where it stood before, the list's box then from boxAt to the same bottom.
        const top = r.top - moved;
        const bottom = r.bottom - moved;
        if (top >= boxAt - 0.5 && bottom <= box.bottom + 0.5 && bottom - top <= box.height) marks.push({ top, bottom, weight });
      };
      for (const button of into.querySelectorAll(ACTIONS)) mark(button, 2);
      const rows = into.querySelectorAll('[data-message-id], [data-knowledge-row]');
      mark(rows[rows.length - 1], 1);
      if (marks.length === 0) return 0;
      const inView = (down: number) => marks.reduce((sum, m) => sum + (m.top + down >= box.top - 0.5 && m.bottom + down <= box.bottom + 0.5 ? m.weight : 0), 0);
      const tries = [0, ...marks.flatMap((m) => [box.top - m.top, box.bottom - m.bottom])].map((down) => Math.min(grown, Math.max(0, Math.ceil(down)))).sort((a, b) => a - b);
      let best = 0;
      let most = -1;
      for (const down of tries) { const count = inView(down); if (count > most) { most = count; best = down; } }
      return best;
    };
    const sizes = new ResizeObserver(() => {
      const now = element.getBoundingClientRect().height;
      const change = now - height;
      height = now;
      const into = meet();
      if (!into) return;
      // The list changed size for its own reasons: that is where things stand now.
      if (!change) { record(); return; }
      const moved = content(into) - contentAt;
      const want = Math.max(0, into.scrollTop + moved - (change > 0 ? keepInView(into, moved, change) : 0));
      room(into, want);
      into.scrollTop = want;
      record();
    });
    const meet = () => {
      const now = listRef.current;
      if (now === list) return list;
      if (list) { list.style.paddingBottom = ''; sizes.unobserve(list); }
      list = now;
      extra = 0;
      base = list ? parseFloat(getComputedStyle(list).paddingBottom) || 0 : 0;
      if (list) sizes.observe(list);
      record();
      return list;
    };
    // A scroll of the person's own (the list's box where it was): where they are now, and less room once not needed.
    const onScroll = (event: Event) => {
      const target = listRef.current;
      if (!target || event.target !== target) return;
      meet();
      if (Math.abs(target.getBoundingClientRect().top - boxAt) > 0.5) return;
      if (extra) room(target, target.scrollTop);
      contentAt = content(target);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    sizes.observe(element);
    meet();
    return () => {
      sizes.disconnect();
      lists.delete(element);
      document.removeEventListener('scroll', onScroll, { capture: true });
      if (list) list.style.paddingBottom = '';
    };
  }, [listRef]);
  return (
    <div ref={slot} data-notice-slot="" className="flex-shrink-0">
      {/* Where the cards stand (NotificationToasts), there before any arrives so each one is announced. */}
      <div data-notification-toasts-top="" aria-live="polite" className="pointer-events-none flex flex-col gap-2 sm:ml-auto sm:w-full sm:max-w-[384px] [&:not(:empty)]:px-3 [&:not(:empty)]:py-2" />
    </div>
  );
}

function ToastCard({
  card, life, onOpen, onDismiss,
}: {
  card: NotificationToast;
  /** When this changes, the card's time starts again from the full NOTIFICATION_TOAST_MS (a new arrival). */
  life?: string;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const remaining = useRef(NOTIFICATION_TOAST_MS);
  const startedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hovered = useRef(false);
  const focused = useRef(false);

  const stop = useCallback(() => {
    if (timer.current === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
  }, []);
  const start = useCallback(() => {
    if (timer.current !== undefined || hovered.current || focused.current) return;
    startedAt.current = Date.now();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setLeaving(true);
    }, remaining.current);
  }, []);

  // Stopped, not just cleared, on cleanup: an effect run twice (React's StrictMode, or a remount) starts the
  // time again from where it was, instead of finding a stale timer and leaving the card up for good.
  useEffect(() => {
    start();
    return stop;
  }, [start, stop]);

  // A new arrival on the same card: its full time again, still held while the pointer or focus is on it.
  const lived = useRef(life);
  useEffect(() => {
    if (lived.current === life) return;
    lived.current = life;
    stop();
    remaining.current = NOTIFICATION_TOAST_MS;
    setLeaving(false);
    start();
  }, [life, start, stop]);

  useEffect(() => {
    if (!leaving) return;
    // Under reduced motion it goes at once (motion 170).
    if (prefersReducedMotion()) { onDismiss(card.id); return; }
    const done = setTimeout(() => onDismiss(card.id), FADE_MS);
    return () => clearTimeout(done);
  }, [leaving, card.id, onDismiss]);

  const pause = () => { if (!leaving) stop(); };
  const resume = () => { if (!leaving) start(); };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    focused.current = false;
    resume();
  };

  return (
    <div
      data-notification-toast
      onMouseEnter={() => { hovered.current = true; pause(); }}
      onMouseLeave={() => { hovered.current = false; resume(); }}
      onFocus={() => { focused.current = true; pause(); }}
      onBlur={onBlur}
      // Leaving (motion 170): nothing on it can be reached, by pointer or keyboard, while it fades.
      inert={leaving}
      className="deft-motion-rise pointer-events-auto flex items-start gap-1 rounded-xl p-2 motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-[var(--ease-leave)]"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        boxShadow: 'var(--shadow-pop)',
        color: 'var(--foreground)',
        opacity: leaving ? 0 : 1,
        pointerEvents: leaving ? 'none' : undefined,
      }}
    >
      <button type="button" onClick={() => onOpen(card)} className="flex min-w-0 flex-1 flex-col justify-center rounded-lg px-1.5 py-1 text-left max-sm:min-h-11 pointer-coarse:min-h-11">
        <span data-toast-title className="block truncate text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>{card.title}</span>
        {card.body && (
          <span className="mt-0.5 line-clamp-2 block break-words text-[12px] leading-[1.4]" style={{ color: 'var(--muted)' }}>{card.body}</span>
        )}
      </button>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(card.id)}
        className="deft-control flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
        style={{ color: 'var(--muted)' }}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
