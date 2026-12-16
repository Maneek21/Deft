'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent, type RefObject } from 'react';

// Keeping your place in a list of notifications (170). Each row and each approval card carries `data-notification`.

const KEY = 'deftNotificationPlace';
/** The row a link was opened from, how far its top was from the top of the list's box, and how far the box was scrolled. */
type Place = { row: string | null; href: string; offset: number; scroll: number };

function storedPlace(): Place | null {
  if (typeof window === 'undefined') return null;
  const place = (window.history.state as Record<string, unknown> | null)?.[KEY] as Partial<Place> | undefined;
  return place && typeof place.href === 'string' && typeof place.offset === 'number' && typeof place.scroll === 'number'
    ? { row: typeof place.row === 'string' ? place.row : null, href: place.href, offset: place.offset, scroll: place.scroll } : null;
}

/** Writes onto this step of the browser's history, so only Back to this step finds it. Next's own keys stay as they are. */
function store(place: Place | undefined) {
  window.history.replaceState({ ...(window.history.state as object | null), [KEY]: place }, '');
}

const rows = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>('[data-notification]')];
const rowOf = (box: HTMLElement, id: string | null) => (id === null ? undefined : rows(box).find((row) => row.dataset.notification === id));
const distance = (box: HTMLElement, row: HTMLElement) => row.getBoundingClientRect().top - box.getBoundingClientRect().top;

/**
 * Open a task from the list and go Back: the list is where it was, with the keyboard on the same row. `ready` is when the
 * rows are on screen. `returning` is true for a page opened by such a Back. Put `remember` on the list's box as
 * `onClickCapture`.
 */
export function useNotificationPlace(boxRef: RefObject<HTMLElement | null>, ready: boolean) {
  // Read once, while this page is first drawn: on Back the browser has already put that step's state in place.
  const [place] = useState(storedPlace);
  const restored = useRef(false);

  useEffect(() => {
    const box = boxRef.current;
    if (!ready || !place || !box || restored.current) return;
    restored.current = true;
    store(undefined);
    box.scrollTop = place.scroll;
    const row = rowOf(box, place.row);
    if (!row) return;
    // What came in or left above the row since then moves it: hold the row, not the number.
    box.scrollTop += distance(box, row) - place.offset;
    const links = [...row.querySelectorAll<HTMLElement>('a[href]')];
    (links.find((link) => link.getAttribute('href') === place.href) ?? links[0])?.focus({ preventScroll: true });
  }, [boxRef, place, ready]);

  const remember = useCallback((event: MouseEvent<HTMLElement>) => {
    const box = boxRef.current;
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
    const newTab = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || (link?.target && link.target !== '_self');
    if (!box || !link || newTab) return;
    const row = link.closest<HTMLElement>('[data-notification]');
    store({ row: row?.dataset.notification ?? null, href: link.getAttribute('href') ?? '', offset: row ? distance(box, row) : 0, scroll: box.scrollTop });
  }, [boxRef]);

  return { returning: place !== null, remember };
}

const ROW_BUTTON = '[data-row-action], [data-approval-card] button';
/** Where the keyboard may land in a row by itself: an approval's card or its receipt, else the row's link or its words. Never a button, which one more Enter would press. */
const SAFE = '[data-approval-card], [role="status"][tabindex], a[href], [data-row-words]';

/** The receipt takes the keyboard in its card's place. Of a tall card that place may be above the screen: put it on `onFocus`. */
export function showReceipt(event: FocusEvent<HTMLElement>) {
  if (event.target.matches('[data-notification] [role="status"][tabindex]')) event.target.scrollIntoView({ block: 'nearest' });
}

/** The last press on a button of a row: which rows there were, and which of them it was in (-1: above them). */
type Pressed = { order: string[]; at: number };

/** A press on one of `buttons` is kept; a press on anything else, also outside the list, ends it: that is where the person is now. */
function usePressed(boxRef: RefObject<HTMLElement | null>, buttons: string) {
  const pressed = useRef<Pressed | null>(null);
  // Heard on the document, so before `record`.
  useEffect(() => {
    const elsewhere = (event: globalThis.MouseEvent) => { if (!(event.target as Element | null)?.closest?.(buttons)) pressed.current = null; };
    document.addEventListener('click', elsewhere, true);
    return () => document.removeEventListener('click', elsewhere, true);
  }, [buttons]);
  const record = useCallback((event: MouseEvent<HTMLElement>) => {
    const box = boxRef.current;
    const button = (event.target as Element).closest(buttons);
    if (!box || !button) return;
    const row = button.closest<HTMLElement>('[data-notification]');
    const order = rows(box).map((each) => each.dataset.notification!);
    pressed.current = { order, at: row ? order.indexOf(row.dataset.notification!) : -1 };
  }, [boxRef, buttons]);
  return { pressed, record };
}

/** Once the press has taken the keyboard's place: the same row if it is still there, else the next one, else the one before. Null while nothing is lost. */
function lostRow(box: HTMLElement | null, pressed: RefObject<Pressed | null>): { row?: HTMLElement } | null {
  const last = pressed.current;
  if (!box || !last) return null;
  const focused = document.activeElement;
  if (focused && focused !== document.body) {
    // Someone moved on by themselves: leave them there. In the pressed row they may still go with it.
    const inRow = last.at >= 0 && focused.closest<HTMLElement>('[data-notification]')?.dataset.notification === last.order[last.at];
    if (!inRow && !focused.closest('[data-row-action]')) pressed.current = null;
    return null;
  }
  const near = last.at < 0 ? [] : [...last.order.slice(last.at), ...last.order.slice(0, last.at).reverse()];
  const row = near.map((id) => rowOf(box, id)).find(Boolean);
  if (last.at < 0 || row?.dataset.notification !== last.order[last.at]) pressed.current = null;
  return { row };
}

/**
 * Clear, Later, Grant and the rest take a row, or their own button, off the screen, and the keyboard's place with it. It
 * then goes to the row of `lostRow`, or last to `fallback` (a selector in the document), and never onto a button. A button
 * above the list that goes when it is pressed (Mark seen) goes to `fallback` at once. Put the returned handler on the
 * list's box as `onClickCapture`: some rows keep their presses to themselves.
 */
export function useRowFocus(boxRef: RefObject<HTMLElement | null>, fallback: string) {
  const { pressed, record } = usePressed(boxRef, ROW_BUTTON);
  useEffect(() => {
    const lost = lostRow(boxRef.current, pressed);
    if (!lost) return;
    const target = lost.row?.querySelector<HTMLElement>(SAFE) ?? document.querySelector<HTMLElement>(fallback);
    target?.focus({ preventScroll: Boolean(lost.row) });
  });
  return record;
}

/**
 * The bell gives a lost keyboard the next control (use-keep-focus-in.ts), which may be another row's Clear, or Later after
 * "Own this", and one more Enter would press it. A press on a row's button goes to a row's link or words instead, before
 * the bell looks. Next to an approval the bell's own rule stands.
 */
export function useBellRowFocus(boxRef: RefObject<HTMLElement | null>) {
  const { pressed, record } = usePressed(boxRef, '[data-row-action]');
  useLayoutEffect(() => {
    const row = lostRow(boxRef.current, pressed)?.row;
    if (row && !row.matches('[data-approval]')) row.querySelector<HTMLElement>(SAFE)?.focus();
  });
  return record;
}
