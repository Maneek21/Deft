'use client';

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

// Motion (170): quiet and quick. The values live in globals.css (--motion-fast/base/slow, --ease-enter/leave, --motion-rise);
// what JS animates reads them there, so the one reduced-motion rule, which sets them to 0, stops it too.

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

/**
 * Whether a screen changed between two keys. null is "not known yet" (a chat before its channel is known): it is no
 * change, and the first key ever known is not one either, so nothing plays on the first load.
 */
export function screenChanged(previous: string | null, next: string | null): boolean {
  return previous !== null && next !== null && previous !== next;
}

/**
 * Fades the screen in `ref` in with a small rise when `screen` changes: a route, or a channel. Not on the first load and
 * not on a re-render. Opacity and translate only, on the screen's own box, so nothing else moves; it never blocks input.
 */
export function useScreenEnter(ref: RefObject<HTMLElement | null>, screen: string | null) {
  const last = useRef<string | null>(null);
  useBrowserLayoutEffect(() => {
    if (screen === null) return;
    const previous = last.current;
    last.current = screen;
    if (!screenChanged(previous, screen)) return;
    const el = ref.current;
    if (!el || typeof el.animate !== 'function') return;
    const duration = motionMs(el, 'slow');
    if (duration <= 0) return;
    const rise = getComputedStyle(el).getPropertyValue('--motion-rise').trim() || '6px';
    el.getAnimations?.().forEach((running) => { if (running.id === 'deft-screen-enter') running.cancel(); });
    const run = el.animate([{ opacity: 0, translate: `0 ${rise}` }, { opacity: 1, translate: '0 0' }], { duration, easing: motionEase(el, 'enter') });
    run.id = 'deft-screen-enter';
  }, [screen]);
}

const latestSlide = new WeakMap<HTMLElement, Animation>();

/**
 * Slides a segmented control's chosen pill from one tab to the next: one indicator, moved by transform. At rest the chosen
 * tab draws its own pill, as before; while `data-sliding` is on the track it gives it to the indicator.
 */
export function slideTabIndicator(track: HTMLElement, pill: HTMLElement, from: HTMLElement, to: HTMLElement): Animation | null {
  pill.getAnimations?.().forEach((running) => running.cancel());
  const duration = motionMs(track, 'base');
  if (duration <= 0 || typeof pill.animate !== 'function' || from === to || to.offsetWidth === 0) return null;
  pill.style.top = `${to.offsetTop}px`;
  pill.style.width = `${to.offsetWidth}px`;
  pill.style.height = `${to.offsetHeight}px`;
  pill.style.transform = `translateX(${to.offsetLeft}px)`;
  track.setAttribute('data-sliding', '');
  const run = pill.animate(
    [{ transform: `translateX(${from.offsetLeft}px) scaleX(${from.offsetWidth / to.offsetWidth})` }, { transform: `translateX(${to.offsetLeft}px)` }],
    { duration, easing: motionEase(track, 'enter') },
  );
  latestSlide.set(pill, run);
  // A newer slide that cancelled this one keeps the track sliding.
  const done = () => { if (latestSlide.get(pill) === run) track.removeAttribute('data-sliding'); };
  run.addEventListener('finish', done);
  run.addEventListener('cancel', done);
  return run;
}

/**
 * Which messages of a list arrived while the person watched it: new ones after the last one they had, a few at a time.
 * The list at load, older pages read back, a list that was replaced and a burst after a reconnect are not arrivals.
 */
export class ArrivalTracker {
  private scope: string | null | undefined = undefined;
  private known = new Set<string>();
  private last: string | null = null;
  private primed = false;
  private arrivals = new Set<string>();
  /** More at once than this is a load, not people talking. */
  static readonly BURST = 5;

  see(scope: string | null, ids: readonly string[]): ReadonlySet<string> {
    if (scope !== this.scope) {
      this.scope = scope;
      this.known = new Set();
      this.arrivals = new Set();
      this.last = null;
      this.primed = false;
    }
    if (!this.primed) {
      if (ids.length === 0) return this.arrivals;
      ids.forEach((id) => this.known.add(id));
      this.last = ids[ids.length - 1]!;
      this.primed = true;
      return this.arrivals;
    }
    const lastAt = this.last === null ? -1 : ids.indexOf(this.last);
    const fresh = ids.filter((id, at) => at > lastAt && !this.known.has(id));
    const replaced = this.last !== null && lastAt < 0;
    ids.forEach((id) => this.known.add(id));
    if (ids.length) this.last = ids[ids.length - 1]!;
    if (!replaced && fresh.length <= ArrivalTracker.BURST) fresh.forEach((id) => this.arrivals.add(id));
    return this.arrivals;
  }
}

/** The ids, of the list in `scope` (a channel), that arrived while it was on screen. They keep their place for good. */
export function useArrivals(scope: string | null, ids: readonly string[]): ReadonlySet<string> {
  const tracker = useRef<ArrivalTracker | null>(null);
  tracker.current ??= new ArrivalTracker();
  return tracker.current.see(scope, ids);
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
