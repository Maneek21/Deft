import { useSyncExternalStore } from 'react';
import { isMacPlatform, isSelectionLinkShortcut, type KeyEventLike } from './document-shortcuts';

/**
 * A shortcut as a person on this computer presses it: "Mod" is Cmd on a Mac and Ctrl on Windows and Linux.
 * shortcutHint('Bold', 'Mod+B', false) is "Bold (Ctrl+B)".
 */
export function shortcutHint(label: string, combo: string, isMac: boolean): string {
  return `${label} (${combo.replace(/\bMod\b/g, isMac ? 'Cmd' : 'Ctrl')})`;
}

const subscribe = () => () => {};

/** True on a Mac. Ctrl until the page is in the browser, so the server and the first paint agree. */
export function useIsMac(): boolean {
  return useSyncExternalStore(subscribe, () => isMacPlatform(), () => false);
}

/**
 * Cmd/Ctrl+K inside the message composer: Link when text is selected, else it stays Search.
 * The same rule the document editor uses (document-shortcuts.ts).
 */
export function isComposerLinkShortcut(event: KeyEventLike, selectionIsEmpty: boolean): boolean {
  return !selectionIsEmpty && isSelectionLinkShortcut(event);
}
