import { useLayoutEffect, useRef, type FocusEvent } from 'react';

/**
 * Keeps the keyboard on a card when the control that had it goes: a row that was decided, a Retry that worked. It lands
 * on the card's title, or on the page's title when the card went too. Spread what it returns on the card's content.
 */
export function useKeptFocus() {
  const held = useRef<{ node: Element; card: Element | null } | null>(null);
  useLayoutEffect(() => {
    const was = held.current;
    if (!was || was.node.isConnected) return;
    held.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const title = (was.card?.isConnected ? was.card.querySelector('h2, h3') : null) ?? document.querySelector('h1');
    if (title instanceof HTMLElement) {
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    }
  });
  return {
    onFocus: (event: FocusEvent) => { held.current = { node: event.target, card: event.target.closest('.widget-shell, section') }; },
    onBlur: (event: FocusEvent) => { if (event.relatedTarget) held.current = null; },
  };
}
