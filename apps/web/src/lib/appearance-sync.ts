'use client';

// Saves a person's mode and highlight to their account. The screen changes at once and the last save the server
// handles wins. A save that failed goes again only while the account has not changed since.

import { useSyncExternalStore } from 'react';
import { isHighlight, isThemeMode, type Appearance, type Highlight } from '@deft/shared/appearance';
import { api, isSameWebSession } from './api';
import { lookRefused, onSessionEnd, readLook, sessionHeldBy, writeLook } from './session-local-data';
import { storedHighlight, storedMode } from './theme-first-paint';
import { followStoredHighlight, setHighlight, setMode, showHighlight } from './theme-store';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'unsaved' | 'paused';

/** Who is signed in on this page, and the sign-in it belongs to. */
let session: { userId: string; anchor: string; busy: boolean } | null = null;
let status: SaveStatus = 'idle';
/** What the server said the account has, for the one-time question. Null until it has said. */
export type SignedInLook = { userId: string; account: Appearance };
let seen: SignedInLook | null = null;
/** Counts this page's choices, to notice one made while a request was out. */
let choices = 0;
/** A colour on screen that its person is still choosing, until it is kept or dropped. */
let tried: { accent: Highlight; pause: ReturnType<typeof setTimeout> } | null = null;
const PAUSE_MS = 700;
const listeners = new Set<() => void>();

function setStatus(next: SaveStatus) {
  status = next;
  for (const listener of listeners) listener();
}

function currentToken(): string | null {
  try {
    return localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token');
  } catch {
    // Storage is refused: as far as this page can tell, nothing has changed.
    return session?.anchor ?? null;
  }
}

const isCurrent = (s: typeof session) => !!s && session === s && isSameWebSession(s.anchor, currentToken());

/** Puts the account's look on screen and keeps it. `ownColour`: with none on the account, the browser's own stays. */
function take(userId: string, { mode, accent, rev }: Appearance, ownColour: boolean) {
  if (isThemeMode(mode)) setMode(mode);
  if (isHighlight(accent)) setHighlight(accent);
  else if (ownColour) followStoredHighlight();
  else setHighlight(null);
  writeLook({ userId, rev, mode, accent, unsaved: false });
}

/** Sends what is unsaved, one request at a time. One that failed before stands only while the account has not moved. */
async function send(): Promise<void> {
  const s = session;
  if (!s || s.busy) return;
  s.busy = true;
  try {
    for (;;) {
      const entry = readLook();
      if (!isCurrent(s) || entry?.userId !== s.userId || !entry.unsaved) {
        if (status === 'unsaved' || status === 'paused') setStatus('idle');
        return;
      }
      const { mode, accent, rev, unsaved } = entry;
      const sent = choices;
      setStatus('saving');
      let code = 0;
      let answer: any = null;
      try {
        const response = await api.patch('/api/auth/me/appearance',
          { ...(mode && { mode }), ...(accent && { accent }), ...(unsaved === 'retry' && { if_rev: rev }) },
          { signal: AbortSignal.timeout(15_000) });
        code = response.status;
        answer = await response.json();
      } catch {
        // Offline, or no answer in time.
      }
      // A late answer is for a session that has gone.
      if (!isCurrent(s)) return;
      const now = readLook();
      const mine = now?.userId === s.userId ? now : null;
      // Chosen while the request was out, here or in another tab: the reply is not about that choice, which goes next.
      const newer = !!mine && (choices !== sent || mine.mode !== mode || mine.accent !== accent);
      if (code === 200 && answer) {
        // A success never changes the screen.
        if (mine) writeLook({ ...mine, rev: answer.rev, unsaved: newer && mine.unsaved });
        setStatus('saved');
      } else if (code === 409 && !newer && mine?.unsaved === 'retry' && answer?.appearance) {
        take(s.userId, answer.appearance, false);
        setStatus('idle');
      } else {
        if (mine?.unsaved && !newer) writeLook({ ...mine, unsaved: 'retry' });
        setStatus(answer?.code === 'PAUSED' ? 'paused' : 'unsaved');
      }
      if (!newer) return;
    }
  } finally {
    s.busy = false;
  }
}

const backOnline = () => { void send(); };

/** Call each time the server says who is signed in, with their saved look: null for none, undefined for unknown. */
export function adoptAppearanceFor(userId: string, account: Appearance | null | undefined): void {
  const anchor = currentToken();
  if (!anchor) return;
  sessionHeldBy(userId);
  if (session?.userId !== userId || !isSameWebSession(session.anchor, anchor)) {
    session = { userId, anchor, busy: false };
    seen = null;
    setStatus('idle');
    window.addEventListener('online', backOnline);
  }
  if (account === undefined) return;
  const entry = readLook();
  const look = account ?? { mode: null, accent: null, rev: 0 };
  seen = { userId, account: look };
  setStatus(status);
  // With no entry at all, a colour in the browser has no owner: it counts as this person's.
  if (entry?.userId !== userId) take(userId, look, !entry);
  else if (entry.unsaved) void send();
  else if (!session.busy && !tried && look.rev >= entry.rev) take(userId, look, true);
}

/** Shows a choice now, and saves it to the account of whoever is signed in. */
export function saveAppearance(change: { mode?: Appearance['mode']; accent?: Appearance['accent'] }): void {
  const s = session;
  // The page still shows someone who is no longer the one signed in: nothing changes.
  if (s && !isCurrent(s)) return;
  if (change.mode) setMode(change.mode);
  if (change.accent) {
    dropTried();
    setHighlight(change.accent);
  }
  if (!s) return;
  const entry = readLook();
  const mine = entry?.userId === s.userId ? entry : null;
  // What the screen shows: what is stored, or the copy here when the browser would not take the last write.
  const shown = <T,>(stored: T | null, kept: T | null | undefined) =>
    (lookRefused() ? kept ?? stored : stored ?? kept) ?? null;
  choices += 1;
  writeLook({
    userId: s.userId,
    rev: mine?.rev ?? 0,
    // A mode only once this person has chosen one: never the one the last person left in the browser.
    mode: change.mode ?? (mine?.mode ? shown(storedMode(), mine.mode) : null),
    accent: change.accent ?? shown(storedHighlight(), mine?.accent),
    unsaved: 'new',
  });
  void send();
}

function dropTried() {
  if (tried) clearTimeout(tried.pause);
  tried = null;
}

/** Shows a colour while the person is still choosing it. It is saved once: by `keepTried`, or when they pause. */
export function tryHighlight(accent: Highlight): void {
  if (session && !isCurrent(session)) return;
  dropTried();
  tried = { accent, pause: setTimeout(keepTried, PAUSE_MS) };
  showHighlight(accent);
}

/** The person has let go, pressed Enter or left the field. */
export function keepTried(): void {
  if (tried) saveAppearance({ accent: tried.accent });
}

export function retryAppearance(): void {
  void send();
}

export const appearanceStatus = (): SaveStatus => status;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSignedInLook(): SignedInLook | null {
  return useSyncExternalStore(subscribe, () => seen, () => null);
}

export function useSaveAppearance() {
  const current = useSyncExternalStore(subscribe, appearanceStatus, (): SaveStatus => 'idle');
  return { save: saveAppearance, status: current, retry: retryAppearance };
}

function forget() {
  dropTried();
  session = null;
  seen = null;
  setStatus('idle');
}
onSessionEnd(forget);

/** A test's stand-in for loading the page again: what was in memory goes, what is in storage stays. */
export function resetAppearanceSyncForTest(): void {
  sessionHeldBy(undefined);
  forget();
}
