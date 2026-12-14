'use client';

// Keeps the browser's look and the account's in step. A choice shows at once and saves by itself. The last choice
// wins; one that could not be saved is sent again only while the account has not changed since it was made; and
// nothing is sent for, or shown to, the next person on this browser.

import { useSyncExternalStore } from 'react';
import { isHighlight, isThemeMode, type Appearance } from '@deft/shared';
import { api, isSameWebSession } from './api';
import {
  dropWaiting, LOOK_KEY, onSessionEnd, readKept, readWaiting, sessionHeldBy, UNSAVED_KEY, writeKept, type KeptLook,
  type Waiting,
} from './session-local-data';
import { followStoredHighlight, setHighlight, setMode } from './theme-store';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'unsaved' | 'paused';

const SAVE_TIMEOUT_MS = 15_000;
const NOTHING: Appearance = { mode: null, accent: null, rev: 0 };

// Who is signed in, and the sign-in it belongs to. `account` is the newest the server has said. `fresh`: the waiting
// choice was made on this page and has not been sent. `stopped`: the server will not take it, only "Try now" asks again.
type Session = {
  userId: string; anchor: string; account: Appearance | null; waiting: Waiting | null;
  fresh: boolean; stopped: boolean; busy: boolean;
};

let session: Session | null = null;
let status: SaveStatus = 'idle';
let onRefused: (() => void) | null = null;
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

function keep(s: Session, waiting: Waiting) {
  s.waiting = waiting;
  writeKept(UNSAVED_KEY, waiting);
}

/** The waiting choice while it still counts: made just now, or on the account as it still is. */
const live = (s: Session): Waiting | null =>
  s.waiting && (s.fresh || !s.account || s.account.rev === s.waiting.rev) ? s.waiting : null;

/** Takes what the server says, unless it is older than what this page already knows. */
function learn(s: Session, account: Appearance): boolean {
  if (s.account && account.rev < s.account.rev) return false;
  s.account = account;
  writeKept(LOOK_KEY, { userId: s.userId, ...account });
  return true;
}

/** Puts on screen what the account has, and over it the choice it does not have yet. */
function show(s: Session) {
  const waiting = live(s);
  const mode = waiting?.mode ?? s.account?.mode;
  if (isThemeMode(mode)) setMode(mode);
  const accent = waiting?.accent ?? s.account?.accent;
  if (isHighlight(accent)) setHighlight(accent);
  else followStoredHighlight();
}

async function patch(body: Record<string, unknown>): Promise<{ code: number; answer: any }> {
  try {
    const response = await api.patch('/api/auth/me/appearance', body, { signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) });
    return { code: response.status, answer: await response.json().catch(() => null) };
  } catch {
    return { code: 0, answer: null };
  }
}

/** Sends the waiting choice, one request at a time. */
async function send(s: Session): Promise<void> {
  if (s.busy || s.stopped) return;
  s.busy = true;
  let resent = false;
  try {
    do {
      const sent = s.waiting;
      if (!sent || !isCurrent(s)) break;
      // An older choice goes only while the account is as it was then. Anything else: it is dropped.
      if (!live(s)) {
        s.waiting = null;
        dropWaiting(sent);
        setStatus('idle');
        show(s);
        break;
      }
      const now = s.fresh;
      s.fresh = false;
      setStatus('saving');
      const { userId: _owner, rev, ...choice } = sent;
      const { code, answer } = await patch({ ...choice, if_rev: now ? s.account?.rev ?? 0 : rev });
      // A late answer is for a session that has gone.
      if (!isCurrent(s)) return;

      const taken = code === 200 && answer;
      if (taken || (code === 409 && answer?.appearance)) {
        const newer = learn(s, taken ? answer : answer.appearance);
        // A choice made while this one was on its way was made on top of it.
        if (s.waiting !== sent) {
          if (s.waiting && s.fresh) keep(s, { ...s.waiting, rev: s.account!.rev });
          if (taken) setStatus('saved');
        } else if (taken || !now) {
          s.waiting = null;
          dropWaiting(sent);
          setStatus(taken ? 'saved' : 'idle');
        } else {
          // The newest choice: once more, against the new count.
          keep(s, { ...sent, rev: s.account!.rev });
          if (resent) setStatus('unsaved');
          else resent = s.fresh = true;
        }
        if (newer) show(s);
      } else {
        if (s.waiting === sent && (code === 400 || code === 403 || code === 404)) {
          s.stopped = true;
          dropWaiting(sent);
        }
        setStatus(answer?.code === 'PAUSED' ? 'paused' : 'unsaved');
        // No longer a member, perhaps: the identity check says, and ends the session if so.
        if (code === 403) onRefused?.();
      }
    } while (s.fresh);
  } finally {
    s.busy = false;
  }
}

/** Another tab of the same person saved, chose or dropped something: this one takes it over. */
function onStorage(event: StorageEvent) {
  const s = session;
  if (!s) return;
  if (event.key === LOOK_KEY) {
    const look = readKept<KeptLook>(LOOK_KEY);
    if (look?.userId !== s.userId || look.rev < (s.account?.rev ?? 0)) return;
    s.account = { mode: look.mode, accent: look.accent, rev: look.rev };
    changed();
  } else if (event.key === UNSAVED_KEY) {
    s.waiting = readWaiting(s.userId);
    s.fresh = false;
    s.stopped = false;
    if (!s.waiting && (status === 'unsaved' || status === 'paused')) setStatus('idle');
  }
}

function backOnline() {
  if (session) void send(session);
}

/**
 * Call each time the server confirms who is signed in, with what it says their look is. Missing means unknown (a
 * profile save, an older server), not "no choice": the look then stays as it is.
 */
export function adoptAppearanceFor(userId: string, account: Appearance | null | undefined): void {
  const anchor = currentToken();
  if (!anchor) return;
  sessionHeldBy(userId);
  if (!session || session.userId !== userId || !isSameWebSession(session.anchor, anchor)) {
    // A colour that is someone else's goes, whatever this account says. One nobody owns is this browser's own.
    const look = readKept<KeptLook>(LOOK_KEY);
    if (look && look.userId !== userId) {
      setHighlight(null);
      writeKept(LOOK_KEY, null);
    }
    // What another tab has already heard counts as known: an older answer does not undo it.
    const known = look?.userId === userId ? { mode: look.mode, accent: look.accent, rev: look.rev } : null;
    session = { userId, anchor, account: known, waiting: readWaiting(userId), fresh: false, stopped: false, busy: false };
    if (!session.waiting) writeKept(UNSAVED_KEY, null);
    setStatus('idle');
    // The same functions each time, so each is only ever added once.
    window.addEventListener('online', backOnline);
    window.addEventListener('storage', onStorage);
  }
  if (account && learn(session, account)) show(session);
  changed();
  void send(session);
}

/** Shows a choice now, and saves it to the account of whoever is signed in. */
export function saveAppearance(change: Partial<Appearance>): void {
  const s = session && isCurrent(session) ? session : null;
  if (change.mode) setMode(change.mode);
  if (change.accent) setHighlight(change.accent);
  if (!s) return;
  // Whatever colour is stored from now on is this person's.
  if (!s.account) writeKept(LOOK_KEY, { userId: s.userId, ...NOTHING });
  const { mode, accent } = change;
  keep(s, { ...live(s), userId: s.userId, rev: s.account?.rev ?? 0, ...(mode && { mode }), ...(accent && { accent }) });
  s.fresh = true;
  s.stopped = false;
  void send(s);
}

/** Tries again what could not be saved. */
export function retryAppearance(): void {
  if (!session) return;
  session.stopped = false;
  void send(session);
}

/** Hear when the server refuses a save for this person (403). Returns what stops it. */
export function onSaveRefused(listener: () => void): () => void {
  onRefused = listener;
  return () => { if (onRefused === listener) onRefused = null; };
}

export const appearanceStatus = (): SaveStatus => status;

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
  const current = useSyncExternalStore(subscribe, appearanceStatus, (): SaveStatus => 'idle');
  return { save: saveAppearance, status: current, retry: retryAppearance };
}

function forget() {
  session = null;
  setStatus('idle');
}
onSessionEnd(forget);

/** A test's stand-in for loading the page again: what was in memory goes, what is in storage stays. */
export function resetAppearanceSyncForTest(): void {
  sessionHeldBy(undefined);
  forget();
}
