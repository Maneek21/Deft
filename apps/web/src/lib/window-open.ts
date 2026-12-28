/**
 * Whether a window (an AppDialog) is over the page. Quick Find would open behind it, and a shortcut to another place would
 * leave from under it. A sheet lies below Quick Find, and one for phones may be on the page without being seen.
 */
export const isWindowOpen = () => [...document.querySelectorAll('[data-overlay="window"][aria-modal="true"]')]
  .some((panel) => panel.getClientRects().length > 0);
