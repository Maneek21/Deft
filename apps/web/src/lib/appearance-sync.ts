'use client';

// Keeps the browser's look and the account's in step. A choice shows at once and saves by itself. The account's
// choice wins when it has one. A save that failed is kept and tried again, but never over a newer choice made
// somewhere else, and nothing is ever sent for, or shown to, the next person on this browser.

import { useSyncExternalStore } from 'react';
import { isHighlight, isThemeMode, type Appearance } from '@deft/shared';
import { api, isSameWebSession } from './api';
import { onSessionEnd, UNSAVED_KEYS } from './session-local-data';
import { followStoredHighlight, setHighlight, setMode } from './theme-store';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'unsaved' | 'paused';

type Field = keyof typeof UNSAVED_KEYS;
const FIELDS: Field[] = ['mode', 'accent'];
const KNOWN: Record<Field, (value: unknown) => boolean> = { mode: isThemeMode, accent: isHighlight };
const SAVE_TIMEOUT_MS = 15_000;

/** A choice the account does not have yet. `rev` and `replaced` are what the account had when it was made. */
type Unsaved = { id: string; userId: string; value: string; replaced: string | null; rev: number; at: number };
type Waiting = { field: Field; entry: Unsaved };

/** Who is signed in, and the sign-in it belongs to. Nothing is sent once that has changed. */
type Session = {
  userId: string;
  anchor: string;
  /** Null until the server has said. */
  account: Appearance | null;
  busy: boolean;
  /** Choices made on this page and not yet sent: these win over whatever the account has. */
  fresh: Set<string>;
};

let session: Session | null = null;
let status: SaveStatus = 'idle';
const listeners = new Set<() => void>();

function changed() {
  for (const listener of listeners) listener();
}

function setStatus(next: SaveStatus) {
  status = next;
  changed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function currentToken(): string | null {
  try {
    return localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token');
  } catch {
    return null;
  }
}

const isCurrent = (s: Session) => session === s && isSameWebSession(s.anchor, currentToken());

function unsavedFor(userId: string, field: Field): Unsaved | null {
  try {
    const entry = JSON.parse(localStorage.getItem(UNSAVED_KEYS[field]) ?? 'null') as Unsaved | null;
    return entry && entry.userId === userId && KNOWN[field](entry.value) ? entry : null;
  } catch {
    return null;
  }
}

function keepUnsaved(field: Field, entry: Unsaved | null) {
  try {
    if (entry) localStorage.setItem(UNSAVED_KEYS[field], JSON.stringify(entry));
    else localStorage.removeItem(UNSAVED_KEYS[field]);
  } catch {
    // Storage is refused: the choice holds for this page only.
  }
}

const waitingFor = (userId: string): Waiting[] => FIELDS.flatMap((field) => {
  const entry = unsavedFor(userId, field);
  return entry ? [{ field, entry }] : [];
});

/** Forgets older choices the account already has, or has since replaced with another. */
function dropOutdated(s: Session) {
  if (!s.account) return;
  for (const { field, entry } of waitingFor(s.userId)) {
    if (s.fresh.has(entry.id)) continue;
    const now = s.account[field];
    if (now === entry.value || (s.account.rev > entry.rev && now !== entry.replaced)) keepUnsaved(field, null);
  }
}

/** Puts on screen what the account has, and over it what it does not have yet. */
function show(s: Session) {
  const mode = unsavedFor(s.userId, 'mode')?.value ?? s.account?.mode;
  if (isThemeMode(mode)) setMode(mode);
  const accent = unsavedFor(s.userId, 'accent')?.value ?? s.account?.accent;
  if (isHighlight(accent)) setHighlight(accent);
  else followStoredHighlight();
}

async function patch(body: Record<string, unknown>): Promise<{ status: number; answer: any }> {
  try {
    const response = await api.patch('/api/auth/me/appearance', body, { signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) });
    return { status: response.status, answer: await response.json().catch(() => null) };
  } catch {
    return { status: 0, answer: null };
  }
}

/** Sends what is waiting, one request at a time. */
async function send(s: Session): Promise<void> {
  if (s.busy) return;
  s.busy = true;
  let failure: SaveStatus | null = null;
  let resent = false;
  try {
    while (isCurrent(s)) {
      const waiting = waitingFor(s.userId);
      // New choices go as they are: the last one wins. An older one that failed says what it was made against.
      let batch = waiting.filter(({ entry }) => s.fresh.has(entry.id));
      const retrying = batch.length === 0;
      if (retrying) batch = failure ? [] : waiting;
      if (batch.length === 0) break;
      for (const { entry } of batch) s.fresh.delete(entry.id);
      setStatus('saving');

      const body: Record<string, unknown> = Object.fromEntries(batch.map(({ field, entry }) => [field, entry.value]));
      if (retrying) body.if_rev = Math.min(...batch.map(({ entry }) => entry.rev));
      const { status: code, answer } = await patch(body);
      // A late answer is for a session that has gone.
      if (!isCurrent(s)) return;

      if (code === 200 && answer) {
        const saved = answer as Appearance;
        s.account = saved;
        for (const { field, entry } of batch) {
          const now = unsavedFor(s.userId, field);
          if (now?.id === entry.id) keepUnsaved(field, null);
          // A later choice of the same thing was made while this one was on its way.
          else if (now) keepUnsaved(field, { ...now, replaced: saved[field], rev: saved.rev });
        }
        show(s);
        continue;
      }
      if (code === 409 && answer?.appearance) {
        s.account = answer.appearance as Appearance;
        dropOutdated(s);
        // What the account has not touched since is sent once more, against its new count.
        for (const { field } of batch) {
          const now = unsavedFor(s.userId, field);
          if (now) keepUnsaved(field, { ...now, rev: s.account.rev });
        }
        show(s);
        if (!resent) {
          resent = true;
          continue;
        }
      }
      failure = answer?.code === 'PAUSED' ? 'paused' : 'unsaved';
    }
  } finally {
    s.busy = false;
  }
  if (!isCurrent(s)) return;
  if (waitingFor(s.userId).length > 0) setStatus(failure ?? 'unsaved');
  else if (status !== 'idle') setStatus('saved');
}

/**
 * Call each time the server confirms who is signed in, with what it says their look is. Missing means unknown (a
 * profile save, an older server), not "no choice": the look then stays as it is.
 */
export function adoptAppearanceFor(userId: string, account: Appearance | null | undefined): void {
  const anchor = currentToken();
  if (!anchor) return;
  if (!session || session.userId !== userId || !isSameWebSession(session.anchor, anchor)) {
    session = { userId, anchor, account: null, busy: false, fresh: new Set() };
    setStatus('idle');
    // The same function each time, so it is only ever added once.
    window.addEventListener('online', retryAppearance);
  }
  // An answer that left the server before a later save says nothing new.
  if (account && account.rev >= (session.account?.rev ?? 0)) {
    session.account = account;
    dropOutdated(session);
    show(session);
    changed();
  }
  void send(session);
}

/** Shows a choice now, and saves it to the account of whoever is signed in. */
export function saveAppearance(change: Partial<Appearance>): void {
  const s = session && isCurrent(session) ? session : null;
  if (change.mode) setMode(change.mode);
  if (change.accent) setHighlight(change.accent);
  if (!s) return;
  for (const field of FIELDS) {
    const value = change[field];
    if (!value) continue;
    const at = Date.now();
    const id = `${at}-${Math.random().toString(36).slice(2)}`;
    s.fresh.add(id);
    keepUnsaved(field, { id, userId: s.userId, value, replaced: s.account?.[field] ?? null, rev: s.account?.rev ?? 0, at });
  }
  void send(s);
}

/** Tries again what could not be saved. */
export function retryAppearance(): void {
  if (session) void send(session);
}

export function appearanceStatus(): SaveStatus {
  return status;
}

const serverStatus = (): SaveStatus => 'idle';

/** Who is signed in, and what their account says their look is (null until the server has said). */
export type SignedInLook = { userId: string; account: Appearance | null };
let seen: SignedInLook | null = null;

function signedInLook(): SignedInLook | null {
  if (!session) return null;
  if (seen?.userId !== session.userId || seen.account !== session.account) seen = { userId: session.userId, account: session.account };
  return seen;
}

const serverLook = () => null;

export function useSignedInLook(): SignedInLook | null {
  return useSyncExternalStore(subscribe, signedInLook, serverLook);
}

export function useSaveAppearance() {
  const current = useSyncExternalStore(subscribe, appearanceStatus, serverStatus);
  return { save: saveAppearance, status: current, retry: retryAppearance };
}

function forget() {
  session = null;
  setStatus('idle');
}
onSessionEnd(forget);

/** A test's stand-in for loading the page again: what was in memory goes, what is in storage stays. */
export function resetAppearanceSyncForTest(): void {
  forget();
}
