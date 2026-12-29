/**
 * Whether a window is over the page. Quick Find would open behind it, and a shortcut to another place would leave from
 * under it. A sheet, the phone's side menu and a call's own sheet lie below Quick Find; one that is only for phones may be
 * on the page without being seen.
 */
export const isWindowOpen = () => [...document.querySelectorAll('[aria-modal="true"]:not([data-overlay=""], aside, [data-huddle-view])')]
  .some((panel) => panel.getClientRects().length > 0);
