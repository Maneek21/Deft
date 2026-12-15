'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';

// Motion (170): quiet and quick. The values live in globals.css (--motion-fast/base/slow, --ease-enter/leave, --motion-rise);
// what JS animates reads them there, so the one reduced-motion rule, which sets them to 0, stops it too. Everything here
// uses Element.animate: where a browser lacks it, nothing moves and the page simply appears.

export type MotionSpeed = 'fast' | 'base' | 'slow';
/** The same values as globals.css, for when the page's CSS cannot be read. */
export const MOTION_MS: Record<MotionSpeed, number> = { fast: 120, base: 180, slow: 240 };

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Whether the person asked for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** A duration token as the page's CSS sets it now, in ms: 0 when the person asked for less motion. */
export function motionMs(el: Element, speed: MotionSpeed): number {
  if (prefersReducedMotion()) return 0;
  const raw = getComputedStyle(el).getPropertyValue(`--motion-${speed}`).trim();
  const value = Number.parseFloat(raw);
  if (!raw || Number.isNaN(value)) return MOTION_MS[speed];
  return /\dms$/.test(raw) ? value : /\ds$/.test(raw) ? value * 1000 : value;
}

/** The easing for what enters, or for what leaves. */
export function motionEase(el: Element, kind: 'enter' | 'leave'): string {
  return getComputedStyle(el).getPropertyValue(`--ease-${kind}`).trim() || (kind === 'enter' ? 'cubic-bezier(0.2, 0, 0, 1)' : 'cubic-bezier(0.4, 0, 1, 1)');
}

function riseOf(el: Element): string {
  return getComputedStyle(el).getPropertyValue('--motion-rise').trim() || '6px';
}

/**
 * Whether a screen changed between two keys. null is "not known yet" (a chat before its channel is known): it is no
 * change, and the first key ever known is not one either, so nothing plays on the first load.
 */
export function screenChanged(previous: string | null, next: string | null): boolean {
  return previous !== null && next !== null && previous !== next;
}

const FIXED_CANDIDATE = '[class*="fixed"], [style*="fixed"]';

/** Fixed things (a task open full screen on a phone, a review bar, a page's scrim) inside `el`. Candidates by class or style, then checked. */
export function holdsFixed(el: Element): boolean {
  for (const candidate of el.querySelectorAll(FIXED_CANDIDATE)) {
    if (getComputedStyle(candidate).position === 'fixed') return true;
  }
  return false;
}

/** Whether one change inside the screen made something fixed: a node added (or inside it), or a class or style changed on it. */
function addsFixed(record: MutationRecord): boolean {
  if (record.type === 'attributes') return record.target instanceof Element && record.target.matches(FIXED_CANDIDATE) && getComputedStyle(record.target).position === 'fixed';
  return [...record.addedNodes].some((node) => node instanceof Element && ((node.matches(FIXED_CANDIDATE) && getComputedStyle(node).position === 'fixed') || holdsFixed(node)));
}

/** The screen box, and the last screen it showed. The layout makes one; the page that knows its destination announces it. */
export type ScreenEntrance = { announce(screen: string | null): void };

export const ScreenEntranceContext = createContext<ScreenEntrance | null>(null);

/**
 * Fades a new screen in with a small rise: another place, or another channel. Not on the first load, not on a re-render,
 * once per destination. Opacity and translate only, on the screen's own box, so nothing else moves; it never blocks input.
 * A transform makes the box hold what is fixed inside it, so while something fixed is inside (or appears during the 240 ms)
 * the screen only fades: what is fixed stays where it is, on the whole screen.
 */
export function useScreenEntrance(box: RefObject<HTMLElement | null>): ScreenEntrance {
  const last = useRef<string | null>(null);
  return useMemo<ScreenEntrance>(() => ({
    announce(screen) {
      if (screen === null) return;
      const previous = last.current;
      last.current = screen;
      if (!screenChanged(previous, screen)) return;
      const el = box.current;
      if (!el || typeof el.animate !== 'function') return;
      const duration = motionMs(el, 'slow');
      el.getAnimations?.().forEach((running) => { if (running.id === 'deft-screen-enter') running.cancel(); });
      if (duration <= 0) return;
      const fadeOnly: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];
      const fixedNow = holdsFixed(el);
      const run = el.animate(fixedNow ? fadeOnly : [{ opacity: 0, translate: `0 ${riseOf(el)}` }, { opacity: 1, translate: '0 0' }], { duration, easing: motionEase(el, 'enter') });
      run.id = 'deft-screen-enter';
      if (fixedNow || typeof MutationObserver === 'undefined') return;
      // Something fixed that opens while the screen rises (a task link that resolves): from then on, only the fade.
      const watch = new MutationObserver((records) => {
        if (!records.some(addsFixed)) return;
        (run.effect as KeyframeEffect | null)?.setKeyframes(fadeOnly);
        watch.disconnect();
      });
      watch.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
      const stop = () => watch.disconnect();
      run.addEventListener('finish', stop);
      run.addEventListener('cancel', stop);
    },
  }), [box]);
}

/** Tells the screen box which destination is on it now. `entrance` defaults to the one the layout provides. */
export function useAnnounceScreen(screen: string | null, entrance?: ScreenEntrance | null) {
  const provided = useContext(ScreenEntranceContext);
  const target = entrance ?? provided;
  useBrowserLayoutEffect(() => { target?.announce(screen); }, [target, screen]);
}

const latestSlide = new WeakMap<HTMLElement, Animation>();

/**
 * Slides a segmented control's chosen pill from one choice to the next: one indicator, moved by translate, its width
 * eased on that lone absolute span (it moves nothing else and keeps its round ends). At rest the chosen choice draws its
 * own pill, as before; while `data-sliding` is on the track it gives its fill to the indicator, which then goes away again.
 */
export function slideTabIndicator(track: HTMLElement, pill: HTMLElement, from: HTMLElement, to: HTMLElement): Animation | null {
  pill.getAnimations?.().forEach((running) => running.cancel());
  const duration = motionMs(track, 'base');
  if (duration <= 0 || typeof pill.animate !== 'function' || from === to || to.offsetWidth === 0 || !from.isConnected) return null;
  pill.style.top = `${to.offsetTop}px`;
  pill.style.height = `${to.offsetHeight}px`;
  track.setAttribute('data-sliding', '');
  const run = pill.animate(
    [{ transform: `translateX(${from.offsetLeft}px)`, width: `${from.offsetWidth}px` }, { transform: `translateX(${to.offsetLeft}px)`, width: `${to.offsetWidth}px` }],
    { duration, easing: motionEase(track, 'enter'), fill: 'forwards' },
  );
  latestSlide.set(pill, run);
  // The latest slide hands the fill back and leaves no size behind; one that a newer slide cancelled keeps the track sliding.
  // The hand-over keeps colour-only transitions (data-settling) while the chosen fill comes back, and commits that style
  // at once, so the fill is solid from its first frame instead of fading in from transparent; the hover fade returns a
  // frame later.
  const done = () => {
    if (latestSlide.get(pill) !== run) return;
    latestSlide.delete(pill);
    track.setAttribute('data-settling', '');
    track.removeAttribute('data-sliding');
    run.cancel();
    pill.style.top = '';
    pill.style.height = '';
    getComputedStyle(to).getPropertyValue('background-color');
    requestAnimationFrame(() => track.removeAttribute('data-settling'));
  };
  run.addEventListener('finish', done);
  run.addEventListener('cancel', done);
  return run;
}

/**
 * Keeps an indicator sliding under whichever choice `chosen` finds in `track` after `value` changes. Not on the first
 * render. The choices keep their own roles (tabs with aria-selected, or a group of buttons with aria-pressed).
 */
export function useSlidingIndicator(track: RefObject<HTMLElement | null>, pill: RefObject<HTMLElement | null>, value: unknown, chosen: (track: HTMLElement) => HTMLElement | null) {
  const shown = useRef<HTMLElement | null>(null);
  useBrowserLayoutEffect(() => {
    const list = track.current;
    const now = list ? chosen(list) : null;
    const was = shown.current;
    shown.current = now;
    if (list && pill.current && was && now && was !== now) slideTabIndicator(list, pill.current, was, now);
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps -- only a new choice slides
}

/**
 * Messages that arrived live (a socket `message:new`, a post's answer) and wait for their row. Each plays once: a row that
 * is hidden when it appears (the list behind Docs) is passed over for good, so showing the list again replays nothing.
 * History, older pages, retries and a catch-up after a reconnect are never marked, so they never play.
 */
export class ArrivalQueue {
  private scope: string | null | undefined = undefined;
  private waiting = new Map<string, number>();
  private handled = new Set<string>();
  /** More at once than this is a load, not people talking. */
  static readonly BURST = 5;
  /** A mark whose row has not appeared by then is dropped (a reply, or a message this list does not show). */
  static readonly WAIT_MS = 1000;
  private static readonly KEEP = 200;

  private enter(scope: string | null) {
    if (scope === this.scope) return;
    this.scope = scope;
    this.waiting.clear();
    this.handled.clear();
  }

  get pending(): boolean { return this.waiting.size > 0; }

  mark(scope: string | null, id: string, now: number) {
    this.enter(scope);
    if (!this.handled.has(id)) this.waiting.set(id, now);
  }

  /** The rows to play now. `find` gives a row and whether it shows, or null while it is not there yet. */
  take<T>(scope: string | null, find: (id: string) => { row: T; visible: boolean } | null, now: number): T[] {
    this.enter(scope);
    const play: T[] = [];
    for (const [id, at] of [...this.waiting]) {
      const found = find(id);
      if (!found) {
        if (now - at > ArrivalQueue.WAIT_MS) this.waiting.delete(id);
        continue;
      }
      this.waiting.delete(id);
      this.handled.add(id);
      if (found.visible) play.push(found.row);
    }
    while (this.handled.size > ArrivalQueue.KEEP) this.handled.delete(this.handled.values().next().value!);
    return play.length > ArrivalQueue.BURST ? [] : play;
  }
}

/**
 * Rises a live message's row into the list in `box` once, when it first shows. Rows carry `data-message-id`. Returns
 * `mark(id)` for the live paths. Nothing runs on a commit with nothing waiting.
 */
export function useArrivalMotion(scope: string | null, box: RefObject<HTMLElement | null>): (id: string) => void {
  const queue = useRef<ArrivalQueue | null>(null);
  queue.current ??= new ArrivalQueue();
  const scopeRef = useRef(scope);
  useBrowserLayoutEffect(() => { scopeRef.current = scope; }, [scope]);
  useBrowserLayoutEffect(() => {
    const waiting = queue.current;
    const list = box.current;
    if (!waiting?.pending || !list) return;
    const rows = waiting.take(scope, (id) => {
      const row = list.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      return row ? { row, visible: row.getClientRects().length > 0 } : null;
    }, performance.now());
    if (!rows.length) return;
    const duration = motionMs(list, 'base');
    if (duration <= 0) return;
    const easing = motionEase(list, 'enter');
    const rise = riseOf(list);
    for (const row of rows) {
      if (typeof row.animate === 'function') row.animate([{ opacity: 0, translate: `0 ${rise}` }, { opacity: 1, translate: '0 0' }], { duration, easing }).id = 'deft-arrive';
    }
  });
  return useCallback((id: string) => { queue.current?.mark(scopeRef.current, id, performance.now()); }, []);
}

/** Fades in what is inside `box` after `key` changes (the side menu folded or unfolded). Not on the first render. */
export function useFadeChildrenOnChange(box: RefObject<HTMLElement | null>, key: unknown) {
  const first = useRef(true);
  useBrowserLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = box.current;
    if (!el) return;
    const duration = motionMs(el, 'base');
    if (duration <= 0) return;
    const easing = motionEase(el, 'enter');
    for (const child of el.children) if (typeof (child as HTMLElement).animate === 'function') child.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing });
  }, [key]);
}
