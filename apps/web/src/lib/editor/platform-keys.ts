// The platform and key checks that the shell uses too. Kept apart from
// document-shortcuts.ts, which loads the whole text editor.

export type KeyEventLike = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
};

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

/** True on macOS (including iPadOS reporting MacIntel); false on Windows/Linux/SSR. */
export function isMacPlatform(nav?: NavigatorLike | null): boolean {
  const source = nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : null);
  if (!source) return false;
  const platform = source.userAgentData?.platform || source.platform || '';
  if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
  if (/win|linux|android|cros/i.test(platform)) return false;
  return /mac os x|macintosh/i.test(source.userAgent || '');
}

/** True for Cmd/Ctrl+K (without Shift/Alt/IME composition). */
export function isSelectionLinkShortcut(event: KeyEventLike): boolean {
  if (event.isComposing) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'k';
}
