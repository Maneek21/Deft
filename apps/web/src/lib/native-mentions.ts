'use client';
import { api } from './api';
import { useEffect, useState } from 'react';
import { type NativeMentionRef, nativeMentionKey } from '@deft/shared/native-mentions';
import type { MentionGroup } from './mention-suggestions';
import { refreshWhileVisible } from './visible-refresh';

export type NativeProjection = {
  ref: NativeMentionRef; state: 'available' | 'unavailable'; label?: string; href?: string;
  group?: 'People' | 'Agents' | 'Groups' | 'Tasks' | 'Wikis' | 'Documents' | 'Channel'; avatar_url?: string | null; description?: string | null;
  broadcast?: 'here' | 'all';
  /** A mention group: it is written as its handle, which is what tells its members. */
  handle?: string;
  /** What an agent is called by after an @, besides its name. */
  agent_handle?: string;
  /** An agent this person may not use: whom to ask. It is shown, and cannot be picked. */
  ask_for_access?: string;
  /** An agent that is not in the room the reference is written in: it can be picked, and will not see it. */
  not_in_room?: boolean;
};
export function nativeMentionSessionKey() {
  if (typeof window === 'undefined') return '';
  const token = localStorage.getItem('deft-access-token') ?? '';
  try {
    const segment = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const data = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '=')));
    return [data.id, data.org_id, data.sid].join(':');
  } catch { return token; }
}
let capabilities = { key: '', enabled: false, pending: null as Promise<boolean> | null };
export function nativeMentionsAvailable() {
  const key = nativeMentionSessionKey();
  if (!key) return false;
  if (capabilities.key !== key) {
    const entry = { key, enabled: false, pending: null as Promise<boolean> | null };
    capabilities = entry;
    entry.pending = api.get('/api/native-mentions/capabilities').then(async r => {
      entry.enabled = r.ok && (await r.json()).enabled === true;
      window.dispatchEvent(new Event('deft-native-mention-capability'));
      return entry.enabled;
    }).catch(() => false);
  }
  return capabilities.enabled;
}
export function useNativeMentionsCapability() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const update = () => setEnabled(nativeMentionsAvailable());
    update();
    window.addEventListener('deft-native-mention-capability', update);
    window.addEventListener('focus', update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener('deft-native-mention-capability', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('storage', update);
    };
  }, []);
  return enabled;
}
export async function searchNativeReferences(query: string, spaceId?: string | null): Promise<NativeProjection[]> {
  const key = nativeMentionSessionKey();
  const r = await api.get('/api/native-mentions/search?q=' + encodeURIComponent(query) + (spaceId ? '&space_id=' + encodeURIComponent(spaceId) : ''));
  if (!r.ok) throw new Error('Could not load references. Try typing again.');
  const result = await r.json();
  return nativeMentionSessionKey() === key ? result.items : [];
}
/** The mention groups this person may see (GET /api/groups decides), or null when they could not be read. */
export async function readMentionGroups(): Promise<MentionGroup[] | null> {
  const key = nativeMentionSessionKey();
  try {
    const r = await api.get('/api/groups');
    const groups: unknown = r.ok ? await r.json() : null;
    return Array.isArray(groups) && nativeMentionSessionKey() === key ? groups : null;
  } catch { return null; }
}
type Pending = { ref: NativeMentionRef; key: string; done: (value: NativeProjection) => void };
let pending: Pending[] = [];
export function resolveNativeReference(ref: NativeMentionRef): Promise<NativeProjection> {
  return new Promise(done => {
    pending.push({ ref, key: nativeMentionSessionKey(), done });
    if (pending.length !== 1) return;
    queueMicrotask(async () => {
      const batch = pending; pending = [];
      const key = nativeMentionSessionKey();
      const unique = [...new Map(batch.filter(x => x.key === key).map(x => [nativeMentionKey(x.ref), x.ref])).values()];
      const results = new Map<string, NativeProjection>();
      try {
        for (let i = 0; i < unique.length; i += 100) {
          const r = await api.post('/api/native-mentions/resolve', { refs: unique.slice(i, i + 100) });
          if (r.ok) for (const item of (await r.json()).items as NativeProjection[]) results.set(nativeMentionKey(item.ref), item);
        }
      } catch { /* Unavailable chips never reuse an old authorized label. */ }
      for (const item of batch) item.done(key === item.key && nativeMentionSessionKey() === key
        ? results.get(nativeMentionKey(item.ref)) ?? { ref: item.ref, state: 'unavailable' }
        : { ref: item.ref, state: 'unavailable' });
    });
  });
}

/** An answer and the session that asked for it. */
export type NativeReferenceAnswer = { key: string; item: NativeProjection };
type Watched = {
  ref: NativeMentionRef; readers: Set<(answer: NativeReferenceAnswer) => void>; last: NativeReferenceAnswer | null;
  /** The session last asked for, and the number of the newest question and of the newest answer. */
  askedFor: string | null; asked: number; answered: number;
};
/** Every reference shown on the page, by its key: one question and one answer however many chips show it. */
const watched = new Map<string, Watched>();
/** How long a shown title may stand before the server is asked again whether this person may see it. */
const REFERENCES_REFRESH_MS = 30_000;
let references: ReturnType<typeof refreshWhileVisible> | null = null;

function askFor(entry: Watched) {
  const key = nativeMentionSessionKey();
  const turn = ++entry.asked;
  entry.askedFor = key;
  void resolveNativeReference(entry.ref).then(item => {
    // A slow older answer never replaces a newer one.
    if (turn < entry.answered) return;
    entry.answered = turn;
    entry.last = { key, item };
    for (const reader of [...entry.readers]) reader(entry.last);
  });
}

/**
 * Tells `reader` what `ref` is, now and after each refresh. All the page's references are refreshed together. One that
 * appears while the tab is hidden asks nothing: the refresh on return asks for it with the others.
 */
export function watchNativeReference(ref: NativeMentionRef, reader: (answer: NativeReferenceAnswer) => void): () => void {
  const id = nativeMentionKey(ref);
  let entry = watched.get(id);
  if (!entry) {
    entry = { ref, readers: new Set(), last: null, askedFor: null, asked: 0, answered: 0 };
    watched.set(id, entry);
  }
  const held = entry;
  held.readers.add(reader);
  references ??= refreshWhileVisible(() => { for (const each of watched.values()) askFor(each); }, REFERENCES_REFRESH_MS);
  const session = nativeMentionSessionKey();
  if (held.last?.key === session) reader(held.last);
  else if (held.askedFor !== session && !document.hidden) askFor(held);
  return () => {
    held.readers.delete(reader);
    if (held.readers.size === 0 && watched.get(id) === held) watched.delete(id);
    if (watched.size === 0) { references?.stop(); references = null; }
  };
}
