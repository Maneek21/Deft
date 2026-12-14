// What this browser keeps for the person signed in, and drops when their session ends: kept chat drafts, their
// highlight colour, and a choice of look their account does not have yet. The mode stays, so the sign-in page does
// not change under the next person.

import { isHighlight, isThemeMode, type Appearance, type Highlight, type ThemeMode } from '@deft/shared';
import { clearAllChatDrafts } from './chat-drafts';
import { followStoredHighlight, setHighlight } from './theme-store';

/** The account's look as this browser last saw it, and whose the stored colour is. */
export const LOOK_KEY = 'deft-appearance';
export type KeptLook = Appearance & { userId: string };
/** The one choice the account does not have yet. `rev` is the account's count of saves when it was made. */
export const UNSAVED_KEY = 'deft-appearance-unsaved';
export type Waiting = { userId: string; rev: number; mode?: ThemeMode; accent?: Highlight };

export function readKept<T extends { userId: string }>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

/** Null removes. Storage may be refused or full: the page that wrote still has it in memory. */
export function writeKept(key: string, value: KeptLook | Waiting | null): void {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
  } catch {}
}

export function readWaiting(userId: string): Waiting | null {
  const entry = readKept<Waiting>(UNSAVED_KEY);
  if (entry?.userId !== userId) return null;
  const { rev, mode, accent } = entry;
  return { userId, rev, ...(isThemeMode(mode) && { mode }), ...(isHighlight(accent) && { accent }) };
}

/** Removes a choice from storage, unless another tab has stored a different one since. */
export function dropWaiting(sent: Waiting): void {
  const entry = readKept<Waiting>(UNSAVED_KEY);
  if (entry && entry.rev === sent.rev && entry.mode === sent.mode && entry.accent === sent.accent) writeKept(UNSAVED_KEY, null);
}

const listeners = new Set<() => void>();

/** Hear when a session ends. A tab gets no `storage` event for its own change, so it has to be told. */
export function onSessionEnd(listener: () => void): void {
  listeners.add(listener);
}

let heldBy: string | undefined;

/** Whose session this tab holds, or last held. */
export function sessionHeldBy(userId: string | undefined): void {
  heldBy = userId;
}

/** Stored by someone other than the person leaving: another tab has signed them in, and this one only now hears. */
function someoneElses(key: string): boolean {
  const owner = readKept(key)?.userId;
  return !!heldBy && !!owner && owner !== heldBy;
}

/**
 * Every way a session ends passes here: sign-out, sign-in, expiry, a refused identity check, another tab's switch.
 * This tab's drafts and memory always go. What the tabs share goes unless it is someone else's.
 */
export function clearSessionLocalData(): void {
  clearAllChatDrafts();
  if (someoneElses(LOOK_KEY)) followStoredHighlight();
  else setHighlight(null);
  for (const key of [LOOK_KEY, UNSAVED_KEY]) {
    if (!someoneElses(key)) writeKept(key, null);
  }
  for (const listener of listeners) listener();
}
