'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !el.closest('[hidden], [inert]'),
  );
}

/**
 * Pure Tab-trap cycle helper. Returns the element to programmatically focus
 * when wrapping at either boundary (or when focus escaped outside the list),
 * or null when native Tab order should proceed normally.
 */
export function nextDialogFocusTarget<T>(
  focusables: readonly T[],
  active: T | null,
  shiftKey: boolean,
): T | null {
  if (focusables.length === 0) return null;
  const idx = active === null ? -1 : focusables.indexOf(active);
  if (shiftKey) {
    if (idx <= 0) return focusables[focusables.length - 1] ?? null;
    return null;
  }
  if (idx === -1 || idx === focusables.length - 1) {
    return focusables[0] ?? null;
  }
  return null;
}

/**
 * Shared modal/drawer accessibility lifecycle:
 * - Moves focus into the dialog when opened (first focusable child or panel).
 * - Traps Tab / Shift+Tab inside the dialog.
 * - Closes on Escape.
 * - Restores focus to the opener element when closed, unless focus moved to
 *   another modal or an explicit outside control.
 */
export function useDialogA11y({
  open,
  onClose,
  panelRef,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  panelRef: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const opener =
      returnFocusRef?.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const panel = panelRef.current;

    const focusFrame = requestAnimationFrame(() => {
      const currentPanel = panelRef.current;
      if (!currentPanel) return;
      if (currentPanel.contains(document.activeElement)) return;
      const focusables = getFocusableElements(currentPanel);
      (focusables[0] ?? currentPanel).focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const currentPanel = panelRef.current;
      if (!currentPanel) return;
      const focusables = getFocusableElements(currentPanel);
      if (focusables.length === 0) {
        event.preventDefault();
        currentPanel.focus();
        return;
      }
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const next = nextDialogFocusTarget(focusables, active, event.shiftKey);
      if (next) {
        event.preventDefault();
        next.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleKeyDown);
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active?.closest('[aria-modal="true"]')) return;
        const shouldRestore =
          active === null ||
          active === document.body ||
          !active.isConnected ||
          Boolean(panel?.contains(active));
        if (shouldRestore && opener?.isConnected && !opener.hasAttribute('disabled')) {
          opener.focus();
        }
      });
    };
  }, [open, panelRef, returnFocusRef]);
}
