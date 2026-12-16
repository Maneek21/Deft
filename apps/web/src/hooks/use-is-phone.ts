'use client';

import { useSyncExternalStore } from 'react';

const PHONE = '(max-width: 767px)';

/** True below 768 px. False when rendered on the server. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

/** The widest screen where a document's side panel opens as a sheet over the page: phones and tablets. */
export const PANEL_AS_SHEET_BELOW = 1024;
const SHEET_PANEL = `(max-width: ${PANEL_AS_SHEET_BELOW - 1}px)`;

/**
 * True below 1024 px. The document's rail and a 340 px side column would leave a tablet a few words per line,
 * so the Comments, History and Mentions panel opens as a sheet there, as it does on a phone.
 */
export function usePanelAsSheet(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(SHEET_PANEL);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(SHEET_PANEL).matches,
    () => false,
  );
}
