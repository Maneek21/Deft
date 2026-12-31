'use client';

import {
  createContext,
  Fragment,
  ReactNode,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { Check } from 'lucide-react';
import { chatMenuOrigin, placeChatMenu } from '@/lib/chat-menu-placement';
import { isComposingKey } from '@/lib/composing-key';
import {
  EMPTY_TYPEAHEAD_STATE,
  isEditableElement,
  nextMenuTypeaheadMatch,
  type MenuTypeaheadState,
} from '@/lib/menu-typeahead';

function useMounted() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

export function getFocusable(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.getAttribute('aria-hidden') !== 'true' && reachedByTab(el));
}

/** What Tab stops at: not the closed tabs of a tab list, not what is hidden, one of a group of radio buttons. */
function reachedByTab(el: HTMLElement): boolean {
  if (el.tabIndex < 0 || el.closest('[inert]')) return false;
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true })) return false;
  if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name || el.checked) return true;
  const group = (el.form ?? document).querySelectorAll<HTMLInputElement>('input[type="radio"]:checked');
  return ![...group].some((other) => other.name === el.name && other.form === el.form);
}

/** What opened each open overlay, by its [data-overlay] element. */
export const openedBy = new WeakMap<Element, () => HTMLElement | null>();

/** The button of a menu that closes in this same step, its focused item already gone: one click closed it and opened a dialog. */
let closingAnchor: HTMLElement | null = null;

/** What had the focus in the render that opened a dialog: a field in it with `autoFocus` takes the focus before any effect. */
const useFocusAtOpening = (open: boolean) => useMemo(() => (open && typeof document !== 'undefined' ? document.activeElement : null), [open]);

/**
 * What opens a dialog now, nearest first: the focused control, then what opened the menu or sheet that control is in, for
 * when that has closed by the time the dialog does.
 */
function currentOpeners(panel: HTMLElement | null, atOpening: Element | null): HTMLElement[] {
  const now = document.activeElement;
  const active = panel?.contains(now) ? atOpening : now;
  return openerChain(active && active !== document.body ? active : closingAnchor);
}
/** A control, then what opened the overlay it is in, and so on outwards. */
export function openerChain(from: Element | null): HTMLElement[] {
  const chain: HTMLElement[] = [];
  let next = from;
  while (next instanceof HTMLElement && next !== document.body && !chain.includes(next)) {
    chain.push(next);
    const overlay: Element | null = next.closest('[data-overlay]');
    next = (overlay && openedBy.get(overlay)?.()) ?? null;
  }
  return chain;
}
/** With its first frame a dialog takes the focus: to `first`, else to its first control. A person who is in it by then stays. */
function focusInto(panel: HTMLElement | null, first?: HTMLElement | null) {
  if (!panel || panel.contains(document.activeElement)) return;
  (first ?? getFocusable(panel)[0])?.focus();
}
const stillThere = (openers: HTMLElement[]) => openers.find((el) => el.isConnected) ?? null;

/**
 * An editor gets the focus with its own cursor: the browser alone would put the cursor at the start, and what is typed
 * next would go in there. False for anything else.
 */
function focusEditor(el: Element) {
  const { editor } = el as TiptapEditorHTMLElement;
  if (!editor || editor.isDestroyed || !editor.isEditable) return false;
  editor.view.focus();
  return true;
}

/**
 * After a dialog or a sheet closed: the focus goes back to what opened it. Is that gone (a deleted row), then to the
 * page's title. While a dialog is still open below, the focus never goes behind it: to what opened this one if that is in
 * the dialog or in a popover of it, else to its first control. A focus that has already moved elsewhere stays there.
 * `options`: how the opener takes it. What opens by a shortcut may have been opened from far off its opener.
 */
export function restoreFocus(openers: HTMLElement[], panel: HTMLElement | null, options?: FocusOptions) {
  const active = document.activeElement;
  if (active && active !== document.body && !panel?.contains(active)) {
    if (openers.some((el) => el === active)) focusEditor(active);
    return;
  }
  if (openers.length === 0) return;
  // Not one that opens in this same step, which takes the focus itself, nor one this screen size hides.
  const below = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]
    .filter((el) => el !== panel && el.getClientRects().length > 0 && (!el.hasAttribute('data-overlay') || openedBy.has(el))).at(-1);
  const opener = openers.find((el) => el.isConnected && (!below || openerChain(el).some((link) => below.contains(link))));
  if (opener) {
    if (!focusEditor(opener)) opener.focus(options);
    return;
  }
  if (below) {
    getFocusable(below)[0]?.focus();
    return;
  }
  const title = [...document.querySelectorAll<HTMLElement>('h1')].find((el) => el.getClientRects().length > 0);
  if (!title) return;
  if (!title.hasAttribute('tabindex')) title.setAttribute('tabindex', '-1');
  title.focus({ preventScroll: true });
}

/** How many windows keep the page from scrolling, and the page's own value, which the last one to go puts back. */
let scrollLocks = 0;
let pageOverflow = '';

export function useBodyScrollLock(open: boolean) {
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    if (scrollLocks === 0) {
      pageOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    scrollLocks += 1;
    return () => {
      scrollLocks -= 1;
      if (scrollLocks === 0) document.body.style.overflow = pageOverflow;
    };
  }, [open]);
}

// Open overlays form a stack, newest on top (U8): a menu opened inside a
// dialog sits above it. Only the top layer handles Escape (if it doesn't close
// on Escape, nothing does), and a pointerdown closes a layer only when it lands
// outside that layer and outside every layer above it (those are its children,
// often portaled outside its DOM). One document listener of each kind serves
// the whole stack.
// A child always sits above its parent, whatever order they register in: each
// overlay gives its layer to the overlays rendered inside it through
// OverlayParentContext (context crosses portals), and a layer that registers
// after one of its descendants (a dialog opening with a menu inside it already
// open: React runs the child's effects first) goes in below that descendant.
export type OverlayLayerConfig = {
  onClose: () => void;
  refs: RefObject<HTMLElement | null>[];
  closeOnOutside: boolean;
  closeOnEscape: boolean;
};
export type OverlayLayer = { config: OverlayLayerConfig; parent?: OverlayLayer | null };

export const OverlayParentContext = createContext<OverlayLayer | null>(null);

/** Whether `ancestor` is `layer`'s parent, or its parent's parent, and so on. */
function descendsFrom(layer: OverlayLayer, ancestor: OverlayLayer): boolean {
  const seen = new Set<OverlayLayer>();
  for (let current = layer.parent ?? null; current && !seen.has(current); current = current.parent ?? null) {
    if (current === ancestor) return true;
    seen.add(current);
  }
  return false;
}

export function createOverlayStack() {
  const layers: OverlayLayer[] = [];
  const contains = (layer: OverlayLayer, target: Node) => layer.config.refs.some((ref) => ref.current?.contains(target));
  return {
    /** Adds a layer on top, or below the lowest of its descendants already open. */
    push(layer: OverlayLayer) {
      const at = layers.indexOf(layer);
      if (at >= 0) layers.splice(at, 1);
      const firstDescendant = layers.findIndex((open) => descendsFrom(open, layer));
      if (firstDescendant >= 0) layers.splice(firstDescendant, 0, layer);
      else layers.push(layer);
    },
    /** The open layers, bottom first (for tests). */
    order: (): readonly OverlayLayer[] => [...layers],
    remove(layer: OverlayLayer) {
      const at = layers.indexOf(layer);
      if (at >= 0) layers.splice(at, 1);
    },
    size: () => layers.length,
    /** The layer Escape closes: the top one, or none when the top one ignores Escape. */
    escapeTarget(): OverlayLayer | null {
      const top = layers[layers.length - 1];
      return top && top.config.closeOnEscape ? top : null;
    },
    /** The layers a pointerdown on `target` closes, top first. */
    outsideTargets(target: Node): OverlayLayer[] {
      const closing: OverlayLayer[] = [];
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layer = layers[i]!;
        // Inside this layer: neither it nor any layer below it (its parents) closes.
        if (contains(layer, target)) break;
        if (layer.config.closeOnOutside) closing.push(layer);
      }
      return closing;
    },
  };
}

const overlayStack = createOverlayStack();

function handleStackPointerDown(event: PointerEvent) {
  const target = event.target as Node | null;
  if (!target) return;
  for (const layer of overlayStack.outsideTargets(target)) layer.config.onClose();
}

function handleStackKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || isComposingKey({ nativeEvent: event })) return;
  const layer = overlayStack.escapeTarget();
  if (!layer) return;
  event.preventDefault();
  layer.config.onClose();
}

function pushOverlayLayer(layer: OverlayLayer) {
  if (overlayStack.size() === 0) {
    document.addEventListener('pointerdown', handleStackPointerDown);
    document.addEventListener('keydown', handleStackKeyDown);
  }
  overlayStack.push(layer);
}

function popOverlayLayer(layer: OverlayLayer) {
  overlayStack.remove(layer);
  if (overlayStack.size() === 0) {
    document.removeEventListener('pointerdown', handleStackPointerDown);
    document.removeEventListener('keydown', handleStackKeyDown);
  }
}

export function useOverlayDismiss({
  open,
  onClose,
  refs,
  closeOnOutside = true,
  closeOnEscape = true,
}: {
  open: boolean;
  onClose: () => void;
  refs: RefObject<HTMLElement | null>[];
  closeOnOutside?: boolean;
  closeOnEscape?: boolean;
}): OverlayLayer {
  const parent = useContext(OverlayParentContext);
  // One stable object per overlay: its identity is the layer on the stack and its children's parent.
  const [layer] = useState<OverlayLayer>(() => ({ config: { onClose, refs, closeOnOutside, closeOnEscape }, parent }));
  // The latest handlers, refs and parent, kept after each render (declared
  // before the push below, so a layer opening in this commit is pushed with them).
  useEffect(() => {
    layer.config = { onClose, refs, closeOnOutside, closeOnEscape };
    layer.parent = parent;
  });
  // Keyed only on `open`: a re-render never moves a layer to the top.
  useEffect(() => {
    if (!open) return;
    pushOverlayLayer(layer);
    return () => popOverlayLayer(layer);
  }, [layer, open]);
  // The overlay renders its content inside <OverlayParentContext.Provider value={layer}>.
  return layer;
}

/** z-index for an overlay opened from inside a modal (AppDialog is z-100), so it shows above it. */
const NESTED_OVERLAY_Z = 110;
const insideModal = (element: HTMLElement | null | undefined) => !!element?.closest('[aria-modal="true"]');

function useReturnFocus(open: boolean, anchorRef?: RefObject<HTMLElement | null>) {
  const lastOpen = useRef(false);

  useEffect(() => {
    if (open) {
      lastOpen.current = true;
      const anchor = anchorRef?.current ?? null;
      return () => {
        closingAnchor = anchor;
        requestAnimationFrame(() => { if (closingAnchor === anchor) closingAnchor = null; });
      };
    }
    if (!lastOpen.current) return;
    lastOpen.current = false;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      // A menu can open a modal while closing. Its return-focus callback must
      // not move focus back out of that newly opened dialog.
      if (active?.closest('[aria-modal="true"]')) return;
      // Return focus only when it was lost with the overlay (its focused item
      // was removed, leaving the body). If focus already moved on, to a
      // control the user clicked or tabbed to before this frame, leave it.
      if (active && active !== document.body && active !== document.documentElement) return;
      anchorRef?.current?.focus?.();
    });
  }, [anchorRef, open]);
}

export function handleFocusTrap(event: ReactKeyboardEvent, panel: HTMLElement | null) {
  if (event.key !== 'Tab') return;
  const focusable = getFocusable(panel);
  if (focusable.length === 0) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;

  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** Dims the page behind a dialog or a sheet. */
export function AppBackdrop({
  onClose,
  className = '',
}: {
  onClose?: () => void;
  className?: string;
}) {
  return (
    <div
      aria-hidden
      className={`deft-scrim fixed inset-0 ${className}`}
      onClick={onClose}
    />
  );
}

export function AppDialog({
  open = true,
  onClose,
  title,
  description,
  children,
  headerActions,
  footer,
  width = 420,
  presentation = 'dialog',
  placement = 'side',
  danger = false,
  initialFocusRef,
  returnFocusRef,
  titleHint,
}: {
  open?: boolean;
  onClose: () => void;
  title?: string;
  /** The heading's `title` attribute: the full text when `title` is shortened. */
  titleHint?: string;
  description?: string;
  children: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  width?: number;
  presentation?: 'dialog' | 'editor';
  /** An editor's place above sm: docked at the bottom right (the default), or centred (polish2 P8: the template gallery). */
  placement?: 'side' | 'center';
  danger?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const mounted = useMounted();
  const atOpening = useFocusAtOpening(open);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [titleCut, setTitleCut] = useState(false);
  const titleId = useId();
  const descriptionId = useId();

  // A title of more than four lines is cut, and the body starts with all of it.
  useEffect(() => {
    const heading = titleRef.current;
    if (!mounted || !open || !heading) {
      setTitleCut(false);
      return;
    }
    const measure = () => setTitleCut(heading.scrollHeight > heading.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(measure);
    resized.observe(heading);
    return () => resized.disconnect();
  }, [mounted, open, title]);

  useBodyScrollLock(open);
  const layer = useOverlayDismiss({ open, onClose, refs: [panelRef], closeOnOutside: false });

  useEffect(() => {
    if (!mounted || !open) return;
    const panel = panelRef.current;
    const openers = returnFocusRef?.current ? [returnFocusRef.current] : currentOpeners(panel, atOpening);
    if (panel) openedBy.set(panel, () => stillThere(openers));
    const focusFrame = requestAnimationFrame(() => focusInto(panelRef.current, initialFocusRef?.current));
    return () => {
      cancelAnimationFrame(focusFrame);
      restoreFocus(openers, panel);
    };
  }, [atOpening, initialFocusRef, mounted, open, returnFocusRef]);

  if (!mounted || !open) return null;

  return createPortal(
    <OverlayParentContext.Provider value={layer}>
    <div className={`fixed inset-0 z-[100] flex ${presentation === 'editor' ? `items-stretch justify-center sm:p-6 ${placement === 'center' ? 'sm:items-center' : 'sm:items-end sm:justify-end'}` : 'items-center justify-center px-4 py-6'}`}>
      <AppBackdrop onClose={onClose} />
      <div
        ref={panelRef}
        data-overlay="window"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        className={`deft-motion-dialog relative flex w-full flex-col overflow-hidden outline-none ${presentation === 'editor' ? 'h-dvh max-h-dvh rounded-none sm:h-[min(80dvh,760px)] sm:max-h-[min(80dvh,760px)] sm:max-w-[var(--dialog-width)] sm:rounded-2xl' : 'max-h-[min(90vh,760px)] rounded-2xl'}`}
        style={{
          maxWidth: presentation === 'editor' ? undefined : width,
          '--dialog-width': `${width}px`,
          background: 'var(--surface-container)',
          border: '1px solid var(--ghost-border)',
          boxShadow: 'var(--shadow-dialog)',
        } as CSSProperties}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => handleFocusTrap(event, panelRef.current)}
      >
        {(title || headerActions) && (
          <div className="relative flex-shrink-0 px-5 pt-5 has-[.deft-btn,.deft-pill,.deft-slim]:max-[720px]:pb-1.5 has-[.deft-btn,.deft-pill,.deft-slim]:pointer-coarse:pb-1.5">
            {/* The title wraps beside the buttons, which stay at the top. They go below only when they leave it under 128 px. */}
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
            {title && (
              <h2 ref={titleRef} id={titleId} title={titleHint} className="deft-section-title line-clamp-4 min-w-0 flex-1 basis-32 self-center [overflow-wrap:anywhere]" style={{ color: danger ? 'var(--danger)' : 'var(--on-surface)' }}>
                {title}
              </h2>
            )}
            {headerActions && <div className="ml-auto flex min-w-0 items-center gap-1">{headerActions}</div>}
            </div>
          </div>
        )}
        {/* Everything but the title and the buttons scrolls, so no text pushes the buttons off the screen. */}
        <div className="min-h-0 flex-1 overflow-y-auto break-words px-5 py-4">
          {title && titleCut && (
            <p aria-hidden="true" data-full-title="" className="mb-4 text-[0.8125rem] font-semibold leading-relaxed [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
              {titleHint ?? title}
            </p>
          )}
          {description && (
            <p id={descriptionId} className={`${titleCut ? '' : title || headerActions ? '-mt-2 ' : 'mt-1 '}mb-4 text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere]`} style={{ color: 'var(--on-surface-variant)' }}>
              {description}
            </p>
          )}
          {children}
        </div>
        {footer && (
          <div className="flex-shrink-0 px-5 pb-5 pt-1 max-[720px]:pt-1.5 pointer-coarse:pt-1.5">
            {footer}
          </div>
        )}
      </div>
    </div>
    </OverlayParentContext.Provider>,
    document.body,
  );
}

export function AppBottomSheet({
  open,
  onClose,
  title,
  children,
  footer,
  mobileOnly = false,
  raised = false,
  titleHidden = false,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  footer?: ReactNode;
  mobileOnly?: boolean;
  /** Opened from inside a modal (a MenuSelect in an AppDialog on a phone): shows above it. */
  raised?: boolean;
  /**
   * The title names the sheet for assistive technology but isn't drawn, for a sheet whose content already shows it
   * (DOCS-UI polish3 P18: the document panel's selected tab).
   */
  titleHidden?: boolean;
  /** Where the focus goes when it closes, if not to the control that had it when it opened. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const mounted = useMounted();
  const atOpening = useFocusAtOpening(open);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useBodyScrollLock(open);
  const layer = useOverlayDismiss({ open, onClose, refs: [panelRef], closeOnOutside: false });

  useEffect(() => {
    if (!mounted || !open) return;
    const panel = panelRef.current;
    const openers = returnFocusRef?.current ? [returnFocusRef.current] : currentOpeners(panel, atOpening);
    if (panel) openedBy.set(panel, () => stillThere(openers));
    const focusFrame = requestAnimationFrame(() => focusInto(panelRef.current));
    return () => {
      cancelAnimationFrame(focusFrame);
      restoreFocus(openers, panel);
    };
  }, [atOpening, mounted, open, returnFocusRef]);

  if (!mounted || !open) return null;

  // A title of more than two lines or so scrolls with the list, which takes the height that is left.
  const longTitle = !titleHidden && (title?.length ?? 0) > 80;
  const heading = title && (
    <div id={titleId} className={titleHidden ? 'sr-only' : 'shrink-0 px-4 pb-2 pt-3 text-[0.8125rem] font-semibold [overflow-wrap:anywhere]'} style={{ color: 'var(--on-surface-variant)' }}>
      {title}
    </div>
  );

  return createPortal(
    <OverlayParentContext.Provider value={layer}>
    <div className={`fixed inset-0 ${raised ? 'z-[110]' : 'z-[90]'} flex items-end ${mobileOnly ? 'md:hidden' : ''}`}>
      <AppBackdrop onClose={onClose} />
      <div
        ref={panelRef}
        data-overlay={raised ? 'window' : ''}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        className="deft-motion-sheet relative flex max-h-[82vh] w-full flex-col overflow-hidden rounded-t-2xl outline-none"
        style={{
          background: 'var(--surface-container)',
          borderTop: '1px solid var(--ghost-border)',
          boxShadow: 'var(--shadow-dialog)',
          paddingBottom: 'max(env(safe-area-inset-bottom), 12px)',
        }}
        onKeyDown={(event) => handleFocusTrap(event, panelRef.current)}
      >
        <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full" style={{ background: 'var(--outline-variant)' }} />
        {!longTitle && heading}
        <div className="min-h-0 overflow-y-auto break-words px-2 pb-2">
          {longTitle && <div className="-mx-2">{heading}</div>}
          {children}
        </div>
        {footer && <div className="shrink-0 px-4 pb-2 pt-2">{footer}</div>}
      </div>
    </div>
    </OverlayParentContext.Provider>,
    document.body,
  );
}

function getAnchoredPosition(anchor: HTMLElement, width: number, side: 'top' | 'bottom', align: 'start' | 'end') {
  const rect = anchor.getBoundingClientRect();
  const margin = 10;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxHeight = Math.max(180, viewportHeight - margin * 2);
  const left = align === 'end' ? rect.right - width : rect.left;
  const clampedLeft = Math.min(Math.max(margin, left), viewportWidth - width - margin);
  const spaceBelow = viewportHeight - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  const resolvedSide = side === 'bottom' && spaceBelow < 220 && spaceAbove > spaceBelow ? 'top' : side;
  const top = resolvedSide === 'top' ? Math.max(margin, rect.top - 8) : Math.min(viewportHeight - margin, rect.bottom + 8);

  return {
    left: clampedLeft,
    top,
    transform: resolvedSide === 'top' ? 'translateY(-100%)' : undefined,
    maxHeight: Math.min(maxHeight, resolvedSide === 'top' ? spaceAbove - 8 : spaceBelow - 8),
  };
}

export function AnchoredOverlay({
  open,
  onClose,
  anchorRef,
  children,
  width = 220,
  side = 'bottom',
  align = 'end',
  role = 'dialog',
  ariaLabel,
  viewportRef,
  onKeyDown,
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  width?: number;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  role?: string;
  ariaLabel?: string;
  viewportRef?: RefObject<HTMLElement | null>;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const mounted = useMounted();
  const panelRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<'up' | 'down' | null>(null);
  const [style, setStyle] = useState<CSSProperties | null>(null);

  const updatePosition = useCallback(() => {
    if (!anchorRef.current) return;
    if (viewportRef?.current) {
      const visual = window.visualViewport;
      const viewport = { top: visual?.offsetTop ?? 0, left: visual?.offsetLeft ?? 0,
        bottom: (visual?.offsetTop ?? 0) + (visual?.height ?? window.innerHeight),
        right: (visual?.offsetLeft ?? 0) + (visual?.width ?? window.innerWidth) };
      const content = panelRef.current?.scrollHeight ?? 0;
      const anchor = anchorRef.current.getBoundingClientRect();
      const { up, ...measured } = placeChatMenu(anchor, viewportRef.current.getBoundingClientRect(), viewport, width, content, sideRef.current ?? undefined);
      // The side it is on stays when its content grows or shrinks, while that side has room (the first measure has no content yet).
      if (content > 0) sideRef.current = up ? 'up' : 'down';
      // It grows from its button's corner (motion 170): upwards when above the button, and from the side it lines up with.
      setStyle({ position: 'fixed', ...measured, overscrollBehavior: 'contain', '--motion-origin': chatMenuOrigin(anchor, measured), ...(insideModal(anchorRef.current) ? { zIndex: NESTED_OVERLAY_Z } : {}) } as CSSProperties);
      return;
    }
    const next = getAnchoredPosition(anchorRef.current, width, side, align);
    setStyle({
      position: 'fixed',
      width,
      left: next.left,
      top: next.top,
      transform: next.transform,
      maxHeight: next.maxHeight,
      // It grows from its button's corner (motion 170). Above the button its translateY(-100%) comes first, so the top of
      // its own box is still the edge at the button.
      '--motion-origin': `top ${align === 'end' ? 'right' : 'left'}`,
      ...(insideModal(anchorRef.current) ? { zIndex: NESTED_OVERLAY_Z } : {}),
    } as CSSProperties);
  }, [align, anchorRef, side, width, viewportRef]);

  useReturnFocus(open, anchorRef);
  const layer = useOverlayDismiss({ open, onClose, refs: [panelRef, anchorRef], closeOnOutside: true });

  // Placed in the same step it opens in. One overlay can serve many buttons, and it still has the place of the last one:
  // until it is measured again it would lie over other rows there, and a quick press would meet the menu.
  useLayoutEffect(() => {
    if (!open) return;
    sideRef.current = null;
    updatePosition();
  }, [open, updatePosition, mounted]);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const frame = viewportRef ? window.requestAnimationFrame(updatePosition) : null;
    if (viewportRef) {
      window.visualViewport?.addEventListener('resize', updatePosition);
      window.visualViewport?.addEventListener('scroll', updatePosition);
    }
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (viewportRef) {
        window.visualViewport?.removeEventListener('resize', updatePosition);
        window.visualViewport?.removeEventListener('scroll', updatePosition);
      }
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition, viewportRef, mounted]);

  // A menu whose content grows or shrinks (a row that opens its choices) is placed again for its new height. The panel
  // exists only once it has a place, so this attaches then (the first time it opens too), not in the effect above.
  const placed = style !== null;
  useEffect(() => {
    const panel = panelRef.current;
    // The chat menus (placed inside the conversation) are the ones that place again for their content.
    if (!open || !placed || !panel || !viewportRef || typeof ResizeObserver === 'undefined') return;
    const watched = new ResizeObserver(updatePosition);
    watched.observe(panel);
    Array.from(panel.children).forEach((child) => watched.observe(child));
    return () => watched.disconnect();
  }, [open, placed, updatePosition, viewportRef]);

  useEffect(() => { if (panelRef.current) openedBy.set(panelRef.current, () => anchorRef.current); });

  if (!mounted || !open || !style) return null;

  return createPortal(
    <div
      ref={panelRef}
      data-overlay=""
      role={role}
      tabIndex={role === 'menu' ? -1 : undefined}
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className="deft-menu-surface z-[95] overflow-y-auto py-1.5 outline-none"
      style={{
        ...style,
      }}
    >
      <OverlayParentContext.Provider value={layer}>{children}</OverlayParentContext.Provider>
    </div>,
    document.body,
  );
}

export type AppMenuItem = {
  label: string;
  onSelect: () => void | Promise<void>;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** Shows the waiting ring on the item. */
  busy?: boolean;
  description?: string;
  separatorBefore?: boolean;
  /** A heading shown above this item, starting a group of items (after the separator, when there is one). */
  groupLabel?: string;
};

/**
 * The menu's items in runs: each item with a `groupLabel` starts a run named
 * by it, up to the next one; items before the first heading are a run with no
 * name. Each item keeps its index (the keyboard order).
 */
function menuSegments(items: AppMenuItem[]): Array<{ label?: string; indexes: number[] }> {
  const segments: Array<{ label?: string; indexes: number[] }> = [];
  items.forEach((item, index) => {
    const current = segments[segments.length - 1];
    if (item.groupLabel !== undefined || !current) segments.push({ label: item.groupLabel, indexes: [index] });
    else current.indexes.push(index);
  });
  return segments;
}

/**
 * Nearest enabled menu index to `fromIndex` (prefers the entry at or after
 * `fromIndex` on a tie, matching how removing an entry shifts the next one
 * into its slot), or null when no entry can be chosen.
 */
export function nearestEnabledMenuIndex(
  items: readonly { disabled?: boolean }[],
  fromIndex: number,
): number | null {
  if (items.length === 0) return null;
  const clamped = Math.max(0, Math.min(fromIndex, items.length - 1));
  for (let offset = 0; offset < items.length; offset += 1) {
    const forward = clamped + offset;
    if (forward < items.length && !items[forward]?.disabled) return forward;
    if (offset > 0) {
      const backward = clamped - offset;
      if (backward >= 0 && !items[backward]?.disabled) return backward;
    }
  }
  return null;
}

export function AppMenu({
  open,
  onClose,
  anchorRef,
  items,
  header,
  width = 220,
  ariaLabel = 'Menu',
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  items: AppMenuItem[];
  header?: ReactNode;
  width?: number;
  ariaLabel?: string;
}) {
  useReturnFocus(open, anchorRef);
  const menuId = useId();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusedItemRef = useRef<{ element: HTMLButtonElement; index: number } | null>(null);
  const typeaheadRef = useRef<MenuTypeaheadState>(EMPTY_TYPEAHEAD_STATE);
  const [isMobile, setIsMobile] = useState(false);
  const [raised, setRaised] = useState(false);
  // A menu opened from inside a dialog shows above it.
  useEffect(() => { if (open) setRaised(insideModal(anchorRef.current)); }, [anchorRef, open]);
  useEffect(() => { if (!open) typeaheadRef.current = EMPTY_TYPEAHEAD_STATE; }, [open]);

  const handleMenuKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || isComposingKey(event) || event.key === 'Process') {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (!target || isEditableElement(target)) return;
    const itemEl = target.closest<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]');
    const currentIndex = itemEl ? itemRefs.current.indexOf(itemEl) : -1;
    if (currentIndex === -1 && target !== event.currentTarget) return;
    if (event.key === 'Tab') {
      // Tab leaves the menu: it closes, and the browser moves on from its button. The trap of a dialog around the
      // menu sees this event after us, with the focus on that button.
      typeaheadRef.current = EMPTY_TYPEAHEAD_STATE;
      anchorRef.current?.focus();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      typeaheadRef.current = EMPTY_TYPEAHEAD_STATE;
      event.preventDefault();
      const enabled = itemRefs.current.filter((item): item is HTMLButtonElement => !!item && !item.disabled);
      if (!enabled.length) return;
      const current = itemEl ? enabled.indexOf(itemEl) : -1;
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? enabled.length - 1
          : current === -1
            ? (event.key === 'ArrowUp' ? enabled.length - 1 : 0)
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + enabled.length) % enabled.length;
      enabled[next]?.focus();
      return;
    }
    if (event.key.length !== 1) {
      if (event.key !== 'Shift' && event.key !== 'Dead') typeaheadRef.current = EMPTY_TYPEAHEAD_STATE;
      return;
    }
    const result = nextMenuTypeaheadMatch(items, currentIndex, event.key, typeaheadRef.current, Date.now());
    typeaheadRef.current = result.state;
    if (!result.handled) return;
    event.preventDefault();
    if (result.index !== null) {
      const nextItem = itemRefs.current[result.index];
      if (nextItem && !nextItem.disabled) {
        nextItem.focus();
        nextItem.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }, [anchorRef, items, onClose]);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const focusMenu = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element;
    if (!element) return;
    openedBy.set(element, () => anchorRef.current);
    requestAnimationFrame(() => {
      if (!element.isConnected) return;
      const menuEl = element.closest<HTMLElement>('[role="menu"]');
      if (menuEl?.contains(document.activeElement)) return;
      const first = itemRefs.current.find((item) => item && !item.disabled);
      (first ?? menuEl)?.focus();
    });
  }, [anchorRef]);

  // Recover focus when a live update disables or removes the focused entry;
  // leave focus alone when it is in an editable field or outside the menu.
  useLayoutEffect(() => {
    itemRefs.current.length = items.length;
    if (!open) {
      focusedItemRef.current = null;
      return;
    }
    const tracked = focusedItemRef.current;
    if (!tracked) return;
    const active = document.activeElement;
    if (active && isEditableElement(active)) {
      focusedItemRef.current = null;
      return;
    }
    if (active === tracked.element && tracked.element.isConnected && !tracked.element.disabled) {
      const currentIndex = itemRefs.current.indexOf(tracked.element);
      if (currentIndex >= 0) tracked.index = currentIndex;
      return;
    }
    if (active && active !== document.body && active !== document.documentElement && active !== tracked.element) {
      const activeIndex = itemRefs.current.indexOf(active as HTMLButtonElement);
      focusedItemRef.current = activeIndex >= 0 ? { element: active as HTMLButtonElement, index: activeIndex } : null;
      return;
    }
    if (tracked.element.isConnected && !tracked.element.disabled) return;
    typeaheadRef.current = EMPTY_TYPEAHEAD_STATE;
    const nextIndex = nearestEnabledMenuIndex(items, tracked.index);
    const nextTarget = nextIndex !== null ? itemRefs.current[nextIndex] : null;
    if (nextTarget && !nextTarget.disabled) {
      focusedItemRef.current = { element: nextTarget, index: nextIndex! };
      nextTarget.focus();
      nextTarget.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    focusedItemRef.current = null;
    contentRef.current?.closest<HTMLElement>('[role="menu"]')?.focus();
  }, [items, open]);

  const content = useMemo(() => {
    const renderItem = (item: AppMenuItem, index: number, startsGroup: boolean) => {
        // An item's description describes it and never names it (CONN-B2 fix round 3): the button is
        // labelled by its label alone and described by a hidden copy of the description outside it, so its
        // accessible name and its text are the label. The description shows as the label's second line,
        // drawn from a data attribute, so nothing changes on screen.
        const labelId = `${menuId}-item-${index}-label`;
        const descriptionId = `${menuId}-item-${index}-description`;
        return (
        <Fragment key={index}>
        {item.separatorBefore && !startsGroup && <div role="separator" className="my-1 h-px" style={{ background: 'var(--ghost-border)' }}/>}
        {item.description && <span id={descriptionId} hidden>{item.description}</span>}
        <button
          type="button"
          ref={(node) => { itemRefs.current[index] = node; }}
          role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
          aria-checked={item.checked}
          aria-labelledby={item.description ? labelId : undefined}
          aria-describedby={item.description ? descriptionId : undefined}
          disabled={item.disabled}
          onClick={async () => {
            if (item.disabled) return;
            await item.onSelect();
            onClose();
          }}
          onFocus={(event) => {
            focusedItemRef.current = { element: event.currentTarget, index };
          }}
          onBlur={(event) => {
            if (focusedItemRef.current?.element !== event.currentTarget) return;
            if (document.activeElement === event.currentTarget) return;
            if (event.relatedTarget === null && (!event.currentTarget.isConnected || event.currentTarget.disabled)) return;
            focusedItemRef.current = null;
          }}
          className="deft-menu-item deft-control mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-3 py-2 text-left text-[0.8125rem]"
          aria-busy={item.busy || undefined}
          style={item.danger && !item.disabled ? { color: 'var(--danger)' } : undefined}
        >
          {(item.checked !== undefined || item.icon) && <span className={item.checked !== undefined ? 'flex w-[14px] shrink-0 items-center justify-center' : 'flex-shrink-0'}>{item.checked ? <Check size={14} aria-hidden="true"/> : item.icon}</span>}
          <span className="min-w-0 flex-1">
            <span id={item.description ? labelId : undefined} className="block">{item.label}</span>
            {item.description && <span aria-hidden="true" data-description={item.description}
              className="block text-[12px] font-normal after:content-[attr(data-description)]" style={{ color: item.disabled && !item.busy ? 'var(--outline)' : 'var(--on-surface-variant)' }}/>}
          </span>
        </button>
        </Fragment>
        );
    };
    return (
    <div ref={focusMenu} data-overlay="" role={isMobile ? 'menu' : undefined} tabIndex={isMobile ? -1 : undefined} aria-label={isMobile ? ariaLabel : undefined} className={isMobile ? 'outline-none' : undefined} onKeyDown={isMobile ? handleMenuKeyDown : undefined}>
      {header && (
        <div className="px-3 py-2" style={{ borderBottom: '1px solid var(--ghost-border)' }}>
          {header}
        </div>
      )}
      {menuSegments(items).map((segment) => {
        const rows = segment.indexes.map((index) => renderItem(items[index]!, index, segment.label !== undefined && index === segment.indexes[0]));
        if (segment.label === undefined) return <Fragment key={segment.indexes[0]}>{rows}</Fragment>;
        // A heading names its items for a screen reader too: they sit in a group it labels.
        const headingId = `${menuId}-group-${segment.indexes[0]}-label`;
        return (
          <Fragment key={segment.indexes[0]}>
            {items[segment.indexes[0]!]!.separatorBefore && <div role="separator" className="my-1 h-px" style={{ background: 'var(--ghost-border)' }}/>}
            <div role="group" aria-labelledby={headingId}>
              <div id={headingId} role="presentation" className="deft-label px-4 pb-1 pt-2">{segment.label}</div>
              {rows}
            </div>
          </Fragment>
        );
      })}
    </div>
    );
  }, [anchorRef, ariaLabel, focusMenu, handleMenuKeyDown, header, isMobile, items, menuId, onClose]);

  if (isMobile) {
    return (
      <AppBottomSheet open={open} onClose={onClose} title={ariaLabel} raised={raised} returnFocusRef={anchorRef}>
        {content}
      </AppBottomSheet>
    );
  }

  return (
    <AnchoredOverlay open={open} onClose={onClose} anchorRef={anchorRef} width={width} role="menu" ariaLabel={ariaLabel} onKeyDown={handleMenuKeyDown}>
      {content}
    </AnchoredOverlay>
  );
}
