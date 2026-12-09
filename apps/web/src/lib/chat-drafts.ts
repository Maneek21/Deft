// Kept drafts: a half-written chat message stays in this browser tab
// (sessionStorage) across channel switches and reloads, and is gone when the
// tab closes. Keyed by workspace, person, channel and thread root, so a draft
// only comes back in the composer it was typed in. Never sent to the server.
// Cleared on send, and all of them on sign-out or any session end
// (api.clearTokens, the session cache scope). Storage that throws, is full or
// is off means nothing is kept; typing and sending work as before.
import type { JSONContent } from '@tiptap/core';

const PREFIX = 'deft-chat-draft:v1:';
export const CHAT_DRAFT_MAX_BYTES = 32 * 1024;
export const CHAT_DRAFT_MAX_COUNT = 50;
export const CHAT_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Stored = { v: 1; savedAt: number; doc: JSONContent };

function tabStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function parse(raw: string | null): Stored | null {
  try {
    const value = raw ? (JSON.parse(raw) as Stored) : null;
    return value?.v === 1 && Number.isFinite(value.savedAt) && value.doc?.type === 'doc' ? value : null;
  } catch { return null; }
}

/** Kept drafts' keys, oldest first. */
function draftKeys(store: Storage): string[] {
  const keys = Array.from({ length: store.length }, (_, i) => store.key(i)).filter((k): k is string => !!k?.startsWith(PREFIX));
  return keys.sort((a, b) => (parse(store.getItem(a))?.savedAt ?? 0) - (parse(store.getItem(b))?.savedAt ?? 0));
}

/** The key for one composer, or null when nobody is signed in or there is no channel. */
export function chatDraftKey(who: { orgId: string; userId: string } | null, spaceId: string | null | undefined, threadRootId?: string | null): string | null {
  if (!who?.orgId || !who.userId || !spaceId) return null;
  return PREFIX + [who.orgId, who.userId, spaceId, ...(threadRootId ? ['thread', threadRootId] : [])].map(encodeURIComponent).join(':');
}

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

// Whose drafts this tab may write ("<prefix><org>:<user>:"): set when /me confirms a
// session, null after any sign-out. A save still pending for anyone else is refused.
let owner: string | null = null;

/** Keeps `doc` for this key; an empty composer or a draft over the size cap removes it. */
export function writeChatDraft(key: string | null, doc: JSONContent | null): void {
  const store = tabStorage();
  if (!key || !store || (doc && !(owner && key.startsWith(owner)))) return;
  try {
    const raw = doc ? JSON.stringify({ v: 1, savedAt: Date.now(), doc } satisfies Stored) : '';
    if (!raw || new TextEncoder().encode(raw).byteLength > CHAT_DRAFT_MAX_BYTES) return store.removeItem(key);
    const others = draftKeys(store).filter((k) => k !== key);
    others.slice(0, Math.max(0, others.length - (CHAT_DRAFT_MAX_COUNT - 1))).forEach((k) => store.removeItem(k));
    try {
      store.setItem(key, raw);
    } catch {
      // Full: drop the oldest half once and try again.
      others.slice(0, Math.ceil(others.length / 2)).forEach((k) => store.removeItem(k));
      store.setItem(key, raw);
    }
  } catch { /* nothing kept; typing and sending are unaffected */ }
}

/** After a send the server accepted: removes the kept draft only while it is still exactly the sent text. */
export function removeChatDraftIfSent(key: string | null, sent: JSONContent): void {
  const store = tabStorage();
  if (!key || !store) return;
  try { if (JSON.stringify(parse(store.getItem(key))?.doc) === JSON.stringify(sent)) store.removeItem(key); } catch { /* nothing kept */ }
}

/** A session confirmed for `who` (auth /me): only their drafts may be written from now on; anyone else's go. */
export function keepOnlyChatDraftsFor(who: { orgId: string; userId: string }): void {
  const mine = PREFIX + [who.orgId, who.userId].map(encodeURIComponent).join(':') + ':';
  owner = mine;
  const store = tabStorage();
  try { if (store) draftKeys(store).filter((k) => !k.startsWith(mine)).forEach((k) => store.removeItem(k)); } catch { /* nothing kept */ }
}

/** Removes every kept draft in this tab, and writes none until /me confirms a session: sign-out, sign-in and any session end. */
export function clearAllChatDrafts(): void {
  owner = null;
  const store = tabStorage();
  try { if (store) draftKeys(store).forEach((k) => store.removeItem(k)); } catch { /* nothing kept */ }
}
