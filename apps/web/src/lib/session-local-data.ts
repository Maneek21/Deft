// What this browser keeps for the person signed in, and drops when their session ends: kept chat drafts, their
// highlight colour, and choices of look their account does not have yet. The mode stays, so the sign-in page does
// not change under the next person.

import { clearAllChatDrafts } from './chat-drafts';
import { setHighlight } from './theme-store';

/** Where lib/appearance-sync.ts keeps a choice until the account has it. */
export const UNSAVED_KEYS = { mode: 'deft-appearance-unsaved-mode', accent: 'deft-appearance-unsaved-accent' } as const;

const listeners = new Set<() => void>();

/** Hear when a session ends. A tab gets no `storage` event for its own change, so it has to be told. */
export function onSessionEnd(listener: () => void): void {
  listeners.add(listener);
}

/** Every way a session ends passes here: sign-out, sign-in, expiry, a refused identity check, another tab's switch. */
export function clearSessionLocalData(): void {
  clearAllChatDrafts();
  setHighlight(null);
  try {
    for (const key of Object.values(UNSAVED_KEYS)) localStorage.removeItem(key);
  } catch {
    // Storage is blocked: nothing was kept there.
  }
  for (const listener of listeners) listener();
}
