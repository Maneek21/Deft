// What this browser keeps for the person signed in, and drops when their session ends: kept chat drafts (only a
// sign-out drops those of the person themselves, lib/chat-drafts.ts), their
// highlight colour, and their look (lib/appearance-sync.ts). The mode stays, so the sign-in page does not change
// under the next person.

import type { Appearance } from '@deft/shared/appearance';
import { clearAllChatDrafts, endChatDrafts } from './chat-drafts';
import { followStoredHighlight, setHighlight } from './theme-store';

/** The one entry: whose it is, what the account had, and whether a choice still has to reach it. */
export const LOOK_KEY = 'deft-appearance';
/** `unsaved`: `new`, chosen and not yet refused or lost; `retry`, a try failed. */
export type KeptLook = Appearance & { userId: string; unsaved: false | 'new' | 'retry' };

/** For when storage is refused or full: then this is all there is. */
let copy: KeptLook | null = null;
let refused = false;

/** The browser would not take the last write: what it still stores is older than what is here. */
export const lookRefused = () => refused;

export function readLook(): KeptLook | null {
  if (!refused) {
    try {
      return JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null') as KeptLook | null;
    } catch {
      // Unreadable: the copy.
    }
  }
  return copy;
}

export function writeLook(look: KeptLook | null): void {
  copy = look;
  try {
    if (look) localStorage.setItem(LOOK_KEY, JSON.stringify(look));
    else localStorage.removeItem(LOOK_KEY);
    refused = false;
  } catch {
    refused = true;
  }
}

/** Whose session this tab has had, if anyone's. */
let heldBy: string | undefined;

export function sessionHeldBy(userId: string | undefined): void {
  heldBy = userId;
  if (userId) for (const listener of holderListeners) listener(userId);
}

const holderListeners = new Set<(userId: string) => void>();

/** Hear who is signed in on this tab, now if it is known already. Returns how to stop. */
export function onSessionHeld(listener: (userId: string) => void): () => void {
  holderListeners.add(listener);
  if (heldBy) listener(heldBy);
  return () => { holderListeners.delete(listener); };
}

export const sessionHolder = (): string | undefined => heldBy;

const listeners = new Set<(held: boolean) => void>();

/** Hear when a session ends. A tab gets no `storage` event for its own change, so it has to be told. `held`: somebody was signed in on this tab. */
export function onSessionEnd(listener: (held: boolean) => void): void {
  listeners.add(listener);
}

/**
 * Every way a session ends passes here: sign-out, sign-in, expiry, a refused identity check, another tab's switch.
 * This tab's memory always goes. What the tabs share goes only for the person this tab had signed in. Drafts go too,
 * unless `keepDrafts`: the session ended by itself, so they wait for the same person (lib/chat-drafts.ts).
 */
export function clearSessionLocalData({ keepDrafts = false }: { keepDrafts?: boolean } = {}): void {
  if (keepDrafts) endChatDrafts();
  else clearAllChatDrafts();
  const look = readLook();
  if (heldBy && (!look || look.userId === heldBy)) {
    writeLook(null);
    setHighlight(null);
  } else {
    followStoredHighlight();
  }
  // From here nobody is signed in on this tab.
  const held = heldBy !== undefined;
  heldBy = undefined;
  copy = null;
  for (const listener of listeners) listener(held);
}
