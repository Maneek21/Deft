'use client';

import { useEffect, useRef, type RefObject } from 'react';

// "Jump to latest" in a chat's message list (plan Task U14; design 3.5, O2).
// It sticks to the bottom of the scrolling list. Below `md` it sits at the
// right (a block-level `flex w-fit ml-auto`, held 16 px from the edge by
// sticky `right-4`), so it never covers a card's "Review in document"; from
// `md` up it is centred (sticky `left-1/2`, then shifted back by half its
// width). During a call it stands above the call strip. It is a `deft-btn deft-btn-sm`: 30 px on desktop as designed;
// on coarse pointers and phones 32 px to the eye and 44 px to a finger (170). It is a
// raised card, not a solid button: the message box's Send is the one solid
// button of the screen. Where a card's buttons scrolled under it, it stands
// higher, clear of them, its tap area too (useClearOfButtons).

export const JUMP_TO_LATEST_CLASS = [
  'deft-btn deft-btn-sm deft-slim',
  'sticky bottom-[calc(var(--call-room,0px)+16px)] z-10 flex w-fit ml-auto right-4 left-auto translate-x-0',
  'md:ml-0 md:left-1/2 md:-translate-x-1/2 md:right-auto',
  'rounded-full px-3 text-[0.75rem] font-medium',
].join(' ');

/** `besidePanel`: a 400px panel lies over the right of the list, and the pill is centred in what is left. */
export function JumpToLatestPill({ onClick, besidePanel = false }: { onClick: () => void; besidePanel?: boolean }) {
  const pill = useRef<HTMLButtonElement>(null);
  useClearOfButtons(pill);
  return (
    <button ref={pill} type="button" onClick={onClick} className={besidePanel ? JUMP_TO_LATEST_CLASS.replace('md:left-1/2', 'md:left-[calc(50%-200px)]') : JUMP_TO_LATEST_CLASS}
      style={{ background: 'var(--surface-container)', color: 'var(--primary)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)' }}>
      ↓ Jump to latest
    </button>
  );
}

/** The buttons of the list's cards: an approval card's, and every other card's action buttons. */
const CARD_BUTTONS = 'section[data-approval-card] button, .deft-btn';
/** The space kept between the pill and a button it stands above. */
const CLEAR = 8;
/** Where a slim button takes a tap past its box (globals.css, the same query), and over how much. */
const UNDER_A_FINGER = '(pointer: coarse), (max-width: 720px)';
const TAP = 44;

/**
 * Nothing covers a card's buttons (170): where they have scrolled under the pill, it stands higher, just above the
 * highest of them it would otherwise meet, until they have scrolled away again. It is lifted no higher than keeps it
 * whole inside the list (8 px under its top); where even that would leave a button under it, it is hidden until a
 * scroll or a change clears the way (a covered button is worse than no pill for a moment). Looked at, at most once a
 * frame, as the list scrolls or changes size, as what it holds changes size (Details opening, a picture loading, a
 * card's buttons appearing), and as the call strip's room at its end changes (--call-room, which also moves the pill).
 */
function useClearOfButtons(pill: RefObject<HTMLButtonElement | null>) {
  useEffect(() => {
    const element = pill.current;
    let list = element?.parentElement ?? null;
    while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
    if (!element || !list) return;
    let lift = 0;
    let hidden = false;
    const place = () => {
      const r = element.getBoundingClientRect();
      // Where it stands without being lifted.
      const left = r.left;
      const right = r.right;
      const bottom = r.bottom + lift;
      const height = r.height;
      // What takes a tap, not only what is seen: a slim button reaches past its box, above and below.
      const finger = typeof window.matchMedia === 'function' && window.matchMedia(UNDER_A_FINGER).matches;
      const reach = (box: { height: number }) => (finger ? Math.max(0, (TAP - box.height) / 2) : 0);
      const own = reach(r);
      // The most it can be lifted and still stand whole in the list, 8 px under its top.
      const most = Math.max(0, Math.floor(bottom - height - own - list!.getBoundingClientRect().top - CLEAR));
      const buttons = [...list!.querySelectorAll(CARD_BUTTONS)].filter((button) => button !== element)
        .map((button) => button.getBoundingClientRect()).filter((b) => b.height > 0 && Math.min(b.right, right) - Math.max(b.left, left) > 0.5)
        .map((b) => ({ top: b.top - reach(b), bottom: b.bottom + reach(b) }));
      const meets = (up: number) => buttons.filter((b) => Math.min(b.bottom, bottom - up + own) - Math.max(b.top, bottom - up - height - own) > 0.5);
      let up = 0;
      // From the bottom up: each button it would still meet lifts it above that one.
      for (let round = 0; round < 4; round += 1) {
        const met = meets(up);
        if (met.length === 0) break;
        up = Math.ceil(bottom + own - Math.min(...met.map((b) => b.top)) + CLEAR);
      }
      const blocked = up > most && meets(most).length > 0;
      up = blocked ? 0 : Math.min(up, most);
      if (blocked !== hidden) { hidden = blocked; element.style.visibility = blocked ? 'hidden' : ''; }
      if (up === lift) return;
      lift = up;
      element.style.bottom = lift ? `calc(var(--call-room, 0px) + 16px + ${lift}px)` : '';
    };
    let frame = 0;
    const soon = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
    place();
    list.addEventListener('scroll', soon, { passive: true });
    window.addEventListener('resize', soon);
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(soon) : null;
    sizes?.observe(list);
    // What the list holds (its cards), and the call strip's room at its end.
    if (list.firstElementChild) sizes?.observe(list.firstElementChild);
    const spacer = list.querySelector('.deft-call-room');
    if (spacer) sizes?.observe(spacer);
    return () => {
      list!.removeEventListener('scroll', soon);
      window.removeEventListener('resize', soon);
      sizes?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      element.style.bottom = '';
      element.style.visibility = '';
    };
  }, [pill]);
}
