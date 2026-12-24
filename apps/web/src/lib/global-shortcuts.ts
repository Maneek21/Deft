// Pure global keyboard shortcut matchers shared across CommandPalette,
// AppLayout, and Sidebar (no React/DOM dependencies; unit-tested).

import type { KeyEventLike } from '@/lib/editor/document-shortcuts';

/** Custom DOM event dispatched by Cmd/Ctrl+\ to toggle the app sidebar. */
export const TOGGLE_SIDEBAR_EVENT = 'deft:toggle-sidebar';

/** Dispatched on the document when search opens, however it was opened: what floats over the page makes room for it. */
export const SEARCH_OPENED_EVENT = 'deft:search-opened';

/**
 * Quick Find / Command Palette: Cmd/Ctrl+K or Cmd/Ctrl+P (no Shift/Alt).
 * Note: inside an editable document with non-empty text selected, Cmd/Ctrl+K
 * is handled first by DocumentShortcuts (calling preventDefault +
 * stopPropagation) to open the inline link popover instead.
 */
export function isQuickFindShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  const key = event.key.toLowerCase();
  return key === 'k' || key === 'p';
}

/**
 * Print / Save as PDF: Cmd/Ctrl+Shift+P.
 * Companion to Cmd/Ctrl+P opening Quick Find; the document `⋯` menu and
 * Command Palette `/Print` command remain available in browsers (such as
 * Windows/Linux Firefox) where Ctrl+Shift+P is reserved by the browser chrome.
 */
export function isPrintShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'p';
}

/** Toggle left sidebar: Cmd/Ctrl+\ (free across Chrome/Safari/Edge/Firefox on all OSes). */
export function isToggleSidebarShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key === '\\';
}

/** Navigate back in visited-documents history: Cmd/Ctrl+[. */
export function isDocHistoryBackShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key === '[';
}

/** Navigate forward in visited-documents history: Cmd/Ctrl+]. */
export function isDocHistoryForwardShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key === ']';
}

/** Keyboard shortcuts cheat sheet: Shift+? (outside editable inputs). */
export function isShortcutsHelpShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return event.key === '?';
}

/** True when a keyboard event originated inside a browser-owned form control (input, textarea, select). */
export function isNativeFormFieldTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * True when a keyboard event originated inside an input, textarea, select, or contentEditable element.
 * A chosen spreadsheet cell can take text but is no text field: the app's shortcuts work on it.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (isNativeFormFieldTarget(target)) return true;
  if (!target || typeof target !== 'object') return false;
  const el = target as { isContentEditable?: boolean; closest?: (sel: string) => unknown; getAttribute?: (name: string) => string | null };
  if (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'gridcell') return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"]')) return true;
  return false;
}
