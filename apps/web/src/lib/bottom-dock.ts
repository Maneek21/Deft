'use client';

/**
 * What sits at the bottom of the screen, so nothing covers the message box (170).
 *
 * The open message boxes say where they are (`useBottomDock`), and so does the call (`useCallDock`). Their heights
 * are written on the page as CSS lengths measured from the bottom edge, which everything pinned there uses:
 * - `--bottom-dock`: the message box under the notice column, with its open menu, or the phone keyboard;
 * - `--call-dock`: up to the top of the call strip, or of the open call, when there is one;
 * - `--bottom-clear`: all of the bottom that notices and the call cover. A page that scrolls adds it to its end
 *   padding, so its last item can always be reached;
 * - `--dock-ceiling`: how much of the page the keyboard has pushed off the top.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

export const BOTTOM_EDGE_ID = 'deft-bottom-edge';
/** Inside a message box: an open menu or list, kept clear as the box is. */
export const DOCK_POPUP_ATTRIBUTE = 'data-dock-popup';

/** Where the call strip stands: above the message box, else 16px from the bottom. */
export const CALL_BOTTOM = 'max(calc(env(safe-area-inset-bottom, 0px) + 16px), calc(var(--bottom-dock, 0px) + 8px))';
/** Where the notice column stands: above the call, else above the message box, else 16px from the bottom. */
export const COLUMN_BOTTOM = 'max(calc(env(safe-area-inset-bottom, 0px) + 16px), calc(max(var(--bottom-dock, 0px), var(--call-dock, 0px)) + 8px))';

export type Span = { left: number; right: number; top: number; bottom: number };
export type MessageBox = { box: Span; popups?: readonly Span[] };

const shown = (span: Span) => span.right > span.left && span.bottom > span.top;
const overlap = (a: { left: number; right: number }, b: { left: number; right: number }) => Math.min(a.right, b.right) - Math.max(a.left, b.left);

/**
 * How far up from `edge` the message box reaches under the notice column. `boxes` are in page order, the thread's
 * after the channel's: on a phone the thread lies over the channel, so a box that a later one covers does not
 * count; side by side on a wide screen, each counts only where the column stands over it.
 */
export function dockHeight(edge: number, column: { left: number; right: number }, boxes: readonly MessageBox[]): number {
  const open = boxes.filter(({ box }) => shown(box));
  const spans = open
    .filter(({ box }, index) => !open.slice(index + 1).some((later) => overlap(box, later.box) > (box.right - box.left) / 2))
    .flatMap(({ box, popups = [] }) => [box, ...popups.filter(shown)]);
  return spans.reduce((height, span) => (overlap(span, column) > 0 ? Math.max(height, edge - span.top) : height), 0);
}

type Kind = 'box' | 'call' | 'column';
const parts = new Map<HTMLElement, Kind>();
const watched = new Set<Element>();
let sizes: ResizeObserver | null = null;
let changes: MutationObserver | null = null;

const ofKind = (kind: Kind) => [...parts].filter((part) => part[1] === kind).map(([element]) => element);

/**
 * The parts of a message box: itself and what stands directly on it (a quoted message, picked files, an upload),
 * up to the conversation, which grows or scrolls.
 */
function boxParts(element: HTMLElement): Element[] {
  const found: Element[] = [element];
  for (let above = element.previousElementSibling; above; above = above.previousElementSibling) {
    const style = getComputedStyle(above);
    if (Number(style.flexGrow) > 0 || /auto|scroll/.test(style.overflowY)) break;
    found.push(above);
  }
  return found;
}

function boxSpan(element: HTMLElement): Span {
  const own = element.getBoundingClientRect();
  if (own.height === 0) return own;
  const tops = boxParts(element).map((part) => part.getBoundingClientRect()).filter((rect) => rect.height > 0).map((rect) => rect.top);
  return { left: own.left, right: own.right, top: Math.min(...tops), bottom: own.bottom };
}

function write(name: string, length: number) {
  const value = `${Math.max(0, Math.ceil(length))}px`;
  const style = document.documentElement.style;
  if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

function measure() {
  const line = document.getElementById(BOTTOM_EDGE_ID)?.getBoundingClientRect();
  const edge = line ? line.bottom : window.innerHeight;
  const column = line && line.width > 0 ? line : { left: -Infinity, right: Infinity };
  // The keyboard covers the page from below on phones that do not resize it. Zoomed in, the numbers mean something else.
  const view = window.visualViewport && window.visualViewport.scale <= 1.01 ? window.visualViewport : null;
  const keyboard = view ? edge - (view.offsetTop + view.height) : 0;
  const boxes = ofKind('box')
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .map((element) => ({
      box: boxSpan(element),
      popups: [...element.querySelectorAll(`[${DOCK_POPUP_ATTRIBUTE}]`)].map((popup) => popup.getBoundingClientRect()),
    }));
  write('--dock-ceiling', view ? view.offsetTop : 0);
  write('--bottom-dock', Math.max(dockHeight(edge, column, boxes), keyboard));
  // Read after the message box is written: the call stands on it. offsetTop leaves out the opening slide.
  const call = ofKind('call').filter((element) => element.offsetHeight > 0)
    .reduce((height, element) => Math.max(height, edge - element.offsetTop), 0);
  write('--call-dock', call);
  const notices = ofKind('column').reduce((height, element) => {
    // What has scrolled out at the top covers nothing.
    const top = element.getBoundingClientRect().top;
    return [...element.children].map((child) => child.getBoundingClientRect()).filter((rect) => rect.height > 0)
      .reduce((most, rect) => Math.max(most, edge - Math.max(rect.top, top)), height);
  }, 0);
  write('--bottom-clear', Math.max(call, notices));
}

/** Watches everything whose size counts, and nothing that has gone. */
function watch() {
  const wanted = new Set<Element>([...parts].flatMap(([element, kind]) => {
    if (kind === 'box') return [...boxParts(element), ...element.querySelectorAll(`[${DOCK_POPUP_ATTRIBUTE}]`)];
    // Not the column itself: its height follows the numbers written here, and would go round in a circle.
    return kind === 'column' ? [...element.children] : [element];
  }));
  for (const element of watched) if (!wanted.has(element)) { sizes?.unobserve(element); watched.delete(element); }
  for (const element of wanted) if (!watched.has(element)) { sizes?.observe(element); watched.add(element); }
}

function refresh() {
  watch();
  measure();
}

function reobserve() {
  changes?.disconnect();
  for (const [element, kind] of parts) {
    if (kind !== 'call') changes?.observe(kind === 'box' ? element.parentElement ?? element : element, { childList: true, subtree: true });
  }
  refresh();
}

function add(element: HTMLElement, kind: Kind) {
  if (parts.size === 0) {
    if (typeof ResizeObserver !== 'undefined') sizes = new ResizeObserver(measure);
    changes = new MutationObserver(refresh);
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
  }
  parts.set(element, kind);
  reobserve();
}

function remove(element: HTMLElement) {
  if (!parts.delete(element)) return;
  if (parts.size > 0) { reobserve(); return; }
  sizes?.disconnect();
  changes?.disconnect();
  sizes = null;
  changes = null;
  watched.clear();
  window.removeEventListener('resize', measure);
  window.visualViewport?.removeEventListener('resize', measure);
  window.visualViewport?.removeEventListener('scroll', measure);
  for (const name of ['--bottom-dock', '--call-dock', '--bottom-clear', '--dock-ceiling']) document.documentElement.style.removeProperty(name);
}

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function usePart(ref: RefObject<HTMLElement | null>, kind: Kind) {
  const current = useRef<HTMLElement | null>(null);
  // After every render: the element may come late (the editor loads first) or go away while its owner stays.
  useBrowserLayoutEffect(() => {
    if (ref.current === current.current) return;
    if (current.current) remove(current.current);
    current.current = ref.current;
    if (ref.current) add(ref.current, kind);
  });
  useBrowserLayoutEffect(() => () => {
    if (current.current) remove(current.current);
    current.current = null;
  }, []);
}

/** An open message box: alerts and the call stand above it. */
export function useBottomDock(ref: RefObject<HTMLElement | null>) { usePart(ref, 'box'); }
/** The call strip or the open call: alerts stand above it. */
export function useCallDock(ref: RefObject<HTMLElement | null>) { usePart(ref, 'call'); }
/** The notice column itself (components/bottom-notices.tsx). */
export function useNoticeColumn(ref: RefObject<HTMLElement | null>) { usePart(ref, 'column'); }
