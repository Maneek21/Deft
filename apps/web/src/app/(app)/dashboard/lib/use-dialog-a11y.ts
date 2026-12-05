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

export type DialogStackEntry<TPanel = HTMLElement> = {
  id: symbol;
  getPanel: () => TPanel | null;
};

/**
 * Tracks active modal dialogs in open order so only the topmost dialog handles
 * Escape / Tab trapping when an async trigger (e.g. Standup generation) opens
 * a dialog while another dialog is already open.
 */
export class DialogStack<TPanel = HTMLElement> {
  private entries: DialogStackEntry<TPanel>[] = [];

  push(entry: DialogStackEntry<TPanel>): void {
    this.remove(entry.id);
    this.entries.push(entry);
  }

  remove(id: symbol): void {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx !== -1) this.entries.splice(idx, 1);
  }

  isTop(id: symbol): boolean {
    return this.entries.length > 0 && this.entries[this.entries.length - 1]!.id === id;
  }

  peek(): DialogStackEntry<TPanel> | null {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1]! : null;
  }
}

const activeDialogStack = new DialogStack<HTMLElement>();

export type KeydownEventLike = {
  key: string;
  shiftKey: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation?: () => void;
};

/**
 * Pure keyboard handler factory used by `useDialogA11y` and exercised directly
 * in concurrent-dialog regression tests.
 */
export function createDialogKeydownHandler<TElement extends { focus: () => void }>(opts: {
  id: symbol;
  stack: DialogStack<TElement>;
  getPanel: () => TElement | null;
  getFocusable: (panel: TElement) => readonly TElement[];
  getActiveElement: () => TElement | null;
  onClose: () => void;
}) {
  return (event: KeydownEventLike) => {
    if (!opts.stack.isTop(opts.id)) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      opts.onClose();
      return;
    }

    if (event.key !== 'Tab') return;
    const currentPanel = opts.getPanel();
    if (!currentPanel) return;

    const focusables = opts.getFocusable(currentPanel);
    if (focusables.length === 0) {
      event.preventDefault();
      currentPanel.focus();
      return;
    }

    const next = nextDialogFocusTarget(focusables, opts.getActiveElement(), event.shiftKey);
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };
}

/**
 * Shared modal/drawer accessibility lifecycle:
 * - Registers on a shared dialog stack so only the topmost dialog handles
 *   Escape and Tab trapping if two dialogs overlap (e.g. async Standup open).
 * - Moves focus into the dialog when opened (first focusable child or panel).
 * - Restores focus to the underlying topmost dialog (if one remains open) or
 *   to the opener element when closed.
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
    const id = Symbol('dashboard-dialog');
    const opener =
      returnFocusRef?.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const panel = panelRef.current;

    activeDialogStack.push({ id, getPanel: () => panelRef.current });

    const focusFrame = requestAnimationFrame(() => {
      if (!activeDialogStack.isTop(id)) return;
      const currentPanel = panelRef.current;
      if (!currentPanel) return;
      if (currentPanel.contains(document.activeElement)) return;
      const focusables = getFocusableElements(currentPanel);
      (focusables[0] ?? currentPanel).focus();
    });

    const handleKeyDown = createDialogKeydownHandler<HTMLElement>({
      id,
      stack: activeDialogStack,
      getPanel: () => panelRef.current,
      getFocusable: (p) => getFocusableElements(p),
      getActiveElement: () =>
        document.activeElement instanceof HTMLElement ? document.activeElement : null,
      onClose: () => onCloseRef.current(),
    });

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleKeyDown);
      activeDialogStack.remove(id);
      requestAnimationFrame(() => {
        const remainingTop = activeDialogStack.peek()?.getPanel() ?? null;
        if (remainingTop && remainingTop.isConnected) {
          if (!remainingTop.contains(document.activeElement)) {
            const focusables = getFocusableElements(remainingTop);
            (focusables[0] ?? remainingTop).focus();
          }
          return;
        }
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
