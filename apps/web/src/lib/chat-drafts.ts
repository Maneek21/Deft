// Kept drafts: a half-written chat message stays in this browser tab
// (sessionStorage) across channel switches and reloads, and is gone when the
// tab closes. Keyed by workspace, person, channel and thread root, so a draft
// only comes back in the composer it was typed in. Never sent to the server.
// Cleared on send, and all of them on sign-out. A session that ends by itself
// keeps them in the tab for that person: nobody else is shown one, and the
// next person's sign-in removes them. Storage that throws, is full or is off
// means nothing is kept; typing and sending work as before.
import type { JSONContent } from '@tiptap/core';

const PREFIX = 'deft-chat-draft:v1:';
/** Before a draft's key: a message sent from that box, until it is answered (lib/kept-sends.ts). It goes when the draft would. */
export const KEPT_SEND_PREFIX = 'deft-chat-send:v1:';
export const CHAT_DRAFT_MAX_BYTES = 32 * 1024;
export const CHAT_DRAFT_MAX_COUNT = 50;
export const CHAT_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Stored = { v: 1; savedAt: number; doc: JSONContent };

export function tabStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function parse(raw: string | null): Stored | null {
  try {
    const value = raw ? (JSON.parse(raw) as Stored) : null;
    return value?.v === 1 && Number.isFinite(value.savedAt) && value.doc?.type === 'doc' ? value : null;
  } catch { return null; }
}

export const keysFrom = (store: Storage, start: string) => (
  Array.from({ length: store.length }, (_, i) => store.key(i)).filter((k): k is string => !!k?.startsWith(start))
);

/** Kept drafts' keys, oldest first. */
function draftKeys(store: Storage): string[] {
  const keys = keysFrom(store, PREFIX);
  return keys.sort((a, b) => (parse(store.getItem(a))?.savedAt ?? 0) - (parse(store.getItem(b))?.savedAt ?? 0));
}

/** The key for one composer, or null when nobody is signed in or there is no channel. */
export function chatDraftKey(who: { orgId: string; userId: string } | null, spaceId: string | null | undefined, threadRootId?: string | null): string | null {
  if (!who?.orgId || !who.userId || !spaceId) return null;
  return PREFIX + [who.orgId, who.userId, spaceId, ...(threadRootId ? ['thread', threadRootId] : [])].map(encodeURIComponent).join(':');
}

/** The channel a draft's key was made for. */
export const draftSpace = (key: string): string => decodeURIComponent(key.slice(PREFIX.length).split(':')[2] ?? '');
/** The message whose thread it was typed in; null in the room itself. */
export const draftThread = (key: string): string | null => { const root = key.slice(PREFIX.length).split(':')[4]; return root ? decodeURIComponent(root) : null; };

/** The draft kept for exactly this key, or null (none, unreadable or older than 7 days). */
export function readChatDraft(key: string | null): JSONContent | null {
  const store = tabStorage();
  if (!key || !store) return null;
  try {
    const raw = store.getItem(key);
    const value = parse(raw);
    if (value && Date.now() - value.savedAt <= CHAT_DRAFT_MAX_AGE_MS) return value.doc;
    if (raw !== null) store.removeItem(key);
  } catch { /* nothing kept */ }
  return null;
}

/** What `chatDraftKey` was given after `start` for each draft that is kept for the person signed in. */
export function keptDraftPlaces(start: string): string[] {
  const store = tabStorage();
  if (!store || !owner) return [];
  const mine = owner;
  try {
    return keysFrom(store, mine + encodeURIComponent(start)).filter((key) => readChatDraft(key))
      .map((key) => decodeURIComponent(key.slice(mine.length)).slice(start.length));
  } catch { return []; }
}

// Whose drafts this tab may write ("<prefix><org>:<user>:"): set when /me confirms a
// session, null once it is over. A save still pending for anyone else is refused.
let owner: string | null = null;
// Whose session ended by itself in this tab: their last words may still be kept, never sent.
let ended: string | null = null;
// The same for every tab of this browser: who was confirmed last, removed by a sign-out.
const LAST_OWNER_KEY = 'deft-chat-drafts-of';
// localStorage did not take the name (full, blocked): this tab goes by its own session alone, and keeps nothing after it.
let unshared = false;

// How often every draft was removed: at a sign-out, here or in another tab.
let cleared = 0;
/** Changes when every draft was removed. What began before that keeps nothing any more, also for the same person. */
export const draftsCleared = (): number => cleared;

function lastOwner(): string | null {
  try { return window.localStorage.getItem(LAST_OWNER_KEY); } catch { return null; }
}

function setLastOwner(value: string | null): void {
  try {
    if (value) window.localStorage.setItem(LAST_OWNER_KEY, value);
    else window.localStorage.removeItem(LAST_OWNER_KEY);
  } catch {
    // Unknown to the tabs: nothing is kept past the session, and the name before does not stay either.
    try { window.localStorage.removeItem(LAST_OWNER_KEY); } catch { /* storage unavailable */ }
  }
}

function removeDrafts(gone: (key: string) => boolean): void {
  const store = tabStorage();
  try {
    if (!store) return;
    draftKeys(store).filter(gone).forEach((k) => store.removeItem(k));
    keysFrom(store, KEPT_SEND_PREFIX).filter((k) => gone(k.slice(KEPT_SEND_PREFIX.length))).forEach((k) => store.removeItem(k));
  } catch { /* nothing kept */ }
}

/** Whether the box with this key may keep something in this tab now. */
export function mayKeep(key: string): boolean {
  const whose = owner ?? ended;
  // Read again: another tab may have signed out, or someone else in, before this one hears of it.
  return Boolean(whose && key.startsWith(whose) && (unshared || lastOwner() === whose));
}

/** Whether this draft waits for its person: their session ended by itself, and nobody has signed in since. */
export function draftWaitsForItsPerson(key: string | null): boolean {
  return Boolean(!owner && ended && key?.startsWith(ended));
}

/** Keeps `doc` for this key; an empty composer or a draft over the size cap removes it. Answers whether `doc` is kept. */
export function writeChatDraft(key: string | null, doc: JSONContent | null, maxBytes = CHAT_DRAFT_MAX_BYTES): boolean {
  const store = tabStorage();
  if (!key || !store) return false;
  if (doc && !mayKeep(key)) return false;
  try {
    const raw = doc ? JSON.stringify({ v: 1, savedAt: Date.now(), doc } satisfies Stored) : '';
    if (!raw || new TextEncoder().encode(raw).byteLength > maxBytes) {
      store.removeItem(key);
      return false;
    }
    const others = draftKeys(store).filter((k) => k !== key);
    others.slice(0, Math.max(0, others.length - (CHAT_DRAFT_MAX_COUNT - 1))).forEach((k) => store.removeItem(k));
    try {
      store.setItem(key, raw);
    } catch {
      // Full: drop the oldest half once and try again.
      others.slice(0, Math.ceil(others.length / 2)).forEach((k) => store.removeItem(k));
      store.setItem(key, raw);
    }
    return true;
  } catch { return false; /* typing and sending are unaffected */ }
}

/** A session confirmed for `who` (auth /me): only their drafts may be written from now on; anyone else's go. */
export function keepOnlyChatDraftsFor(who: { orgId: string; userId: string }): void {
  const mine = PREFIX + [who.orgId, who.userId].map(encodeURIComponent).join(':') + ':';
  owner = mine;
  ended = null;
  setLastOwner(mine);
  unshared = lastOwner() !== mine;
  removeDrafts((k) => !k.startsWith(mine));
}

/**
 * The session is over without a sign-out here (expired, ended by the server, another tab, a sign-in under way): the
 * drafts of the person confirmed last in this browser stay, and any other goes. After a sign-out there is no such
 * person, in any tab, so nothing stays. None is written for sending until /me confirms a session.
 */
export function endChatDrafts(): void {
  const last = unshared ? null : lastOwner();
  owner = null;
  ended = last;
  if (!last) cleared += 1;
  removeDrafts((k) => !last || !k.startsWith(last));
}

/** Removes every kept draft in this tab, and tells the other tabs nobody's may stay: sign-out, or a new account. */
export function clearAllChatDrafts(): void {
  forgetChatDraftOwner();
  endChatDrafts();
}

/** The part of a sign-out the other tabs go by. */
export function forgetChatDraftOwner(): void {
  setLastOwner(null);
}
